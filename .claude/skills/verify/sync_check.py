"""The "אבחון ענן" window and the "אומת" messages, against the Firebase Emulator with a test user only.

Plants known differences straight into the emulator and checks that the window names each one, that it never
writes, and that a failed or cut-off read says "לא הצלחתי לבדוק". Run: python3 .claude/skills/verify/sync_check.py [--shots DIR]
"""
import json
import os
import sys
import time

from playwright.sync_api import sync_playwright

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
from emulator import STORE, Site  # noqa: E402

SHOTS = sys.argv[sys.argv.index("--shots") + 1] if "--shots" in sys.argv else None
bad = []


def check(name, ok, detail=""):
    print(("ok    " if ok else "FAIL  ") + name + ("" if ok else f"  [{detail}]"), flush=True)
    if not ok:
        bad.append(name)


# same data on both sides, with a heavy picture that the cloud only holds as a placeholder
SEED = """() => { const t = Date.now() - 864e5, mk = (id, name, body, o) => ({ id, name, body, parentId: null, createdAt: t, updatedAt: t, ...o });
  Store.set('topics', [mk('big', 'פתק עם תמונה כבדה', '<p>טקסט</p><img src="data:image/png;base64,' + 'A'.repeat(950 * 1024) + '">')]);
  // in a push of its own, so that this check does not depend on the order of writes
  setTimeout(() => Store.update('topics', l => l.concat(mk('a', 'פתק אחד', '<p>אחד</p>'), mk('b', 'פתק שני', '<p>שני</p>'), mk('c', 'פתק שלישי', '<p>שלישי</p>'), mk('d', 'פתק רביעי', '<p>רביעי</p>'))), 2500);
  Store.set('notes', [{ id: 'n', title: 'הערה', body: 'x', createdAt: t, updatedAt: t }]);
  Store.set('mood', { '2027-01-01': 3 }) }"""
RAW = "([path, v]) => firebase.firestore().doc('users/' + firebase.auth().currentUser.uid + '/' + path).set(v)"


def run(pg):
    return pg.evaluate("SyncCheck.run()")


def window(pg):
    pg.evaluate("document.getElementById('syncDiagBtn').click()")
    pg.wait_for_function("document.querySelector('#sdAgain') && !document.querySelector('#sdAgain').disabled", timeout=90000)
    return pg.inner_text(".sd-box")


def shot(pg, name):
    if SHOTS:
        os.makedirs(SHOTS, exist_ok=True)
        pg.screenshot(path=os.path.join(SHOTS, name + ".png"))


