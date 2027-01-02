"""Two browsers as two devices of one person, against the Firebase Emulator with test users only.

Every scenario gets a test user of its own. Run all: python3 .claude/skills/verify/sync_devices.py
Some: ... sync_devices.py 7 12     Another copy of the site: --root DIR
"""
import concurrent.futures
import os
import re
import sys
import threading
import time

from playwright.sync_api import sync_playwright

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
import emulator  # noqa: E402

WORKERS = 4
LISTS = ("topics", "notes")           # topics are sent one by one, every other list as one batch


class Dev(emulator.Device):
    """A device with its own storage. It can be closed and opened again."""
    def __init__(self, site, browser, user):
        self.user = user
        super().__init__(site, browser, viewport={"width": 1280, "height": 860})

    def start(self, route="dashboard", wait=3):
        fresh = self.page.is_closed()
        if fresh:
            self.page = self.new_page()
        pg = self.page
        if not fresh and pg.url == self.site.url(route):
            pg.reload()              # goto() to the same #address does not load the page again
        else:
            pg.goto(self.site.url(route))
        pg.wait_for_function("window.App && window.Store && window.FirebaseSync")
        pg.evaluate(emulator.SIGN_IN, self.user)
        pg.wait_for_function("FirebaseSync.enabled", timeout=30000)
        pg.wait_for_timeout(int(wait * 1000))
        return self

    def wait(self, s):
        self.page.wait_for_timeout(int(s * 1000))

    def add(self, *ids, body=None, key=None):
        for k in ([key] if key else LISTS):
            self.page.evaluate("""([k, ids, body]) => Store.update(k, l => (l || []).concat(ids.map(id => ({ id, name: id, title: id,
              body: body || '<p>' + id + '</p>', parentId: null, createdAt: Date.now(), updatedAt: Date.now() }))))""", [k, ids, body])

    def edit(self, id, body):
        for k in LISTS:
            self.page.evaluate("([k, id, b]) => Store.update(k, l => l.map(x => x.id === id ? { ...x, body: b, updatedAt: Date.now() } : x))", [k, id, body])

    def delete(self, *ids):
        for k in LISTS:
            self.page.evaluate("([k, ids]) => Store.set(k, (Store.get(k) || []).filter(x => !ids.includes(x.id)))", [k, ids])

    def have(self, k):
        return {x["id"]: x.get("body") for x in self.page.evaluate("k => Store.get(k) || []", k)}

    def offline(self, v):
        self.ctx.set_offline(v)


class Case:
    def __init__(self, site, browser, n):
        user = {**emulator.USER, "sub": f"user-{n}-{time.time()}", "email": f"u{n}@example.com"}
        self.site, self.problems = site, []
        self.A, self.B = Dev(site, browser, user), Dev(site, browser, user)
        self.A.start(wait=1.5)
        self.uid = self.A.page.evaluate("firebase.auth().currentUser.uid")

    def both(self, *ids):
        """Both devices and the cloud hold these notes."""
        self.A.add(*ids)
        self.A.wait(1.8)
        self.B.start(wait=2)
        self.expect(ids, "start")

    def expect(self, ids, when="end", devices=None, body=None):
        for k in LISTS:
            places = {"cloud": {i: v.get("body") for i, v in self.site.cloud(self.uid, k).items()}}
            for name, d in (("A", self.A), ("B", self.B)):
                if (devices is None or name in devices) and not d.page.is_closed():
                    places[name] = d.have(k)
            for where, got in places.items():
                if sorted(got) != sorted(ids):
                    self.problems.append(f"{when}: {k} in {where}: {sorted(got)}, expected {sorted(ids)}")
                for i, b in (body or {}).items():
                    if got.get(i) != b:
                        self.problems.append(f"{when}: {k}/{i} in {where} holds {str(got.get(i))[:40]!r}, expected {b[:40]!r}")


CASES = []


def case(title):
    def deco(f):
        CASES.append((title, f))
        return f
    return deco


@case("a note added here appears there")
def _(c):
    c.both("n1")
    c.B.add("n2")
    c.B.wait(3)
    c.expect(["n1", "n2"])


@case("an edit here appears there")
def _(c):
    c.both("n1", "n2")
    c.A.edit("n1", "edited")
    c.A.wait(3)
    c.expect(["n1", "n2"], body={"n1": "edited"})


@case("deleted while the other device is open")
def _(c):
    c.both("n1", "n2")
    c.A.delete("n1")
    c.A.wait(3)
    c.expect(["n2"])


@case("deleted while the other device is closed: does not come back")
def _(c):
    c.both("n1", "n2")
    c.B.page.close()
    c.A.delete("n1")
    c.A.wait(2)
    c.B.start(wait=4)
    c.expect(["n2"])


