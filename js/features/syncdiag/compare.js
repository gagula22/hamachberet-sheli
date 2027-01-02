/* השוואת תוכן בין המכשיר לשרת (window.SyncCheck) — קריאה בלבד.
 * אין כאן ואסור שיהיה כאן set / update / delete / Store.set: הבדיקה לא מתקנת כלום.
 * הממשק (חלון "אבחון ענן") ב-index.js; גם FirebaseSync.verifyCloud נשען על הקובץ הזה.
 *
 * מלכודות:
 * 1. get({source:'server'}) מחזיר את מסמכי השרת *אחרי* הלבשת כתיבות מקומיות שעוד לא נשלחו.
 *    לכן מסמך עם metadata.hasPendingWrites הוא "ממתין", גם אם התוכן נראה זהה, ומחיקה שממתינה
 *    לא נראית בכלל — אותה מגלה רק waitForPendingWrites.
 * 2. פתק מעל 900KB עולה בלי המדיה (cloudForm ב-sync-merge.js). זה בכוונה, ומושווה הטקסט.
 *    אבל אם גם הטקסט נחתך ל-60,000 תווים — זו תקלה ('cut').
 * 3. שינוי שם או העברה לא תמיד מעדכנים updatedAt ⇒ לא תמיד יודעים מי חדש יותר.
 */
