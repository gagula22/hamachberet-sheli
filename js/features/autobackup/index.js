(function () {
  'use strict';
  // ─────────────────────────────────────────────────────────────────────────
  // גיבוי גרסאות אוטומטי — אחריות עצמאית (window.AutoBackup).
  // למה: סנכרון הענן מגבה את המצב הנוכחי, אבל מחיקה בטעות מסתנכרנת מיד —
  // אין "מצב של אתמול". כאן: צילום יומי של כל ה-Store ל-IndexedDB משלנו
  // ('hamachberet-backups'), שמירת 14 הימים האחרונים, ושחזור בלחיצה דרך
  // המסלול המוכח Store.importJSON (זה של ייבוא-הדבקה ב-data-transfer).
  // לפני כל שחזור נשמר צילום-בטיחות של המצב הנוכחי.
  // UI: כרטיס שנרשם ל-window.SETTINGS_CARDS (תלות רכה — אם מסך ההגדרות
  // לא קיים, הגיבוי היומי עדיין רץ ברקע).
  // ─────────────────────────────────────────────────────────────────────────

  const DB_NAME = 'hamachberet-backups', STORE = 'snapshots', KEEP = 14;

  let _dbP = null;
  function db() {
    if (_dbP) return _dbP;
    _dbP = new Promise((res, rej) => {
      const req = indexedDB.open(DB_NAME, 1);
      req.onupgradeneeded = () => {
        if (!req.result.objectStoreNames.contains(STORE)) {
          req.result.createObjectStore(STORE, { keyPath: 'dateKey' });
        }
      };
      req.onsuccess = () => res(req.result);
      req.onerror = () => rej(req.error);
    });
    return _dbP;
  }
  function getAll() {
    return db().then(d => new Promise((res, rej) => {
      const req = d.transaction(STORE, 'readonly').objectStore(STORE).getAll();
      req.onsuccess = () => res((req.result || []).sort((a, b) => b.dateKey.localeCompare(a.dateKey)));
      req.onerror = () => rej(req.error);
    }));
  }
  // ⚠️ כל צילום הוא עותק מלא של המחברת. קריאת כולם יחד (getAll) תפסה כ-1GB במחברת של 20MB, והפילה
  // מחשבים חלשים בכל פתיחה. לכן קוראים רק תאריכים, או צילום אחד בכל פעם.
  function request(make) {
    return db().then(d => new Promise((res, rej) => {
      const req = make(d.transaction(STORE, 'readonly').objectStore(STORE));
      req.onsuccess = () => res(req.result);
      req.onerror = () => rej(req.error);
    }));
  }
  const getKeys = () => request(s => s.getAllKeys()).then(keys => keys.sort((a, b) => b.localeCompare(a)));
  const getOne = key => request(s => s.get(key));

  // שעה וגודל לכרטיס בהגדרות, כדי לא לפתוח צילום רק בשביל להציג אותו ברשימה
  const INFO = 'mahberet.backupInfo';
  function readInfo() { try { return JSON.parse(localStorage.getItem(INFO)) || {}; } catch (e) { return {}; } }
  function setInfo(key, info) {
    const all = readInfo();
    if (info) all[key] = info; else delete all[key];
    try { localStorage.setItem(INFO, JSON.stringify(all)); } catch (e) {}
  }
  async function infoOf(key) {
    const known = readInfo()[key];
    if (known) return known;
    const snap = await getOne(key);
    const info = { at: snap.createdAt, size: JSON.stringify(snap.data).length };
    setInfo(key, info);
    return info;
  }

  function put(snap) {
    return db().then(d => new Promise((res, rej) => {
      const t = d.transaction(STORE, 'readwrite');
      t.objectStore(STORE).put(snap);
      t.oncomplete = res; t.onerror = () => rej(t.error);
    }));
  }
  function del(dateKey) {
    return db().then(d => new Promise((res, rej) => {
      const t = d.transaction(STORE, 'readwrite');
      t.objectStore(STORE).delete(dateKey);
      t.oncomplete = res; t.onerror = () => rej(t.error);
    }));
  }

  function snapshotNow() {
    const json = JSON.stringify(Store.get() || {});
    const snap = { dateKey: Store.todayKey(), createdAt: Date.now(), data: JSON.parse(json) };
    return put(snap).then(() => setInfo(snap.dateKey, { at: snap.createdAt, size: json.length })).then(prune).then(() => snap);
  }
  function prune() {
    return getKeys().then(keys => Promise.all(keys.slice(KEEP).map(k => del(k).then(() => setInfo(k, null)))));
  }

  function restore(dateKey) {
    return getOne(dateKey).then(snap => {
      if (!snap) throw new Error('snapshot not found');
      // צילום-בטיחות של המצב הנוכחי לפני הדריסה (נשמר תחת היום של היום)
      return snapshotNow().then(() => {
        const file = new File([JSON.stringify(snap.data)], 'backup-' + dateKey + '.json', { type: 'application/json' });
        return Store.importJSON(file);
      });
    });
  }

  // ── גיבוי יומי אוטומטי ───────────────────────────────────────────────────
  function dailyTick() {
    getKeys().then(keys => {
      if (!keys.includes(Store.todayKey())) {
        snapshotNow().catch(e => console.warn('autobackup failed:', e));
      }
    }).catch(e => console.warn('autobackup check failed:', e));
  }
  if (window.Store && Store.ready) {
    Store.ready().then(dailyTick).catch(() => {});
  }

  // ── כרטיס במסך ההגדרות (תלות רכה) ───────────────────────────────────────
  function fmtSize(n) { return n > 1024 * 1024 ? (n / 1048576).toFixed(1) + ' MB' : Math.max(1, Math.round(n / 1024)) + ' KB'; }
  function el(tag, attrs, kids) { return App.el(tag, attrs || {}, kids || []); }

  function card() {
    const list = el('div', { class: 'ab-list' }, 'טוען…');
    function refresh() {
      getKeys().then(async keys => {
        const all = [];
        for (const k of keys) all.push(Object.assign({ dateKey: k }, await infoOf(k)));   // אחד אחד, לא במקביל
        list.innerHTML = '';
        if (!all.length) {
          list.appendChild(el('div', { class: 'ab-empty' }, 'עוד אין צילומי גיבוי — הראשון ייווצר אוטומטית.'));
          return;
        }
        all.forEach(s => {
          const d = new Date(s.at);
          list.appendChild(el('div', { class: 'ab-row' }, [
            el('span', { class: 'ab-date' }, d.toLocaleDateString('he-IL', { day: 'numeric', month: 'short' }) + ' · ' + d.toLocaleTimeString('he-IL', { hour: '2-digit', minute: '2-digit' })),
            el('span', { class: 'ab-size' }, fmtSize(s.size)),
            el('button', {
              class: 'ab-restore',
              onClick: () => {
                if (!confirm('לשחזר את הנתונים מ-' + s.dateKey + '?\nהמצב הנוכחי יישמר קודם כצילום-בטיחות של היום.')) return;
                restore(s.dateKey).then(copies => {
                  DataBackup.announce('♻️ הנתונים שוחזרו מ-' + s.dateKey + (copies ? '.' : ''), copies);
                  setTimeout(() => location.reload(), copies ? 7000 : 800);
                }).catch(() => App.toast('השחזור נכשל'));
              }
            }, 'שחזר')
          ]));
        });
      }).catch(() => { list.textContent = 'טעינת הגיבויים נכשלה.'; });
    }
    refresh();
    const nowBtn = el('button', { class: 'ab-now', onClick: () => {
      snapshotNow().then(() => { App.toast('💾 נשמר צילום גיבוי'); refresh(); }).catch(() => App.toast('הגיבוי נכשל'));
    } }, '💾 גבה עכשיו');
    return el('div', { class: 'card settings-card' }, [
      el('h2', { class: 'settings-card-title' }, '🗄️ גיבוי אוטומטי'),
      el('div', { class: 'settings-card-sub' }, 'צילום יומי של כל הנתונים, נשמר מקומית (14 ימים אחורה). שחזור מחזיר את האתר למצב של אותו יום.'),
      nowBtn,
      list
    ]);
  }
  (window.SETTINGS_CARDS = window.SETTINGS_CARDS || []).push(card);

  window.AutoBackup = { list: getAll, restore: restore, snapshotNow: snapshotNow };
})();
