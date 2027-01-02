/* מיזוג רשימה מקומית עם רשימה מהענן (window.SyncMerge) — חישוב טהור: לא קורא ולא כותב ל-Store או ל-Firestore.
 * firebase-sync.js קורא לו בכל תשובה מהענן, ומבצע את מה שהוחזר. כללים (החלטות של משה, 1–2.1.2027):
 * 1. השוואה משולשת לכל פריט: מה במכשיר, מה בענן, ומה ראינו בענן בפעם הקודמת (base). כך יודעים מי שינה.
 * 2. השתנה בשני הצדדים ⇒ החדש נשאר בפתק, והישן נשמר לידו כ"עותק מהתנגשות". המזהה של העותק נגזר
 *    מהתוכן, ולכן כל מכשיר ייצר אותו עותק בדיוק, ולא שניים.
 * 3. מחיקה עוברת לענן רק אם יש לה סימון מחיקה (tomb) והפתק לא השתנה מאז. בכל ספק הפתק חוזר.
 * 4. תמונות וקבצים כבדים קיימים רק במכשיר שבו נוספו. עותק-ענן בלי המדיה לא מוחק אותם אף פעם.
 *    ⚠️ לא לצמצם את הבדיקות ל"תמונות בלבד": כך קבצים מצורפים נעלמו בעבר (ARCHITECTURE §6).
 */
