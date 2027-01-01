"""Two browsers as two devices of one person, against the Firebase Emulator with test users only.

Every scenario gets a test user of its own. Run all: python3 .claude/skills/verify/sync_devices.py
Some: ... sync_devices.py 7 12     Another copy of the site: --root DIR
"""
import concurrent.futures
import os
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


@case("the same note edited offline here, and later there: the later edit wins")
def _(c):
    c.both("n1")
    c.B.offline(True)
    c.B.edit("n1", "offline, older")
    c.B.wait(1.5)
    c.A.edit("n1", "online, newer")
    c.A.wait(1.5)
    c.B.offline(False)
    c.B.wait(12)
    c.expect(["n1"], body={"n1": "online, newer"})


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
