"""Firebase Emulator + test user for browser tests. Never touches the real project: the page gets a
demo config (the "demo-" prefix has no cloud behind it) and every address except localhost is blocked.

    with Site() as site, sync_playwright() as p:
        b = p.chromium.launch()
        a = site.device(b)      # one signed-in device (its own browser storage)
        c = site.device(b)      # a second device, same test user
        a.page.goto(site.url("notebook"))

Needs Java 21+ and Node. firebase-tools is pinned to 15 (16 needs Java 25).
The first run downloads firebase-tools and the emulator.
"""
import functools
import http.server
import json
import os
import re
import signal
import subprocess
import tempfile
import threading
import time
import urllib.request

HERE = os.path.dirname(os.path.abspath(__file__))
ROOT = os.path.abspath(os.path.join(HERE, "..", "..", ".."))
PROJECT = "demo-hamachberet"
# EMU_OFFSET (a small number: 1, 2, 3…) gives another run its own ports, so two runs can work at the same time
_OFF = int(os.environ.get("EMU_OFFSET", "0"))
AUTH_PORT, STORE_PORT = 9099 + _OFF, 8085 + _OFF
AUTH, STORE = f"http://127.0.0.1:{AUTH_PORT}", f"http://127.0.0.1:{STORE_PORT}"
DOCS = f"{STORE}/v1/projects/{PROJECT}/databases/(default)/documents"
USER = {"sub": "test-user-1", "email": "test@example.com", "email_verified": True, "name": "משתמש בדיקה"}

CONFIG = "window.FIREBASE_CONFIG = " + json.dumps(
    {"apiKey": "demo", "authDomain": "localhost", "projectId": PROJECT, "appId": "demo"}) + ";"
# appended to the last SDK file, so it runs before the site touches Firebase
CONNECT = f"""
;firebase.initializeApp(window.FIREBASE_CONFIG);
firebase.auth().useEmulator('{AUTH}', {{ disableWarnings: true }});
firebase.firestore().useEmulator('127.0.0.1', {STORE_PORT});
// a test may set window.__slowListen (ms) to imitate a slow first answer from the cloud
if (window.__slowListen) [firebase.firestore.Query, firebase.firestore.DocumentReference].forEach(C => {{
  const on = C.prototype.onSnapshot;
  C.prototype.onSnapshot = function (...a) {{
    const i = a.findIndex(x => typeof x === 'function'), next = a[i];
    a[i] = s => setTimeout(() => next(s), window.__slowListen);
    return on.apply(this, a);
  }};
}});
// a test may set window.__answers = {{}} to give a listener an answer of its own: __answers['topics'](snapshot)
if (window.__answers) {{
  const C = firebase.firestore.Query, on = C.prototype.onSnapshot;
  C.prototype.onSnapshot = function (...a) {{
    __answers[String(this.path).split('/').pop()] = a.find(x => typeof x === 'function');
    return on.apply(this, a);
  }};
}}
"""
SIGN_IN = """async u => { if (!firebase.auth().currentUser)
  await firebase.auth().signInWithCredential(firebase.auth.GoogleAuthProvider.credential(JSON.stringify(u))) }"""


class Quiet(http.server.SimpleHTTPRequestHandler):
    def log_message(self, *a):
        pass