@case("everything deleted while the other device is closed")
def _(c):
    c.both("n1", "n2")
    c.B.page.close()
    c.A.delete("n1", "n2")
    c.A.wait(2)
    c.B.start(wait=4)
    c.expect([])


@case("deleted while the other device is offline")
def _(c):
    c.both("n1", "n2")
    c.B.offline(True)
    c.A.delete("n1")
    c.A.wait(2)
    c.B.offline(False)
    c.B.wait(12)
    c.expect(["n2"])


def quick_delete(ms):
    def f(c):
        c.both("n1", "n2")
        c.A.delete("n1")
        c.A.wait(ms / 1000)
        c.A.start(wait=5)
        c.expect(["n2"])
    return f


for _ms in (30, 300, 600):
    case(f"deleted, then refreshed after {_ms / 1000}s")(quick_delete(_ms))


@case("several notes deleted offline one after another, then closed")
def _(c):
    c.both("n1", "n2", "n3")
    c.A.offline(True)
    c.A.delete("n1")
    c.A.wait(1.2)
    c.A.delete("n2")
    c.A.wait(1.2)
    c.A.page.close()
    c.A.offline(False)
    c.A.start(wait=4)
    c.expect(["n3"])


@case("a note with its sub-notes deleted offline in one click, then closed")
def _(c):
    c.both("n1", "n2", "n3")
    c.A.offline(True)
    c.A.delete("n1", "n2")
    c.A.wait(1.2)
    c.A.page.close()
    c.A.offline(False)
    c.A.start(wait=4)
    c.expect(["n3"])


@case("edited offline here, deleted there: the edit is kept")
def _(c):
    c.both("n1", "n2")
    c.B.offline(True)
    c.B.edit("n1", "offline edit")
    c.B.wait(1.2)
    c.A.delete("n1")
    c.A.wait(1.2)
    c.B.offline(False)
    c.B.wait(12)
    c.expect(["n1", "n2"], body={"n1": "offline edit"})


@case("new notes written offline arrive, next to a note from the other device")
def _(c):
    c.both("n1", "n2")
    c.B.offline(True)
    c.B.add("n3")
    c.B.wait(1.2)
    c.B.add("n4")
    c.B.edit("n2", "offline edit")
    c.B.wait(1.2)
    c.A.add("n5")
    c.A.wait(1.2)
    c.B.offline(False)
    c.B.wait(12)
    c.expect(["n1", "n2", "n3", "n4", "n5"], body={"n2": "offline edit"})


@case("new notes written offline, slow upload, closed as soon as the other device's note arrives")
def _(c):
    c.both("n1", "n2")
    c.B.ctx.route("**/Write/channel**", lambda r: r.abort())      # the upload never finishes before the close
    c.B.offline(True)
    c.B.add("n3")
    c.B.wait(1.2)
    c.B.add("n4")
    c.B.wait(1.2)
    c.A.add("n5")
    c.A.wait(1.2)
    c.B.offline(False)
    c.B.page.wait_for_function("Store.get('topics').some(t => t.id === 'n5')", timeout=30000)
    c.B.wait(0.6)
    c.B.page.close()
    c.B.ctx.unroute("**/Write/channel**")
    c.B.start(wait=5)
    c.expect(["n1", "n2", "n3", "n4", "n5"])


@case("written offline and closed offline, opened online later")
def _(c):
    c.both("n1", "n2")
    c.B.offline(True)
    c.B.add("n3")
    c.B.wait(1.2)
    c.B.add("n4")
    c.B.wait(1.2)
    c.B.page.close()
    c.A.delete("n1")
    c.A.wait(1.5)
    c.B.offline(False)
    c.B.start(wait=5)
    c.expect(["n2", "n3", "n4"])


@case("import of several notes with heavy pictures keeps every picture on this device")
def _(c):
    c.both("n1")
    c.A.page.evaluate("""() => { const t = Date.now(); Store.update('topics', l => l.concat([1, 2, 3].map(n => ({ id: 'h' + n, name: 'h' + n, parentId: null,
      body: '<p>t</p><img src="data:image/png;base64,' + 'A'.repeat(950 * 1024) + '">', createdAt: t, updatedAt: t })))) }""")
    c.A.wait(6)
    size = {i: len(b) for i, b in c.A.have("topics").items() if i[0] == "h"}
    if len(size) != 3 or min(size.values()) < 900 * 1024:
        c.problems.append(f"body sizes after the sync: {size}")
    c.A.start(wait=4)
    size = {i: len(b) for i, b in c.A.have("topics").items() if i[0] == "h"}
    if len(size) != 3 or min(size.values()) < 900 * 1024:
        c.problems.append(f"body sizes after a refresh: {size}")


