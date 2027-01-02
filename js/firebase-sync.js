(function () {
  'use strict';

  let db = null;
  let auth = null;
  let userId = null;

  // ── Data model split ──────────────────────────────────────────────────────
  // SUBCOL_KEYS  → each item is its own Firestore document in a subcollection
  //               (only changed/added/deleted items are written — true diffs)
  // MAIN_DOC_KEYS→ small non-array data stays in one merged document
  // 'topics'     → already individual docs under users/${uid}/topics/
  // Derived from store-schema.js (single source of truth), guarded by a hard
  // assertion: if the classification ever drifts from the known-correct sets,
  // data would sync to the WRONG Firestore location — so throw loudly here
  // instead of risking silent data loss.
  const _SS = window.StoreSchema || {};
  const SUBCOL_KEYS    = Object.keys(_SS).filter(k => _SS[k].sync === 'subcol');
  const MAIN_DOC_KEYS  = Object.keys(_SS).filter(k => _SS[k].sync === 'maindoc');
  (function assertKeyClassification() {
    const sub  = ['notes', 'tasks', 'todos', 'goals', 'transactions', 'customTemplates', 'readingList', 'flashcards', 'trips', 'prompts'];
    const main = ['mood', 'water', 'sleep', 'slots', 'settings', 'habits', 'eisenhower', 'weeklyReviews'];
    const same = (a, b) => a.length === b.length && a.every(x => b.indexOf(x) > -1);
    if (!same(SUBCOL_KEYS, sub) || !same(MAIN_DOC_KEYS, main)) {
      throw new Error('[firebase-sync] StoreSchema key classification mismatch — aborting to protect data.');
    }
  })();

  // lastPushed: the exact value last successfully written to data/main per key (main-doc keys only).
  const lastPushed = {};

  // ── רשימות (topics + כל תת-אוסף) ──────────────────────────────────────────
  // ההחלטה מה נכנס, מה נשלח ומה נשמר כעותק נמצאת ב-sync-merge.js (חישוב טהור). כאן רק קוראים ושולחים.
  const M = window.SyncMerge;
  const LIST_KEYS = ['topics', ...SUBCOL_KEYS];
  const base = {};         // key → Map(id → הגרסה האחרונה שראינו בענן). חסר = עוד לא הייתה תשובה
  const live = {};         // key → המאזין מחובר לשרת עכשיו
  const flying = {};       // key → Map(id → מה שנשלח ועוד לא אושר; null = מחיקה)
  const known = {};        // key → Map(id → Set של גרסאות שכבר נשלחו או נראו כאן)
  const foreignBody = {};  // key → Map(id → גוף שהגיע ממכשיר אחר), עבור עורך פתוח
  LIST_KEYS.forEach(k => { flying[k] = new Map(); known[k] = new Map(); foreignBody[k] = new Map(); });

  function remember(key, x) {
    const id = String(x.id);
    let set = known[key].get(id);
    if (!set) known[key].set(id, set = new Set());
    set.add(M.printOf(x));
    if (set.size > 60) set.delete(set.values().next().value);
  }

  // סימוני מחיקה: נכתבים ל-localStorage מיד (סינכרוני), כדי שרענון באותה שנייה לא יחזיר את הפתק.
  // נמחקים רק כשהשרת אישר את המחיקה. בלי סימון כזה לא מוחקים מהענן כלום.
  const TOMBS = 'mahberet.deleted';
  let tombs = {};
  function loadTombs() { try { tombs = JSON.parse(localStorage.getItem(TOMBS) || '{}') || {}; } catch { tombs = {}; } }
  function changeTombs(fn) {
    loadTombs();                       // לשונית אחרת אולי הוסיפה
    fn(key => tombs[key] = tombs[key] || {});
    Object.keys(tombs).forEach(k => { if (!Object.keys(tombs[k]).length) delete tombs[k]; });
    try {
      if (Object.keys(tombs).length) localStorage.setItem(TOMBS, JSON.stringify(tombs));
      else localStorage.removeItem(TOMBS);
    } catch {}
  }
  function clearTombs(key, ids) { if (ids.length) changeTombs(of => ids.forEach(id => { delete of(key)[id]; })); }
  loadTombs();

  // ── Initialisation ────────────────────────────────────────────────────────

  function isConfigured() {
    // "אתר משופר" sandbox: a local copy served over HTTP would otherwise sync to
    // the SAME live Firestore project. When this flag is set we run 100% locally
    // (IndexedDB/localStorage only) so testing the copy never touches live data.
    if (window.IMPROVED_SITE_SANDBOX) return false;
    if (!window.FIREBASE_CONFIG || !window.FIREBASE_CONFIG.apiKey) return false;
    if (location.protocol === 'file:') return false;
    return true;
  }

  function initSDK() {
    if (!isConfigured() || !window.firebase) return false;
    try {
      if (!firebase.apps.length) firebase.initializeApp(window.FIREBASE_CONFIG);
      db   = firebase.firestore();
      auth = firebase.auth();
      // Brave / ad-blockers / some proxies break Firestore's default streaming
      // (WebChannel) transport, so writes silently stay in the local cache —
      // shown as "synced" but never reaching the server (the "lock" on that
      // device). Auto-detect that and fall back to HTTP long-polling, which
      // gets through such blockers. Must be set before any read/write.
      // תחבורה אדפטיבית: ברירת המחדל היא זיהוי-אוטומטי של long-polling
      // (עובד מצוין ברשתות רגילות). ⚠️ ניסיון לכפות long-polling גלובלית
      // (commit 031d32c) תקע את האתר ב"טוען נתונים מהענן" בדפדפנים מסוימים —
      // לכן הכפייה נדלקת רק פר-מכשיר, דרך דגל mahberet.forceLP שמופעל
      // אוטומטית כש-verifyCloud מאתר רשת חוסמת (מחשב העבודה). שני הדגלים
      // סותרים — לעולם לא להגדיר את שניהם יחד.
      // טריגר פר-מכשיר לכפיית long-polling דרך כתובת ה-URL (?lp=1 / ?lp=0).
      // נחוץ כשערוץ ה-Listen של Firestore נחסם (Brave/רשת סלולרית): get() עובד
      // אבל onSnapshot לא — ולכן הזיהוי-האוטומטי ו-verifyCloud (שמשתמשים ב-get)
      // לא תופסים את החסימה. הטריגר רק מעדכן דגל מקומי, לא נוגע בנתונים. רץ
      // לפני קריאת הדגל למטה, כדי שכבר אותה טעינה תשתמש ב-long-polling.
      try {
        var _u = (location.search || '') + (location.hash || '');
        if (_u.indexOf('lp=1') > -1) localStorage.setItem('mahberet.forceLP', '1');
        else if (_u.indexOf('lp=0') > -1) localStorage.removeItem('mahberet.forceLP');
      } catch (e) {}
      try {
        var forceLP = false;
        try { forceLP = localStorage.getItem('mahberet.forceLP') === '1'; } catch (e) {}
        db.settings(forceLP
          ? { experimentalForceLongPolling: true, merge: true }
          : { experimentalAutoDetectLongPolling: true, merge: true });
      } catch (e) {}
      db.enablePersistence({ synchronizeTabs: true }).catch(() => {});
      return true;
    } catch (e) {
      console.warn('Firebase init failed:', e);
      return false;
    }
  }

  // showOfflineBanner + setStatus live in firebase-ui.js (window.FirebaseUI).

  // ── Login UI ──────────────────────────────────────────────────────────────

  function showLoginUI(resolve) {
    const ov = document.createElement('div');
    ov.id = 'fb-login-overlay';
    ov.style.cssText =
      'position:fixed;inset:0;z-index:9999;display:grid;place-items:center;' +
      'background:linear-gradient(135deg,#FFF7F3 0%,#F6EDFF 100%);' +
      'font-family:Heebo,Arial,sans-serif;direction:rtl';
    ov.innerHTML = `
      <div style="background:#fff;padding:48px 40px;border-radius:24px;
                  box-shadow:0 24px 64px rgba(0,0,0,.14);text-align:center;
                  width:min(400px,92vw)">
        <div style="font-size:56px;margin-bottom:16px">📓</div>
        <h1 style="font-size:26px;font-weight:700;margin-bottom:8px;color:#3b3a3a">המחברת שלי</h1>
        <p style="color:#888;margin-bottom:36px;font-size:15px;line-height:1.7">
          התחבר עם חשבון Google כדי לגשת למחברת שלך<br>מכל מכשיר ובכל מקום
        </p>
        <button id="fb-google-btn" style="
          width:100%;padding:14px 20px;background:#4285f4;color:#fff;
          border:none;border-radius:12px;font-size:16px;font-weight:600;cursor:pointer;
          display:flex;align-items:center;justify-content:center;gap:10px;transition:opacity 180ms">
          <svg width="20" height="20" viewBox="0 0 48 48" style="flex-shrink:0">
            <path fill="#ffc107" d="M43.6 20.1H42V20H24v8h11.3C33.7 32.7 29.3 36 24 36c-6.6 0-12-5.4-12-12s5.4-12 12-12c3.1 0 5.9 1.2 8 3.1l5.7-5.7C34.1 6.8 29.3 4 24 4 12.9 4 4 12.9 4 24s8.9 20 20 20 20-8.9 20-20c0-1.3-.1-2.6-.4-3.9z"/>
            <path fill="#ff3d00" d="M6.3 14.7 13 19.6C14.8 15.1 19 12 24 12c3.1 0 5.9 1.2 8 3.1l5.7-5.7C34.1 6.8 29.3 4 24 4 16.3 4 9.7 8.5 6.3 14.7z"/>
            <path fill="#4caf50" d="M24 44c5.2 0 9.9-1.9 13.5-5.1L31.8 33c-2.1 1.5-4.7 2.5-7.8 2.5-5.2 0-9.6-3.3-11.3-8l-6.6 5.1C9.5 39.4 16.3 44 24 44z"/>
            <path fill="#1565c0" d="M43.6 20.1H42V20H24v8h11.3c-.8 2.3-2.3 4.3-4.3 5.8l6.2 5c-.4.4 6.7-4.9 6.7-14.8 0-1.3-.1-2.6-.4-3.9z"/>
          </svg>
          <span>כניסה עם Google</span>
        </button>
        <div id="fb-login-err" style="color:#e53e3e;margin-top:12px;font-size:14px"></div>
      </div>`;
    document.body.appendChild(ov);

    document.getElementById('fb-google-btn').addEventListener('click', async () => {
      const btn = document.getElementById('fb-google-btn');
      btn.disabled = true; btn.style.opacity = '.65';
      btn.querySelector('span').textContent = 'מתחבר…';
      try {
        await auth.signInWithPopup(new firebase.auth.GoogleAuthProvider());
      } catch (e) {
        if (e.code === 'auth/popup-blocked' || e.code === 'auth/popup-closed-by-user') {
          btn.querySelector('span').textContent = 'מפנה לכניסה…';
          try { await auth.signInWithRedirect(new firebase.auth.GoogleAuthProvider()); return; }
          catch (re) {
            const err = document.getElementById('fb-login-err');
            if (err) err.textContent = 'שגיאה: ' + (re.message || re.code || 'נסה שוב');
          }
        } else {
          const err = document.getElementById('fb-login-err');
          if (err) err.textContent = 'שגיאה: ' + (e.message || e.code || 'נסה שוב');
        }
        btn.disabled = false; btn.style.opacity = '1';
        btn.querySelector('span').textContent = 'כניסה עם Google';
      }
    });

    const unsub = auth.onAuthStateChanged(user => {
      if (user) { unsub(); ov.remove(); resolve(user); }
    });
  }

  function waitForUser() {
    return new Promise(resolve => {
      const unsub = auth.onAuthStateChanged(user => {
        if (user) { unsub(); resolve(user); }
        else showLoginUI(resolve);
      });
    });
  }


  // ── שליחת רשימות ──────────────────────────────────────────────────────────

  function within(ms, promise) {
    return Promise.race([promise, new Promise((_, rej) => setTimeout(() => rej(new Error('timeout')), ms))]);
  }
  const colOf = key => db.collection(`users/${userId}/${key}`);

  // מה יש במכשיר שעוד לא בענן ועוד לא בדרך
  function planList(key) {
    const B = base[key] || new Map(), F = flying[key], items = M.byId(Store.get(key)), sets = new Map(), dels = [];
    items.forEach((x, id) => {
      const f = F.get(id);
      if (f ? !M.sameItem(f, x) : f === null || !B.has(id) || !M.inCloud(x, B.get(id))) sets.set(id, x);
    });
    const gone = [];
    Object.keys(tombs[key] || {}).forEach(id => {
      if (items.has(id) || (base[key] && live[key] && !B.has(id) && !F.has(id))) { gone.push(id); return; }
      if (F.get(id) !== null && B.has(id) && M.tombHolds(tombs[key][id], B.get(id))) dels.push(id);
    });
    clearTombs(key, gone);
    return { sets, dels, size: sets.size + dels.length };
  }

  // תשובה מהענן: מיזוג, עדכון המכשיר, ושליחת מה שחסר בענן
  function receive(key, cloud, o) {
    const before = Store.get(key) || [], first = !base[key];
    loadTombs();
    const r = M.merge({
      key, local: before, cloud, base: base[key] || (o.cached ? M.byId(cloud) : undefined), first, gone: o.gone,
      tombs: tombs[key] || {}, own: (id, c) => !!known[key].get(id) && known[key].get(id).has(M.printOf(c)),
      unseen: (id, c) => Store.unseenByDraft(key, c)
    });
    Store.draftMerged(key);
    const old = base[key];
    base[key] = new Map(cloud.filter(c => c && c.id != null).map(c => [String(c.id), M.copyOf(c)]));
    r.doubt.forEach(id => base[key].set(id, old.get(id)));
    if (r.doubt.length) confirmGone(key, r.doubt);
    cloud.forEach(c => { if (c && c.id != null) remember(key, c); });
    clearTombs(key, r.clear);
    const now = M.byId(r.items);
    r.foreign.forEach(id => foreignBody[key].set(id, (now.get(id) || {}).body));
    if (r.items.length !== before.length || r.items.some((x, i) => !M.sameItem(x, before[i]))) {
      if (first) Store._local(key, r.items); else Store._fromCloud(key, r.items);
    }
    announceCopies(key, r.copies);
    // כתיבה שהשרת דוחה לא תיכנס ללולאה: אחרי כישלון, לא יותר מניסיון אחד ב-30 שנ'
    if (r.push) schedulePush(key, true, Math.max(700, 30000 - (Date.now() - (lastFail[key] || -30000))));
  }

  // ⚠️ פתק שחסר בתשובה מהענן לא תמיד נמחק: מיד אחרי כתיבה המאזין יכול להחזיר לרגע מצב שלפניה
  // (נתפס בבדיקה: פתק חדש עם תמונה כבדה נמחק מהמכשיר, וחזר מהענן בלי התמונה).
  // לכן שואלים את השרת על הפתק עצמו, ומסירים אותו מהמכשיר רק אם הוא באמת לא שם.
  async function confirmGone(key, ids, wait) {
    let got;
    try { got = await readDocs(key, ids); }
    catch (e) { setTimeout(() => confirmGone(key, ids, Math.min((wait || 2500) * 2, 60000)), wait || 2500); return; }
    const gone = new Set(ids.filter(id => !got.get(id) && base[key].has(id) && !flying[key].has(id)));
    if (gone.size) receive(key, [...base[key]].filter(([id]) => !gone.has(id)).map(([, c]) => c), { gone });
  }
  // ⚠️ טרנזקציה ולא get({source:'server'}): גם get עובר בערוץ ה-Listen, ולכן נכשל ברשת שחוסמת אותו,
  // וגם מחזיר מצב ישן. טרנזקציה קוראת את השרת בבקשות רגילות. כאן היא לא כותבת כלום.
  async function readDocs(key, ids) {
    if (!navigator.onLine) throw new Error('offline');
    const out = new Map();
    for (let n = 0; n < ids.length; n += 20) {
      const part = ids.slice(n, n + 20);
      const got = await within(10000, db.runTransaction(tx => Promise.all(part.map(id => tx.get(colOf(key).doc(id))))));
      got.forEach((d, i) => out.set(part[i], d.exists ? d.data() : null));
    }
    return out;
  }

  function announceCopies(key, copies) {
    if (!copies.length) return;
    const name = copies[0].name || copies[0].title;
    const text = copies.length === 1
      ? `אותו פתק נערך בשני מכשירים. שתי הגרסאות נשמרו. נוצר ״${name}״`
      : `${copies.length} פתקים נערכו בשני מכשירים. שתי הגרסאות של כל פתק נשמרו, ונוצרו עותקים בשם ״עותק מהתנגשות״`;
    const show = () => {
      if (!window.App) return;
      App.toast(text);
      clearTimeout(App._toastTimer);     // ההודעה הרגילה נעלמת אחרי 1.6 שנ', וזאת חשובה מדי
      App._toastTimer = setTimeout(() => { const t = document.querySelector('.toast'); if (t) t.classList.remove('show'); }, 12000);
    };
    if (!document.hidden) { setTimeout(show, 300); return; }
    const wait = () => { if (!document.hidden) { document.removeEventListener('visibilitychange', wait); show(); } };
    document.addEventListener('visibilitychange', wait);
  }

  // המאזין לא מחובר (אין רשת, או רשת שחוסמת אותו). אסור לכתוב בעיוורון: הכתיבה הייתה מחכה בתור
  // ודורסת אחר כך עריכה חדשה ממכשיר אחר. שואלים קודם את השרת, ואם הוא לא עונה, השינוי מחכה במכשיר.
  async function askServer(key, plan) {
    const all = new Map(base[key] || []);
    (await readDocs(key, [...plan.sets.keys(), ...plan.dels])).forEach((c, id) => { if (c) all.set(id, c); else all.delete(id); });
    receive(key, [...all.values()], {});
  }

  async function syncList(key) {
    let plan = planList(key);
    if (!plan.size) return 0;
    if (!live[key] || !base[key]) { await askServer(key, plan); plan = planList(key); }

    // שחזור מגיבוי ישן הוא עריכה של עכשיו. בלי זה מכשיר אחר היה רואה גרסה ישנה ומבטל את השחזור.
    // וגם: תמונה או קובץ שחסרים כאן וקיימים בענן לא נמחקים משם (עורך שהציג את הפתק לפני שהם הגיעו).
    const B = base[key], restored = new Map();
    plan.sets.forEach((was, id) => {
      const b = B.get(id), x = b ? M.refill(was, b) : was;
      if (x !== was) restored.set(id, x);
      if (b && b.updatedAt && M.stamp(x) < M.stamp(b)) restored.set(id, { ...x, updatedAt: Math.max(Date.now(), b.updatedAt + 1) });
    });
    if (restored.size) {
      Store._local(key, Store.get(key).map(x => restored.get(String(x.id)) || x));
      restored.forEach((x, id) => plan.sets.set(id, x));
    }

    // ⚠️ כל הכתיבות יוצאות יחד, בלי await ביניהן. כשחיכו לכל אחת בתור, סגירת הדף באמצע איבדה את השאר.
    const F = flying[key], col = colOf(key), jobs = [];
    let heavy = false;
    plan.sets.forEach((x, id) => {
      const sent = M.copyOf(x), form = M.cloudForm(sent);
      heavy = heavy || form !== sent;
      F.set(id, sent);
      remember(key, form);
      const done = () => { if (F.get(id) === sent) F.delete(id); };
      let p;
      try { p = col.doc(id).set(form); } catch (e) { p = Promise.reject(e); }
      jobs.push(p.then(() => { done(); if (!live[key]) base[key].set(id, form); },
        e => { done(); console.warn('sync failed:', key, id, e); throw e; }));
    });
    plan.dels.forEach(id => {
      F.set(id, null);
      const done = () => { if (F.get(id) === null) F.delete(id); };
      jobs.push(col.doc(id).delete().then(() => { done(); clearTombs(key, [id]); if (!live[key]) base[key].delete(id); },
        e => { done(); console.warn('delete failed:', key, id, e); throw e; }));
    });
    if (heavy && window.App) App.toast('⚠️ הנושא מכיל מדיה כבדה (תמונות/קבצים) — הטקסט יסונכרן, הקבצים נשמרים מקומית');
    const failed = (await Promise.allSettled(jobs)).find(r => r.status === 'rejected');
    if (failed) throw failed.reason;
    return plan.size;
  }

  // Write a single field to data/main, skipping if unchanged
  async function syncMainDocKey(key, value) {
    try {
      if (lastPushed[key] !== undefined && JSON.stringify(value) === JSON.stringify(lastPushed[key])) return 0;
    } catch {}
    const sent = JSON.parse(JSON.stringify(value)); // העתק: מסכים משנים את האובייקט עצמו, והשינוי הבא היה נראה כ"כבר נשלח"
    await db.doc(`users/${userId}/data/main`).set({ [key]: value }, { merge: true });
    lastPushed[key] = sent;
    return 1;
  }

  // ── Push scheduling ───────────────────────────────────────────────────────

  const pending = {};
  const timers  = {};
  let inflight  = 0;
  const writing = {};      // כמה דחיפות של המפתח עוד לא הסתיימו (בלי רשת הן נשארות פתוחות)
  const lastFail = {};

  function schedulePush(key, value, delay) {
    pending[key] = value;
    clearTimeout(timers[key]);
    timers[key] = setTimeout(() => doPush(key), delay || 700);
  }
  // יש במכשיר שינוי שעוד לא הגיע לענן ⇒ עדכון מהענן לא יכול לדרוס אותו
  function unsent(key) { return pending[key] !== undefined || writing[key] > 0; }

  async function doPush(key) {
    const value = pending[key];
    if (value === undefined || !db || !userId) return;
    delete pending[key];
    inflight++;
    window.FirebaseUI.setStatus('saving');
    try {
      const isList = LIST_KEYS.includes(key);
      const writePromise = isList ? syncList(key) : syncMainDocKey(key, value);

      writing[key] = (writing[key] || 0) + 1;
      const settled = () => { writing[key]--; };
      writePromise.then(settled, settled);

      // Timeout: 30s for topics (may contain images), 10s for everything else
      const timeoutMs = isList ? 30000 : 10000;
      await Promise.race([writePromise, new Promise((_, rej) => setTimeout(() => rej(new Error('timeout')), timeoutMs))]);
      if (legacy.has(key)) cleanLegacy(key);
      inflight--;
      if (inflight === 0 && Object.keys(pending).length === 0) window.FirebaseUI.setStatus('saved');
    } catch (e) {
      inflight--;
      console.warn(`Push "${key}" failed:`, e.message || e);
      lastFail[key] = Date.now();
      if (LIST_KEYS.includes(key) && pending[key] === undefined) pending[key] = true;   // ינוסה שוב (30 שנ', או כשהחיבור חוזר)
      if (inflight === 0) window.FirebaseUI.setStatus('error');
    }
  }

  function flushAll() {
    const keys = Object.keys(pending);
    const work = Promise.all(keys.map(key => { clearTimeout(timers[key]); return doPush(key); }));
    return Promise.race([work, new Promise(r => setTimeout(r, 8000))]);
  }

  // ── Merge helpers ─────────────────────────────────────────────────────────

  function mergeArrayById(local, cloud) {
    const map = new Map();
    (Array.isArray(cloud) ? cloud : []).forEach(item => { if (item && item.id != null) map.set(item.id, item); });
    (Array.isArray(local) ? local : []).forEach(item => {
      if (!item || item.id == null) return;
      const c = map.get(item.id);
      if (!c) { map.set(item.id, item); return; }
      const lU = item.updatedAt || item.createdAt || 0;
      const cU = c.updatedAt   || c.createdAt   || 0;
      if (lU >= cU) map.set(item.id, item);
    });
    return Array.from(map.values());
  }

  function mergeByKey(key, local, cloud) {
    if (local === undefined || local === null) return cloud;
    if (cloud === undefined || cloud === null) return local;
    switch (key) {
      case 'habits': {
        const map = new Map();
        (cloud || []).forEach(h => { if (h && h.id) map.set(h.id, h); });
        (local || []).forEach(h => {
          if (!h || !h.id) return;
          const c = map.get(h.id);
          if (!c) { map.set(h.id, h); return; }
          map.set(h.id, { ...c, ...h, log: { ...(c.log || {}), ...(h.log || {}) } });
        });
        return Array.from(map.values());
      }
      case 'slots': {
        const merged = { ...(cloud || {}) };
        Object.keys(local || {}).forEach(d => {
          merged[d] = merged[d] ? { ...merged[d], ...local[d] } : local[d];
        });
        return merged;
      }
      case 'mood': case 'water': case 'sleep':
        return { ...cloud, ...local };
      case 'settings':
        return { ...cloud, ...local };
      default:
        // Arrays -> merge by id. Objects (e.g. newer maindoc keys) -> shallow
        // merge with local winning. Otherwise prefer local. Guards against the
        // crash where a non-array value reached the array merger and killed the
        // whole sync listener.
        if (Array.isArray(local) || Array.isArray(cloud)) return mergeArrayById(local, cloud);
        if (local && cloud && typeof local === 'object' && typeof cloud === 'object')
          return { ...cloud, ...local };
        return (local !== undefined && local !== null) ? local : cloud;
    }
  }

  function differs(a, b) {
    try { return JSON.stringify(a) !== JSON.stringify(b); } catch { return true; }
  }

  // נתונים מגרסה ישנה שעוד יושבים במסמך הראשי: נמחקים משם רק אחרי שנשלחו לאוסף שלהם
  const legacy = new Set();
  function cleanLegacy(key) {
    legacy.delete(key);
    db.doc(`users/${userId}/data/main`).update({ [key]: firebase.firestore.FieldValue.delete() }).catch(() => {});
  }

  // ── Initial cloud load & real-time listeners ──────────────────────────────

  function listenToCloud() {
    return new Promise(resolve => {
      // Wait for: data/main + topics + each SUBCOL_KEY = 2 + SUBCOL_KEYS.length
      const TOTAL = 2 + SUBCOL_KEYS.length;
      let doneCount = 0;
      function checkDone() { if (++doneCount >= TOTAL) resolve(); }

      // ── 1. data/main  (MAIN_DOC_KEYS + migration detection) ──
      let mainFirst = true;
      db.doc(`users/${userId}/data/main`).onSnapshot(snap => {
        if (mainFirst) {
          mainFirst = false;
          if (snap.exists) {
            const cloud = snap.data();
            MAIN_DOC_KEYS.forEach(k => {
              try {
                if (cloud[k] === undefined) return;
                const merged = mergeByKey(k, Store.get(k), cloud[k]);
                Store._local(k, merged);
                if (differs(merged, cloud[k])) schedulePush(k, merged);
                else lastPushed[k] = JSON.parse(JSON.stringify(cloud[k]));
              } catch (e) { console.warn('main-doc merge failed for', k, e); }
            });
            // Legacy: if main doc still has SUBCOL arrays, merge them into
            // local store now — subcol listeners will handle cloud migration.
            SUBCOL_KEYS.forEach(k => {
              if (Array.isArray(cloud[k]) && cloud[k].length > 0) {
                const merged = mergeArrayById(Store.get(k), cloud[k]);
                Store._local(k, merged);
                legacy.add(k);
                schedulePush(k, true);
              }
            });
          } else {
            // Brand-new account: upload small data to main doc
            const init = {};
            MAIN_DOC_KEYS.forEach(k => { init[k] = Store.get(k); });
            db.doc(`users/${userId}/data/main`).set(init).catch(() => {});
          }
          checkDone();
        } else if (snap.exists) {
          // Real-time update from another device
          const data = snap.data();
          MAIN_DOC_KEYS.forEach(k => {
            if (data[k] === undefined) return;
            const next = unsent(k) ? mergeByKey(k, Store.get(k), data[k]) : data[k];
            // רק מה שבאמת השתנה: כל כתיבה חוזרת עם כל 8 המפתחות, וקודם המסך צויר מחדש 8 פעמים
            if (!M.sameItem(next, Store.get(k))) Store._fromCloud(k, next);
          });
        }
      }, () => { if (mainFirst) { mainFirst = false; checkDone(); } });

      // ── 2. topics + כל תת-אוסף ──
      // includeMetadataChanges: כך יודעים אם התשובה מהשרת או מהמטמון, כלומר אם מותר לכתוב ישירות.
      // התשובה הראשונה היא בדרך כלל המטמון = מה שהמכשיר ראה בענן בפעם הקודמת, וזה ה-base להשוואה.
      LIST_KEYS.forEach(key => {
        let first = true, server = false;
        colOf(key).onSnapshot({ includeMetadataChanges: true }, snap => {
          const fromServer = !snap.metadata.fromCache;
          live[key] = fromServer && navigator.onLine;
          if (first || (fromServer && !server) || snap.docChanges().length) {
            receive(key, snap.docs.map(d => d.data()), { cached: !fromServer });
          }
          server = server || fromServer;
          heard[key] = server;
          if (first) { first = false; checkDone(); }
          if (live[key] && pending[key] !== undefined) schedulePush(key, true, 50);
        }, () => { live[key] = false; if (first) { first = false; checkDone(); } });
      });

      // ── 2b. קריאה ישירה של topics (כשערוץ ה-Listen חסום) ──
      // ברשתות מסוימות (Brave/סלולרי) הערוץ נחסם (404 על .../Listen/channel) ו-onSnapshot לא מקבל
      // כלום מהשרת ("הטלפון מציג עד שבוע 23"). get({source:'server'}) עובר בדרך אחרת.
      // אם המאזין כבר קיבל תשובה מהשרת, התשובה הזאת אולי ישנה ממנה, ולכן לא משתמשים בה.
      colOf('topics').get({ source: 'server' })
        .then(snap => { if (!heard.topics) receive('topics', snap.docs.map(d => d.data()), {}); })
        .catch(() => {}); // אין רשת: המאזין או הטעינה הבאה יטפלו
    });
  }
  const heard = {};

  // renderSyncBtn + renderUserBar live in firebase-ui.js (window.FirebaseUI).
  // ── Public API ────────────────────────────────────────────────────────────

  window.FirebaseSync = {
    enabled: false,

    async setup() {
      // "אתר משופר" sandbox: stay fully local — no banner, no login prompt.
      if (window.IMPROVED_SITE_SANDBOX) return false;
      if (!initSDK()) { setTimeout(window.FirebaseUI.showOfflineBanner, 1500); return false; }

      try { await auth.getRedirectResult(); } catch {}

      const user = await waitForUser();
      userId = user.uid;
      this.enabled = true;

      // טעינה לא-חוסמת: האתר כבר מוצג מהנתונים המקומיים (IndexedDB) —
      // אין שום סיבה לחסום אותו במסך "טוען מהענן". מפעילים את המאזינים
      // ברקע; כשנתוני הענן מגיעים הם מתמזגים אוטומטית (Store._fromCloud →
      // רינדור מחדש). הרענון מיידי, והענן מתעדכן תוך כדי.
      if (window.Store && Store.ready) { try { await Store.ready(); } catch {} }

      // אינדיקטור קטן ולא-חוסם בפינה (נעלם כשהענן מתחבר או אחרי 8ש).
      var chip = document.createElement('div');
      chip.style.cssText =
        'position:fixed;bottom:16px;inset-inline-start:16px;z-index:9996;' +
        'background:rgba(255,255,255,.95);border:1px solid #eee;border-radius:999px;' +
        'padding:6px 14px;font-family:Heebo,Arial,sans-serif;direction:rtl;' +
        'font-size:12px;color:#999;box-shadow:0 2px 10px rgba(0,0,0,.08)';
      chip.textContent = '☁️ מתחבר לענן…';
      document.body.appendChild(chip);
      var chipTimer = setTimeout(function () { if (chip.parentNode) chip.remove(); }, 8000);

      // ריפוי-עצמי ברקע: אם הענן לא ענה תוך 8ש בעוד forceLP דולק — הדגל
      // כנראה האשם (תחבורה כפויה ששוברת את הדפדפן); מכבים, הרענון הבא רגיל.
      listenToCloud().then(function () {
        clearTimeout(chipTimer);
        if (chip.parentNode) chip.remove();
        // הסְנאפשוטים הראשונים של כל אוסף נכנסו ל-Store דרך _local (בלי emit),
        // כדי לא להבהב לפני הרינדור הראשוני. עכשיו כל נתוני הענן בפנים — מציירים
        // מחדש פעם אחת כדי שמסך שכבר מוצג (כמו המחברת בטלפון) יראה את כל הנתונים
        // הטריים מהענן, ולא יישאר תקוע על המטמון הישן. זה תיקון "הטלפון מציג 23".
        if (window.App && App.onCloudUpdate) App.onCloudUpdate();
      }).catch(function () {});
      setTimeout(function () {
        try {
          if (chip.parentNode && localStorage.getItem('mahberet.forceLP') === '1') {
            localStorage.removeItem('mahberet.forceLP');
            console.warn('[sync] cloud slow under forceLP — flag cleared, next load uses auto transport');
          }
        } catch (e2) {}
      }, 8000);

      window.FirebaseUI.renderUserBar(user);
      window.FirebaseUI.renderSyncBtn();

      // Flush on page hide / close
      window.addEventListener('pagehide', flushAll);
      window.addEventListener('beforeunload', flushAll);
      document.addEventListener('visibilitychange', () => {
        if (document.visibilityState === 'hidden') flushAll();
      });

      window.addEventListener('offline', () => { LIST_KEYS.forEach(k => { live[k] = false; }); });
      window.addEventListener('online', () => { setTimeout(flushAll, 1500); });

      // Safety-net: retry any stuck pending writes every 30s
      setInterval(() => {
        if (userId && db && Object.keys(pending).length > 0) flushAll();
      }, 30000);

      return true;
    },

    push(key, value) {
      if (!this.enabled || !userId) return;
      schedulePush(key, value);
    },

    // Store קורא לזה כשפריט ירד מרשימה ע"י set/update (כלומר המשתמש מחק), גם לפני ההתחברות
    noteDeleted(key, items) {
      if (!LIST_KEYS.includes(key)) return;
      changeTombs(of => items.forEach(x => { of(key)[x.id] = M.tombOf(x); }));
    },

    // עורך פתוח עומד לשמור body מעל הפתק. אם בינתיים הגיעה ממכשיר אחר גרסה שהעורך לא הציג
    // (הציור מחדש נדחה כל עוד מקלידים), היא נשמרת קודם כעותק. shown = הגוף שהעורך הציג או שמר.
    beforeEditorSave(key, id, shown, body) {
      const cur = M.byId(Store.get(key)).get(String(id));
      if (!cur || cur.body === shown || cur.body !== foreignBody[key].get(String(id)) || M.sameText(cur, { body })) return;
      const copy = M.conflictCopy(key, cur);
      foreignBody[key].delete(String(id));
      if (M.byId(Store.get(key)).has(copy.id)) return;
      Store.set(key, Store.get(key).concat(copy));
      announceCopies(key, [copy]);
    },

    // האם הגוף הזה הגיע ממכשיר אחר, ועורך פתוח עוד לא הציג אותו (Store.keepDraft)
    isForeign(key, id, body) { return !!foreignBody[key] && body !== undefined && foreignBody[key].get(String(id)) === body; },
    announceCopies: announceCopies,

    flush() {
      if (!this.enabled || !userId) return Promise.resolve();
      return flushAll();
    },

    signOut() {
      return auth.signOut();
    },

    // Push every data key and wait for completion (used by the sync UI).
    syncAll() {
      const ALL = [...MAIN_DOC_KEYS, ...SUBCOL_KEYS, 'topics'];
      ALL.forEach(k => { const v = Store.get(k); if (v !== undefined) schedulePush(k, v); });
      return flushAll();
    },

    // מה עוד לא נשלח (קריאה בלבד, עבור SyncCheck): מפתחות שממתינים ל-push, והאם יש push באמצע.
    pendingInfo() { return { keys: Object.keys(pending), busy: inflight > 0 }; },

    // אימות אמיתי מול הענן, בשני שלבים:
    // 1. קריאה קצרה שמחויבת להגיע מהשרת. נכשלה ⇒ זורק cloud-unreachable (הרשת חוסמת).
    // 2. השוואת תוכן (SyncCheck, קריאה בלבד). מחזיר { status: 'ok'|'waiting'|'diff'|'failed' }.
    // ⚠️ מותר להציג "אומת" רק כש-status === 'ok'. topicId ⇒ משווה רק את הפתק הזה.
    async verifyCloud(timeoutMs, topicId) {
      if (!db || !userId) throw new Error('not-connected');
      const probe = db.doc(`users/${userId}/data/main`).get({ source: 'server' });
      await Promise.race([
        probe,
        new Promise((_, rej) => setTimeout(() => rej(new Error('cloud-unreachable')), timeoutMs || 12000))
      ]);
      if (!window.SyncCheck) return { status: 'failed', code: 'no-compare' };
      return window.SyncCheck.run({ topicId: topicId });
    }
  };
})();
