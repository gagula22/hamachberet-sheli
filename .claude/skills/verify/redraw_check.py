"""Checks for a weak computer: the screen is not rebuilt for nothing, and a crash does not lose much typing.

Firebase Emulator and a test user only. Run: python3 .claude/skills/verify/redraw_check.py     (--root DIR: another copy)
"""
import functools
import http.server
import io
import os
import shutil
import signal
import subprocess
import sys
import tarfile
import tempfile
import threading
import time

from playwright.sync_api import sync_playwright

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
import emulator  # noqa: E402

bad = []
PREVIOUS = "a89f0cc"   # the version that was live before the rescue copy of typing without a pause


def check(name, ok, info=""):
    print(("ok    " if ok else "FAIL  ") + name + ("" if ok else f"  {info}"), flush=True)
    if not ok:
        bad.append(name)


SEED = """() => { Store.set('topics', [1, 2, 3].map(i => ({ id: 't' + i, name: 'פתק ' + i, body: '<p>טקסט ' + i + '</p>',
  parentId: null, order: i, createdAt: i, updatedAt: Date.now() }))); }"""
OTHER = "n => Store.set('notes', [{ id: 'n', title: 't' + n, body: 'b', createdAt: 1, updatedAt: Date.now() }])"
COUNT = "() => { window.__r = 0; const f = App.render; App.render = function () { __r++; return f.apply(this, arguments); }; }"


def cloud(site, browser):
    a, b = site.device(browser), site.device(browser)
    a.open()
    b.open()
    pg, n = a.page, 0
    pg.evaluate(SEED)
    pg.wait_for_timeout(3500)

    pg.evaluate(COUNT)
    pg.evaluate("Store.set('habits', [{ id: 'h', name: 'הליכה', log: {} }])")
    pg.wait_for_timeout(3000)
    check("a change made here does not redraw the screen when it comes back from the cloud", pg.evaluate("__r") == 0, pg.evaluate("__r"))

    a.open("notebook")
    worked = 0
    for k in range(3):
        here, there = 1 + k % 3, 1 + (k + 1) % 3
        pg.locator(".nb-topic", has_text=f"פתק {here}").first.click()
        pg.wait_for_timeout(700)
        pg.locator(".nb-editor").first.click()
        pg.keyboard.type("מילה ", delay=30)
        n += 1
        b.page.evaluate(OTHER, n)
        pg.wait_for_timeout(2500)
        x = pg.locator(".nb-topic", has_text=f"פתק {there}").first.bounding_box()
        pg.mouse.move(x["x"] + x["width"] / 2, x["y"] + x["height"] / 2)
        pg.mouse.down()
        pg.wait_for_timeout(120)
        pg.mouse.up()
        pg.wait_for_timeout(600)
        worked += pg.evaluate("document.querySelector('.nb-title')?.value") == f"פתק {there}"
    check("notebook: a click right after typing works while the other device edits", worked == 3, f"{worked} of 3")

    for screen in ("todos", "habits", "goals", "flashcards", "readinglist", "assistant"):
        pg.evaluate("s => { location.hash = '#/' + s; }", screen)
        pg.wait_for_timeout(1200)
        box = pg.locator("#view textarea:visible, #view input[type=text]:visible, #view input:not([type]):visible").first
        box.click()
        pg.keyboard.type("טיוטה", delay=20)
        box.evaluate("e => e.blur()")
        n += 1
        b.page.evaluate(OTHER, n)
        pg.wait_for_function("t => (Store.get('notes')[0] || {}).title === t", arg=f"t{n}")
        pg.wait_for_timeout(300)
        left = pg.evaluate("[...document.querySelectorAll('#view input, #view textarea')].filter(e => e.value === 'טיוטה').length")
        check(f"{screen}: text that was not saved yet stays after the other device's update", left == 1, left)

    pg.evaluate("location.hash = '#/filedash'")
    pg.wait_for_timeout(1500)
    pg.evaluate("document.querySelector('#view').firstElementChild.__same = 1")
    n += 1
    b.page.evaluate(OTHER, n)
    pg.wait_for_function("t => (Store.get('notes')[0] || {}).title === t", arg=f"t{n}")
    pg.wait_for_timeout(300)
    check("an open tool is not rebuilt by a cloud update", pg.evaluate("document.querySelector('#view').firstElementChild.__same === 1"))

    pg.evaluate("location.hash = '#/notes'")
    pg.wait_for_timeout(1000)
    n += 1
    b.page.evaluate(OTHER, n)
    pg.wait_for_timeout(2500)
    shown = pg.evaluate("t => document.querySelector('#view').innerText.includes(t) || !!document.querySelector('#view .note-title')?.value.includes(t)", f"t{n}")
    check("a real update from the other device is shown", shown)
    check("no JS errors", not a.errors and not b.errors, a.errors + b.errors)


