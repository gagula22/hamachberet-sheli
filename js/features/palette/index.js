(function () {
  'use strict';
  // ─────────────────────────────────────────────────────────────────────────
  // חיפוש מהיר (לוח פקודות) — אחריות עצמאית (window.Palette).
  // Ctrl/Cmd+K מכל מקום (כולל בתוך העורך — הוא לא מיירט K), או '/' מחוץ
  // לשדות קלט. ממזג שלושה מקורות, כולם קריאה בלבד:
  //   • ניווט — window.App.sections (הרשימה החיה, בלי שכפול)
  //   • תוכן אישי — window.SiteSearch (search.js). אין אף התאמה ⇒ אותו חיפוש בלי תחיליות וסיומות
  //   • פעולות מהירות — משימה/הערה חדשה, החלפת ערכת נושא
  // מקלדת מלאה: חצים, Enter, Esc. אם מודול חסר — מדלגים עליו בשקט.
  // ─────────────────────────────────────────────────────────────────────────

  function el(tag, attrs, kids) { return App.el(tag, attrs || {}, kids || []); }

  let _overlay = null, _input = null, _list = null;
  let _items = [];       // הפריטים המוצגים כרגע
  let _sel = 0;
  let _debT = null;
  const PER_GROUP = 6;   // כמה תוצאות מכל סוג. הכותרת אומרת כמה יש בסך הכול

  // ── מקורות ────────────────────────────────────────────────────────────────
  function navItems(q) {
    const sections = (window.App && App.sections) || [];
    const qq = q.trim();
    return sections
      .filter(s => !qq || (s.title + ' ' + (s.desc || '')).includes(qq))
      .map(s => ({
        icon: s.icon, title: s.title, sub: s.desc || 'מעבר למסך', group: 'ניווט',
        run: () => { location.hash = '#/' + s.id; }
      }));
  }

  function actionItems(q) {
    const acts = [
      {
        icon: '➕', title: 'משימה חדשה', sub: 'פתח משימות והתמקד בשורת ההוספה', keys: 'משימה חדשה להוסיף',
        run: () => {
          location.hash = '#/todos';
          setTimeout(() => { const i = document.querySelector('#view input[placeholder^="הוסף משימה"]'); if (i) i.focus(); }, 250);
        }
      },
      {
        icon: '📝', title: 'הערה חדשה', sub: 'צור הערה חדשה בהערות', keys: 'הערה חדשה פתק',
        run: () => {
          location.hash = '#/notes';
          setTimeout(() => { const b = [...document.querySelectorAll('#view button')].find(x => x.textContent.includes('חדש')); if (b) b.click(); }, 250);
        }
      },
      {
        icon: '🌙', title: 'החלף ערכת נושא', sub: 'מעבר בין בהיר לכהה', keys: 'ערכה כהה בהיר תצוגה',
        run: () => { if (window.Theme) Theme.set(Theme.resolved() === 'dark' ? 'cream' : 'dark'); }
      }
    ];
    const qq = q.trim();
    return acts
      .filter(a => !qq || (a.title + ' ' + a.keys).includes(qq))
      .map(a => ({ icon: a.icon, title: a.title, sub: a.sub, group: 'פעולות', run: a.run }));
  }

  function contentItems(q) {
    if (!q.trim()) return [];
    const S = window.SiteSearch;
    if (!S) return [];
    let hits = S.find(q), near = '';
    if (!hits.length) { q = S.stems(q); hits = S.find(q); near = 'דומה: '; }
    const count = {};
    hits.forEach(h => { count[h.type] = (count[h.type] || 0) + 1; });
    const shown = {};
    return hits.filter(h => (shown[h.type] = (shown[h.type] || 0) + 1) <= PER_GROUP).map(h => ({
      icon: h.icon, title: h.title, sub: [h.path, h.text && S.snippet(h.text, q)].filter(Boolean).join(' · '), mark: q,
      group: near + h.type + (count[h.type] > PER_GROUP ? ` (${PER_GROUP} מתוך ${count[h.type]})` : ''), run: h.open
    }));
  }
  function collect(q) {
    const nav = navItems(q), acts = actionItems(q), content = contentItems(q);
    // בלי שאילתה: ניווט ופעולות בלבד; עם שאילתה: התוכן קודם
    return q.trim() ? content.concat(nav, acts) : nav.concat(acts);
  }

  // ── רינדור ────────────────────────────────────────────────────────────────
  function marked(s, q) {
    return q && window.SiteSearch ? SiteSearch.parts(s, q).map(p => p.hit ? el('mark', {}, p.t) : p.t) : s;
  }

  // בחיפוש הראשון הטקסט של הפתקים עוד בהכנה. התוצאות מוצגות פעם אחת, כשהכול מוכן, כדי שהרשימה לא תזוז מתחת ללחיצה.
  let _ready = true, _enter = false;
  function update() {
    clearTimeout(_debT);
    _debT = null;
    const q = _input.value;
    _enter = false;
    if (!q.trim() || !window.SiteSearch) { _ready = true; renderList(q); return; }
    _ready = false;
    SiteSearch.prepare(() => {
      if (_input.value !== q || !isOpen()) return;
      _ready = true;
      renderList(q);
      if (_enter) activate(0);
    });
    if (_ready) return;
    _items = [];
    _list.innerHTML = '';
    _list.appendChild(el('div', { class: 'plt-none' }, 'מחפש…'));
  }
  function enter() {
    if (_debT) update();                  // Enter מיד אחרי ההקלדה: הרשימה שעל המסך עוד של החיפוש הקודם
    if (_ready) activate(_sel); else _enter = true;
  }

  function renderList(q) {
    _items = collect(q);
    _sel = 0;
    _list.innerHTML = '';
    if (!_items.length) {
      _list.appendChild(el('div', { class: 'plt-none' }, 'אין תוצאות — נסה ניסוח אחר'));
      return;
    }
    let lastGroup = null;
    _items.forEach((it, i) => {
      if (it.group !== lastGroup) {
        lastGroup = it.group;
        _list.appendChild(el('div', { class: 'plt-group' }, it.group));
      }
      const row = el('button', {
        class: 'plt-item' + (i === _sel ? ' sel' : ''),
        'data-i': i,
        onClick: () => activate(i),
        onMouseenter: () => select(i)
      }, [
        el('span', { class: 'plt-icon' }, it.icon),
        el('span', { class: 'plt-body' }, [
          el('span', { class: 'plt-title' }, marked(it.title, it.mark)),
          it.sub ? el('span', { class: 'plt-sub' }, marked(it.sub, it.mark)) : null
        ])
      ]);
      _list.appendChild(row);
    });
  }

  function select(i) {
    if (i < 0) i = _items.length - 1;
    if (i >= _items.length) i = 0;
    _sel = i;
    _list.querySelectorAll('.plt-item').forEach(b => b.classList.toggle('sel', +b.dataset.i === i));
    const selEl = _list.querySelector('.plt-item.sel');
    if (selEl && selEl.scrollIntoView) selEl.scrollIntoView({ block: 'nearest' });
  }

  function activate(i) {
    const it = _items[i];
    close();
    if (it && it.run) { try { it.run(); } catch (e) { console.warn('palette action failed:', e); } }
  }

  // ── פתיחה/סגירה ──────────────────────────────────────────────────────────
  function build() {
    _input = el('input', {
      class: 'plt-input', type: 'text', placeholder: 'חפש מסך, תוכן או פעולה…',
      onInput: () => {
        clearTimeout(_debT);
        _debT = setTimeout(update, 120);
      },
      onKeydown: (e) => {
        if (e.key === 'ArrowDown') { e.preventDefault(); select(_sel + 1); }
        else if (e.key === 'ArrowUp') { e.preventDefault(); select(_sel - 1); }
        else if (e.key === 'Enter') { e.preventDefault(); enter(); }
      }
    });
    _list = el('div', { class: 'plt-list' });
    const box = el('div', { class: 'plt-box', onClick: (e) => e.stopPropagation() }, [
      el('div', { class: 'plt-inputbar' }, [el('span', { class: 'plt-k' }, 'Ctrl+K'), _input]),
      _list,
      el('div', { class: 'plt-hint' }, '↑↓ ניווט · Enter בחירה · Esc סגירה')
    ]);
    _overlay = el('div', { class: 'plt-overlay', onClick: close }, box);
    document.body.appendChild(_overlay);
  }

  // text: מה שכבר הוקלד בתיבת החיפוש שלמעלה. הפוקוס מיידי, אחרת האייפון לא פותח מקלדת.
  function open(text) {
    if (!_overlay) build();
    _overlay.style.display = 'flex';
    _input.value = typeof text === 'string' ? text : '';
    _input.focus();
    update();
  }
  function close() {
    clearTimeout(_debT);
    _debT = null;
    _enter = false;
    if (_overlay) _overlay.style.display = 'none';
  }
  function isOpen() { return !!(_overlay && _overlay.style.display !== 'none'); }
  function toggle() { if (isOpen()) close(); else open(); }

  // ── קיצורים גלובליים ──────────────────────────────────────────────────────
  function inEditable(t) {
    return t && (t.tagName === 'INPUT' || t.tagName === 'TEXTAREA' || t.isContentEditable);
  }
  window.addEventListener('keydown', (e) => {
    if ((e.ctrlKey || e.metaKey) && (e.key === 'k' || e.key === 'K')) {
      e.preventDefault();
      toggle();
      return;
    }
    if (isOpen() && e.key === 'Escape') {
      e.preventDefault();
      e.stopPropagation();   // לא להפעיל יציאה ממצב מיקוד של המחברת
      close();
      return;
    }
    // '/' פותח רק מחוץ לשדות קלט (גיבוי לדפדפנים ששומרים את Ctrl+K לעצמם)
    if (e.key === '/' && !isOpen() && !inEditable(e.target) && !e.ctrlKey && !e.metaKey && !e.altKey) {
      e.preventDefault();
      open();
    }
  }, true);

  window.Palette = { open: open, close: close, toggle: toggle };
})();
