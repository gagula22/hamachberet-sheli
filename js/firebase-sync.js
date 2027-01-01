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

  // lastPushed: the exact value last successfully written to Firestore per key.
  // Used to diff before every write so unchanged data is never re-sent.
  const lastPushed = {};
  // lastSeen: הרשימה האחרונה שהגיעה מהענן לכל אוסף — כדי לדעת מה השתנה כאן ומה השתנה שם.
  const lastSeen = {};
  const byId = list => new Map((list || []).filter(i => i && i.id != null).map(i => [String(i.id), i]));
  const stamp = i => i.updatedAt || i.createdAt || 0;
  // האם מיותר (או מזיק) לכתוב את הפריט: הענן כבר מחזיק אותו, או גרסה חדשה ממנו
  const cloudIsAhead = (c, item) => !!c && (stamp(c) > stamp(item) || sameItem(c, item));
  // השוואה לפי תוכן בלי JSON.stringify: פתק עם תמונות הוא מאות KB, וההשוואה רצה על כל הפתקים בכל שליחה ובכל עדכון
  function sameItem(a, b) {
    if (a === b) return true;
    if (!a || !b || typeof a !== 'object' || typeof b !== 'object' || Array.isArray(a) !== Array.isArray(b)) return false;
    for (const k in a) if (!sameItem(a[k], b[k])) return false;
    for (const k in b) if (a[k] === undefined && b[k] !== undefined) return false;
    return true;
  }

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


  // ── Document size safety ──────────────────────────────────────────────────
  // Firestore hard limit: 1 048 576 bytes per document.
  // Base64 MEDIA embedded in topic.body — both <img src="data:image/…"> AND file
  // attachments <span class="file-attachment" data-content="data:…"> (PDF/Word/
  // Excel/etc.) — can easily exceed this. A 3.5 MB PDF → ~4.7 MB body.
  // Strategy: if a topic doc > 900 KB, strip the heavy base64 (image src AND
  // attachment data-content) before syncing. The full media stays safely in
  // local IndexedDB — only the cloud copy is slimmed down.
  // ⚠️ CRITICAL (do not narrow back to images-only): if this strips ONLY images,
  // a note whose only heavy content is a file attachment stays > 900 KB and hits
  // the 60 KB truncation below — which DESTROYS the attachment (and the note text
  // after it) in the cloud copy. Combined with the guard below only recognising
  // images, the truncated cloud echo then overwrote the full LOCAL copy → the
  // pasted file vanished after refresh. Stripping attachments too fixes both.

  const MAX_DOC_BYTES = 900 * 1024; // 900 KB safety margin

  function _docBytes(obj) {
    try { return new TextEncoder().encode(JSON.stringify(obj)).length; } catch { return 0; }
  }

  // Replace heavy base64 MEDIA with lightweight placeholders: image src → a 1×1
  // transparent GIF; file-attachment data-content → empty. The full data stays in
  // IndexedDB — only the cloud copy is slimmed. (Kept the historical name; now
  // covers attachments too so every call site is protected.)
  function _stripBase64Images(html) {
    return (html || '')
      .replace(/src="data:image\/[^"]{20,}"/g,
        'src="data:image/gif;base64,R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7"')
      .replace(/data-content="data:[^"]{20,}"/g, 'data-content=""');
  }

  function _sizeSafeTopic(topic) {
    if (_docBytes(topic) <= MAX_DOC_BYTES) return topic;
    // Strip images from body — keeps text + metadata intact
    const slim = { ...topic, body: _stripBase64Images(topic.body || ''), _imgStripped: true };
    if (window.App) App.toast('⚠️ הנושא מכיל מדיה כבדה (תמונות/קבצים) — הטקסט יסונכרן, הקבצים נשמרים מקומית');
    if (_docBytes(slim) <= MAX_DOC_BYTES) return slim;
    // Extreme case: even text is too long — truncate
    return { ...slim, body: slim.body.slice(0, 60000) };
  }

  // ── Diff-based write functions ────────────────────────────────────────────

  // Write only changed/added/deleted items in a subcollection
  async function syncSubcol(key, newItems) {
    const items = newItems || [];
    const col   = db.collection(`users/${userId}/${key}`);
    const prev  = lastPushed[key];
    const newMap = new Map(items.filter(i => i.id != null).map(i => [String(i.id), i]));
    const batch  = db.batch();
    let   writes = 0;

    if (prev !== undefined) {
      // Diff against last pushed state
      const prevMap = byId(prev);
      const seen = byId(lastSeen[key]);
      for (const [id, item] of newMap) {
        if (!sameItem(prevMap.get(id), item) && !cloudIsAhead(seen.get(id), item)) { batch.set(col.doc(id), item); writes++; }
      }
      for (const id of prevMap.keys()) {
        if (!newMap.has(id)) { batch.delete(col.doc(id)); writes++; }
      }
    } else {
      // הדחיפה יצאה לפני שהגיעה תשובה ראשונה מהענן: משווים קודם, ולא כותבים גרסה ישנה על חדשה
      const cloud = new Map(); (await col.get()).forEach(d => cloud.set(d.id, d.data()));
      for (const [id, item] of newMap) {
        if (!cloudIsAhead(cloud.get(id), item)) { batch.set(col.doc(id), item); writes++; }
      }
    }

    if (writes > 0) await batch.commit();
    lastPushed[key] = [...items];
    return writes;
  }

  // Write only changed/added/deleted topics
  async function syncTopics(topics) {
    const col    = db.collection(`users/${userId}/topics`);
    const prev   = lastPushed['topics'];
    const newMap = new Map(topics.map(t => [String(t.id), t]));

    // Build the change list.
    const toSet = [];      // [id, topic]
    const toDelete = [];   // id
    if (prev !== undefined) {
      const prevMap = byId(prev);
      const seen = byId(lastSeen['topics']);
      for (const [id, topic] of newMap) {
        if (!sameItem(prevMap.get(id), topic) && !cloudIsAhead(seen.get(id), topic)) toSet.push([id, topic]);
      }
      for (const id of prevMap.keys()) { if (!newMap.has(id)) toDelete.push(id); }
    } else {
      // הדחיפה יצאה לפני שהגיעה תשובה ראשונה מהענן (הקלדה מיד אחרי רענון). המכשיר עוד לא יודע
      // מה נוסף או נערך במכשירים אחרים ⇒ אסור למחוק מהענן, ואסור לכתוב גרסה ישנה על חדשה.
      const cloud = new Map(); (await col.get()).forEach(d => cloud.set(d.id, d.data()));
      for (const [id, topic] of newMap) { if (!cloudIsAhead(cloud.get(id), topic)) toSet.push([id, topic]); }
    }

    // Commit each topic INDIVIDUALLY. The old code used ONE atomic db.batch():
    // if a single topic failed (oversized / large combined payload), the WHOLE
    // batch was rejected and NO topic synced - which left newer notebooks
    // missing on other devices. Per-doc writes are self-healing.
    const failed = new Set();
    for (const [id, topic] of toSet) {
      try { await col.doc(id).set(_sizeSafeTopic(topic)); }
      catch (e) { failed.add(String(id)); console.warn('topic sync failed:', id, e); }
    }
    for (const id of toDelete) {
      try { await col.doc(id).delete(); }
      catch (e) { console.warn('topic delete failed:', id, e); }
    }

    // Record what synced. Failed topics keep a sentinel so the next cycle
    // retries them, without blocking the ones that succeeded.
    lastPushed['topics'] = topics.map(t =>
      failed.has(String(t.id)) ? { id: t.id, __unsynced: true } : t
    );
    return toSet.length + toDelete.length;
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
  const lastAttempt = {};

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
    lastAttempt[key] = Date.now();
    window.FirebaseUI.setStatus('saving');
    try {
      let writePromise;
      if      (key === 'topics')            writePromise = syncTopics(value);
      else if (SUBCOL_KEYS.includes(key))   writePromise = syncSubcol(key, value);
      else                                  writePromise = syncMainDocKey(key, value);

      writing[key] = (writing[key] || 0) + 1;
      const settled = () => { writing[key]--; };
      writePromise.then(settled, settled);

      // Timeout: 30s for topics (may contain images), 10s for everything else
      const timeoutMs = key === 'topics' ? 30000 : 10000;
      await Promise.race([writePromise, new Promise((_, rej) => setTimeout(() => rej(new Error('timeout')), timeoutMs))]);
      inflight--;
      if (inflight === 0 && Object.keys(pending).length === 0) window.FirebaseUI.setStatus('saved');
    } catch (e) {
      inflight--;
      console.warn(`Push "${key}" failed:`, e.message || e);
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

  // ── Media-loss guard (images AND file attachments) ──────────────────────────
  // A topic synced to the cloud may have had its large base64 MEDIA stripped to a
  // placeholder (see _sizeSafeTopic — Firestore's 1MB doc limit forces this):
  // images → 1×1 GIF, file attachments → empty data-content. That stripped copy
  // must NEVER overwrite a local copy that still holds the real media — otherwise,
  // on the next snapshot/refresh, the image becomes a white frame and (the bug
  // this fixes) the pasted FILE silently vanishes. These helpers detect a stripped
  // cloud topic and keep the local full copy instead. ⚠️ _hasRealImage must check
  // attachments too — narrowing it to images-only re-opens the file-loss bug.
  const _PLACEHOLDER_GIF_KEY = 'R0lGODlhAQABAIAAAAAAAP'; // start of the 1×1 GIF base64

  function _isStrippedTopic(t) {
    return !!(t && (t._imgStripped === true ||
      (typeof t.body === 'string' && t.body.indexOf(_PLACEHOLDER_GIF_KEY) > -1)));
  }

  // True if the topic still holds REAL (non-placeholder) media locally — a real
  // base64 image OR a real file attachment (data-content). Name kept for its call
  // sites; it now guards attachments as well as images.
  function _hasRealImage(t) {
    if (!t || typeof t.body !== 'string') return false;
    const imgs = t.body.match(/src="data:image\/[^"]{20,}"/g);
    if (imgs && imgs.some(s => s.indexOf(_PLACEHOLDER_GIF_KEY) === -1)) return true;
    // real (non-empty) file attachment — a stripped copy has data-content=""
    if (/data-content="data:[^"]{20,}"/.test(t.body)) return true;
    return false;
  }

  // Given the incoming cloud topics, return a list where any topic whose cloud
  // copy is stripped but whose local copy still has the real image is replaced
  // by the local copy. Deletions and non-image edits still flow through.
  function preserveLocalImages(localTopics, cloudTopics) {
    const localById = new Map();
    (localTopics || []).forEach(t => { if (t && t.id != null) localById.set(String(t.id), t); });
    return (cloudTopics || []).map(ct => {
      if (!_isStrippedTopic(ct)) return ct;
      const lt = localById.get(String(ct && ct.id));
      return (lt && _hasRealImage(lt)) ? lt : ct;
    });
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

  // עדכון חי של אוסף. קודם הרשימה מהענן פשוט החליפה את המקומית, ולכן מילים שהוקלדו ועוד לא נשלחו
  // נעלמו כשהגיע עדכון ישן. עכשיו, לכל פריט: החדש יותר נשאר, ומה שנוסף / נמחק כאן ועוד לא נשלח נשמר.
  function mergeLive(key, cloud) {
    const local = Store.get(key) || [], mine = byId(local), base = byId(lastSeen[key] || lastPushed[key]);
    const waiting = unsent(key);
    const changedHere = (l, id) => !sameItem(l, base.get(id));
    let resend = false;
    const out = [];
    cloud.forEach(c => {
      const id = String(c && c.id), l = mine.get(id);
      if (!l) { if (!(waiting && base.has(id))) out.push(c); return; }
      if (stamp(l) > stamp(c)) { out.push(l); resend = true; return; }
      out.push(waiting && stamp(l) === stamp(c) && changedHere(l, id) ? l : c);
    });
    if (waiting) {
      const inCloud = byId(cloud);
      mine.forEach((l, id) => { if (!inCloud.has(id) && changedHere(l, id)) out.push(l); });
    }
    lastSeen[key] = cloud;
    const merged = key === 'topics' ? preserveLocalImages(local, out) : out;
    // לא יותר מניסיון חוזר אחד ב-30 שנ', כדי שכתיבה שהשרת דוחה לא תיכנס ללולאה
    if (resend && !waiting) schedulePush(key, merged, Math.max(700, 30000 - (Date.now() - (lastAttempt[key] || 0))));
    return merged;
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
            if (data[k] !== undefined) Store._fromCloud(k, unsent(k) ? mergeByKey(k, Store.get(k), data[k]) : data[k]);
          });
        }
      }, () => { if (mainFirst) { mainFirst = false; checkDone(); } });

      // ── 2. topics subcollection ──
      let topicsFirst = true;
      db.collection(`users/${userId}/topics`).onSnapshot(snap => {
        const cloud = [];
        snap.forEach(d => cloud.push(d.data()));
        if (topicsFirst) {
          topicsFirst = false;
          lastSeen['topics'] = cloud;
          const local = Store.get('topics') || [];
          if (cloud.length === 0 && local.length > 0) {
            // First upload
            syncTopics(local).catch(() => {});
          } else if (cloud.length > 0) {
            // Restore real images for any topic the cloud has only as a stripped
            // copy — prevents the white-frame-after-refresh image loss.
            const merged = preserveLocalImages(local, mergeArrayById(local, cloud));
            Store._local('topics', merged);
            lastPushed['topics'] = [...cloud];
            if (differs(
              merged.slice().sort((a,b) => String(a.id).localeCompare(b.id)),
              cloud.slice().sort((a,b)  => String(a.id).localeCompare(b.id))
            )) schedulePush('topics', merged);
          }
          checkDone();
        } else {
          // כולל preserveLocalImages: עותק-ענן בלי תמונות לא דורס פתק מקומי מלא
          Store._fromCloud('topics', mergeLive('topics', cloud));
        }
      }, () => { if (topicsFirst) { topicsFirst = false; checkDone(); } });

      // ── 2b. גיבוי ל-topics דרך REST get (כשערוץ ה-Listen חסום) ──
      // ה-topics נטענים רק דרך onSnapshot — ערוץ ה-Listen של Firestore. ברשתות
      // מסוימות (Brave/סלולרי) הערוץ הזה נחסם (שגיאת 404 על .../Listen/channel),
      // ואז onSnapshot לעולם לא מקבל את הרשימה והמכשיר תקוע על מצב חלקי/ישן
      // (זו בדיוק "הטלפון מציג עד שבוע 23"). get({source:'server'}) פוגע ב-endpoint
      // אחר (REST) שעובר את החסימה. קריאה חד-פעמית בטעינה, ממוזגת באיחוד ל-Store
      // (לעולם לא מוחקת/מקטינה — mergeArrayById זה union). fire-and-forget, לא
      // מעכב את checkDone, ולא דוחף לענן (_fromCloud לא כותב). זה תיקון השורש.
      db.collection(`users/${userId}/topics`).get({ source: 'server' })
        .then(function (snap) {
          var cloud = [];
          snap.forEach(function (d) { cloud.push(d.data()); });
          if (!cloud.length) return;
          var local = Store.get('topics') || [];
          var merged = preserveLocalImages(local, mergeArrayById(local, cloud));
          if (differs(
            merged.slice().sort(function (a, b) { return String(a.id).localeCompare(b.id); }),
            local.slice().sort(function (a, b)  { return String(a.id).localeCompare(b.id); })
          )) {
            Store._fromCloud('topics', merged); // emit + App.onCloudUpdate → רינדור
          }
        })
        .catch(function () {}); // אופליין/חסום לגמרי — onSnapshot או הטעינה הבאה יטפלו

      // ── 3. Per-key subcollection listeners ──
      SUBCOL_KEYS.forEach(key => {
        let first = true;
        db.collection(`users/${userId}/${key}`).onSnapshot(snap => {
          const cloud = [];
          snap.forEach(d => cloud.push(d.data()));
          if (first) {
            first = false;
            lastSeen[key] = cloud;
            const local = Store.get(key) || []; // may already contain migrated main-doc data
            if (cloud.length === 0 && local.length > 0) {
              // Migrate: push local (which may include legacy main-doc data) to subcollection
              syncSubcol(key, local).then(() => {
                // Clean up legacy array in data/main
                db.doc(`users/${userId}/data/main`).update({
                  [key]: firebase.firestore.FieldValue.delete()
                }).catch(() => {});
              }).catch(() => {});
            } else if (cloud.length > 0) {
              const merged = mergeArrayById(local, cloud);
              Store._local(key, merged);
              lastPushed[key] = [...cloud];
              if (differs(merged, cloud)) schedulePush(key, merged);
              // Clean up legacy array in data/main (best-effort)
              db.doc(`users/${userId}/data/main`).get().then(doc => {
                if (doc.exists && Array.isArray(doc.data()[key]) && doc.data()[key].length > 0) {
                  db.doc(`users/${userId}/data/main`).update({
                    [key]: firebase.firestore.FieldValue.delete()
                  }).catch(() => {});
                }
              }).catch(() => {});
            }
            checkDone();
          } else {
            Store._fromCloud(key, mergeLive(key, cloud));
          }
        }, () => { if (first) { first = false; checkDone(); } });
      });
    });
  }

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
