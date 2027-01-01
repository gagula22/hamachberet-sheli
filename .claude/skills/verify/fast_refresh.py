#!/usr/bin/env python3
"""Typing must survive a refresh, a closed tab or a switch to another note in the same second.
Runs without signing in, and then signed in against the Firebase Emulator (emulator.py).

Usage: python3 .claude/skills/verify/fast_refresh.py [--root DIR] [--part out|in|cloud]
Without --part, the three parts run at the same time (about a minute and a half).
"""
import os
import subprocess
import sys

from playwright.sync_api import sync_playwright

from emulator import ROOT, STORE, Site

root = sys.argv[sys.argv.index("--root") + 1] if "--root" in sys.argv else ROOT
results = []
NOW = "Date.now()"
# three images that are large but different from each other (random pixels do not compress)
IMAGES = """() => [1, 2, 3].map(() => { const c = document.createElement('canvas'); c.width = c.height = 420;
  const x = c.getContext('2d'), d = x.createImageData(420, 420); for (let i = 0; i < d.data.length; i++) d.data[i] = i % 4 == 3 ? 255 : Math.random() * 256;
  x.putImageData(d, 0, 0); return c.toDataURL('image/png') })"""


def check(name, ok, detail=""):
    results.append((name, bool(ok)))
    print(("ok    " if ok else "FAIL  ") + name + (f"   [{detail}]" if detail and not ok else ""), flush=True)


def seed(d, images=False):
    d.open("dashboard")
    d.page.evaluate("""imgs => Store.set('topics', ['a', 'b'].map((id, i) => ({ id, name: 'פתק ' + id, parentId: null, order: i,
        body: '<p>התחלה ' + id + '</p>' + (id == 'a' ? imgs.map(s => '<p><img src="' + s + '"></p>').join('') : ''),
        createdAt: 1000 + i, updatedAt: Date.now() - 60000 })))""", d.page.evaluate(IMAGES) if images else [])
    d.page.evaluate("Store.set('notes', [{ id: 'n1', title: 'הערה', body: 'התחלה', createdAt: 1, updatedAt: 1 }])")
    d.page.wait_for_timeout(3500)


def note(d, which="a", page=None):
    pg = page or d.page
    d.open("notebook", pg)
    pg.wait_for_selector(".nb-editor")
    pg.locator(".nb-topic", has_text=f"פתק {which}").first.click()
    pg.wait_for_timeout(300)
    return pg


def type_end(pg, text, sel=".nb-editor"):
    """Real key presses at the end of the first paragraph."""
    pg.evaluate("""s => { const e = document.querySelector(s); e.focus(); const r = document.createRange(), p = e.querySelector('p') || e;
        r.selectNodeContents(p); r.collapse(false); const g = getSelection(); g.removeAllRanges(); g.addRange(r) }""", sel)
    pg.keyboard.type(text)


def body(pg, tid="a", field="body"):
    return pg.evaluate("([i, f]) => ((Store.get('topics') || []).find(t => t.id === i) || {})[f] || ''", [tid, field])


def reload(d, pg=None):
    pg = pg or d.page
    pg.reload()
    pg.wait_for_function("window.Store && window.App")
    pg.evaluate("Store.ready()")
    pg.wait_for_timeout(300)