(function () {
  'use strict';
  const MAX_DOC_BYTES = 900 * 1024;               // Firestore: 1MB למסמך, עם מרווח
  const CUT = 60000;
  const GIF = 'R0lGODlhAQABAIAAAAAAAP';
  const GIF_SRC = 'src="data:image/gif;base64,R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7"';
  const IMG_RE = /src="data:image\/[^"]{20,}"/g, FILE_RE = /data-content="data:[^"]{20,}"/g;
  const COPY_KEYS = { topics: 'name', notes: 'title' };   // בפתקים ובהערות נשמר עותק; בשאר האוספים החדש מנצח

  const stamp = i => (i && (i.updatedAt || i.createdAt)) || 0;
  const byId = list => new Map((list || []).filter(i => i && i.id != null).map(i => [String(i.id), i]));
  // pageCount תלוי ברוחב המסך: הוא נוסע עם הפתק, אבל הבדל בו לבדו אינו שינוי, וכל מכשיר שומר את שלו
  function sameItem(a, b) {
    if (a === b) return true;
    if (!a || !b || typeof a !== 'object' || typeof b !== 'object' || Array.isArray(a) !== Array.isArray(b)) return false;
    for (const k in a) if (k !== 'pageCount' && !sameItem(a[k], b[k])) return false;
    for (const k in b) if (k !== 'pageCount' && a[k] === undefined && b[k] !== undefined) return false;
    return true;
  }
  // העתק עמוק שחולק את המחרוזות (תמונות לא מוכפלות). המסכים משנים פריטים במקום, ולכן base חייב להיות העתק.
  function copyOf(v) {
    if (Array.isArray(v)) return v.map(copyOf);
    if (!v || typeof v !== 'object' || Object.getPrototypeOf(v) !== Object.prototype) return v;
    const o = {};
    for (const k in v) if (v[k] !== undefined) o[k] = copyOf(v[k]);   // Firestore דוחה undefined
    return o;
  }

  // ── מדיה ──
  const body = t => String((t && t.body) || '');
  const strip = html => html.replace(IMG_RE, GIF_SRC).replace(FILE_RE, 'data-content=""');
  // data-content="" הוא תמיד קובץ חסר: קובץ ענן מסומן ב-data-fs, בלי data-content (media.js)
  const slimForms = html => { const s = strip(html); return s.length > CUT ? [s, s.slice(0, CUT)] : [s]; };
  const isStripped = t => !!t && (t._imgStripped === true || body(t).indexOf(GIF) > -1 || body(t).indexOf('data-content=""') > -1);
  function hasMedia(t) {
    return (body(t).match(IMG_RE) || []).some(s => s.indexOf(GIF) < 0) || body(t).search(FILE_RE) > -1;
  }
  function bytes(o) { try { return new TextEncoder().encode(JSON.stringify(o)).length; } catch (e) { return 0; } }
  // מה שנכתב לענן בפועל: פתק גדול מדי עולה בלי המדיה
  function cloudForm(t) {
    if (bytes(t) <= MAX_DOC_BYTES) return t;
    const slim = Object.assign({}, t, { body: strip(body(t)), _imgStripped: true });
    return bytes(slim) <= MAX_DOC_BYTES ? slim : Object.assign({}, slim, { body: slim.body.slice(0, CUT) });
  }
  // האם הענן כבר מחזיק את הפריט המקומי
  const inCloud = (l, c) => sameItem(l, c) || (isStripped(c) && sameItem(cloudForm(l), c));
  // מחזיר למסמך מהענן את המדיה שיש במכשיר, אם המספר תואם. null = אי אפשר לדעת מה שייך לאן.
  function graft(c, l) {
    const imgs = body(l).match(IMG_RE) || [], files = body(l).match(/data-content="[^"]*"/g) || [];
    const ci = body(c).match(IMG_RE) || [], cf = body(c).match(/data-content="[^"]*"/g) || [];
    if (ci.length !== imgs.length || cf.length !== files.length) return null;
    let i = 0, f = 0;
    const out = Object.assign({}, c, {
      body: body(c).replace(IMG_RE, s => { const m = imgs[i++]; return s.indexOf(GIF) > -1 ? m : s; })
        .replace(/data-content="[^"]*"/g, s => { const m = files[f++]; return s === 'data-content=""' ? m : s; })
    });
    if (!isStripped({ body: out.body })) delete out._imgStripped;
    return out;
  }
  // ההפך: הגרסה המקומית נשלחת, וחסרה בה מדיה שקיימת בענן. משלימים אותה, כדי שלא תימחק משם.
  function refill(l, c) {
    if (!isStripped(l) || !hasMedia(c)) return l;
    const g = graft(l, c);
    return g && g.body !== l.body ? g : l;
  }
  const sameText = (a, b) => isStripped(a) || isStripped(b) ? strip(body(a)) === strip(body(b)) : body(a) === body(b);

  // ── סימון מחיקה ──
  function hash(s) { let h = 5381; for (let i = 0; i < s.length; i++) h = ((h * 33) ^ s.charCodeAt(i)) >>> 0; return h.toString(36); }
  function canon(v) {
    if (Array.isArray(v)) return '[' + v.map(canon).join() + ']';
    if (v && typeof v === 'object') return '{' + Object.keys(v).sort().filter(k => v[k] !== undefined).map(k => k + ':' + canon(v[k])).join() + '}';
    return JSON.stringify(v === undefined ? null : v);
  }
  // הגוף, המיקום ומספר העמודים לא נספרים: הגוף מיוצג ע"י שעת העריכה, והשאר אינם תוכן
  function sign(x) {
    const o = Object.assign({}, x);
    ['order', 'parentId', 'pageCount', '_imgStripped'].forEach(k => delete o[k]);
    if (o.updatedAt) delete o.body;
    return hash(canon(o));
  }
  // זיהוי זול של גרסה: לדעת אם מה שהגיע מהענן כבר נשלח או נראה במכשיר הזה
  const printOf = x => `${stamp(x)}|${sign(x)}|${body(x).length}`;
  const tombOf = x => ({ s: stamp(x), h: sign(x) });
  const tombHolds = (t, c) => stamp(c) < t.s || (stamp(c) === t.s && sign(c) === t.h);

  // ── עותק מהתנגשות ──
  function conflictCopy(key, x) {
    const f = COPY_KEYS[key], d = new Date(stamp(x) || 0), p = n => String(n).padStart(2, '0');
    const when = `${d.getDate()}.${d.getMonth() + 1}.${d.getFullYear()} ${p(d.getHours())}:${p(d.getMinutes())}`;
    const c = Object.assign({}, x, {
      id: `${x.id}-c${hash(strip(body(x)))}`, conflictOf: String(x.id),
      [f]: `עותק מהתנגשות: ${x[f] || 'ללא שם'}, ${when}`
    });
    if (key === 'topics') c.order = (x.order !== undefined ? x.order : (x.createdAt || 0)) + 0.5;
    if (hasMedia(c)) delete c._imgStripped;
    return c;
  }

  // ── שחזור מגיבוי ──
  // אותו תוכן, אלא שהאתר כיווץ מאז את התמונות או העביר אותן לקובצי ענן
  const IMG_TAG = /<img\b[^>]*>/g, srcOf = t => (/ src="([^"]*)"/.exec(t) || [])[1] || '';
  function shrunk(now, then) {
    const a = body(now).match(IMG_TAG) || [], b = body(then).match(IMG_TAG) || [];
    const rest = x => body(x).replace(IMG_TAG, '<img>');
    return a.length === b.length && rest(now) === rest(then) && a.every((t, i) => {
      const s = srcOf(t), old = srcOf(b[i]);
      return s === old || / data-fsimg=/.test(t) || (/^data:image\/(webp|jpeg)/.test(s) && /^data:image/.test(old) && s.length < old.length);
    });
  }
  /* x = הפתק במכשיר, p = אותו פתק בגיבוי. הגיבוי נכנס לפתק, ומה שנכתב אחריו נשמר כעותק מהתנגשות.
   * מחזיר { item, copy } */
  function restore(key, x, p) {
    const newer = stamp(x) >= stamp(p), r = { item: p, copy: null };
    if (newer && sameItem(Object.assign({}, x, { updatedAt: 0 }), Object.assign({}, p, { updatedAt: 0 }))) return { item: x, copy: null };
    // שחזור הוא עריכה של עכשיו. אחרת רענון או מכשיר אחר היו רואים גרסה ישנה ומבטלים אותו
    if (newer && p.updatedAt) r.item = Object.assign({}, p, { updatedAt: Math.max(Date.now(), stamp(x) + 1) });
    if (!(key in COPY_KEYS)) return r;
    const bare = isStripped(p) && hasMedia(x);     // גיבוי ממכשיר שאין בו התמונות, והן נמצאות כאן
    const withBody = b => { r.item = Object.assign({}, r.item, { body: b }); delete r.item._imgStripped; return r; };
    if (sameText(x, p)) return bare ? withBody(x.body) : r;
    if (newer && shrunk(x, p)) return withBody(x.body);
    const full = bare && graft(p, x);
    if (full) withBody(full.body);
    if (newer || (bare && !full)) r.copy = conflictCopy(key, x);
    return r;
  }

  /* o: { key, local, cloud, base: Map|undefined, unseen(id, c) — הפתק שוחזר אחרי קריסה באמצע הקלדה, והמשתמש לא ראה את c, own(id, c) — האם המכשיר הזה כבר שלח או ראה את הגרסה c, tombs: {id: tomb}, first, gone: Set של פתקים שהשרת אישר שאינם }
   * מחזיר { items, push: האם יש מה לשלוח, clear: סימוני מחיקה שפג תוקפם, foreign: [id] שהתחלפו בגרסת הענן, copies: [עותקים חדשים],
   * doubt: [id] שחסרים בתשובה מהענן. הם נשארים במכשיר עד שהשרת מאשר שנמחקו } */
  function merge(o) {
    const { key, local, cloud, tombs, own } = o, base = o.base || new Map();
    const mine = byId(local), theirs = byId(cloud), out = new Map();
    const r = { push: false, clear: [], foreign: [], copies: [], doubt: [] }, kept = new Set();
    const keepBoth = key in COPY_KEYS;

    function addCopy(x) {
      const c = conflictCopy(key, x);
      if (mine.has(c.id) || theirs.has(c.id) || out.has(c.id) || tombs[c.id]) return;
      out.set(c.id, c); r.copies.push(c); r.push = true;
    }
    function take(id, l, c, b) {                    // גרסת הענן נכנסת לפתק, בלי לאבד מדיה או טקסט שקיימים רק כאן
      let v = c;
      if (keepBoth && b && b._imgStripped && body(b).length === CUT && strip(body(l)).length > CUT) addCopy(l);
      if (l && isStripped(c) && hasMedia(l)) {
        v = graft(c, l);
        if (!v) { v = c; if (keepBoth) addCopy(l); else v = l; }
      }
      r.foreign.push(id);
      if (l && v !== l && l.pageCount !== undefined) v = Object.assign({}, v, { pageCount: l.pageCount });
      return v;
    }
    function keep(id, l, c, b) {                    // הגרסה המקומית נשארת ונשלחת
      const v = refill(l, c);
      r.push = true;
      if (v !== l) r.foreign.push(id);
      else if (!b && keepBoth && isStripped(l) && hasMedia(c) && !graft(l, c)) addCopy(c);
      return v;
    }
    function both(id, l, c, b) {
      if (inCloud(l, c)) return l;
      const unseen = !!o.unseen && o.unseen(id, c);
      const there = unseen || (b ? !sameItem(c, b) && !own(id, c) : !own(id, c));
      // בטעינה, גרסה מקומית ישנה ממה שכבר ראינו בענן היא שמירה שלא הושלמה, ולא עריכה
      const here = unseen || !b || (!inCloud(l, b) && !(o.first && stamp(l) < stamp(b)));
      if (!there) {
        if (here || stamp(l) > stamp(c)) return keep(id, l, c, b);
        return take(id, l, c, b);
      }
      if (b && !here && stamp(c) >= stamp(b)) return take(id, l, c, b);
      // השתנה בשני הצדדים, או שגרסה ישנה דרסה בענן גרסה חדשה
      const localWins = stamp(l) >= stamp(c);
      // בלי base אי אפשר לדעת אם זו התנגשות או מכשיר שלא עודכן: החדש נשאר, בלי עותק
      if ((b || unseen) && keepBoth && !sameText(l, c)) addCopy(localWins ? (isStripped(c) && hasMedia(l) && graft(c, l)) || c : l);
      if (localWins) return keep(id, l, c, b);
      return take(id, l, c, b);
    }

    mine.forEach((l, id) => {
      const c = theirs.get(id), b = base.get(id);
      if (c) { out.set(id, both(id, l, c, b)); return; }
      const sure = !!o.gone && o.gone.has(id);
      if (b && (inCloud(l, b) || ((o.first || sure) && stamp(l) < stamp(b)))) {   // לא השתנה כאן: כנראה נמחק במכשיר אחר
        if (!sure) { r.doubt.push(id); out.set(id, l); }
        return;
      }
      out.set(id, l); kept.add(id); r.push = true;
    });
    theirs.forEach((c, id) => {
      if (mine.has(id)) return;
      const t = tombs[id], b = base.get(id);
      if (t) {
        if (tombHolds(t, c) && (!b || sameItem(c, b) || own(id, c))) { r.push = true; return; }
        r.clear.push(id); kept.add(id);
      }
      let v = c;                                    // עותק שנוצר במכשיר אחר מהגרסה שלנו: המדיה נמצאת כאן
      if (c.conflictOf && isStripped(c)) {
        const l = mine.get(String(c.conflictOf));
        if (l && hasMedia(l) && strip(body(l)) === body(c)) v = Object.assign({}, c, { body: l.body });
      }
      out.set(id, v);
    });

    // פתק שנשאר או חזר חייב להיות נגיש בעץ: מחזירים גם את הפתקים שמעליו
    if (key === 'topics') kept.forEach(id => {
      const seen = new Set();
      let x = out.get(id);
      while (x && x.parentId != null && !seen.has(x.id)) {
        seen.add(x.id);
        const pid = String(x.parentId);
        if (!out.has(pid)) {
          const p = theirs.get(pid) || mine.get(pid) || base.get(pid);
          if (!p) break;
          out.set(pid, p); r.push = true;
          if (tombs[pid]) r.clear.push(pid);
        }
        x = out.get(pid);
      }
    });
    r.items = [...out.values()];
    return r;
  }

  window.SyncMerge = { merge, byId, stamp, sameItem, copyOf, cloudForm, inCloud, tombOf, tombHolds, printOf, sameText, conflictCopy, restore, refill, isStripped, slimForms };
})();
