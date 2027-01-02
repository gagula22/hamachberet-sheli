(function () {
  'use strict';
  // ─────────────────────────────────────────────────────────────────────────
  // UndoDelete — מחיקה מרשימה עם "ביטול" לכמה שניות (משימות, מטרות, תקציב).
  //   remove(key, id, { one: 'המשימה נמחקה', many: 'משימות נמחקו' })
  // המחיקה עצמה מיידית, דרך Store.set, עם סימון מחיקה כרגיל (ARCHITECTURE §5ד).
  // ⚠️ פריט ששוחזר מקבל updatedAt חדש. הוא חייב להיות שונה ממה שנמחק: פריט זהה נראה לסנכרון כמו פריט שנמחק
  //    במכשיר אחר, והוא היה יורד שוב.
  // ─────────────────────────────────────────────────────────────────────────
  var WAIT = 6000;
  var batch = [], timer = null;   // כל המחיקות מאז שההודעה הופיעה: "ביטול" אחד מחזיר את כולן
  var same = function (id) { return function (x) { return String(x.id) === String(id); }; };

  function remove(key, id, words) {
    var list = Store.get(key) || [], at = list.findIndex(same(id));
    if (at < 0) return;
    if (batch.length && batch[0].key !== key) batch = [];
    batch.push({
      key: key, item: list[at], at: at, before: at ? list[at - 1].id : null,
      quad: key === 'todos' ? (Store.get('eisenhower') || {})[id] : undefined   // המטריצה מוחקת שיוך של משימה שאיננה
    });
    Store.set(key, list.filter(function (x) { return String(x.id) !== String(id); }));
    clearTimeout(timer);
    timer = setTimeout(function () { batch = []; }, WAIT);
    App.toast(batch.length > 1 ? batch.length + ' ' + words.many : words.one, { label: 'ביטול', run: undo, ms: WAIT });
  }

  function undo() {
    var back = batch.reverse();
    batch = [];
    clearTimeout(timer);
    if (!back.length) return;
    // שדה שנמצא באמצע עריכה נשמר לפני שהמסך מצויר מחדש
    if (document.activeElement && document.activeElement.blur) document.activeElement.blur();
    var key = back[0].key, list = (Store.get(key) || []).slice(), quads = Object.assign({}, Store.get('eisenhower')), moved = false;
    back.forEach(function (b) {
      if (list.some(same(b.item.id))) return;    // כבר חזר ממכשיר אחר: לא מכפילים
      var prev = b.before === null ? -1 : list.findIndex(same(b.before));
      var at = b.before === null ? 0 : prev > -1 ? prev + 1 : Math.min(b.at, list.length);
      list.splice(at, 0, Object.assign({}, b.item, { updatedAt: Math.max(Date.now(), (b.item.updatedAt || 0) + 1) }));
      if (b.quad && !quads[b.item.id]) { quads[b.item.id] = b.quad; moved = true; }
    });
    Store.set(key, list);
    if (moved) Store.set('eisenhower', quads);
    App.redraw();
  }

  window.UndoDelete = { remove: remove };
})();
