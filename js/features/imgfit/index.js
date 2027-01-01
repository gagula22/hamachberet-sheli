/* התאמת תמונות קיימות לסנכרון לענן.
 * דפים כבדי-תמונות שעוברים את גבול 1MB של Firestore אינם מסתנכרנים. מודול זה
 * רץ פעם אחת אחרי טעינה: כל דף שעובר 900KB — תמונותיו נדחסות בהדרגה עד שהדף
 * נכנס מתחת לגבול, ואז הוא נשמר ומסתנכרן לענן. חינמי, ללא Blaze. הדחיסה בכל
 * סבב מתבצעת מהמקור (לא מצטברת), כדי לא לאבד איכות מיותרת.
 *
 * עודכן 15.12.2026 (מחשבים חלשים — "האתר נתקע ומתרענן"):
 *  1. בדיקת-גודל זולה קודם: אורך הטקסט בלבד. נושא שאורכו קטן מ-LIMIT/3 תווים לא יכול לעבור
 *     LIMIT בייטים (תו = עד 3 בייטים ב-UTF-8) — מדלגים בלי JSON.stringify+TextEncoder על כל המחברת.
 *  2. זיכרון "כבר טופל": נושא שכבר עבר דחיסה ונשאר באותה גרסה (updatedAt) לא נדחס שוב בכל טעינה.
 *     קודם, נושא שאי אפשר להכניס מתחת לגבול פוענח וקודד מחדש (כל תמונה × 5 סבבים) בכל פתיחת אתר.
 *     הזיכרון מקומי למכשיר (localStorage 'imgfit-done'), וכל עריכה בנושא (updatedAt חדש) מחזירה אותו לבדיקה.
 *  3. ההרצה מחכה לזמן פנוי של הדפדפן (requestIdleCallback) ונותנת לדף לנשום בין נושא לנושא.
 */
(function () {
  var LIMIT = 900 * 1024;
  var PASSES = [[1600, 0.85], [1366, 0.80], [1100, 0.72], [900, 0.65], [760, 0.60]];

  function bytes(o) {
    try { return new TextEncoder().encode(JSON.stringify(o)).length; }
    catch (e) { try { return JSON.stringify(o).length; } catch (_) { return 0; } }
  }

  function reencode(dataUrl, maxW, q) {
    return new Promise(function (res) {
      var img = new Image();
      img.onload = function () {
        try {
          var nw = img.naturalWidth || 0, nh = img.naturalHeight || 0;
          if (!nw || !nh) { res(dataUrl); return; }
          var w = Math.min(nw, maxW), scale = w / nw, h = Math.round(nh * scale);
          if (!w || !h) { res(dataUrl); return; }
          var c = document.createElement('canvas');
          c.width = w; c.height = h;
          var ctx = c.getContext('2d');
          ctx.imageSmoothingEnabled = true; ctx.imageSmoothingQuality = 'high';
          ctx.drawImage(img, 0, 0, w, h);
          var out = c.toDataURL('image/webp', q);
          if (out.indexOf('data:image/webp') !== 0) out = c.toDataURL('image/jpeg', q);
          res(out.length < dataUrl.length ? out : dataUrl);
        } catch (e) { res(dataUrl); }
      };
      img.onerror = function () { res(dataUrl); };
      img.src = dataUrl;
    });
  }

  async function fitTopic(t) {
    if (!t || bytes(t) <= LIMIT) return null;
    var div = document.createElement('div');
    div.innerHTML = t.body || '';
    var imgs = Array.prototype.slice.call(div.querySelectorAll('img'));
    var originals = imgs.map(function (im) { return im.getAttribute('src') || ''; });
    var idx = [];
    for (var i = 0; i < imgs.length; i++) {
      if (originals[i].indexOf('data:image') === 0) idx.push(i);
    }
    if (!idx.length) return null;
    for (var p = 0; p < PASSES.length; p++) {
      for (var k = 0; k < idx.length; k++) {
        var i2 = idx[k];
        var ne = await reencode(originals[i2], PASSES[p][0], PASSES[p][1]);
        imgs[i2].setAttribute('src', ne);
      }
      var candidate = Object.assign({}, t, { body: div.innerHTML, updatedAt: Date.now() });
      if (bytes(candidate) <= LIMIT) return candidate;
    }
    return Object.assign({}, t, { body: div.innerHTML, updatedAt: Date.now() });
  }

  // בדיקה זולה: אורך הטקסט בלבד (בלי JSON.stringify של כל הנושא עם התמונות).
  function maybeLarge(t) {
    return !!t && ((t.body || '').length + (t.name || '').length) * 3 > LIMIT;
  }

  var DONE_KEY = 'imgfit-done';
  function loadDone() { try { return JSON.parse(localStorage.getItem(DONE_KEY) || '{}') || {}; } catch (e) { return {}; } }
  function saveDone(d) { try { localStorage.setItem(DONE_KEY, JSON.stringify(d)); } catch (e) {} }
  function alreadyDone(done, t) { return t.updatedAt != null && done[String(t.id)] === t.updatedAt; }

  function idle() {
    return new Promise(function (res) {
      if (window.requestIdleCallback) requestIdleCallback(function () { res(); }, { timeout: 3000 });
      else setTimeout(res, 50);
    });
  }

  async function run() {
    try {
      if (!window.Store) return;
      if (Store.ready) { try { await Store.ready(); } catch (e) {} }
      var topics = Store.get('topics') || [];
      if (!topics.length) return;
      var done = loadDone();
      // מועמדים: גדולים לפי הבדיקה הזולה, שלא טופלו כבר באותה גרסה. רק להם — מדידה מדויקת.
      var cand = topics.filter(function (t) { return maybeLarge(t) && !alreadyDone(done, t); });
      if (!cand.length) return;
      await idle();
      cand = cand.filter(function (t) { return bytes(t) > LIMIT; });
      if (!cand.length) return;
      if (window.App && App.toast) App.toast('מתאים תמונות גדולות לסנכרון לענן…');
      var fixedById = {}, origBody = {};
      var any = false;
      for (var i = 0; i < cand.length; i++) {
        await idle();
        var fixed = await fitTopic(cand[i]);
        var result = fixed || cand[i];
        done[String(result.id)] = result.updatedAt;   // לא לחזור על זה בטעינה הבאה (אלא אם הנושא נערך)
        if (fixed) { fixedById[String(fixed.id)] = fixed; origBody[String(fixed.id)] = cand[i].body; any = true; }
      }
      saveDone(done);
      if (any) {
        // ממזגים לתוך הרשימה העדכנית, ורק את הגוף: נושא שתוכנו נערך בזמן הדחיסה — לא נוגעים בו,
        // ושינוי שם / מיקום / סידור (שלא מעדכן updatedAt) נשמר.
        var latest = (Store.get('topics') || []).map(function (t) {
          var f = fixedById[String(t.id)];
          return (f && t.body === origBody[String(t.id)]) ? Object.assign({}, t, { body: f.body, updatedAt: f.updatedAt }) : t;
        });
        Store.set('topics', latest);
        if (window.App && App.toast) App.toast('✓ התמונות הותאמו ויסונכרנו לענן');
      }
    } catch (e) { console.warn('imgfit failed', e); }
  }

  function boot() { setTimeout(run, 5000); }
  if (document.readyState === 'loading') window.addEventListener('load', boot);
  else boot();
})();