def local_suite(site, b, tag):
    d = site.device(b, signed_in=(tag == "signed in"))
    seed(d)
    pg = d.page
    for ms in (0, 100, 300, 450, 520, 600, 760):
        note(d)
        type_end(pg, f" מילה{ms}")
        pg.wait_for_timeout(ms)
        reload(d)
        check(f"{tag}: note, refresh {ms}ms after typing", f"מילה{ms}" in body(pg))
    note(d)
    type_end(pg, " סגירה")
    pg.close(run_before_unload=True)
    pg = d.page = d.new_page()
    d.open("notebook")
    check(f"{tag}: note, tab closed right after typing", "סגירה" in body(pg))

    note(d)
    type_end(pg, " מעבר")
    pg.locator(".nb-topic", has_text="פתק b").first.click()
    type_end(pg, " שני")
    reload(d)
    check(f"{tag}: switch to another note, then refresh", "מעבר" in body(pg) and "שני" in body(pg, "b"), body(pg)[:80] + body(pg, "b"))
    note(d)
    type_end(pg, " הלוך")
    for w in "ba":
        pg.locator(".nb-topic", has_text=f"פתק {w}").first.click()
    shown = pg.inner_text(".nb-editor")
    type_end(pg, " חזור")
    pg.wait_for_timeout(1500)
    check(f"{tag}: switch away and back at once", "הלוך" in shown and "הלוך" in body(pg) and "חזור" in body(pg), body(pg)[:120])
    note(d)
    type_end(pg, " יציאה")
    pg.evaluate("location.hash = '#/dashboard'")
    reload(d)
    check(f"{tag}: leave the notebook, then refresh", "יציאה" in body(pg))
    note(d)
    pg.fill(".nb-title", "פתק a שם חדש")
    reload(d)
    check(f"{tag}: note title", body(pg, "a", "name") == "פתק a שם חדש")

    d.open("notes")
    pg.locator("text=הערה").last.click()
    pg.wait_for_selector(".note-body", timeout=5000)
    type_end(pg, " בהערה", ".note-body")
    reload(d)
    check(f"{tag}: notes screen", "בהערה" in pg.evaluate("JSON.stringify(Store.get('notes'))"))
    for route, sel, key in (("calendar/daily", "textarea.textarea", "slots"), ("mood", "textarea.textarea", "mood"),
                            ("weekly-review", ".wr-field [contenteditable]", "weeklyReviews")):
        d.open(route)
        pg.wait_for_selector(sel)
        pg.locator(sel).first.click()
        pg.keyboard.type("מילים חדשות")
        reload(d)
        check(f"{tag}: {route}", "מילים חדשות" in pg.evaluate("k => JSON.stringify(Store.get(k))", key))
    pg.wait_for_timeout(1500)
    check(f"{tag}: emergency copy removed after saving", pg.evaluate("Object.keys(localStorage).filter(k => k.includes('journal')).length") == 0)
    check(f"{tag}: no JS errors", not d.errors, "; ".join(d.errors[:3]))
    d.ctx.close()


def images_suite(site, b):
    d = site.device(b, signed_in=False)
    seed(d, images=True)
    pg = note(d)
    before = pg.evaluate("Store.get('topics')[0].body.match(/data:image[^\"]+/g)")
    type_end(pg, " ליד תמונות")
    reload(d)
    after = pg.evaluate("Store.get('topics')[0].body.match(/data:image[^\"]+/g)")
    size = sum(map(len, before)) // 1024
    check(f"images: refresh in a {size}KB note keeps the words", "ליד תמונות" in body(pg))
    check("images: every image is unchanged", before == after)
    d.ctx.close()


