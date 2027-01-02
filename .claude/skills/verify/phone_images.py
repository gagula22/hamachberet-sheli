#!/usr/bin/env python3
"""Pictures in a note on a phone: they fit the text, "הגדלה" opens them full screen, and looking never saves or syncs.
A computer makes the notes (one with 12 pictures, most of them moved to the cloud), a phone opens them. Emulator only.

Usage: python3 .claude/skills/verify/phone_images.py [--root DIR] [--shots DIR]     (about a minute)
"""
import os
import re
import sys

from playwright.sync_api import sync_playwright

from emulator import DOCS, ROOT, Site

arg = lambda n, d=None: sys.argv[sys.argv.index(n) + 1] if n in sys.argv else d
root, shots = arg("--root", ROOT), arg("--shots")
bad = []
PICS = """n => Array.from({ length: n }, (_, i) => { const c = document.createElement('canvas'); c.width = 1000; c.height = 560;
  const x = c.getContext('2d'), d = x.createImageData(1000, 560); for (let i = 0; i < d.data.length; i++) d.data[i] = i % 4 == 3 ? 255 : 90 + Math.random() * 120;
  x.putImageData(d, 0, 0); x.fillStyle = '#fff'; x.font = '200px sans-serif'; x.fillText(i + 1, 380, 340); return c.toDataURL('image/jpeg', .7) })"""
TEXT = "<p>שורה של מלל שממלאת את רוחב המסך בטלפון, כדי להשוות אליה את התמונה.</p>"
fig = lambda s, w=680: f'<figure class="nb-img" contenteditable="false" style="width: {w}px;"><img src="{s}" alt=""></figure>'
GEO = """sel => { const e = document.querySelector(sel), v = document.querySelector('.view'), r = e.getBoundingClientRect();
  return { win: innerWidth, over: v.scrollWidth - v.clientWidth, ed: [r.left, r.right], pics: [...e.querySelectorAll('figure.nb-img, .img-wrap')].map(f => {
    const q = f.querySelector('img').getBoundingClientRect(); return { l: q.left, r: q.right, w: f.offsetWidth, ratio: q.width / q.height, btn: getComputedStyle(f, '::before').content } }) } }"""
# the centre of the button on picture i
BUTTON = """i => { const f = document.querySelectorAll('.nb-editor figure.nb-img, .nb-editor .img-wrap, .note-body figure.nb-img')[i];
  f.scrollIntoView({ block: 'center' }); const r = f.getBoundingClientRect(); return [r.right - 48, r.bottom - 30] }"""
WATCH = """() => { window.__writes = []; for (const k of ['set', 'update', 'keepDraft']) { const f = Store[k]; Store[k] = function (...a) { __writes.push(k + ':' + a[0]); return f.apply(this, a) } } }"""


def check(name, ok, detail=""):
    print(("ok    " if ok else "FAIL  ") + name + (f"   [{detail}]" if not ok else ""), flush=True)
    if not ok:
        bad.append(name)


def shot(pg, name):
    if shots:
        os.makedirs(shots, exist_ok=True)
        pg.screenshot(path=os.path.join(shots, name + ".png"))