@case("the same note edited on both, online: both end up the same")
def _(c):
    c.both("n1")
    c.A.edit("n1", "from A")
    c.B.edit("n1", "from B, later")
    c.B.wait(4)
    c.expect(["n1"], body={"n1": "from B, later"})


def offline_conflict(c, mine, theirs):
    """B writes offline, then A writes online, then B connects again. Returns the copy's id."""
    c.B.offline(True)
    c.B.edit("n1", mine)
    c.B.wait(1.5)
    c.A.edit("n1", theirs)
    c.A.wait(1.5)
    c.B.page.evaluate("window._t = []; const o = App.toast; App.toast = m => { _t.push(m); o.call(App, m) }")
    c.B.offline(False)
    c.B.wait(12)
    return next((i for i in c.B.have("topics") if i != "n1"), "no copy")


@case("the same note edited offline here, and later there: the later edit stays, the older is kept beside it, once")
def _(c):
    c.both("n1")
    copy = offline_conflict(c, "offline, older", "online, newer")
    want = {"n1": "online, newer", copy: "offline, older"}
    c.expect(["n1", copy], body=want)
    names = c.A.page.evaluate("Store.get('topics').map(t => t.name).concat(Store.get('notes').map(t => t.title))")
    if sum(bool(re.fullmatch(r"עותק מהתנגשות: n1, \d+\.\d+\.\d{4} \d\d:\d\d", n)) for n in names) != 2:
        c.problems.append(f"names: {names}")
    if "שתי הגרסאות נשמרו" not in c.B.page.evaluate("_t.join()"):
        c.problems.append("no message about the copy: " + c.B.page.evaluate("_t.join()"))
    c.A.start(wait=3)
    c.B.start(wait=3)
    c.A.start(wait=3)
    c.expect(["n1", copy], "after three refreshes", body=want)
    c.B.delete(copy)
    c.B.wait(3)
    c.B.start(wait=3)
    c.expect(["n1"], "after the copy is deleted")


@case("offline here is the later edit: it stays, and the other device's text is kept beside it")
def _(c):
    c.both("n1")
    c.B.offline(True)
    c.A.edit("n1", "online, older")
    c.A.wait(1.5)
    c.B.edit("n1", "offline, newer")
    c.B.wait(1)
    c.B.offline(False)
    c.B.wait(12)
    copy = next((i for i in c.B.have("topics") if i != "n1"), "no copy")
    c.expect(["n1", copy], body={"n1": "offline, newer", copy: "online, older"})


@case("the same text written on both: no copy")
def _(c):
    c.both("n1")
    offline_conflict(c, "the very same", "the very same")
    c.expect(["n1"], body={"n1": "the very same"})


@case("edited offline, closed, edited there, opened again: both versions are kept")
def _(c):
    c.both("n1")
    c.B.offline(True)
    c.B.edit("n1", "offline, older")
    c.B.wait(1.5)
    c.B.page.close()
    c.A.edit("n1", "online, newer")
    c.A.wait(1.5)
    c.B.offline(False)
    c.B.start(wait=5)
    copy = next((i for i in c.B.have("topics") if i != "n1"), "no copy")
    c.expect(["n1", copy], body={"n1": "online, newer", copy: "offline, older"})


@case("both versions hold heavy pictures and a file: each device keeps its own in full")
def _(c):
    c.both("n1")
    heavy = lambda ch: f'<p>{ch}</p><img src="data:image/png;base64,{ch * 950 * 1024}"><span class="file-attachment" data-content="data:application/pdf;base64,{ch * 5000}"></span>'
    offline_conflict(c, heavy("B"), heavy("A"))
    for d, ch in ((c.A, "A"), (c.B, "B")):
        for when in ("end", "after a refresh"):
            bodies = list(d.have("topics").values())
            if len(bodies) != 2 or heavy(ch) not in bodies:
                c.problems.append(f"{when}: {ch} holds sizes {[len(b) for b in bodies]}")
            if when == "end":
                d.start(wait=4)