def renderer(profile):
    """The biggest page process of this browser only."""
    found = []
    for x in filter(str.isdigit, os.listdir("/proc")):
        try:
            cmd = open(f"/proc/{x}/cmdline").read()
            if "--type=renderer" not in cmd:
                continue
            up = x
            while up not in ("0", "1") and profile not in open(f"/proc/{up}/cmdline").read():
                up = next(line.split()[1] for line in open(f"/proc/{up}/status") if line.startswith("PPid"))
            if up not in ("0", "1"):
                found.append((next(int(line.split()[1]) for line in open(f"/proc/{x}/status") if line.startswith("VmRSS")), int(x)))
        except (OSError, StopIteration):
            pass
    return max(found)[1]


def crash(site, p, route, box, key):
    d = tempfile.mkdtemp(prefix="redraw-")
    try:
        c = p.chromium.launch_persistent_context(d, service_workers="block")
        c.route("**/*", lambda r: r.continue_() if r.request.url.startswith((site.base, "data:", "blob:")) else r.abort())
        pg = c.new_page()
        pg.goto(site.url("dashboard"))
        pg.evaluate("Store.ready()")
        pg.evaluate("""() => { const at = Date.now(), pic = '<img src="data:image/png;base64,' + 'A'.repeat(4000) + '">';
          Store.set('topics', [{ id: 't1', name: 'פתק', body: '<p>א</p>' + pic, parentId: null, order: 1, createdAt: 1, updatedAt: at }]);
          Store.set('notes', [{ id: 'n1', title: 'ה', body: '<p>א</p>' + pic, createdAt: 1, updatedAt: at }]); }""")
        pg.wait_for_timeout(700)
        pg.goto(site.url(route))
        pg.reload()
        pg.wait_for_timeout(1500)
        pg.evaluate("document.querySelector('#fb-login-overlay')?.remove()")
        if route == "notes" and not pg.locator(box).count():
            pg.locator("#view .note-item, #view [class*=note]").first.click()
        pg.locator(box).first.click(position={"x": 300, "y": 12})
        for i in range(60):
            pg.keyboard.type(f"w{i:02} ", delay=35)   # about 9 seconds without a pause
        os.kill(renderer(d), signal.SIGKILL)
        q = c.new_page()
        q.goto(site.url(route))
        q.evaluate("Store.ready()")
        q.wait_for_timeout(700)
        body = q.evaluate("k => Store.get(k)[0].body", key)
        kept = sum(f"w{i:02}" in body for i in range(60))
        check(f"{route}: a crash in the middle of typing without a pause keeps what was typed up to ~4s before", kept >= 25, f"{kept} of 60 words")
        check(f"{route}: and the picture in the note is whole", "A" * 4000 in body)
        q.wait_for_timeout(800)
        check(f"{route}: and the rescue copy is removed once the note is saved", not q.evaluate("Object.keys(localStorage).filter(k => /^notebook\\.(journal|draft)\\./.test(k))"))
        c.close()
    finally:
        shutil.rmtree(d, ignore_errors=True)


def go_back(p, route, box, key):
    """A crash in this version, then the site goes back to the previous version on the same computer: it must load and save."""
    d, old = tempfile.mkdtemp(prefix="redraw-"), tempfile.mkdtemp(prefix="previous-")
    tar = subprocess.run(["git", "-C", emulator.ROOT, "archive", PREVIOUS], check=True, capture_output=True).stdout
    tarfile.open(fileobj=io.BytesIO(tar)).extractall(old, filter="data")
    serving = [root]

    class Both(emulator.Quiet):          # one address, so both versions share the browser's storage
        def translate_path(self, path):
            self.directory = serving[0]
            return super().translate_path(path)
    srv = http.server.ThreadingHTTPServer(("127.0.0.1", 0), Both)
    threading.Thread(target=srv.serve_forever, daemon=True).start()
    base = f"http://127.0.0.1:{srv.server_port}"
    try:
        c = p.chromium.launch_persistent_context(d, service_workers="block")
        c.route("**/*", lambda r: r.continue_() if r.request.url.startswith((base, "data:", "blob:")) else r.abort())

        def start(where="dashboard"):
            pg = c.new_page()
            pg.goto(f"{base}/index.html#/{where}")
            pg.evaluate("Store.ready()")
            pg.wait_for_timeout(900)
            pg.evaluate("document.querySelector('#fb-login-overlay')?.remove()")
            return pg
        pg = start()
        pg.evaluate("k => Store.set(k, [{ id: 'x1', name: 'פתק', title: 'פתק', body: '<p>start</p>', parentId: null, order: 1, createdAt: 1, updatedAt: Date.now() }])", key)
        pg.wait_for_timeout(900)
        pg.close()
        pg = start(route)
        if not pg.locator(box).count():
            pg.locator("#view [class*=note]").first.click()
        pg.locator(box).first.click(position={"x": 300, "y": 12})
        end, i = time.time() + 6, 0
        while time.time() < end:
            pg.keyboard.type(f"w{i:02} ", delay=35)
            i += 1
        os.kill(renderer(d), signal.SIGKILL)

        serving[0] = old
        pg = start()
        check(f"{route}: after a crash, the previous version really is the one that runs", pg.evaluate("!Store.keepDraft"))
        pg.evaluate("k => Store.update(k, l => l.concat({ id: 'x2', name: 'חדש', title: 'חדש', body: '<p>new</p>', parentId: null, order: 2, createdAt: 2, updatedAt: Date.now() }))", key)
        pg.wait_for_timeout(1200)
        pg.reload()
        pg.evaluate("Store.ready()")
        pg.wait_for_timeout(600)
        ids = pg.evaluate("k => Store.get(k).map(x => x.id)", key)
        check(f"{route}: after a crash, the previous version loads, and a note added in it stays after a refresh", ids == ["x1", "x2"], ids)
        pg.close()

        serving[0] = root
        for _ in range(2):
            pg = start()
            got = pg.evaluate("k => Store.get(k).map(x => x.body)", key)
            pg.wait_for_timeout(900)
            pg.close()
        text = " | ".join(got)
        check(f"{route}: back in this version, the typing from before the crash and the new note are there", len(got) == 2 and "w10" in text and "new" in text, text[:200])
        c.close()
    finally:
        srv.shutdown()
        shutil.rmtree(d, ignore_errors=True)
        shutil.rmtree(old, ignore_errors=True)


