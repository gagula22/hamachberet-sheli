(function () {
  const KEY = 'notebook.v1';
  // Defaults are derived from the single source of truth in store-schema.js.
  const _SCHEMA = window.StoreSchema || {};
  const DEFAULTS = Object.fromEntries(
    Object.keys(_SCHEMA).map(k => [k, structuredClone(_SCHEMA[k].default)])
  );

  // ── IndexedDB (primary storage — no 5MB limit) ───────────────────────────
  const IDB_NAME = 'notebook-store';
  const IDB_VER  = 1;
  const IDB_OBJ  = 'kv';
  let _idb = null;

  function openIDB() {
    if (_idb) return Promise.resolve(_idb);
    return new Promise((resolve, reject) => {
      try {
        const req = indexedDB.open(IDB_NAME, IDB_VER);
        req.onupgradeneeded = e => e.target.result.createObjectStore(IDB_OBJ);
        req.onsuccess = e => { _idb = e.target.result; resolve(_idb); };
        req.onerror   = () => reject(req.error);
      } catch (e) { reject(e); }
    });
  }

  function idbGet(key) {
    return openIDB().then(db => new Promise((res, rej) => {
      const req = db.transaction(IDB_OBJ, 'readonly').objectStore(IDB_OBJ).get(key);
      req.onsuccess = () => res(req.result);
      req.onerror   = () => rej(req.error);
    }));
  }

  function idbSet(key, value) {
    return openIDB().then(db => new Promise((res, rej) => {
      const tx = db.transaction(IDB_OBJ, 'readwrite');
      tx.objectStore(IDB_OBJ).put(value, key);
      // רק oncomplete = באמת על הדיסק. onsuccess של הבקשה מגיע לפני ה-commit, ורענון ביניהם מבטל את השמירה.
      tx.oncomplete = () => res();
      tx.onerror = tx.onabort = () => rej(tx.error);
      if (tx.commit) tx.commit();
    }));
  }

  // ── יומן חירום (localStorage) ────────────────────────────────────────────
  // IndexedDB אסינכרוני: שמירה שהתחילה כשהדף נסגר מתבטלת. localStorage סינכרוני, ולכן ביציאה מהדף
  // נכתב אליו רק מה שעוד לא הגיע ל-IDB. בטעינה הבאה הוא ממוזג לנתונים ונמחק אחרי שמירה מלאה.
  // תמונות שכבר ב-IDB לא מועתקות (מגבלת 5MB): במקומן נכתב סימון, והן נלקחות מהפתק השמור.
  const JOURNAL = 'notebook.journal.';
  const journalKey = JOURNAL + Math.random().toString(36).slice(2, 10);   // לכל לשונית יומן משלה
  const BLANK_IMG = 'data:image/gif;base64,R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7';
  const DATA_URI = /data:[^"'\s<>]{300,}/g;
  const MEDIA_MARK = /nb-saved-media:(\d+:[a-z0-9]+)/g;

  const isObj = v => !!v && typeof v === 'object' && !Array.isArray(v);
  const isList = v => Array.isArray(v) && v.every(x => isObj(x) && x.id != null);
  // העתק עמוק שחולק את המחרוזות עצמן (תמונות לא מוכפלות בזיכרון)
  function snap(v) {
    if (Array.isArray(v)) return v.map(snap);
    if (!isObj(v)) return v;
    const o = {};
    for (const k in v) o[k] = snap(v[k]);
    return o;
  }
  function same(a, b) {
    if (a === b) return true;
    if (!a || !b || typeof a !== 'object' || typeof b !== 'object' || Array.isArray(a) !== Array.isArray(b)) return false;
    const ka = Object.keys(a);
    return ka.length === Object.keys(b).length && ka.every(k => k in b && same(a[k], b[k]));
  }
  function mediaId(uri) {   // אורך + דגימה: מספיק כדי לזהות תמונה, בלי לעבור על כל המגה-בייטים
    let h = 5381;
    const step = Math.max(1, Math.floor(uri.length / 4000));
    for (let i = 0; i < uri.length; i += step) h = ((h * 33) ^ uri.charCodeAt(i)) >>> 0;
    return uri.length + ':' + h.toString(36);
  }
  function mapStrings(v, fn) {
    if (typeof v === 'string') return fn(v);
    if (Array.isArray(v)) return v.map(x => mapStrings(x, fn));
    if (!isObj(v)) return v;
    const o = {};
    for (const k in v) o[k] = mapStrings(v[k], fn);
    return o;
  }
  function mediaOf(v) {
    const map = new Map();
    mapStrings(v, s => { (s.match(DATA_URI) || []).forEach(u => map.set(mediaId(u), u)); return s; });
    return map;
  }
  function pack(v, savedV, dropNewMedia) {
    const known = mediaOf(savedV);
    return mapStrings(v, s => s.replace(DATA_URI, u => {
      const id = mediaId(u);
      return known.has(id) || dropNewMedia ? 'nb-saved-media:' + id : u;
    }));
  }
  function unpack(v, savedV) {
    let known = null;
    return mapStrings(v, s => s.replace(MEDIA_MARK, (m, id) => {
      known = known || mediaOf(savedV);
      return known.get(id) || BLANK_IMG;
    }));
  }

  // מה השתנה בין הגרסה השמורה (was) לנוכחית (now), עבור מפתח אחד
  function diffKey(now, was, dropNewMedia) {
    if (isList(now) && isList(was || [])) {
      const old = new Map((was || []).map(x => [String(x.id), x]));
      const set = now.filter(x => !same(x, old.get(String(x.id)))).map(x => pack(x, old.get(String(x.id)), dropNewMedia));
      const ids = new Set(now.map(x => String(x.id)));
      const del = [...old.keys()].filter(id => !ids.has(id));
      return set.length || del.length ? { list: 1, set, del } : null;
    }
    if (isObj(now) && isObj(was || {})) {
      const old = was || {}, set = {};
      Object.keys(now).forEach(k => { if (!same(now[k], old[k])) set[k] = pack(now[k], old[k], dropNewMedia); });
      const del = Object.keys(old).filter(k => !(k in now));
      return Object.keys(set).length || del.length ? { set, del } : null;
    }
    return same(now, was) ? null : { value: pack(now, was, dropNewMedia) };
  }
  function applyDiff(cur, d) {
    if ('value' in d) return unpack(d.value, cur);
    if (d.list) {
      const set = new Map(d.set.map(x => [String(x.id), x])), del = new Set(d.del);
      const out = (Array.isArray(cur) ? cur : []).filter(x => !del.has(String(x.id))).map(x => {
        const id = String(x.id), n = set.get(id);
        set.delete(id);
        // לשונית אחרת כבר שמרה גרסה חדשה יותר: היא נשארת
        return !n || (x.updatedAt || 0) > (n.updatedAt || 0) ? x : unpack(n, x);
      });
      set.forEach(n => out.push(unpack(n, null)));
      return out;
    }
    const out = Object.assign({}, cur);
    Object.keys(d.set).forEach(k => { out[k] = unpack(d.set[k], out[k]); });
    d.del.forEach(k => { delete out[k]; });
    return out;
  }
  // ─────────────────────────────────────────────────────────────────────────

  let loaded = false;             // האם הנתונים השמורים כבר נקראו מ-IDB
  const saved = snap(DEFAULTS);   // מה שבוודאות על הדיסק, לפי מפתח
  const dirty = new Map();        // מפתח → מספר השינוי האחרון שעוד לא אושר על הדיסק
  let changeNo = 0;
  let journalNo = 0;              // עד איזה שינוי מכסה היומן של הלשונית הזאת
  function touch(key) { dirty.set(key, ++changeNo); }

  function diffAll(dropNewMedia) {
    const out = {};
    dirty.forEach((n, k) => {
      const d = diffKey(state[k], saved[k], dropNewMedia);
      if (d) out[k] = d;
    });
    return out;
  }
  function writeJournal() {
    if (!loaded || !dirty.size) return;
    for (const dropNewMedia of [false, true]) {   // אין מקום? שומרים לפחות את המילים
      try {
        const keys = diffAll(dropNewMedia);
        if (Object.keys(keys).length) localStorage.setItem(journalKey, JSON.stringify({ at: Date.now(), keys }));
        journalNo = changeNo;
        return;
      } catch (e) { console.warn('journal write failed', e); }
    }
  }
  // הקלדה רצופה, בלי הפסקה: השמירה הרגילה מחכה להפסקה, כי היא כותבת את כל המחברת (במחברת של 70MB במחשב חלש,
  // כ-4 שניות תקיעה). עד אז נכתב ליומן רק הפתק שמקלידים בו, כדי שקריסה של הדף לא תאבד אותו.
  const draftKey = journalKey + '.draft';
  let draft = null;               // { key, id, at }
  function writeDraft(key, id, fields) {
    if (!loaded || !isList(state[key])) return;
    const x = state[key].find(i => String(i.id) === String(id));
    if (!x) return;
    const at = Math.max(Date.now(), (x.updatedAt || 0) + 1), item = Object.assign({}, x, fields, { updatedAt: at });
    const was = isList(saved[key]) ? saved[key].find(i => String(i.id) === String(id)) : null;
    for (const dropNewMedia of [false, true]) {
      try {
        localStorage.setItem(draftKey, JSON.stringify({ at, keys: { [key]: { list: 1, set: [pack(item, was, dropNewMedia)], del: [] } } }));
        draft = { key, id: String(id), at };
        return;
      } catch (e) {}
    }
  }
  function clearDraft(key, list) {   // הפתק נשמר כרגיל (או נמחק)
    if (!draft || draft.key !== key) return;
    const x = (list || []).find(i => String(i.id) === draft.id);
    if (x && (x.updatedAt || 0) < draft.at) return;
    localStorage.removeItem(draftKey);
    draft = null;
  }
  let replayed = [];              // יומנים שמוזגו, ויימחקו רק אחרי שהתוצאה על הדיסק
  function replayJournals() {
    const found = [];
    try {
      Object.keys(localStorage).filter(k => k.startsWith(JOURNAL)).forEach(k => {
        try { found.push([k, JSON.parse(localStorage.getItem(k))]); } catch {}
      });
    } catch {}
    found.sort((a, b) => a[1].at - b[1].at).forEach(([name, j]) => {
      Object.keys(j.keys).forEach(k => {
        try { state[k] = applyDiff(state[k], j.keys[k]); touch(k); } catch (e) { console.warn('journal replay failed', k, e); }
      });
      replayed.push(name);
    });
    return found.length > 0;
  }
  // ─────────────────────────────────────────────────────────────────────────

  let state = loadSync();   // immediate load from localStorage (fast first paint)
  const listeners = new Set();

  // After first paint, load from IndexedDB which may have larger / newer data.
  // Exposed via Store.ready() so FirebaseSync can wait for local data before
  // merging with cloud (avoids overwriting unsynced local edits).
  const idbLoadPromise = idbGet(KEY).then(stored => {
    // שינוי שנעשה לפני שהנתונים השמורים נקראו (מחשב איטי): נשמר בצד ומוחזר מעליהם
    const early = diffAll(false);
    Object.values(early).forEach(d => { if (d.del) d.del = []; });
    afterLoad(stored);
    Object.keys(early).forEach(k => { state[k] = applyDiff(state[k], early[k]); touch(k); });
    finishLoad(Object.keys(early).length > 0);
  }).catch(() => { finishLoad(false); /* IDB unavailable — localStorage already loaded */ });

  function finishLoad(changed) {
    if (loaded) return;
    const restored = replayJournals();
    loaded = true;
    trackAll();
    if (restored || changed || saveAfterLoad) { saveNow(); emit(); }
  }

  function afterLoad(stored) {
    if (!stored) {
      try {
        const raw = localStorage.getItem(KEY);
        if (raw) {
          const parsed = JSON.parse(raw);
          state = Object.assign(structuredClone(DEFAULTS), parsed);
          idbSet(KEY, state).then(() => {
            try { localStorage.removeItem(KEY); } catch {}
          }).catch(() => {});
          emit();
        }
      } catch {}
      return;
    }
    state = Object.assign(structuredClone(DEFAULTS), stored);
    Object.keys(state).forEach(k => { saved[k] = snap(state[k]); });
    try { localStorage.removeItem(KEY); } catch {}
    emit();
  }

  function loadSync() {
    try {
      const raw = localStorage.getItem(KEY);
      if (!raw) return structuredClone(DEFAULTS);
      return Object.assign(structuredClone(DEFAULTS), JSON.parse(raw));
    } catch {
      return structuredClone(DEFAULTS);
    }
  }

  let saveTimer;
  let saveAfterLoad = false;
  function saveNow() {
    // לפני שהנתונים נקראו, state הוא ברירת המחדל: שמירה עכשיו הייתה מוחקת את כל המחברת במכשיר
    if (!loaded) { saveAfterLoad = true; return; }
    const upTo = changeNo, done = replayed;
    const parts = [...dirty.keys()].map(k => [k, snap(state[k])]);
    const onDisk = () => {
      parts.forEach(([k, v]) => { saved[k] = v; if (dirty.get(k) <= upTo) dirty.delete(k); });
      replayed = replayed.filter(n => !done.includes(n));
      try {
        done.forEach(n => localStorage.removeItem(n));
        if (upTo >= journalNo) localStorage.removeItem(journalKey);
        parts.forEach(([k, v]) => clearDraft(k, v));
      } catch {}
    };
    // Primary: IndexedDB — no quota issues
    idbSet(KEY, state).then(onDisk, () => {
      // Fallback: localStorage
      try { localStorage.setItem(KEY, JSON.stringify(state)); onDisk(); }
      catch (e) {
        if (window.App) App.toast('שגיאת שמירה — בדוק שיש מקום פנוי בדיסק');
        console.warn('Storage error:', e);
      }
    });
  }

  function scheduleSave() {
    clearTimeout(saveTimer);
    saveTimer = setTimeout(saveNow, 250);
  }

  function emit() {
    listeners.forEach(fn => { try { fn(state); } catch {} });
  }

  // מי היה ברשימה בפעם האחרונה. פריט שירד ב-set/update נמחק ע"י המשתמש ⇒ FirebaseSync רושם סימון מחיקה.
  // נשמרות הפניות ולא הרשימה עצמה, כי מסכים משנים אותה במקום.
  const members = {};
  function track(key, byUser) {
    if (!loaded || !isList(state[key])) return;
    const was = members[key], now = members[key] = new Map(state[key].map(x => [String(x.id), x]));
    if (!byUser || !was) return;
    const gone = [...was.keys()].filter(id => !now.has(id)).map(id => was.get(id));
    if (gone.length && window.FirebaseSync && FirebaseSync.noteDeleted) FirebaseSync.noteDeleted(key, gone);
  }
  function trackAll() { Object.keys(state).forEach(k => track(k, false)); }

  // לפני ייבוא: מה שנכתב אחרי הגיבוי לא נדרס בלי עותק. מחזיר כמה עותקים נוצרו.
  function keepNewer(parsed) {
    const M = window.SyncMerge, on = !!(window.FirebaseSync && FirebaseSync.enabled);
    let copies = 0;
    if (!M) return copies;
    Object.keys(state).forEach(k => {
      if (!isList(state[k]) || (parsed[k] !== undefined && !isList(parsed[k]))) return;
      const mine = M.byId(state[k]), theirs = M.byId(parsed[k]), extra = [];
      const list = (parsed[k] || []).map(p => {
        const x = mine.get(String(p.id));
        if (!x) return p;
        const r = M.restore(k, x, p);
        if (r.copy && !theirs.has(r.copy.id)) { extra.push(mine.get(r.copy.id) || r.copy); theirs.set(r.copy.id, r.copy); copies++; }
        return r.item;
      });
      // מחובר: פתק שאין בגיבוי ממילא חוזר מהענן. אם הוא עוד לא נשלח, בלי זה הוא היה אובד
      if (on) mine.forEach((x, id) => { if (!theirs.has(id)) extra.push(x); });
      if (parsed[k] || extra.length) parsed[k] = list.concat(extra);
    });
    return copies;
  }

  const Store = {
    get(key) { return key ? state[key] : state; },

    _local(key, value) {
      state[key] = value;
      touch(key);
      track(key, false);
      scheduleSave();
    },

    _fromCloud(key, value) {
      state[key] = value;
      touch(key);
      track(key, false);
      scheduleSave();
      emit();
      // עדכון מהענן (בזמן-אמת ממכשיר אחר) — לבקש מ-App לצייר מחדש את המסך
      // הנוכחי. emit() לבדו לא מספיק: App לא נרשם כמאזין Store.
      if (window.App && App.onCloudUpdate) App.onCloudUpdate();
    },

    set(key, value) {
      state[key] = value;
      touch(key);
      track(key, true);
      scheduleSave();
      emit();
      if (window.FirebaseSync && FirebaseSync.enabled) FirebaseSync.push(key, value);
    },
    saveNow() {
      clearTimeout(saveTimer);
      saveNow();
    },
    ready() { return idbLoadPromise; },
    keepDraft(key, id, fields) { writeDraft(key, id, fields); },
    update(key, fn) {
      state[key] = fn(state[key]);
      touch(key);
      track(key, true);
      scheduleSave();
      emit();
      if (window.FirebaseSync && FirebaseSync.enabled) FirebaseSync.push(key, state[key]);
    },
    subscribe(fn) { listeners.add(fn); return () => listeners.delete(fn); },

    uid() { return Math.random().toString(36).slice(2, 10); },

    // מפתח תאריך לפי הזמן המקומי — ולא UTC. ⚠️ באג קודם: toISOString() מחזיר
    // UTC, כך שתאריך שנבנה בחצות מקומית (כמו בתצוגה החודשית) התגלגל יום
    // אחורה באזורי-זמן חיוביים (ישראל), בעוד תאריך שנבנה עם שעת-יום (השבועי)
    // לא — מה שגרם לאי-התאמה בין התצוגות. רכיבים מקומיים = עקבי בכל מקום.
    dateKey(d) {
      var p = function (n) { return (n < 10 ? '0' : '') + n; };
      return d.getFullYear() + '-' + p(d.getMonth() + 1) + '-' + p(d.getDate());
    },
    todayKey() { return this.dateKey(new Date()); },

    reset() {
      state = structuredClone(DEFAULTS);
      Object.keys(state).forEach(touch);
      trackAll();
      saveNow();
      emit();
    },

    exportJSON() {
      const json = JSON.stringify(state, null, 2);
      const blob = new Blob([json], { type: 'application/json' });
      const url = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = url;
      a.download = `notebook-backup-${new Date().toISOString().slice(0, 10)}.json`;
      a.click();
      URL.revokeObjectURL(url);
    },

    importJSON(file) {
      return new Promise((resolve, reject) => {
        const reader = new FileReader();
        reader.onload = () => {
          try {
            const parsed = JSON.parse(reader.result);
            const copies = loaded ? keepNewer(parsed) : 0;
            state = Object.assign(structuredClone(DEFAULTS), parsed);
            Object.keys(state).forEach(touch);
            trackAll();   // פתק שלא נמצא בגיבוי לא נחשב "נמחק"
            saveNow();
            emit();
            if (window.FirebaseSync && FirebaseSync.enabled) {
              Object.keys(state).forEach(k => FirebaseSync.push(k, state[k]));
            }
            resolve(copies);
          } catch (e) {
            reject(e);
          }
        };
        reader.onerror = reject;
        reader.readAsText(file);
      });
    }
  };

  // יציאה מהדף (רענון, סגירה, מעבר ללשונית אחרת). נרשם ראשון, לפני המחברת והסנכרון:
  // 1) שמירות שממתינות להפסקה בהקלדה רצות עכשיו  2) יומן חירום סינכרוני  3) שמירה רגילה.
  function leaving() {
    if (window.EditableUtils && EditableUtils.flushPending) EditableUtils.flushPending();
    if (!dirty.size) return;
    writeJournal();
    Store.saveNow();
  }
  window.addEventListener('pagehide', leaving);
  document.addEventListener('visibilitychange', () => { if (document.visibilityState === 'hidden') leaving(); });

  window.Store = Store;
})();