def main():
    with Site() as site, sync_playwright() as p:
        b = p.chromium.launch()
        a = site.device(b, viewport={"width": 1280, "height": 860})
        pg = a.open()
        pg.wait_for_selector("#syncDiagBtn", state="attached", timeout=15000)
        pg.evaluate(SEED)
        pg.wait_for_timeout(6000)
        dump = lambda: json.dumps(site._req(f"{STORE}/v1/projects/demo-hamachberet/databases/(default)/documents/users/{uid}/topics?pageSize=300"), sort_keys=True)
        uid = pg.evaluate("firebase.auth().currentUser.uid")

        before, r = dump(), run(pg)
        check("identical content is ok", r["status"] == "ok", r)
        check("a heavy picture is listed apart, not as a fault", [(h["id"], h["images"]) for h in r.get("heavy", [])] == [("big", 1)], r)
        txt = window(pg)
        check("window: everything synced", "הכול מסונכרן" in txt and "הסנכרון אומת" in txt and "פתק עם תמונה כבדה" in txt, txt[:200])
        shot(pg, "ok")
        check("the check writes nothing", dump() == before)
        pg.keyboard.press("Escape")
        check("Escape closes the window", pg.locator(".sd-box").count() == 0)

        # not synced yet: writes to Firestore are held
        held = []
        a.ctx.route("**/Write/channel**", lambda rt: held.append(rt))
        pg.evaluate("Store.update('topics', l => l.map(t => t.id === 'a' ? { ...t, body: '<p>חדש</p>', updatedAt: Date.now() } : t))")
        pg.wait_for_timeout(1500)
        r = run(pg)
        check("an unsent change is waiting, never ok", r["status"] == "waiting", {k: r.get(k) for k in ("status", "problems", "waiting", "queued")})
        txt = window(pg)
        check("window: waiting", "לא הגיע" in txt and "לחשבון" not in txt, txt[:200])
        shot(pg, "waiting")
        pg.keyboard.press("Escape")
        pg.evaluate("Store._local('notes', []); firebase.firestore().doc('users/' + firebase.auth().currentUser.uid + '/notes/n').delete(); 0")
        r = run(pg)
        check("an unsent deletion is waiting too", r["status"] == "waiting" and r["queued"], {k: r.get(k) for k in ("status", "problems", "waiting", "queued")})
        pg.evaluate("Store.update('notes', () => [{ id: 'n', title: 'הערה', body: 'x', createdAt: 1, updatedAt: 1 }])")
        for rt in held:
            rt.continue_()
        a.ctx.unroute("**/Write/channel**")
        pg.wait_for_timeout(4000)
        r = run(pg)
        check("ok again once it arrived", r["status"] == "ok", r)

        # differences. The live listeners would heal them, so the page's Store is changed without a push
        pg.evaluate("""() => { const T = Store.get('topics'), now = Date.now();
          Store._local('topics', T.filter(t => t.id !== 'd').map(t => t.id === 'b' ? { ...t, body: '<p>שונה</p>', updatedAt: now } : t.id === 'c' ? { ...t, parentId: 'b' } : t)
            .concat({ id: 'z', name: '<b>רק כאן</b>', body: '', updatedAt: now })
            .concat({ id: 'f', name: 'קובץ חסר', body: '<span data-fs="nope"></span>', updatedAt: now }));
          Store._local('notes', []); Store._local('mood', { '2027-01-01': 5 }) }""")
        r = run(pg)
        got = sorted((x["key"], x.get("id", ""), x["kind"], x.get("newer") or "") for x in r.get("problems", []))
        want = sorted([("topics", "b", "diff", "local"), ("topics", "c", "diff", ""), ("topics", "d", "local-missing", ""), ("topics", "z", "cloud-missing", ""),
                       ("topics", "f", "cloud-missing", ""), ("topics", "f", "file-missing", ""), ("notes", "n", "local-missing", ""), ("mood", "", "main", "")])
        check("every planted difference is named, and nothing else", r["status"] == "diff" and got == want, got)
        txt = window(pg)
        check("window: names and what to do", all(s in txt for s in ("פתק שני", "פתק רביעי", "רק כאן", "המכשיר הזה חדש יותר", "אי אפשר לדעת", "מה לעשות", "מצב רוח")), txt[:400])
        check("window: no 'verified' next to differences", "הסנכרון אומת" not in txt and "הכול מסונכרן" not in txt)
        check("a note name is shown as text, not as HTML", pg.locator(".sd-box li b b").count() == 0)
        shot(pg, "diff")
        pg.keyboard.press("Escape")
        pg.evaluate("window._t = []; const o = App.toast; App.toast = m => { _t.push(m); o.call(App, m) }; FirebaseSync.syncAll = () => Promise.resolve()")
        pg.evaluate("document.getElementById('syncNowBtn').click()")
        pg.wait_for_function("_t.length", timeout=60000)
        check("the ☁️ button does not say 'verified' when content differs", "אומת" not in pg.evaluate("_t.join()"), pg.evaluate("_t.join()"))

        # a note whose text was cut in the cloud
        r = pg.evaluate("""() => { const l = { id: 1, body: 'x'.repeat(950 * 1024) };
          return SyncCheck._compareTopic(l, { id: 1, body: l.body.slice(0, 60000), _imgStripped: true }) }""")
        check("text that was cut in the cloud is a fault", r == "cut", r)

        # reads that fail. A fresh device that is identical to the cloud, so a partial result would look fine
        c = site.device(b, viewport={"width": 390, "height": 780}, color_scheme="dark")
        pg = c.open()
        pg.wait_for_selector("#syncDiagBtn", state="attached", timeout=15000)
        pg.wait_for_timeout(2500)
        r = run(pg)
        check("second device is ok to begin with", r["status"] == "ok", r)
        pg.evaluate("""() => { const P = firebase.firestore.Query.prototype, o = P.get; window._undo = () => { P.get = o };
          P.get = function (x) { return String(this._delegate._path || this._delegate._query.path).includes('flashcards') ? Promise.reject(Object.assign(new Error('x'), { code: 'unavailable' })) : o.call(this, x) } }""")
        r = run(pg)
        check("one read of many fails: 'failed', not ok", r["status"] == "failed", r)
        txt = window(pg)
        check("window: 'could not check'", "לא הצלחתי לבדוק" in txt and "הכול מסונכרן" not in txt, txt[:200])
        pg.evaluate("document.documentElement.setAttribute('data-theme', 'dark')")
        shot(pg, "failed-phone-dark")
        check("phone: no sideways scroll", pg.evaluate("(() => { const s = document.querySelector('.sd-body'); return s.scrollWidth <= s.clientWidth })()"))
        pg.keyboard.press("Escape")
        pg.evaluate("_undo()")
        c.ctx.set_offline(True)
        t = time.time()
        r = run(pg)
        check("no internet: 'failed'", r["status"] == "failed", r)
        print(f"      (no internet answered after {time.time() - t:.0f}s)")
        check("no JS errors", not a.errors and not c.errors, a.errors + c.errors)
        b.close()
    print(f"{len(bad)} problems")
    return 1 if bad else 0


if __name__ == "__main__":
    sys.exit(main())