@case("one device lacks the pictures and the file, and its text is newer: the device that has them keeps them, and so does the cloud")
def _(c):
    c.both("n1", "n2")
    pic, pdf = ('<img src="data:image/png;base64,' + "P" * 4000 + '">', '<span class="file-attachment" data-content="data:application/pdf;base64,' + "Q" * 4000 + '"></span>')
    gif, none = ('<img src="data:image/gif;base64,R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7">', '<span class="file-attachment" data-content=""></span>')
    # n1: everything is missing on B. n2: only the file is missing on B
    have = {"n1": "<p>t</p>" + pic + pic + pdf, "n2": "<p>t</p>" + pic + pdf}
    lack = {"n1": "<p>new</p>" + gif + gif + none, "n2": "<p>new</p>" + pic + none}
    for i in have:
        c.A.edit(i, have[i])
    c.A.wait(2.5)
    for i in lack:
        c.B.edit(i, lack[i])
    c.B.wait(4)
    c.B.start(wait=3)
    c.A.start(wait=3)
    c.expect(["n1", "n2"], body={i: b.replace("<p>t", "<p>new") for i, b in have.items()})


@case("deleted offline here, edited there: the note comes back")
def _(c):
    c.both("n1", "n2")
    c.B.offline(True)
    c.B.delete("n1")
    c.B.wait(1)
    c.A.edit("n1", "edited after all")
    c.A.wait(1.5)
    c.B.offline(False)
    c.B.wait(12)
    c.expect(["n1", "n2"], body={"n1": "edited after all"})


@case("a note deleted with its sub-notes, and a sub-note edited offline there: both stay reachable")
def _(c):
    c.both("p", "k")
    c.A.page.evaluate("Store.update('topics', l => l.map(t => t.id === 'k' ? { ...t, parentId: 'p' } : t))")
    c.A.wait(2)
    c.B.offline(True)
    c.B.edit("k", "offline edit")
    c.B.wait(1)
    c.A.delete("p", "k")
    c.A.wait(1.5)
    c.B.offline(False)
    c.B.wait(12)
    for n, d in (("A", c.A), ("B", c.B)):
        if sorted(d.have("topics")) != ["k", "p"]:
            c.problems.append(f"{n}: {sorted(d.have('topics'))}")


@case("the note is open and focused here while it changes there, then typing goes on")
def _(c):
    c.both("n1")
    pg = c.B.start("notebook").page
    pg.evaluate("TopicOpen.open('n1')")
    pg.wait_for_timeout(600)
    pg.locator(".nb-editor").click()
    c.A.edit("n1", "<p>from the other device</p>")
    c.A.wait(2)
    pg.keyboard.type(" typed here")
    c.B.wait(4)
    for n, d in (("A", c.A), ("B", c.B)):
        text = " | ".join(d.have("topics").values())
        if "typed here" not in text or "from the other device" not in text or len(d.have("topics")) != 2:
            c.problems.append(f"{n}: {text[:200]}")


@case("the live channel is blocked (Brave, some phone networks): changes still go out")
def _(c):
    c.both("n1", "n2")
    c.B.page.close()
    c.B.ctx.route("**/Listen/channel**", lambda r: r.abort())
    c.B.start(wait=2)
    c.B.add("n3")
    c.B.delete("n1")
    c.B.edit("n2", "edited")
    c.B.wait(14)
    c.expect(["n2", "n3"], devices=("A",), body={"n2": "edited"})


@case("the same long note is open in the notebook on a phone and on a computer: nothing is written to the cloud, no redraws")
def _(c):
    c.both("n1")
    c.A.edit("n1", "<p>line</p>" * 300)
    c.A.wait(2)
    c.B.page.set_viewport_size({"width": 390, "height": 844})
    for d in (c.A, c.B):
        pg = d.start("notebook", wait=1).page
        pg.evaluate("""() => { window.__writes = window.__draws = 0; const P = firebase.firestore.DocumentReference.prototype, set = P.set;
          P.set = function (...a) { __writes++; return set.apply(this, a) };
          const r = App.onCloudUpdate; App.onCloudUpdate = function (...a) { __draws++; return r.apply(App, a) } }""")
        pg.evaluate("TopicOpen.open('n1')")
    c.B.wait(3)
    count = lambda: [d.page.evaluate("[__writes, __draws]") for d in (c.A, c.B)]
    before = count()
    c.B.wait(8)
    after = count()
    if before != after:
        c.problems.append(f"[writes, redraws] of computer and phone: {before}, and 8s later {after}")
    if sum(w for w, _ in after) > 2:
        c.problems.append(f"opening the note wrote {after}")
    pages = c.A.page.evaluate("Store.get('topics')[0].pageCount")
    if not pages or pages < 5:
        c.problems.append(f"the computer shows {pages} pages")


def copy_of(d):
    return next((i for i in d.have("topics") if i.startswith("n1-c")), "no copy")


