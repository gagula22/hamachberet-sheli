(function () {
  'use strict';
  // ─────────────────────────────────────────────────────────────────────────
  // SiteSearch — חיפוש בכל התוכן של האתר (P-61). קריאה בלבד מה-Store.
  //   prepare(done)  — מכין את הטקסט של הפתקים במנות קצרות, ואז קורא ל-done
  //   find(q)        — [{ type, icon, title, path, text, open }] לפי סוג, כל מילות החיפוש חייבות להופיע
  //   stems(q)       — אותו חיפוש בלי תחיליות וסיומות, כשאין התאמה מדויקת
  //   parts(s, q)    — פירוק לטקסט מודגש/רגיל · snippet(text, q) — קטע סביב ההתאמה
  //   textOf(item)   — טקסט נקי של פתק, משמש גם את מנוע העוזר
  // ⚠️ תמונות שבתוך הפתקים לא נטענות: המדיה יורדת מהמחרוזת לפני הניתוח, והניתוח ב-template ולא ב-div.
  // ⚠️ open() חייב לפתוח בדיוק את הפריט שנמצא. מסך חדש ⇒ גם דרך לפתוח אותו על הפריט.
  // ─────────────────────────────────────────────────────────────────────────
  var SLICE = 12;          // אלפיות שנייה של הכנה ברצף, כדי שמחשב חלש לא ייתקע בזמן שמקלידים
  var _texts = new Map();  // מזהה → { body, text, low }

  // בלי ניקוד, וגרשיים מכל סוג נחשבים אותו תו. האורך נשמר מרגע שהניקוד ירד, ולכן מיקום ההתאמה תקף גם להדגשה
  function clean(s) { return String(s == null ? '' : s).replace(/[֑-ׇ]/g, '').replace(/\s+/g, ' ').trim(); }
  function fold(s) { return s.replace(/[A-Z]/g, function (c) { return c.toLowerCase(); }).replace(/[״“”]/g, '"').replace(/[׳’‘`]/g, "'"); }
  function words(q) { return fold(clean(q)).split(' ').filter(Boolean); }
  // השורש המשוער של כל מילה, לחיפוש שלא מצא התאמה מדויקת: בלי אות שימוש בהתחלה ובלי הסיומת ("לפגישתי" ⇒ "פגיש")
  function stems(q) {
    return words(q).map(function (w) {
      var s = w.length > 4 && /^[ובלכמהש]/.test(w) ? w.slice(1) : w;
      return s.length > 4 ? s.slice(0, Math.max(4, s.length - 2)) : s;
    }).join(' ');
  }

  function plain(html) {
    if (!html) return '';
    if (html.indexOf('<') < 0 && html.indexOf('&') < 0) return clean(html);
    var t = document.createElement('template');
    t.innerHTML = html.replace(/="data:[^"]*"/g, '=""')
      .replace(/<(style|script)\b[\s\S]*?<\/\1>/gi, ' ')
      .replace(/<(?=\/?(?:p|div|li|ul|ol|h[1-6]|td|th|tr|table|br|hr|blockquote|figure|figcaption|pre)\b)/gi, ' <');
    return clean(t.content.textContent);
  }
  function entry(kind, x) {
    var k = kind + x.id, c = _texts.get(k), body = x.body || '';
    if (!c || c.body !== body) {
      var text = plain(body);
      c = { body: body, text: text, low: fold(text) };
      _texts.set(k, c);
    }
    return c;
  }
  function textOf(x) { return entry(x.name !== undefined ? 't' : 'n', x).text; }
  function list(key) { var v = Store.get(key); return Array.isArray(v) ? v.filter(Boolean) : []; }
  function map(key) { var v = Store.get(key); return v && typeof v === 'object' ? v : {}; }

  // ── הכנה במנות ───────────────────────────────────────────────────────────
  var _run = 0;
  function prepare(done) {
    var run = ++_run, jobs = list('topics').map(function (t) { return ['t', t]; })
      .concat(list('notes').map(function (n) { return ['n', n]; })), i = 0;
    var keep = new Set(jobs.map(function (j) { return j[0] + j[1].id; }));
    _texts.forEach(function (v, k) { if (!keep.has(k)) _texts.delete(k); });   // פתק שנמחק לא נשאר בזיכרון
    (function step() {
      if (run !== _run) return;          // התחילה הכנה חדשה יותר
      var end = performance.now() + SLICE;
      while (i < jobs.length && performance.now() < end) { entry(jobs[i][0], jobs[i][1]); i++; }
      if (i < jobs.length) setTimeout(step, 0); else done();
    })();
  }

  // ── פתיחה ────────────────────────────────────────────────────────────────
  function go(route) {
    if (location.hash === '#/' + route) App.render(); else location.hash = '#/' + route;
  }
  // מסך עצל נטען לפני שאומרים לו מה להציג. אם הטעינה נכשלה, המסך עצמו מציג "נסה שוב"
  function goWith(group, route, prep, text) {
    var then = function () { go(route); reveal(text); };
    (window.Lazy ? Lazy.load(group) : Promise.resolve()).then(prep).then(then, then);
  }
  // גלילה לפריט עצמו, בלי לשנות את מראה המסך
  function reveal(text) {
    var want = clean(text), tries = 0;
    if (!want) return;
    (function look() {
      var hit = [].slice.call(document.querySelectorAll('#view input, #view textarea, #view *')).filter(function (e) {
        if (e.tagName === 'INPUT' || e.tagName === 'TEXTAREA') return clean(e.value) === want;
        return !e.children.length && clean(e.textContent) === want;
      })[0];
      if (hit) { hit.scrollIntoView({ block: 'center' }); return; }
      if (++tries < 25) setTimeout(look, 120);
    })();
  }
  function openNote(n) {
    try { sessionStorage.setItem('openNoteId', n.id); } catch (e) {}
    go('notes');
  }

  function day(key) {
    var d = new Date(key + 'T12:00');
    return isNaN(d) ? '' : d.toLocaleDateString('he-IL', { weekday: 'long', day: 'numeric', month: 'long',
      year: d.getFullYear() === new Date().getFullYear() ? undefined : 'numeric' });
  }

  // ── מקורות ───────────────────────────────────────────────────────────────
  function topicPath(t, byId) {
    var out = [], seen = {}, p = byId[t.parentId];
    while (p && !seen[p.id]) { seen[p.id] = 1; out.unshift(p.name || 'ללא שם'); p = byId[p.parentId]; }
    return out.join(' › ');
  }
  function sources() {
    var out = [];
    function add(type, icon, title, path, text, at, open, low) {
      title = clean(title); path = clean(path);
      if (low === undefined) text = clean(text);
      out.push({ type: type, icon: icon, title: title, path: path, text: text, at: at || 0, open: open,
        lowTitle: fold(title), low: fold(path) + ' ' + (low === undefined ? fold(text) : low) });
    }
    var byId = {};
    list('topics').forEach(function (t) { byId[t.id] = t; });
    list('topics').forEach(function (t) {
      var e = entry('t', t);
      add('מחברת', '📓', t.name || 'ללא שם', topicPath(t, byId), e.text, t.updatedAt || t.createdAt, function () { TopicOpen.open(t.id, t.name); },
        e.low + ' ' + fold(clean((t.tags || []).join(' '))));
    });
    list('notes').forEach(function (n) {
      var e = entry('n', n);
      add('הערות', '📝', n.title || 'הערה בלי כותרת', '', e.text, n.updatedAt || n.createdAt, function () { openNote(n); }, e.low);
    });

    list('tasks').forEach(function (t) {
      add('יומן', '📅', t.text, day(t.date) + (t.done ? ' · בוצעה' : ''), '', Date.parse(t.date), function () {
        goWith('calendar', 'calendar/weekly', function () { WeeklyView.show(t.date); }, t.text);
      });
    });
    var slots = map('slots');
    Object.keys(slots).forEach(function (key) {
      var s = slots[key] || {};
      function slot(text, where) {
        if (!text || typeof text !== 'string') return;
        add('יומן', '📅', text, day(key) + ' · ' + where, '', Date.parse(key), function () {
          goWith('calendar', 'calendar/daily', function () { DailyView.show(key); }, text);
        });
      }
      Object.keys(s).forEach(function (h) { if (/^\d+$/.test(h)) slot(s[h], ('0' + h).slice(-2) + ':00'); });
      (Array.isArray(s.__top) ? s.__top : []).forEach(function (x) { slot(x, '3 המשימות הכי חשובות'); });
      slot(s.__notes, 'הערות ליום');
    });

    list('todos').forEach(function (t) {
      add('משימות', t.done ? '☑️' : '✅', t.text, t.done ? 'בוצעה' : 'פתוחה', '', t.updatedAt, function () { go('todos'); reveal(t.text); });
    });
    list('goals').forEach(function (g) {
      add('מטרות', '🎯', g.text, g.done ? 'הושגה' : 'פתוחה', '', g.updatedAt, function () { go('goals'); reveal(g.text); });
    });
    (Array.isArray(Store.get('habits')) ? Store.get('habits') : []).forEach(function (h) {
      add('הרגלים', '🌱', h.name, '', '', 0, function () { go('habits'); reveal(h.name); });
    });
    list('transactions').forEach(function (t) {
      var sum = (t.type === 'inc' ? '+' : '−') + '₪' + (t.amount || 0);
      add('תקציב', t.type === 'inc' ? '💰' : '💸', t.note || t.category, [sum, t.category, t.date || 'בלי תאריך'].join(' · '), '', Date.parse(t.date),
        function () { goWith('life', 'budget', function () { BudgetView.show(t.date); }, t.note || t.category); });
    });
    var reviews = map('weeklyReviews'), names = { good: 'מה הלך טוב', bad: 'מה לא הלך טוב', improve: 'מה לשפר' };
    Object.keys(reviews).forEach(function (k) {
      var r = reviews[k] || {};
      Object.keys(names).forEach(function (f) {
        var text = plain(r[f]);
        if (text) add('סקירה שבועית', '🧭', names[f] + ', השבוע של ' + day(k), '', text, Date.parse(k), function () {
          goWith('weekly-review', 'weekly-review', function () { WeeklyReviewView.show(k); });
          setTimeout(function () { revealWeek(k); }, 50);
        });
      });
    });
    var mood = map('mood');
    Object.keys(mood).forEach(function (k) {
      var at = k.replace(/:note$/, '');
      if (at !== k && mood[k]) add('מצב רוח', '💭', mood[k], day(at), '', Date.parse(at), function () { go('mood'); });
    });
    list('readingList').forEach(function (r) {
      add('רשימת קריאה', '🔖', r.title || r.url, [r.tag, r.url].filter(Boolean).join(' · '), '', r.createdAt, function () { goWith('knowledge', 'readinglist', function () { ReadingListView.show(r); }, r.title); });
    });
    list('flashcards').forEach(function (c) {
      add('כרטיסיות', '🧠', c.q, '', c.a, 0, function () { go('flashcards'); reveal(c.q); });
    });
    list('prompts').forEach(function (p) {
      add('פרומטים', '📋', p.title, p.skill, p.body, 0, function () { go('prompts'); reveal(p.title); });
    });
    return out;
  }
  function revealWeek(k) {
    var tries = 0;
    (function look() {
      var w = document.querySelector('#view [data-week="' + k + '"]');
      if (w) { w.scrollIntoView({ block: 'start' }); return; }
      if (++tries < 25) setTimeout(look, 120);
    })();
  }

  // ── חיפוש ────────────────────────────────────────────────────────────────
  // ציון: כותרת זהה, כותרת שמתחילה בחיפוש, כל המילים בכותרת, והיתר
  function score(d, ws, all) {
    if (d.lowTitle === all) return 4;
    if (d.lowTitle.indexOf(all) === 0) return 3;
    return ws.every(function (w) { return d.lowTitle.indexOf(w) > -1; }) ? 2 : 1;
  }
  function find(q) {
    var ws = words(q), all = ws.join(' ');
    if (!ws.length) return [];
    var hits = sources().filter(function (d) {
      return ws.every(function (w) { return d.lowTitle.indexOf(w) > -1 || d.low.indexOf(w) > -1; });
    });
    var best = {};
    hits.forEach(function (d) { d.score = score(d, ws, all); best[d.type] = Math.max(best[d.type] || 0, d.score); });
    var order = [];
    hits.forEach(function (d) { if (order.indexOf(d.type) < 0) order.push(d.type); });
    return hits.sort(function (a, b) {
      return best[b.type] - best[a.type] || order.indexOf(a.type) - order.indexOf(b.type) || b.score - a.score || (b.at || 0) - (a.at || 0);
    });
  }

  function parts(s, q) {
    var low = fold(s), ws = words(q), marks = [], out = [], at = 0;
    ws.forEach(function (w) { for (var i = low.indexOf(w); i > -1; i = low.indexOf(w, i + w.length)) marks.push([i, i + w.length]); });
    marks.sort(function (a, b) { return a[0] - b[0]; }).forEach(function (m) {
      if (m[1] <= at) return;
      var from = Math.max(m[0], at);
      if (from > at) out.push({ t: s.slice(at, from) });
      out.push({ t: s.slice(from, m[1]), hit: true });
      at = m[1];
    });
    if (at < s.length) out.push({ t: s.slice(at) });
    return out;
  }
  function snippet(text, q) {
    var low = fold(text), at = -1;
    words(q).some(function (w) { at = low.indexOf(w); return at > -1; });
    if (at < 0) return text.slice(0, 110);
    var from = Math.max(0, at - 30);
    if (from) from = text.indexOf(' ', from) + 1 || from;
    if (from > at) from = at;
    return (from ? '…' : '') + text.slice(from, at + 110);
  }

  window.SiteSearch = { prepare: prepare, find: find, parts: parts, snippet: snippet, textOf: textOf, stems: stems };
})();
