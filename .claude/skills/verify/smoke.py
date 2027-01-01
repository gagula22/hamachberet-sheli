"""Opens every screen of the notebook in a real browser, offline and without a login, and fails on JS errors.

Nothing reaches the cloud: every request outside localhost is blocked, and the browser profile is temporary.
Run from anywhere: python3 .claude/skills/verify/smoke.py [--shots DIR]
"""
import functools
import http.server
import os
import re
import subprocess
import sys
import threading

from playwright.sync_api import sync_playwright

ROOT = subprocess.check_output(["git", "rev-parse", "--show-toplevel"], text=True,
                               cwd=os.path.dirname(os.path.abspath(__file__))).strip()
SHOTS = sys.argv[sys.argv.index("--shots") + 1] if "--shots" in sys.argv else None


class Quiet(http.server.SimpleHTTPRequestHandler):
    def log_message(self, *a):
        pass


def main():
    srv = http.server.ThreadingHTTPServer(("127.0.0.1", 0), functools.partial(Quiet, directory=ROOT))
    threading.Thread(target=srv.serve_forever, daemon=True).start()
    base = f"http://127.0.0.1:{srv.server_port}"
    bad, where = [], ["load"]
    with sync_playwright() as p:
        b = p.chromium.launch()
        ctx = b.new_context(service_workers="block", viewport={"width": 1366, "height": 850})
        ctx.route("**/*", lambda r: r.continue_() if r.request.url.startswith((base, "data:", "blob:")) else r.abort())
        pg = ctx.new_page()
        pg.on("pageerror", lambda e: bad.append((where[0], "JS error: " + str(e)[:200])))

        def console(m):
            url = str(m.location.get("url", ""))
            # blocked internet requests are expected here; a missing local file is not
            if m.type == "error" and not ("Failed to load resource" in m.text and not url.startswith(base)):
                if not re.search(r"ERR_FAILED|Failed to fetch|NetworkError|network", m.text):
                    bad.append((where[0], "console: " + m.text[:200]))
        pg.on("console", console)
        pg.on("response", lambda r: bad.append((where[0], f"{r.status} {r.url[len(base):]}"))
              if r.url.startswith(base) and r.status >= 400 else None)
        pg.goto(base + "/index.html#/dashboard")
        pg.wait_for_function("window.App && App.sections && Object.keys(App._routes).length > 5", timeout=30000)
        pg.wait_for_timeout(2500)
        ids = pg.evaluate("App.sections.map(s => s.id)")
        # the sign-in card covers the page when nobody is signed in; hide it in this test browser only
        hide = "#fb-login-overlay{display:none!important}"
        pg.add_style_tag(content=hide)
        for width, height in ((1366, 850), (390, 780)):
            pg.set_viewport_size({"width": width, "height": height})
            for i in ids:
                where[0] = f"{i} ({width})"
                pg.evaluate("i => { location.hash = '#/' + i }", i)
                pg.wait_for_timeout(500)
                if not pg.evaluate("i => !!App._routes[i]", i):
                    bad.append((where[0], "screen is not registered"))
                if len(pg.inner_text("main").strip()) < 10:
                    bad.append((where[0], "screen is empty"))
                if SHOTS:
                    os.makedirs(SHOTS, exist_ok=True)
                    pg.screenshot(path=os.path.join(SHOTS, f"{width}-{i}.png"))
        # what is written must still be there after a reload
        where[0] = "save and reload"
        pg.evaluate("Store.set('notes', [{id:'verify1', title:'בדיקת שמירה', body:'טקסט', createdAt:Date.now(), updatedAt:Date.now()}])")
        pg.wait_for_timeout(1500)
        pg.reload()
        pg.wait_for_function("window.Store && window.App", timeout=30000)
        pg.wait_for_timeout(2500)
        if not pg.evaluate("(Store.get('notes')||[]).some(n => n.id === 'verify1')"):
            bad.append((where[0], "a saved note was lost after reload"))
        b.close()
    for w, m in dict.fromkeys(bad):
        print(f"{w}: {m}")
    print(f"{len(ids)} screens x 2 widths, {len(set(bad))} problems")
    return 1 if bad else 0


if __name__ == "__main__":
    sys.exit(main())