@case("an old backup is imported: its text wins on every device, and the newer text is kept beside it, once")
def _(c):
    c.both("n1", "n2")
    old = c.A.page.evaluate("JSON.stringify(Store.get())")
    c.A.edit("n1", "newer text")
    c.A.add("n3")
    c.A.wait(2)
    file = {"name": "b.json", "mimeType": "application/json", "buffer": old.encode()}
    c.A.page.locator("input[type=file][accept^='.json']").set_input_files(file)
    c.A.wait(1)
    msg = c.A.page.evaluate("(document.querySelector('.toast.show') || {}).textContent")
    if "2 פתקים נערכו אחרי הגיבוי" not in str(msg):
        c.problems.append(f"message: {msg}")
    c.A.wait(3)
    copy, body = copy_of(c.A), {"n1": "<p>n1</p>"}
    body[copy] = "newer text"
    c.expect(["n1", "n2", "n3", copy], body=body)
    c.A.page.locator("input[type=file][accept^='.json']").set_input_files(file)
    c.A.wait(3)
    c.B.start(wait=3)
    c.A.start(wait=3)
    c.expect(["n1", "n2", "n3", copy], "after the same import again, and refreshes", body=body)


@case("an old backup is imported while the other device has newer text that has not arrived: it is kept too")
def _(c):
    c.both("n1")
    old = c.A.page.evaluate("JSON.stringify(Store.get())")
    c.B.offline(True)
    c.B.edit("n1", "written on B")
    c.B.wait(1)
    c.A.edit("n1", "written on A")
    c.A.wait(2)
    c.A.page.evaluate("s => Store.importJSON(new File([s], 'b.json'))", old)
    c.A.wait(3)
    c.B.offline(False)
    c.B.wait(12)
    for n, d in (("A", c.A), ("B", c.B)):
        for k in LISTS:
            if sorted(d.have(k).values()) != ["<p>n1</p>", "written on A", "written on B"]:
                c.problems.append(f"{n} {k}: {d.have(k)}")


@case("a daily snapshot is restored, and the page reloads at once: same result")
def _(c):
    c.both("n1")
    c.A.page.evaluate("AutoBackup.snapshotNow()")
    c.A.edit("n1", "newer text")
    c.A.wait(2)
    c.A.page.evaluate("AutoBackup.restore(Store.todayKey())")
    c.A.start(wait=4)
    copy = copy_of(c.A)
    c.expect(["n1", copy], body={"n1": "<p>n1</p>", copy: "newer text"})


@case("an old backup holds the original picture, and the site has shrunk it since: no copy, and the picture stays")
def _(c):
    c.both("n1")
    c.A.page.evaluate("""() => { const k = document.createElement('canvas'); k.width = k.height = 200; const x = k.getContext('2d');
      for (let i = 0; i < 4000; i++) { x.fillStyle = `hsl(${Math.random() * 360} 80% 50%)`; x.fillRect(Math.random() * 200, Math.random() * 200, 9, 9) }
      const put = s => Store.update('topics', l => l.map(t => ({ ...t, body: '<p>t</p><img src="' + s + '">', updatedAt: Date.now() })));
      put(k.toDataURL('image/png')); window._old = JSON.stringify(Store.get());
      window._small = '<p>t</p><img src="' + k.toDataURL('image/webp', .6) + '">';
      setTimeout(() => put(k.toDataURL('image/webp', .6)), 50) }""")
    c.A.wait(2)
    small = c.A.page.evaluate("_small")
    c.A.page.evaluate("Store.importJSON(new File([_old], 'b.json'))")
    c.A.wait(3)
    for n, d in (("A", c.A), ("B", c.B)):
        if d.have("topics") != {"n1": small}:
            c.problems.append(f"{n}: {[(i, len(b)) for i, b in d.have('topics').items()]}")


@case("the cloud answers for a moment as if a note with a heavy picture is not there: it stays, with its picture")
def _(c):
    c.A.ctx.add_init_script("window.__answers = {}")
    c.A.start(wait=2)
    body = '<p>t</p><img src="data:image/png;base64,' + "A" * (950 * 1024) + '">'
    c.A.add("n1", body=body)
    c.A.wait(2.5)
    empty = "k => __answers[k]({ docs: [], metadata: { fromCache: false }, docChanges: () => [1] })"
    for k in ("topics", "notes"):
        c.A.page.evaluate(empty, k)
    c.A.wait(2)
    if c.A.have("topics") != {"n1": body} or list(c.A.have("notes")) != ["n1"]:
        c.problems.append(f"A holds {[(i, len(b)) for k in ('topics', 'notes') for i, b in c.A.have(k).items()]}")