class Device:
    def __init__(self, site, browser, signed_in=True, **opts):
        self.site, self.errors = site, []
        self.ctx = browser.new_context(service_workers="block", **opts)
        self.ctx.route("**/*", self._route)
        self.signed_in = signed_in
        self.page = self.new_page()

    def _route(self, r):
        u = r.request.url
        if not u.startswith((self.site.base, AUTH, STORE, "data:", "blob:")):
            return r.abort()
        if self.signed_in and "/js/firebase-config.js" in u:
            return r.fulfill(body=CONFIG, content_type="text/javascript")
        if self.signed_in and "/js/vendor/firebase/firebase-storage-compat.js" in u:
            src = open(os.path.join(self.site.root, "js/vendor/firebase/firebase-storage-compat.js"), encoding="utf-8").read()
            return r.fulfill(body=src + CONNECT, content_type="text/javascript")
        return r.continue_()

    def new_page(self):
        pg = self.ctx.new_page()
        pg.on("pageerror", lambda e: self.errors.append(str(e)[:300]))
        return pg

    def open(self, route="dashboard", page=None):
        """Load the site and wait until local data (and the first cloud data, when signed in) is in."""
        pg = page or self.page
        pg.goto(self.site.url(route))
        pg.wait_for_function("window.App && window.Store && window.FirebaseSync")
        pg.evaluate("Store.ready()")
        if self.signed_in:
            pg.evaluate(SIGN_IN, USER)
            pg.wait_for_function("FirebaseSync.enabled", timeout=30000)
            pg.wait_for_timeout(1500)
        else:
            pg.add_style_tag(content="#fb-login-overlay{display:none!important}")
        return pg


class Site:
    def __init__(self, root=ROOT, emulator=True):
        self.root, self.emulator, self.proc = root, emulator, None

    def __enter__(self):
        self.srv = http.server.ThreadingHTTPServer(("127.0.0.1", 0), functools.partial(Quiet, directory=self.root))
        threading.Thread(target=self.srv.serve_forever, daemon=True).start()
        self.base = f"http://127.0.0.1:{self.srv.server_port}"
        if self.emulator:
            self._start()
        return self

    def _start(self):
        self.log = tempfile.NamedTemporaryFile("w+", suffix="-emulator.log", delete=False)
        cmd = os.environ.get("FIREBASE_BIN", "npx -y firebase-tools@15").split()
        # a copy outside the repo, so the emulator's own log files do not land in it
        work = tempfile.mkdtemp()
        for f in ("firebase.json", "firestore.rules"):
            with open(os.path.join(HERE, "emulator", f), encoding="utf-8") as src, open(os.path.join(work, f), "w") as dst:
                # every port moves together: a shared one makes the second emulator exit in the middle of a run
                dst.write(re.sub(r'(ort": )(\d+)', lambda m: m[1] + str(int(m[2]) + _OFF), src.read()))
        self.proc = subprocess.Popen(cmd + ["emulators:start", "--project", PROJECT], cwd=work,
                                     stdout=self.log, stderr=subprocess.STDOUT, start_new_session=True)
        end = time.time() + 240
        while time.time() < end:
            if "All emulators ready" in open(self.log.name, encoding="utf-8").read():
                return
            if self.proc.poll() is not None:
                break
            time.sleep(0.5)
        self.__exit__()
        raise RuntimeError("the emulator did not start:\n" + open(self.log.name, encoding="utf-8").read()[-2000:])

    def __exit__(self, *a):
        self.srv.shutdown()
        if self.proc:
            for sig in (signal.SIGINT, signal.SIGKILL):   # the second one also ends a Java process left behind
                try:
                    os.killpg(self.proc.pid, sig)
                    self.proc.wait(20)
                except (ProcessLookupError, subprocess.TimeoutExpired):
                    pass

    def url(self, route="dashboard"):
        return f"{self.base}/index.html#/{route}"

    def device(self, browser, **opts):
        return Device(self, browser, **opts)

    # --- direct access to the emulator's data, past the security rules ---
    def _req(self, url, method="GET"):
        req = urllib.request.Request(url, method=method, headers={"Authorization": "Bearer owner"})
        # never through a proxy: this is localhost
        return json.load(urllib.request.build_opener(urllib.request.ProxyHandler({})).open(req, timeout=15))

    def reset(self):
        self._req(f"{STORE}/emulator/v1/projects/{PROJECT}/databases/(default)/documents", "DELETE")

    def cloud(self, uid, path):
        """{doc id: fields} of users/<uid>/<path>, as stored on the server (string and number fields)."""
        docs = self._req(f"{DOCS}/users/{uid}/{path}?pageSize=300").get("documents", [])
        return {d["name"].rsplit("/", 1)[1]: {k: next(iter(v.values())) for k, v in d.get("fields", {}).items()} for d in docs}