def main():
    with Site(root) as site, sync_playwright() as p:
        b = p.chromium.launch()
        pc = site.device(b, viewport={"width": 1366, "height": 850})
        pg = pc.open()
        uid = pg.evaluate("firebase.auth().currentUser.uid")
        src = pg.evaluate(PICS, 12)
        small = pg.evaluate("""() => { const c = document.createElement('canvas'); c.width = 1200; c.height = 600; const x = c.getContext('2d');
          x.fillStyle = '#cde'; x.fillRect(0, 0, 1200, 600); return c.toDataURL('image/jpeg', .8) }""")
        bodies = {
            "twelve": TEXT + TEXT.join(fig(s) for s in src) + TEXT,
            "mixed": TEXT + fig(small) + f'<p><img src="{small}" style="width:640px;height:320px"></p>'
                     + f'<table><tr><td>א</td><td>{fig(small)}</td></tr></table><div style="width:800px">{fig(small)}</div>' + fig(small, 200) + TEXT,
        }
        pg.evaluate("""b => Store.set('topics', Object.entries(b).map(([id, body], i) => ({ id, name: id, parentId: null, order: i, body, createdAt: 1, updatedAt: Date.now() })))""", bodies)
        pg.evaluate("s => Store.set('notes', [{ id: 'n1', title: 'n1', body: s, createdAt: 1, updatedAt: Date.now() }])", TEXT + fig(small) + TEXT)
        open_ = lambda g, k: (g.evaluate("k => TopicOpen.open(k)", k), g.wait_for_timeout(1500))
        open_(pg, "twelve")
        pg.evaluate("document.querySelector('.nb-editor').dispatchEvent(new Event('input', { bubbles: true }))")   # heavy pictures move to the cloud on a save
        pg.wait_for_function("document.querySelectorAll('.nb-editor img[data-fsimg]').length >= 8", timeout=40000)
        pg.wait_for_timeout(4000)
        in_cloud = pg.evaluate("Store.get('topics').find(t => t.id === 'twelve').body.split('data-fsimg').length - 1")
        check("most of the 12 pictures are stored in the cloud", in_cloud >= 6, in_cloud)
        g = pg.evaluate(GEO, ".nb-editor")
        check("computer: size as before (680), no button", all(x["w"] == 680 and x["btn"] == "none" for x in g["pics"]), g["pics"][:2])
        shot(pg, "computer")
        pc_body = lambda: pg.evaluate("Store.get('topics').map(t => t.id + t.updatedAt + t.body).join()")
        pg.evaluate("location.hash = '#/dashboard'")
        pg.wait_for_timeout(2500)
        pc_before = pc_body()

        ph = site.device(b, **p.devices["Pixel 7"])
        m = ph.open()
        m.wait_for_timeout(2500)
        stamps = lambda: {d["name"]: d["updateTime"] for k in ("topics", "notes", "attachments")
                          for d in site._req(f"{DOCS}/users/{uid}/{k}?pageSize=300").get("documents", [])}
        local = lambda: m.evaluate("JSON.stringify([Store.get('topics').map(t => ({ ...t, pageCount: 0 })), Store.get('notes')])")
        before, mine = stamps(), local()
        m.evaluate(WATCH)

        for k, n in (("twelve", 12), ("mixed", 5)):
            open_(m, k)
            m.wait_for_timeout(2500)
            g = m.evaluate(GEO, ".nb-editor")
            check(f"phone, {k}: no sideways scroll", g["over"] <= 0 and len(g["pics"]) == n, g)
            check(f"phone, {k}: every picture is inside the page", all(x["l"] >= 0 and x["r"] <= g["win"] for x in g["pics"]), g)
            check(f"phone, {k}: pictures keep their shape", all(1.7 < x["ratio"] < 2.1 for x in g["pics"]), g)
            check(f"phone, {k}: every picture has the button", all("הגדלה" in x["btn"] for x in g["pics"]), g)
            shot(m, "phone-" + k)
            for i in range(n):
                m.touchscreen.tap(*m.evaluate(BUTTON, i))
                m.wait_for_timeout(120)
                got = m.evaluate("() => { const i = document.querySelector('.img-viewer img'); return i && i.src }")
                want = src[i] if k == "twelve" else small
                if got != want:
                    check(f"phone, {k}: picture {i + 1} opens as the original file", False, str(got)[:60])
                if i == 0 and got:
                    zoom(m, ph)
                    shot(m, "phone-viewer-" + k)
                m.go_back() if i % 2 else m.locator(".img-viewer-top button").tap()
                m.wait_for_timeout(100)
                if m.locator(".img-viewer").count() or not m.evaluate("location.hash").endswith("notebook"):
                    check(f"phone, {k}: picture {i + 1} closes back to the note", False)
            check(f"phone, {k}: all pictures were opened and closed", True)
        m.evaluate("location.hash = '#/notes'")
        m.wait_for_timeout(1500)
        g = m.evaluate(GEO, ".note-body")
        check("phone, notes screen: fits", g["over"] <= 0 and all(x["r"] <= g["win"] and x["l"] >= 0 for x in g["pics"]), g)
        m.touchscreen.tap(*m.evaluate(BUTTON, 0))
        m.wait_for_timeout(200)
        check("phone, notes screen: opens", m.locator(".img-viewer").count() == 1)
        m.keyboard.press("Escape")
        m.wait_for_timeout(6000)

        check("looking did not write on the phone", m.evaluate("__writes") == [], m.evaluate("__writes"))
        check("the notes on the phone did not change", local() == mine)
        after = stamps()
        check("nothing was written to the cloud", after == before, [k for k in after if after[k] != before.get(k)])
        check("nothing changed on the computer", pc_body() == pc_before)

        # an edit on the phone saves the words, and the pictures keep their size
        open_(m, "mixed")
        px = lambda s: re.findall(r"width: *(\d+)px", s)
        was = m.evaluate("Store.get('topics').find(t => t.id === 'mixed').body")
        m.evaluate("() => { const e = document.querySelector('.nb-editor'); e.focus(); getSelection().collapse(e.lastChild, 1) }")
        m.keyboard.type(" מילה")
        m.wait_for_timeout(3000)
        now = site.cloud(uid, "topics")["mixed"]["body"]
        check("phone edit: words reach the cloud, picture sizes stay, no button or viewer in the note",
              "מילה" in now and px(now) == px(was) and "הגדלה" not in now and "img-viewer" not in now, [px(was), px(now)])
        check("no JS errors", not pc.errors and not ph.errors, pc.errors + ph.errors)
        b.close()
    print(f"{len(bad)} problems")
    return 1 if bad else 0


def zoom(m, ph):
    cdp = ph.ctx.new_cdp_session(m)
    touch = lambda t, pts: cdp.send("Input.dispatchTouchEvent", {"type": t, "touchPoints": [{"x": x, "y": y, "id": i} for i, (x, y) in enumerate(pts)]})
    scale = lambda: m.evaluate("new DOMMatrix(getComputedStyle(document.querySelector('.img-viewer img')).transform).toJSON()")
    touch("touchStart", [(180, 400), (230, 400)])
    for k in range(1, 9):
        touch("touchMove", [(180 - k * 10, 400), (230 + k * 10, 400)])
    touch("touchEnd", [])
    a = scale()
    check("pinch enlarges", a["a"] > 3, a["a"])
    touch("touchStart", [(200, 400)])
    touch("touchMove", [(230, 400)])
    touch("touchMove", [(260, 400)])
    touch("touchEnd", [])
    check("dragging moves the picture", scale()["e"] - a["e"] > 40)
    m.wait_for_timeout(600)
    m.locator(".img-viewer-zoom button").nth(1).tap()
    check("'כל התמונה' shows it whole", scale()["a"] == 1)
    for _ in range(2):
        m.touchscreen.tap(200, 400)
    check("double tap enlarges", scale()["a"] == 2.5, scale()["a"])


sys.exit(main())