def backups(site, browser):
    dev = site.device(browser, signed_in=False)
    pg = dev.page
    pg.goto(site.url("dashboard"))
    pg.evaluate("Store.ready()")
    pg.wait_for_timeout(600)
    days = pg.evaluate("""async () => {
      const open = () => new Promise(r => { const q = indexedDB.open('hamachberet-backups', 1); q.onsuccess = () => r(q.result); });
      const d = await open(), t = d.transaction('snapshots', 'readwrite'), s = t.objectStore('snapshots');
      const days = [...Array(16)].map((_, i) => '2026-11-' + String(i + 1).padStart(2, '0'));
      days.forEach((k, i) => s.put({ dateKey: k, createdAt: Date.parse(k), data: Object.assign(JSON.parse(JSON.stringify(Store.get())),
        { topics: [{ id: 'b', name: 'גיבוי ' + (i + 1), body: '<p>תוכן ' + (i + 1) + '</p>', parentId: null, order: 0, createdAt: 1, updatedAt: 1 }] }) }));
      await new Promise(r => { t.oncomplete = r; }); d.close(); return days; }""")
    pg.add_init_script("""const all = IDBObjectStore.prototype.getAll; IDBObjectStore.prototype.getAll = function (...a) {
      if (this.name === 'snapshots') throw new Error('all the backups were read together'); return all.apply(this, a); }""")
    pg.goto(site.url("settings"))
    pg.reload()
    pg.wait_for_timeout(1500)
    pg.evaluate("document.querySelector('#fb-login-overlay')?.remove()")
    pg.evaluate("AutoBackup.snapshotNow()")
    pg.reload()
    pg.wait_for_selector(".ab-row")
    rows = pg.locator(".ab-row").all_inner_texts()
    check("backups: 14 are kept and all are listed with a size", len(rows) == 14 and all("KB" in r or "MB" in r for r in rows), rows)
    pg.evaluate("k => AutoBackup.restore(k)", days[9])
    pg.wait_for_timeout(700)
    pg.reload()
    pg.evaluate("Store.ready()")
    got = pg.evaluate("Store.get('topics').find(t => t.id === 'b')")
    check("backups: restoring a day brings back that day", bool(got) and got["name"] == "גיבוי 10" and "תוכן 10" in got["body"], got)
    check("backups: no JS errors", not dev.errors, dev.errors)


root = sys.argv[sys.argv.index("--root") + 1] if "--root" in sys.argv else emulator.ROOT
with emulator.Site(root=root) as site, sync_playwright() as p:
    br = p.chromium.launch()
    for part in (lambda: backups(site, br), lambda: crash(site, p, "notebook", ".nb-editor", "topics"),
                 lambda: crash(site, p, "notes", ".note-body", "notes"),
                 lambda: go_back(p, "notebook", ".nb-editor", "topics"), lambda: go_back(p, "notes", ".note-body", "notes"), lambda: cloud(site, br)):
        try:
            part()
        except Exception as e:  # a part that broke is a failure, and the others still run
            check("the check itself", False, str(e)[:400])
print(f"{len(bad)} problems")
sys.exit(1 if bad else 0)