@case("a full backup with many heavy pictures, a refresh, and a second device: no picture disappears")
def _(c):
    c.A.page.evaluate("""async () => { const t = Date.now(), topics = [];
      const noise = n => { const k = document.createElement('canvas'); k.width = k.height = n; const x = k.getContext('2d'), d = x.createImageData(n, n);
        for (let i = 0; i < d.data.length; i++) d.data[i] = i % 4 == 3 ? 255 : Math.random() * 256; x.putImageData(d, 0, 0); return k.toDataURL('image/png') };
      for (let n = 0; n < 12; n++) topics.push({ id: 'h' + n, name: 'h' + n, parentId: null, createdAt: t, updatedAt: t,
        body: '<p>text ' + n + '</p>' + Array.from({ length: 3 }, () => '<img src="' + noise(n % 3 ? 420 : 120) + '">').join('') });
      await Store.importJSON(new File([JSON.stringify({ ...Store.get(), topics })], 'b.json')) }""")
    real = """() => { const o = {}; (Store.get('topics') || []).forEach(t => o[t.id] = (t.body.match(/src="data:image[^"]{2000,}"/g) || []).length); return o }"""
    want = {f"h{n}": 3 for n in range(12)}

    def look(d, when):
        got = d.page.evaluate(real)
        if got != want:
            c.problems.append(f"{when}: {got}")
    c.A.wait(4)
    look(c.A, "A after the import")
    c.B.start(wait=3)
    c.A.start(wait=16)                       # the site shrinks heavy pictures 5s after a load, and only then they fit in the cloud
    look(c.A, "A after a refresh")
    c.B.wait(2)
    look(c.B, "B")
    c.B.start(wait=3)
    look(c.B, "B after a refresh")
    look(c.A, "A at the end")


@case("typed in the editor, refreshed at once")
def _(c):
    c.both("n1")
    pg = c.A.start("notebook").page
    pg.evaluate("TopicOpen.open ? TopicOpen.open('n1') : 0")
    ed = pg.locator("[contenteditable=true]:visible").first
    ed.click()
    pg.keyboard.press("Control+End")
    pg.keyboard.type(" typed-just-now")
    c.A.start("notebook", wait=4)
    for where, got in (("A", c.A.have("topics")), ("B", c.B.have("topics"))):
        if "typed-just-now" not in str(got.get("n1")):
            c.problems.append(f"{where} lost the last words: {str(got.get('n1'))[:80]!r}")


# ── a crash of the page (not a refresh: no "leaving" event) in the middle of typing without a pause ──

def type_and_crash(c, key, before, after, slow_disk=False, later_clock=0, twice=False, heavy=False, refresh=False):
    """B types without a pause in n1. Meanwhile A changes n1. B types on for `after` seconds, and its page crashes."""
    # heavy: too big for the cloud, so the picture is only on B, where it was added
    size = 1_300_000 if heavy else 4000
    c.B.start() if heavy else None
    (c.B if heavy else c.A).add("n1", body="<p>start</p>" + '<img src="data:image/png;base64,' + "Q" * size + '">')
    (c.B if heavy else c.A).wait(3 if heavy else 2)
    pg = c.B.start("notebook" if key == "topics" else "notes").page
    if key == "topics":
        pg.evaluate("TopicOpen.open('n1')")
    else:
        pg.evaluate("[...document.querySelectorAll('#view *')].filter(e => e.children.length === 0 && e.textContent.trim() === 'n1').pop().click()")
    box = ".nb-editor" if key == "topics" else ".note-body"
    pg.wait_for_selector(box)
    pg.wait_for_timeout(900)
    pg.locator(box).first.click(position={"x": 300, "y": 12})
    count = [0]

    def typing(seconds):
        end = time.time() + seconds
        while time.time() < end:
            pg.keyboard.type(f"w{count[0]:03} ", delay=30)
            count[0] += 1
    typing(before)
    if slow_disk:                # a weak computer: the change that arrives does not reach the disk before the crash
        pg.evaluate("() => { IDBObjectStore.prototype.put = (p => function (...a) { if (this.name === 'kv') return p.call(this, 0, 'never'); return p.apply(this, a); })(IDBObjectStore.prototype.put); }")
    change = """([k, n, ahead]) => Store.update(k, l => l.map(x => x.id === 'n1' ? { ...x, body: '<p>from the other device ' + n + '</p>' + x.body.slice(x.body.indexOf('<img')), updatedAt: Date.now() + ahead } : x))"""
    c.A.page.evaluate(change, [key, 1, later_clock])
    if twice:
        typing(2)
        c.A.page.evaluate(change, [key, 2, later_clock])
    typing(after)
    if refresh:
        pg.reload()
    else:
        try:
            pg.goto("chrome://crash", timeout=3000)
        except Exception:
            pass
        pg.close()
    c.B.start(wait=3)
    for _ in range(18):          # after a crash, Firestore waits some seconds before the next page may write
        if len(c.A.have(key)) > 1 and len(c.site.cloud(c.uid, key)) > 1:
            break
        c.A.wait(1)
    last = f"from the other device {2 if twice else 1}"
    for name, got in (("A", c.A.have(key)), ("B", c.B.have(key)), ("cloud", {i: v.get("body") for i, v in c.site.cloud(c.uid, key).items()})):
        text = " | ".join(got.values())
        if last not in text:
            c.problems.append(f"{name}: the other device's text is gone: {[v[:60] for v in got.values()]}")
        if "w000" not in text or (after > 4.5 and f"w{max(0, count[0] - 35):03}" not in text):
            c.problems.append(f"{name}: the typing is gone: {[v[:60] for v in got.values()]}")
        if len(got) != 2:
            c.problems.append(f"{name}: {len(got)} notes, expected the note and one copy: {[v[:40] for v in got.values()]}")
        if (name == "B" or not heavy) and any("Q" * size not in v for v in got.values()):
            c.problems.append(f"{name}: a picture is missing")
    now = c.B.have(key)          # once only: nothing new after another refresh
    c.B.start(wait=3)
    if c.B.have(key) != now or c.B.page.evaluate("Object.keys(localStorage).some(k => /^notebook\\.(journal|draft)\\./.test(k))"):
        c.problems.append("another refresh changed the notes again")