(function () {
  'use strict';
  var GIF = 'R0lGODlhAQABAIAAAAAAAP';          // תחילת ה-GIF הריק ש-firebase-sync שם במקום תמונה
  var CUT = 60000;                              // אורך החיתוך ב-cloudForm (sync-merge.js)
  var READ_MS = 60000, QUEUE_MS = 4000, SETTLE_MS = 2000;
  var IMG_RE = /src="data:image\/[^"]{20,}"/g, FILE_RE = /data-content="data:[^"]{20,}"/g;

  function sleep(ms) { return new Promise(function (r) { setTimeout(r, ms); }); }
  function limit(p, ms, code) {
    var t;
    return Promise.race([p, new Promise(function (_, rej) {
      t = setTimeout(function () { var e = new Error(code); e.code = code; rej(e); }, ms);
    })]).finally(function () { clearTimeout(t); });
  }

  // טקסט קנוני: סדר מפתחות לא משנה, undefined לא נספר
  function canon(v) {
    if (v && typeof v.toDate === 'function') v = v.toDate();
    if (v instanceof Date) return JSON.stringify(v.toISOString());
    if (Array.isArray(v)) return '[' + v.map(function (x) { return canon(x === undefined ? null : x); }).join(',') + ']';
    if (v && typeof v === 'object') {
      return '{' + Object.keys(v).sort().filter(function (k) { return v[k] !== undefined; })
        .map(function (k) { return JSON.stringify(k) + ':' + canon(v[k]); }).join(',') + '}';
    }
    return JSON.stringify(v === undefined ? null : v);
  }
  function isEmpty(v) {
    return v == null || v === '' || (Array.isArray(v) ? !v.length : typeof v === 'object' && !Object.keys(v).length);
  }

  function strip(html) {                         // תמונה או קובץ מוטמעים → סימן קבוע
    return String(html || '').replace(IMG_RE, 'src="#"').replace(FILE_RE, 'data-content=""');
  }
  function isStripped(t) { return !!t && (t._imgStripped === true || String(t.body || '').indexOf(GIF) > -1); }
  function media(t) {
    var b = String((t && t.body) || '');
    return {
      images: (b.match(IMG_RE) || []).filter(function (s) { return s.indexOf(GIF) < 0; }).length,
      files: (b.match(FILE_RE) || []).length
    };
  }
  function textOnly(t) {
    var o = Object.assign({}, t, { body: strip(t.body) });
    delete o._imgStripped;
    return o;
  }

  // 'same' | 'heavy' (הטקסט זהה, המדיה נשארה במכשיר) | 'cut' | 'diff'
  function compareTopic(local, cloud) {
    // מספר העמודים תלוי ברוחב המסך, והבדל בו אינו הבדל בפתק
    local = Object.assign({}, local, { pageCount: 0 }); cloud = Object.assign({}, cloud, { pageCount: 0 });
    var ls = isStripped(local), cs = isStripped(cloud);
    if (cs && String(cloud.body || '').length === CUT) return 'cut';
    if (canon(local) === canon(cloud)) return ls ? 'heavy' : 'same';
    if ((ls || cs) && canon(textOnly(local)) === canon(textOnly(cloud))) return 'heavy';
    return 'diff';
  }

  function stamp(x) {
    var v = x && (x.updatedAt || x.createdAt);
    if (v && typeof v.toMillis === 'function') v = v.toMillis();
    if (typeof v === 'string') v = Date.parse(v);
    return typeof v === 'number' && isFinite(v) ? v : 0;
  }
  function nameOf(x) {
    var s = x && (x.name || x.title || x.text || x.front || x.question || x.description || x.destination || x.category);
    s = String(s || '').replace(/<[^>]*>/g, ' ').replace(/\s+/g, ' ').trim();
    return s ? (s.length > 70 ? s.slice(0, 70) + '…' : s) : 'ללא שם';
  }

  function keysBy(sync) {
    var S = window.StoreSchema || {};
    return Object.keys(S).filter(function (k) { return S[k].sync === sync; });
  }
  function live() {                              // מה FirebaseSync עדיין לא סיים לשלוח
    try { return FirebaseSync.pendingInfo(); } catch (e) { return { keys: [], busy: false }; }
  }

  function compareList(key, localList, docs, unsent, out) {
    var local = new Map();
    (Array.isArray(localList) ? localList : []).forEach(function (x) {
      if (!x) return;
      if (x.id == null) out.problems.push({ key: key, kind: 'noid', name: nameOf(x), at: stamp(x) });
      else local.set(String(x.id), x);
    });
    function add(kind, id, x, more) {
      var row = Object.assign({ key: key, id: id, kind: kind, name: nameOf(x), at: stamp(x) }, more);
      (unsent ? out.waiting : out.problems).push(row);
    }
    local.forEach(function (l, id) {
      var d = docs.get(id);
      if (!d) return add('cloud-missing', id, l);
      if (d.pending) { out.waiting.push({ key: key, id: id, kind: 'pending', name: nameOf(l), at: stamp(l) }); return; }
      var r = key === 'topics' ? compareTopic(l, d.data) : (canon(l) === canon(d.data) ? 'same' : 'diff');
      if (r === 'heavy') out.heavy.push(Object.assign({ id: id, name: nameOf(l) }, media(l)));
      if (r === 'cut') return add('cut', id, l);
      if (r === 'diff') {
        var a = stamp(l), b = stamp(d.data);
        return add('diff', id, l, { newer: a && b && a !== b ? (a > b ? 'local' : 'cloud') : null, gap: Math.abs(a - b) });
      }
      out.same[key] = (out.same[key] || 0) + 1;
    });
    docs.forEach(function (d, id) { if (!local.has(id)) add('local-missing', id, d.data); });
  }

  async function readCol(path) {
    var snap = await firebase.firestore().collection(path).get({ source: 'server' });
    if (snap.metadata.fromCache) { var e = new Error('from-cache'); e.code = 'from-cache'; throw e; }
    var m = new Map();
    snap.forEach(function (d) { m.set(d.id, { data: d.data(), pending: d.metadata.hasPendingWrites }); });
    return m;
  }
  async function readMain(base) {
    var s = await firebase.firestore().doc(base + '/data/main').get({ source: 'server' });
    if (s.metadata.fromCache) { var e = new Error('from-cache'); e.code = 'from-cache'; throw e; }
    return { data: s.data() || {}, pending: s.metadata.hasPendingWrites };
  }

  // קבצים שעלו לענן ב-CloudFiles: הפתק מחזיק רק מזהה. בודקים שהקובץ קיים בשרת.
  function checkFiles(files, out) {
    (Store.get('topics') || []).forEach(function (t) {
      var re = /data-fs(?:img)?="([^"]+)"/g, m, miss = 0;
      while ((m = re.exec(String((t && t.body) || '')))) if (!files.has(m[1])) miss++;
      if (miss) out.problems.push({ key: 'topics', id: String(t.id), kind: 'file-missing', name: nameOf(t), count: miss });
    });
  }

  async function pass(base, onlyTopic) {
    var out = { problems: [], waiting: [], heavy: [], same: {}, queued: false };
    // ממתינים קודם שהתור ייגמר. אם הוא לא נגמר, לא יכול להיות "הכול מסונכרן".
    try { await limit(firebase.firestore().waitForPendingWrites(), QUEUE_MS, 'queue'); } catch (e) { out.queued = true; }

    if (onlyTopic != null) {
      var id = String(onlyTopic);
      var s = await firebase.firestore().doc(base + '/topics/' + id).get({ source: 'server' });
      if (s.metadata.fromCache) throw new Error('from-cache');
      var one = new Map();
      if (s.exists) one.set(id, { data: s.data(), pending: s.metadata.hasPendingWrites });
      compareList('topics', (Store.get('topics') || []).filter(function (t) { return t && String(t.id) === id; }), one,
        live().keys.indexOf('topics') > -1, out);
      return out;
    }

    var lists = ['topics'].concat(keysBy('subcol'));
    // כל הקריאות חייבות להצליח. אחת שנכשלה ⇒ אין תוצאה, ולא תוצאה חלקית שנראית תקינה.
    var got = await Promise.all([readMain(base), readCol(base + '/attachments')]
      .concat(lists.map(function (k) { return readCol(base + '/' + k); })));
    var unsent = live();
    lists.forEach(function (k, i) { compareList(k, Store.get(k), got[i + 2], unsent.keys.indexOf(k) > -1, out); });
    checkFiles(got[1], out);
    var main = got[0], S = window.StoreSchema;
    keysBy('maindoc').forEach(function (k) {
      var l = Store.get(k), c = main.data[k];
      if (c === undefined && (isEmpty(l) || canon(l) === canon(S[k].default))) return;
      var same = canon(l) === canon(c);
      // data/main הוא מסמך אחד: הסימן "ממתין" שלו לא אומר איזה מפתח. מפתח זהה שממתין נתפס ב-queued.
      if (!same) (main.pending || unsent.keys.indexOf(k) > -1 ? out.waiting : out.problems).push({ key: k, kind: 'main' });
      else out.same[k] = 1;
    });
    out.counts = { local: (Store.get('topics') || []).length, cloud: got[2].size };
    return out;
  }

  // מחזיר { status: 'ok' | 'waiting' | 'diff' | 'failed', ... }. לא זורק.
  async function run(opts) {
    opts = opts || {};
    var at = Date.now();
    try {
      var u = window.firebase && firebase.apps.length && firebase.auth().currentUser;
      if (!u) return { status: 'failed', code: 'signed-out', at: at };
      var base = 'users/' + u.uid;
      await Store.ready();
      var r = await limit(pass(base, opts.topicId), READ_MS, 'timeout');
      // הבדל יכול להיות רק שינוי שבדיוק בדרך (כאן או ממכשיר אחר): בודקים שוב לפני שמדווחים
      if (r.problems.length || r.waiting.length || r.queued) {
        await sleep(SETTLE_MS);
        r = await limit(pass(base, opts.topicId), READ_MS, 'timeout');
      }
      var busy = live();
      r.queued = r.queued || busy.busy || busy.keys.length > 0;
      r.at = Date.now();
      r.status = r.problems.length ? 'diff' : (r.waiting.length || r.queued) ? 'waiting' : 'ok';
      return r;
    } catch (e) {
      return { status: 'failed', code: String((e && (e.code || e.message)) || e), at: at };
    }
  }

  window.SyncCheck = { run: run, _compareTopic: compareTopic, _canon: canon };
})();
