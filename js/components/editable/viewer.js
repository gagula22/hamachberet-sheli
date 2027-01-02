(function () {
  // הגדלת תמונה בטלפון (P-12): כפתור "הגדלה" על כל תמונה ⇒ מסך מלא עם צביטה, גרירה ולחיצה כפולה.
  // ⚠️ תצוגה בלבד. הכפתור הוא ::before ב-components.css ולא אלמנט, כי כל אלמנט בתוך העורך נשמר בתוך הפתק.
  // הלחיצה נעצרת כאן לפני העורך: ה-mouseup שלו שומר את הפתק ומסנכרן.
  const PHONE = '(max-width: 600px), (hover: none) and (pointer: coarse)';   // אותו תנאי כמו ב-components.css
  const PICS = '.nb-editor figure.nb-img, .nb-editor .img-wrap, .note-body figure.nb-img, .wr-rich figure.nb-img';
  const isPhone = () => matchMedia(PHONE).matches;
  const MAX = 6;

  // התמונה שהלחיצה נפלה על כפתור ההגדלה שלה, או null
  function picAt(e) {
    const box = e.target.closest && e.target.closest(PICS);
    if (!box || !isPhone()) return null;
    const cs = getComputedStyle(box, '::before');
    if (cs.content === 'none' || cs.position !== 'absolute') return null;
    const r = box.getBoundingClientRect();
    const k = box.offsetWidth ? r.width / box.offsetWidth : 1;   // גודל גופן "גדול" עושה zoom לדף
    const right = r.right - (parseFloat(cs.right) + parseFloat(getComputedStyle(box).borderRightWidth)) * k;
    const bottom = r.bottom - (parseFloat(cs.bottom) + parseFloat(getComputedStyle(box).borderBottomWidth)) * k;
    const hit = e.clientX <= right && e.clientX >= right - parseFloat(cs.width) * k &&
                e.clientY <= bottom && e.clientY >= bottom - parseFloat(cs.height) * k;
    return hit ? box.querySelector('img') : null;
  }

  ['mousedown', 'mouseup', 'click', 'dblclick'].forEach(type => document.addEventListener(type, e => {
    const img = picAt(e);
    if (!img) return;
    e.preventDefault();
    e.stopPropagation();
    if (type === 'click') open(img);
  }, true));

  let box = null, img, s = 1, x = 0, y = 0, lastTap = 0, moved = 0;
  const fingers = new Map();

  function draw() {
    const w = box.clientWidth * (s - 1) / 2, h = box.clientHeight * (s - 1) / 2;
    x = Math.max(-w, Math.min(w, x));
    y = Math.max(-h, Math.min(h, y));
    img.style.transform = `translate(${x}px, ${y}px) scale(${s})`;
  }
  // הנקודה (cx, cy) נשארת מתחת לאצבע
  function zoomTo(next, cx = innerWidth / 2, cy = innerHeight / 2) {
    next = Math.max(1, Math.min(MAX, next));
    const a = cx - innerWidth / 2, b = cy - innerHeight / 2, k = next / s;
    x = a - (a - x) * k;
    y = b - (b - y) * k;
    s = next;
    draw();
  }

  function onDown(e) {
    img.setPointerCapture(e.pointerId);
    if (!fingers.size) moved = 0;
    fingers.set(e.pointerId, [e.clientX, e.clientY]);
  }
  function onMove(e) {
    const was = fingers.get(e.pointerId);
    if (!was) return;
    const now = [e.clientX, e.clientY], dx = now[0] - was[0], dy = now[1] - was[1];
    if (fingers.size === 1) {
      moved += Math.hypot(dx, dy);
      x += dx; y += dy;
      draw();
    } else if (fingers.size === 2) {
      moved = Infinity;
      const other = [...fingers].find(f => f[0] !== e.pointerId)[1];
      const gap = p => Math.max(1, Math.hypot(p[0] - other[0], p[1] - other[1]));
      x += dx / 2; y += dy / 2;
      zoomTo(s * gap(now) / gap(was), (now[0] + other[0]) / 2, (now[1] + other[1]) / 2);
    }
    fingers.set(e.pointerId, now);
  }
  function onUp(e) {
    fingers.delete(e.pointerId);
    if (fingers.size || moved > 8) return;
    if (e.timeStamp - lastTap < 320) { zoomTo(s > 1 ? 1 : 2.5, e.clientX, e.clientY); lastTap = 0; }
    else lastTap = e.timeStamp;
  }

  function open(source) {
    if (box) return;
    const src = source.getAttribute('src') || '';
    // תמונה שעוד לא ירדה מהענן: במקומה יש ריבוע ריק של 1 עד 4 פיקסלים (media.js FSIMG_PLACEHOLDER, sync-merge.js strip)
    if (source.naturalWidth <= 4) { App.toast('התמונה עוד לא ירדה מהענן'); return; }
    if (document.activeElement) document.activeElement.blur();   // סוגר את המקלדת
    img = App.el('img', { src, alt: '', draggable: 'false' });
    const btn = (text, label, fn) => App.el('button', { type: 'button', 'aria-label': label, onClick: fn }, text);
    box = App.el('div', { class: 'img-viewer', role: 'dialog', 'aria-modal': 'true', 'aria-label': 'תמונה מוגדלת' }, [
      img,
      App.el('div', { class: 'img-viewer-top' }, btn('סגירה', 'סגירה', close)),
      App.el('div', { class: 'img-viewer-zoom' }, [
        btn('−', 'הקטנה', () => zoomTo(s / 1.5)),
        btn('כל התמונה', 'כל התמונה', () => zoomTo(1)),
        btn('+', 'הגדלה', () => zoomTo(s * 1.5))
      ])
    ]);
    s = 1; x = y = 0; lastTap = 0; fingers.clear();
    img.addEventListener('pointerdown', onDown);
    img.addEventListener('pointermove', onMove);
    img.addEventListener('pointerup', onUp);
    img.addEventListener('pointercancel', e => fingers.delete(e.pointerId));
    document.body.appendChild(box);
    history.pushState({ imgViewer: 1 }, '');   // "חזור" בטלפון סוגר את התמונה ולא יוצא מהפתק
  }
  function remove() {
    if (!box) return;
    box.remove();
    box = img = null;
  }
  function close() {
    if (!box) return;
    remove();
    if (history.state && history.state.imgViewer) history.back();
  }
  window.addEventListener('popstate', remove);
  window.addEventListener('hashchange', remove);
  document.addEventListener('keydown', e => { if (box && e.key === 'Escape') { e.stopPropagation(); close(); } }, true);

  window.ImageViewer = { isPhone, open, close };
})();