for _key, _name in (("topics", "notebook"), ("notes", "notes")):
    for _title, _o in (
            ("the other device's change arrives, 6s more of typing, crash", dict(before=2, after=6)),
            ("the change arrives after the rescue copy was written, crash at once", dict(before=6, after=1.6)),
            ("the same, and the other device's clock is ahead", dict(before=6, after=1.6, later_clock=60000)),
            ("the change did not reach the disk before the crash", dict(before=2, after=6, slow_disk=True)),
            ("the change did not reach the disk, arrived after the rescue copy", dict(before=6, after=1.6, slow_disk=True, later_clock=60000)),
            ("two changes from the other device", dict(before=2, after=6, twice=True)),
            ("a picture too heavy for the cloud", dict(before=2, after=6, heavy=True)),
            ("a heavy picture, and the change did not reach the disk", dict(before=2, after=6, heavy=True, slow_disk=True)),
            ("a refresh in place of the crash", dict(before=6, after=6, refresh=True))):
        case(f"{_name}: typing without a pause. {_title}: both versions are kept")(
            lambda c, k=_key, o=_o: type_and_crash(c, k, **o))


@case("typing without a pause and a crash, nothing changed elsewhere: no copy is made")
def _(c):
    c.both("n1")
    pg = c.B.start("notebook").page
    pg.evaluate("TopicOpen.open('n1')")
    pg.wait_for_timeout(900)
    pg.locator(".nb-editor").click()
    pg.keyboard.type("first ")
    pg.wait_for_timeout(2500)
    for i in range(50):
        pg.keyboard.type(f"w{i:03} ", delay=30)
    try:
        pg.goto("chrome://crash", timeout=3000)
    except Exception:
        pass
    pg.close()
    c.B.start(wait=4)
    got = c.B.have("topics")
    if len(got) != 1 or "w020" not in got.get("n1", ""):
        c.problems.append(f"{got}")


# --- delete with "undo" (js/components/undo-delete.js), in the lists that have it ---
def undo_case(key, steps, left=("n1", "n2", "n3"), other=None):
    """steps run on A: ("del", id), ("undo",), ("wait", s), ("offline", bool), ("refresh",), and B..: ("B", "close"/"offline"/"online"/"open"/"done")"""
    def f(c):
        pg = c.A.page
        pg.evaluate("""k => Store.set(k, ['n1', 'n2', 'n3'].map(id => ({ id, text: id, note: id, type: 'exp', amount: 5, category: 'career', date: Store.todayKey(), done: false })))""", key)
        c.A.wait(1.8)
        c.B.start(wait=2)
        pg.evaluate("Lazy.load('life')")
        for s in steps:
            if s[0] == "del":
                pg.evaluate("([k, id]) => UndoDelete.remove(k, id, { one: 'x', many: 'x' })", [key, s[1]])
            elif s[0] == "undo":
                pg.locator(".toast.show button").click(timeout=3000)
            elif s[0] == "wait":
                c.A.wait(s[1])
            elif s[0] == "offline":
                c.A.offline(s[1])
            elif s[0] == "refresh":
                c.A.start(wait=3)
            elif s[1] == "close":
                c.B.page.close()
            elif s[1] == "open":
                c.B.start(wait=3)
            elif s[1] == "done":
                c.B.page.evaluate("k => Store.set(k, Store.get(k).map(x => x.id === 'n2' ? { ...x, done: true } : x))", key)
            else:
                c.B.offline(s[1] == "offline")
        c.A.wait(4)
        for again in (False, True):          # and the same after both devices load again
            if again:
                c.A.start(wait=3)
                c.B.start(wait=3)
            places = {"A": [x["id"] for x in c.A.page.evaluate("k => Store.get(k)", key)],
                      "B": [x["id"] for x in c.B.page.evaluate("k => Store.get(k)", key)],
                      "cloud": list(c.site.cloud(c.uid, key))}
            for where, got in places.items():
                if sorted(got) != sorted(left):
                    c.problems.append(f"{'after a refresh' if again else 'end'}: {where} holds {sorted(got)}, expected {sorted(left)}")
    return f


