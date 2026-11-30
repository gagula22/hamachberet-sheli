/* P-94 · קישור לאתר "גרפי ביטקוין" (btc-charts) — כרטיס בלוח הבקרה.
 * עצמאי לגמרי: אין Store, אין Firebase, אין סטייט. רק כרטיס עם קישורים לאתר החיצוני
 * https://gagula22.github.io/btc-charts/ (ריפו נפרד gagula22/btc-charts).
 * נקודת מגע יחידה: index.html (script בלבד). מתרנדר דרך window.DASHBOARD_WIDGETS.
 */
(function () {
  'use strict';
  var SITE = 'https://gagula22.github.io/btc-charts/';

  function link(href, text, cls) {
    return App.el('a', { class: cls, href: href, target: '_blank', rel: 'noopener' }, text);
  }

  function renderCard() {
    return App.el('div', { class: 'card bc-card' }, [
      App.el('h2', {}, '📊 גרפי ביטקוין'),
      App.el('p', { style: { margin: '6px 0 10px', color: 'var(--muted, #6b7280)' } },
        '120 גרפים ואינדיקטורים בתצורת Bitbo, בעברית ובאנגלית, מתעדכנים אוטומטית כל 15 דקות. חינם וללא הגבלה.'),
      App.el('div', { style: { display: 'flex', flexWrap: 'wrap', gap: '8px' } }, [
        link(SITE, 'פתח את האתר', 'btn'),
        link(SITE + 'alts.html', 'אלטקוינים', 'btn btn-soft'),
        link(SITE + '#c-mvrv', 'MVRV', 'btn btn-ghost btn-sm'),
        link(SITE + '#c-rainbow', 'Rainbow', 'btn btn-ghost btn-sm'),
        link(SITE + '#c-powerlaw', 'Power Law', 'btn btn-ghost btn-sm')
      ])
    ]);
  }
  renderCard.order = 20; // אחרי כרטיסי וויקוף (10, 15), לפני סיכום מיילים (40)
  (window.DASHBOARD_WIDGETS = window.DASHBOARD_WIDGETS || []).push(renderCard);
})();
