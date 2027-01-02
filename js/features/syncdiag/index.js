/* כפתור "🔬 אבחון ענן" והחלון שלו — קריאה בלבד, לא כותב כלום בענן או במכשיר.
 * ההשוואה עצמה ב-compare.js (window.SyncCheck). כאן רק הצגה בעברית פשוטה.
 */
(function () {
  'use strict';
  var LABEL = {
    topics: 'פתקים במחברת', notes: 'הערות', tasks: 'משימות', todos: 'מטלות', goals: 'יעדים', transactions: 'תקציב',
    customTemplates: 'תבניות', readingList: 'רשימת קריאה', flashcards: 'כרטיסיות', trips: 'טיולים', prompts: 'פרומפטים',
    mood: 'מצב רוח', water: 'מים', sleep: 'שינה', slots: 'לוח זמנים', settings: 'הגדרות', habits: 'הרגלים',
    eisenhower: 'מטריצת אייזנהאואר', weeklyReviews: 'סיכומי שבוע'
  };
  var PUSH = 'השאר את הדף פתוח ולחץ על ☁️ למעלה. אחר כך בדוק שוב.';
  var GROUPS = [
    { kinds: ['cloud-missing'], title: 'חסר בענן', text: 'קיים רק במכשיר הזה.', act: PUSH },
    { kinds: ['local-missing'], title: 'חסר במכשיר הזה', text: 'קיים בענן ולא מופיע כאן.', act: 'רענן את הדף ובדוק שוב.' },
    { kinds: ['diff', 'main'], title: 'התוכן שונה' },
    { kinds: ['cut'], title: 'רק חלק מהטקסט נמצא בענן', text: 'הפתק ארוך מדי, והענן שמר רק את ההתחלה שלו.',
      act: 'אל תמחק אותו מהמכשיר שבו הוא מלא. חלק אותו שם לשני פתקים, ואז בדוק שוב.' },
    { kinds: ['file-missing'], title: 'קובץ או תמונה חסרים בענן', text: 'הטקסט הושווה, אבל הקובץ המצורף לא נמצא בשרת.',
      act: 'פתח את הפתק במכשיר שבו צירפת את הקובץ, וצרף אותו שוב.' },
    { kinds: ['noid'], title: 'לא יכול לעלות לענן', text: 'לפריט חסר מזהה פנימי.', act: 'העתק את התוכן לפריט חדש ומחק את הישן.' }
  ];

  function el(t, a, c) { return App.el(t, a || {}, c || []); }
  function bdi(s) { return el('bdi', {}, String(s)); }
  function when(ms) {
    if (!ms) return '';
    var d = new Date(ms), now = new Date();
    var t = d.toLocaleTimeString('he-IL', { hour: '2-digit', minute: '2-digit' });
    return Store.dateKey(d) === Store.dateKey(now) ? 'נערך היום, ' + t : 'נערך ב־' + d.toLocaleDateString('he-IL') + ', ' + t;
  }
  function gap(ms) {
    var m = Math.round(ms / 60000), h = Math.round(m / 60), d = Math.round(h / 24);
    if (m < 1) return 'בפחות מדקה';
    if (m < 60) return m === 1 ? 'בדקה' : 'ב־' + m + ' דקות';
    if (h < 24) return h === 1 ? 'בשעה' : h === 2 ? 'בשעתיים' : 'ב־' + h + ' שעות';
    return d === 1 ? 'ביום' : d === 2 ? 'ביומיים' : 'ב־' + d + ' ימים';
  }
  function note(p) {
    if (p.kind === 'diff') {
      return p.newer === 'local' ? 'המכשיר הזה חדש יותר, ' + gap(p.gap)
        : p.newer === 'cloud' ? 'הענן חדש יותר, ' + gap(p.gap) : 'אי אפשר לדעת מי חדש יותר';
    }
    if (p.kind === 'main') return 'לא זהה לענן';
    return when(p.at);
  }
  function rows(list) {
    return el('ul', {}, list.map(function (p) {
      var name = p.name || LABEL[p.key], extra = note(p);
      if (p.name && p.key && p.key !== 'topics') extra = LABEL[p.key] + (extra ? ' · ' + extra : '');
      return el('li', {}, [el('b', { dir: 'auto' }, name), el('span', {}, extra)]);
    }));
  }
  function section(title, text, list, act) {
    return el('section', {}, [el('h3', {}, title), text ? el('p', {}, text) : null, list,
      act ? el('p', { class: 'sd-act' }, [el('b', {}, 'מה לעשות: '), act]) : null]);
  }
  function diffAct(list) {
    var has = function (n) { return list.some(function (p) { return p.kind === 'diff' && p.newer === n; }); };
    var s = [];
    if (has('local')) s.push('אם המכשיר חדש יותר, לחץ על ☁️ למעלה.');
    if (has('cloud')) s.push('אם הענן חדש יותר, רענן את הדף. אל תלחץ לפני כן על ״בדוק והעלה לענן״, כי הוא ישלח את הגרסה הישנה.');
    if (has(null)) s.push('אם לא ידוע מי חדש יותר, העתק את התוכן לצד והשווה בין המכשירים.');
    if (list.some(function (p) { return p.kind === 'main'; })) s.push('בנתונים בלי שעת עריכה, השווה בין המכשירים לפני שמשנים.');
    return s.join(' ');
  }
  function plural(n, one, many) { return n === 1 ? one : n + ' ' + many; }

  function head(r) {
    if (r.status === 'failed') {
      return r.code === 'signed-out'
        ? ['calm', 'לא הצלחתי לבדוק', 'אתה לא מחובר לחשבון, ולכן שום דבר לא הושווה.']
        : ['calm', 'לא הצלחתי לבדוק', 'הקריאה מהענן נכשלה או נקטעה באמצע, ולכן אין תוצאה. זה לא אומר שחסר משהו.'];
    }
    var same = r.same.topics || 0;
    if (r.status === 'ok') {
      return ['ok', 'הכול מסונכרן', 'הסנכרון אומת: התוכן של ' + plural(same, 'פתק אחד', 'פתקים') + ' ושל שאר הנתונים הושווה לשרת, והוא זהה.'];
    }
    if (r.status === 'waiting') {
      return ['warn', r.waiting.length ? plural(r.waiting.length, 'שינוי אחד עוד לא הגיע לענן', 'שינויים עוד לא הגיעו לענן') : 'יש שינויים שעוד לא הגיעו לענן',
        'ההודעה ״הסנכרון אומת״ תופיע רק אחרי שהם יגיעו. כל השאר הושווה והוא זהה.'];
    }
    var ids = {};
    r.problems.forEach(function (p) { if (p.key === 'topics') ids[p.id || p.name] = 1; });
    var t = Object.keys(ids).length, o = r.problems.filter(function (p) { return p.key !== 'topics'; }).length;
    var title = t ? plural(t, 'פתק אחד לא זהה לענן', 'פתקים לא זהים לענן') : plural(o, 'פריט אחד לא זהה לענן', 'פריטים לא זהים לענן');
    return ['bad', title, (t && o ? 'ועוד ' + plural(o, 'פריט אחד', 'פריטים') + ' משאר הנתונים. ' : '') +
      plural(same, 'פתק אחד הושווה והוא זהה', 'פתקים הושוו והם זהים') + '. הבדיקה לא שינתה כלום.'];
  }

  function body(r) {
    var out = [];
    if (r.status === 'failed') {
      if (r.code !== 'signed-out') out.push(section('מה ידוע כרגע', 'הפתקים שמורים במכשיר הזה. לא ידוע אם הם זהים לענן.', null,
        'בדוק שיש אינטרנט ונסה שוב. אם זה קורה רק במחשב אחד, ייתכן שהרשת או חוסם פרסומות שם חוסמים את הענן.'));
    } else {
      GROUPS.forEach(function (g) {
        var list = r.problems.filter(function (p) { return g.kinds.indexOf(p.kind) > -1; });
        if (list.length) out.push(section(g.title, g.text, rows(list), g.act || diffAct(list)));
      });
      if (r.waiting.length || r.queued) {
        out.push(section('ממתין לשליחה', r.waiting.length ? 'השינויים שמורים במכשיר הזה.' : 'יש שינוי או מחיקה שהשרת עוד לא אישר.',
          r.waiting.length ? rows(r.waiting) : null, 'השאר את הדף פתוח עוד רגע, ואז בדוק שוב.'));
      }
      if (r.heavy.length) {
        out.push(section('תמונות וקבצים כבדים שלא עולים לענן, בכוונה', 'הטקסט של הפתקים האלה כן הושווה. זו לא תקלה.',
          el('ul', {}, r.heavy.map(function (h) {
            var m = [];
            if (h.images) m.push(plural(h.images, 'תמונה אחת', 'תמונות'));
            if (h.files) m.push(plural(h.files, 'קובץ אחד', 'קבצים'));
            return el('li', {}, [el('b', { dir: 'auto' }, h.name), el('span', {}, m.length ? m.join(', ') + ' במכשיר הזה' : 'נמצאים במכשיר שבו נוספו')]);
          }))));
      }
      var bad = {};
      r.problems.forEach(function (p) { bad[p.key] = 'יש הבדל'; });
      r.waiting.forEach(function (p) { bad[p.key] = bad[p.key] || 'ממתין לשליחה'; });
      out.push(el('section', {}, el('details', {}, [el('summary', {}, 'שאר הנתונים שהושוו'),
        el('ul', {}, Object.keys(window.StoreSchema).filter(function (k) { return k !== 'topics'; }).map(function (k) {
          return el('li', {}, [el('b', {}, LABEL[k] || k), el('span', {}, bad[k] || (r.same[k] ? 'זהה' : 'ריק'))]);
        }))])));
    }
    out.push(el('section', {}, el('details', {}, [el('summary', {}, 'פרטים טכניים'), el('ul', {}, tech(r))])));
    return out;
  }
  function tech(r) {
    var S = Store.get('topics') || [], ids = {};
    S.forEach(function (t) { if (t) ids[String(t.id)] = 1; });
    var orphans = S.filter(function (t) { return t && t.parentId && !ids[String(t.parentId)]; }).length;
    var sc = document.querySelector('script[src*="firebase-sync.js"]'), lp = false;
    try { lp = localStorage.getItem('mahberet.forceLP') === '1'; } catch (e) {}
    var L = [['פתקים במכשיר', S.length], ['פתקים בשרת', r.counts ? r.counts.cloud : 'לא ידוע'],
      ['פתקים שהפתק־האב שלהם חסר', orphans],
      ['גרסת סנכרון', sc ? 'v' + ((sc.getAttribute('src').match(/v=(\d+)/) || [])[1] || '?') : '?'],
      ['קבצים שמורים לעבודה בלי אינטרנט', navigator.serviceWorker && navigator.serviceWorker.controller ? 'כן' : 'לא'],
      ['מצב תאימות לרשת חוסמת', lp ? 'דולק' : 'כבוי']];
    if (r.code) L.push(['קוד התקלה', r.code]);
    return L.map(function (x) { return el('li', {}, [el('b', {}, x[0]), el('span', {}, bdi(x[1]))]); });
  }

  var overlay = null, back = null, seq = 0;
  function close() {
    if (!overlay) return;
    seq++; overlay.remove(); overlay = null;
    document.removeEventListener('keydown', onKey, true);
    if (back && back.focus) back.focus();
  }
  function onKey(e) { if (e.key === 'Escape') { e.stopPropagation(); close(); } }

  function paint(box, tone, title, text, parts, busy) {
    box.replaceChildren(
      el('div', { class: 'sd-head sd-' + tone, role: 'status' }, [el('h2', { id: 'sdTitle' }, title), el('p', {}, text)]),
      el('div', { class: 'sd-body' }, parts),
      el('footer', {}, [
        el('button', { class: 'sd-go', id: 'sdAgain', disabled: busy ? 'disabled' : null, onClick: function () { check(box); } }, 'בדוק שוב'),
        el('button', { class: 'sd-x', id: 'sdClose', onClick: close }, 'סגור'),
        el('small', {}, busy ? 'קריאה בלבד.' : ['הבדיקה הסתיימה ב־', bdi(new Date().toLocaleTimeString('he-IL', { hour: '2-digit', minute: '2-digit' })), '. קריאה בלבד.'])
      ]));
    box.querySelector('#sdClose').focus();
  }
  async function check(box) {
    var my = ++seq;
    paint(box, 'calm', 'בודק…', 'משווה כל פתק לשרת. זה יכול לקחת עד דקה.', [], true);
    var r = await window.SyncCheck.run();
    if (my !== seq || !overlay) return;
    var h = head(r);
    paint(box, h[0], h[1], h[2], body(r), false);
  }
  function open() {
    if (overlay) return;
    back = document.activeElement;
    var box = el('div', { class: 'sd-box', role: 'dialog', 'aria-modal': 'true', 'aria-labelledby': 'sdTitle' });
    overlay = el('div', { class: 'sd-overlay', dir: 'rtl', onClick: function (e) { if (e.target === overlay) close(); } }, box);
    document.body.appendChild(overlay);
    document.addEventListener('keydown', onKey, true);
    check(box);
  }

  function addBtn() {
    if (document.getElementById('syncDiagBtn')) return;
    var footer = document.querySelector('.sidebar-footer');
    if (!footer) { setTimeout(addBtn, 1000); return; }
    var b = document.createElement('button');
    b.id = 'syncDiagBtn';
    b.textContent = '🔬 אבחון ענן';
    b.style.cssText = 'display:block;width:calc(100% - 24px);margin:8px 12px;padding:10px;' +
      'background:#6b46c1;color:#fff;border:none;border-radius:10px;font-family:Heebo,sans-serif;' +
      'font-size:13px;font-weight:600;cursor:pointer';
    b.addEventListener('click', open);
    footer.after(b);
  }

  if (document.readyState === 'loading') window.addEventListener('load', function () { setTimeout(addBtn, 1600); });
  else setTimeout(addBtn, 1600);
})();