D2, UNDO = ("del", "n2"), ("undo",)
for _key, _all in (("todos", True), ("goals", False), ("transactions", False)):
    for _main, _title, _steps, _left in (
            (1, "undone before the delete was sent", [D2, ("wait", .1), UNDO], None),
            (1, "undone after the delete reached the other device", [D2, ("wait", 3), UNDO], None),
            (1, "undone, then refreshed at once", [D2, ("wait", 2), UNDO, ("wait", .05), ("refresh",)], None),
            (1, "undone and deleted again: does not come back", [D2, ("wait", 2), UNDO, ("wait", 2), D2], ("n1", "n3")),
            (0, "deleted and undone offline", [("offline", True), D2, ("wait", 1.5), UNDO, ("wait", 1), ("offline", False), ("wait", 9)], None),
            (0, "deleted online, undone offline", [D2, ("wait", 2.5), ("offline", True), UNDO, ("wait", 1), ("offline", False), ("wait", 9)], None),
            (0, "undone while the other device is closed", [("B", "close"), D2, ("wait", 2), UNDO, ("wait", 2), ("B", "open")], None),
            (0, "undone while the other device is offline", [("B", "offline"), D2, ("wait", 2), UNDO, ("wait", 2), ("B", "online"), ("wait", 9)], None),
            (0, "deleted while the other device is closed, not undone: does not come back", [("B", "close"), D2, ("wait", 2), ("B", "open")], ("n1", "n3")),
            (0, "changed on the other device while deleted and undone here", [("B", "offline"), ("B", "done"), D2, ("wait", 2), UNDO, ("wait", 1), ("B", "online"), ("wait", 9)], None),
            (0, "two deleted, one undo", [D2, ("wait", 1.5), ("del", "n3"), ("wait", 1.5), UNDO], None)):
        if _main or _all:
            case(f"{_key}: {_title}")(undo_case(_key, _steps, _left or ("n1", "n2", "n3")))


def worker(site, jobs, lock, out):
    with sync_playwright() as p:
        b = p.chromium.launch()
        while True:
            with lock:
                if not jobs:
                    break
                n, title, f = jobs.pop(0)
            c = None
            try:
                c = Case(site, b, n)
                f(c)
                errs = c.problems + [f"JS error: {e}" for e in c.A.errors + c.B.errors]
            except Exception as e:  # a scenario that breaks is a failure, not a crash of the run
                errs = (c.problems if c else []) + [f"{type(e).__name__}: {str(e)[:300]}"]
            with lock:
                out.append((n, errs))
                print(("FAIL  " if errs else "ok    ") + f"{n}. {title}" + "".join("\n        " + e for e in errs), flush=True)
            if c:
                c.A.ctx.close()
                c.B.ctx.close()
        b.close()


def main():
    a = sys.argv[1:]
    root = a.pop(a.index("--root") + 1) if "--root" in a else emulator.ROOT
    only = {int(x) for x in a if x.isdigit()}
    jobs = [(i, t, f) for i, (t, f) in enumerate(CASES, 1) if not only or i in only]
    total, lock, out = len(jobs), threading.Lock(), []
    with emulator.Site(root=os.path.abspath(root)) as site, concurrent.futures.ThreadPoolExecutor(WORKERS) as ex:
        for r in [ex.submit(worker, site, jobs, lock, out) for _ in range(WORKERS)]:
            r.result()
    failed = [n for n, e in out if e]
    print(f"{total} scenarios, {len(failed)} failed" + (f": {' '.join(map(str, sorted(failed)))}" if failed else ""))
    return 1 if failed or len(out) != total else 0


if __name__ == "__main__":
    sys.exit(main())