def cloud_suite(site, b):
    site.reset()
    d = site.device(b)
    seed(d)
    pg = note(d)
    uid = pg.evaluate("firebase.auth().currentUser.uid")
    server = lambda i="a": site.cloud(uid, "topics").get(i, {}).get("body", "")
    check("cloud: the test note reached the server", "התחלה" in server(), server())
    type_end(pg, " ראשון")
    pg.reload()
    note(d)
    pg.wait_for_timeout(5000)
    check("cloud: words are still there 5s after the refresh", "ראשון" in body(pg) and "ראשון" in pg.inner_text(".nb-editor"), body(pg))
    check("cloud: the server got the new words", "ראשון" in server(), server())

    # the version on the server carries a later time (a computer whose clock runs ahead)
    pg.evaluate("""() => firebase.firestore().doc(`users/${firebase.auth().currentUser.uid}/topics/a`).update({ updatedAt: Date.now() + 600000 })""")
    pg.wait_for_timeout(1500)
    note(d)
    type_end(pg, " שעון")
    pg.reload()
    note(d)
    pg.wait_for_timeout(4000)
    check("cloud: an old version with a later clock does not win", "שעון" in body(pg) and "שעון" in server(), body(pg))

    # no cloud while refreshing: the words wait on the device and go up later
    d.ctx.route(STORE + "/**", lambda r: r.abort())
    type_end(pg, " מנותק")
    pg.reload()
    pg.wait_for_function("window.Store && window.App")
    pg.evaluate("Store.ready()")
    pg.wait_for_timeout(1500)
    kept = "מנותק" in body(pg)
    d.ctx.unroute(STORE + "/**")
    note(d)
    pg.wait_for_timeout(5000)
    check("cloud: refresh while the cloud is blocked", kept and "מנותק" in server(), f"{kept} {server()}")

    # a change from a second device lands while words here are not sent yet
    e = site.device(b)
    other = note(e, "b")
    pg = note(d)
    type_end(pg, " מקומי")
    other.evaluate("""() => firebase.firestore().doc(`users/${firebase.auth().currentUser.uid}/topics/b`).update({ body: '<p>ממכשיר שני</p>', updatedAt: Date.now() })""")
    pg.wait_for_timeout(620)      # saved on the device, not sent yet
    seen = []
    for _ in range(12):
        seen.append("מקומי" in body(pg))
        pg.wait_for_timeout(150)
    pg.wait_for_timeout(1500)
    check("cloud: an update from another device does not hide new words", all(seen), str(seen))
    check("cloud: the other device's update arrives", "ממכשיר שני" in body(pg, "b") and "ממכשיר שני" in server("b"), body(pg, "b"))
    other.wait_for_timeout(500)
    check("cloud: the other device gets the new words", "מקומי" in body(other))

    # two new notes written without a connection, while the other device keeps working
    d.ctx.route(STORE + "/**", lambda r: r.abort())
    for i in ("o1", "o2"):
        pg.evaluate("i => Store.update('topics', l => l.concat({ id: i, name: i, body: '<p>בלי רשת</p>', createdAt: Date.now(), updatedAt: Date.now() }))", i)
        pg.wait_for_timeout(1200)
    other.evaluate("""() => firebase.firestore().doc(`users/${firebase.auth().currentUser.uid}/topics/b`).update({ body: '<p>שוב ממכשיר שני</p>', updatedAt: Date.now() })""")
    d.ctx.unroute(STORE + "/**")
    pg.evaluate("firebase.firestore().disableNetwork().then(() => firebase.firestore().enableNetwork())")
    for _ in range(40):
        pg.wait_for_timeout(500)
        if "שוב" in body(pg, "b"):
            break
    here = [bool(body(pg, i)) for i in ("o1", "o2")]
    pg.reload()
    note(d)
    pg.wait_for_timeout(4000)
    there = [i in site.cloud(uid, "topics") for i in ("o1", "o2")]
    check("cloud: two notes written offline survive the reconnect", all(here + there), f"{here} {there}")

    # typing before the first cloud answer must not delete or roll back what other devices added
    d.page.goto("about:blank")
    other.evaluate("""async () => { const c = firebase.firestore().collection(`users/${firebase.auth().currentUser.uid}/topics`);
        await c.doc('z').set({ id: 'z', name: 'חדש', body: '<p>נוסף בינתיים</p>', order: 9, createdAt: Date.now(), updatedAt: Date.now() });
        await c.doc('b').update({ body: '<p>גרסה חדשה</p>', updatedAt: Date.now() }) }""")
    other.wait_for_timeout(800)
    d.ctx.add_init_script("window.__slowListen = 4000")
    pg = d.page
    pg.goto(site.url("notebook"))
    pg.wait_for_selector(".nb-editor")
    pg.wait_for_function("FirebaseSync.enabled")
    pg.locator(".nb-topic", has_text="פתק a").first.click()
    type_end(pg, " מוקדם")
    pg.wait_for_timeout(8000)
    left = site.cloud(uid, "topics")
    check("cloud: early typing does not delete another device's new note", "z" in left, str(list(left)))
    check("cloud: early typing does not roll back another device's edit", "גרסה חדשה" in left["b"]["body"], left["b"]["body"])
    check("cloud: early typing itself is kept and sent", "מוקדם" in server() and "מוקדם" in body(pg), server())
    check("cloud: no JS errors", not d.errors + e.errors, "; ".join((d.errors + e.errors)[:3]))
    e.ctx.close()
    d.ctx.close()


part = sys.argv[sys.argv.index("--part") + 1] if "--part" in sys.argv else None
if not part:
    runs = [subprocess.Popen([sys.executable, os.path.abspath(__file__), "--root", root, "--part", name], text=True,
                             stdout=subprocess.PIPE, stderr=subprocess.STDOUT, env={**os.environ, "EMU_OFFSET": str(n)})
            for n, name in enumerate(("out", "in", "cloud"))]
    for r in runs:
        print(r.communicate()[0], end="")
    sys.exit(1 if any(r.returncode for r in runs) else 0)

with Site(root, emulator=part != "out") as site, sync_playwright() as p:
    b = p.chromium.launch()
    if part == "out":
        local_suite(site, b, "signed out")
        images_suite(site, b)
    elif part == "in":
        local_suite(site, b, "signed in")
    else:
        cloud_suite(site, b)
    b.close()
bad = [n for n, ok in results if not ok]
print(f"{part}: {len(results) - len(bad)} of {len(results)} passed")
sys.exit(1 if bad else 0)
