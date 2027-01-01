(function () {
  'use strict';
  // ─────────────────────────────────────────────────────────────────────────
  // Lazy — טעינה לפי לחיצה (P-01, 15.12.2026).
  //
  // הבעיה: עד היום index.html טען ~130 קבצי JS בכל פתיחה, גם כשרואים רק את
  // לוח הבקרה. במחשב חלש זה העמיס על המעבד ועל הזיכרון.
  //
  // הפתרון: רשימת הקבוצות (window.LAZY_GROUPS) והמיפוי עמוד→קבוצה
  // (window.LAZY_ROUTES) כתובים ב-index.html (שם גם מקפיצים ?v=N, כמו תמיד).
  // הקובץ הזה מתקין "ממלא-מקום" לכל עמוד עצל: בפעם הראשונה שנכנסים לעמוד,
  // ממלא-המקום טוען את הקבוצה (קודם התלויות שלה), ואז מצייר את העמוד האמיתי.
  // מהפעם השנייה — העמוד האמיתי נקרא ישירות, בלי עיכוב.
  //
  // עובד גם בתוך המרכז היומי (hub/bundle), שקורא ל-App._routes[id] ישירות —
  // הוא פשוט מקבל את ממלא-המקום, שמצייר לתוך אותו מיכל.
  //
  // ⚠️ לסוכן הבא: קובץ חדש של עמוד עצל = שורה בקבוצה שלו ב-LAZY_GROUPS
  // (index.html), לא תגית <script>. קובץ שהשתנה = הקפצת ?v= באותה שורה.
  // window.Lazy.load('<group>') — טעינה ידנית מקוד אחר (מחזיר Promise).
  // ─────────────────────────────────────────────────────────────────────────

  var GROUPS = window.LAZY_GROUPS || {};
  var ROUTES = window.LAZY_ROUTES || {};
  var doneGroups = {};     // קבוצות שנטענו במלואן
  var pendingGroups = {};  // קבוצה → Promise בזמן טעינה
  var doneFiles = {};      // קובץ שכבר רץ — לא מריצים פעמיים (גם אחרי ניסיון חוזר)

  // הורדה בלבד, בלי הרצה. אם קובץ אחד נכשל (רשת איטית/נופלת) — שום קובץ בקבוצה לא רץ,
  // ולכן "נסה שוב" מתחיל נקי. בלי זה הקבצים שאחרי החסר היו רצים בלעדיו ונשארים שבורים עד רענון.
  // fetch ולא <link rel=preload>: כרום זוכר preload שנכשל, והניסיון החוזר היה נכשל תמיד.
  // ההרצה עצמה לוקחת אחר כך את הקובץ מהמטמון (SW / HTTP), בלי הורדה שנייה.
  function download(src) {
    return fetch(src).then(function (r) {
      if (!r.ok) throw new Error('download failed: ' + src + ' (' + r.status + ')');
      return r.arrayBuffer();
    });
  }

  // כל הקבצים של קבוצה כולל התלויות שלה, תלויות קודם, בלי כפילויות.
  function allFiles(name, out) {
    var g = GROUPS[name];
    if (!g) return out;
    (g.deps || []).forEach(function (d) { allFiles(d, out); });
    (g.files || []).forEach(function (f) { if (out.indexOf(f) < 0) out.push(f); });
    return out;
  }

  function injectFiles(files) {
    var todo = files.filter(function (f) { return !doneFiles[f]; });
    if (!todo.length) return Promise.resolve();
    // async=false: ההורדה במקביל, אבל ההרצה לפי הסדר ברשימה (כמו תגיות רגילות).
    return Promise.all(todo.map(function (src) {
      return new Promise(function (resolve, reject) {
        var s = document.createElement('script');
        s.src = src;
        s.async = false;
        s.onload = function () { doneFiles[src] = true; resolve(); };
        s.onerror = function () { s.remove(); reject(new Error('load failed: ' + src)); };
        document.body.appendChild(s);
      });
    }));
  }

  function load(name) {
    if (doneGroups[name]) return Promise.resolve();
    if (pendingGroups[name]) return pendingGroups[name];
    var g = GROUPS[name];
    if (!g) return Promise.reject(new Error('unknown lazy group: ' + name));
    var missing = allFiles(name, []).filter(function (f) { return !doneFiles[f]; });
    var p = Promise.all(missing.map(download))
      .then(function () { return Promise.all((g.deps || []).map(load)); })
      .then(function () { return injectFiles(g.files || []); })
      .then(function () { doneGroups[name] = true; delete pendingGroups[name]; });
    pendingGroups[name] = p.catch(function (e) { delete pendingGroups[name]; throw e; });
    return pendingGroups[name];
  }

  function currentRoute() {
    return ((location.hash || '#/dashboard').replace(/^#\//, '').split('/')[0]) || 'dashboard';
  }

  function msg(root, html) {
    root.innerHTML = '';
    var d = document.createElement('div');
    d.className = 'empty-state lazy-state';
    d.innerHTML = html;
    root.appendChild(d);
    return d;
  }

  function makeStub(id, group, eagerFn) {
    function stub(root, sub) {
      var args = arguments;
      // הקבוצה כבר נטענה (למשל דרך עמוד אחר שתלוי בה) — מציירים מיד, בלי הבהוב.
      if (doneGroups[group]) { var f0 = realFn(); return f0 ? f0.apply(null, args) : msg(root, 'החלק הזה עוד בהכנה…'); }
      var token = {};
      root.__lazyToken = token;
      var t = setTimeout(function () {   // מציגים "טוען" רק אם הטעינה איטית (בלי הבהוב)
        if (stillWanted(root, token)) msg(root, '⏳ טוען…');
      }, 150);
      load(group).then(function () {
        clearTimeout(t);
        if (!stillWanted(root, token)) return;
        var fn = realFn();
        root.innerHTML = '';
        if (fn) fn.apply(null, args);
        else msg(root, 'החלק הזה עוד בהכנה…');
      }).catch(function (e) {
        clearTimeout(t);
        console.warn('[Lazy]', e);
        if (!stillWanted(root, token)) return;
        var d = msg(root, 'לא הצלחתי לטעון את העמוד — בדוק חיבור לאינטרנט.<br><br>');
        var b = document.createElement('button');
        b.className = 'btn';
        b.type = 'button';
        b.textContent = 'נסה שוב';
        b.addEventListener('click', function () { stub.apply(null, args); });
        d.appendChild(b);
      });
    }
    function realFn() {
      var fn = App._routes[id];
      if (fn === stub) { fn = eagerFn; App._routes[id] = eagerFn; }  // עמוד שנרשם מראש, רק התלויות שלו עצלות
      return fn;
    }
    function stillWanted(root, token) {
      if (!root.isConnected || root.__lazyToken !== token) return false;
      // ב-#view: רק אם המשתמש עדיין באותו עמוד (לא עבר לעמוד אחר בזמן הטעינה)
      if (root.id === 'view' && currentRoute() !== id) return false;
      return true;
    }
    return stub;
  }

  function install() {
    if (!window.App) return;
    Object.keys(ROUTES).forEach(function (id) {
      var group = ROUTES[id];
      if (!GROUPS[group]) { console.warn('[Lazy] route without group:', id); return; }
      App._routes[id] = makeStub(id, group, App._routes[id]);
    });
  }

  window.Lazy = {
    load: load,
    loaded: function (name) { return !!doneGroups[name]; },
    install: install
  };
})();
