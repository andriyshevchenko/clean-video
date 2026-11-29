// Мови програми: українська (вихідна, ключі - це самі українські тексти), російська й англійська.
// Один файл і для вікна (<script>), і для головного процесу (require).
(function (root) {
  'use strict';
  const D = { ru: root.CV_RU || null, en: root.CV_EN || null };
  if (typeof module !== 'undefined' && module.exports) {
    D.ru = require('./i18n-ru.js');
    D.en = require('./i18n-en.js');
  }
  let cur = 'uk';
  const fill = (s, v) => (v ? String(s).replace(/\{(\w+)\}/g, (m, k) => (v[k] !== undefined && v[k] !== null ? v[k] : m)) : s);
  function t(key, vars) {
    const d = D[cur];
    return fill((d && d[key]) || key, vars);
  }
  // мова системи -> мова програми
  function pick(locale) {
    const l = String(locale || '').toLowerCase();
    if (l.startsWith('uk')) return 'uk';
    if (/^(ru|be|kk|ky|tg|uz|az|hy|ka)\b/.test(l)) return 'ru';
    return 'en';
  }
  function setLang(l) { cur = ['uk', 'ru', 'en'].includes(l) ? l : 'uk'; }
  const lang = () => cur;

  // Переклад статичної розмітки: текстові вузли й атрибути, для яких є переклад.
  // Оригінал запам'ятовується, тож мову можна перемикати без перезавантаження.
  const ORIG = typeof WeakMap !== 'undefined' ? new WeakMap() : null;
  const ATTRS = ['title', 'placeholder', 'aria-label', 'alt'];
  function translateDom(rootEl) {
    if (!rootEl || !ORIG) return;
    const walk = (el) => {
      for (const n of el.childNodes) {
        if (n.nodeType === 3) {
          if (!ORIG.has(n)) ORIG.set(n, n.nodeValue);
          const src = ORIG.get(n), key = src.trim();
          if (key && /[Ѐ-ӿ]/.test(key)) n.nodeValue = src.replace(key, t(key));
        } else if (n.nodeType === 1 && n.tagName !== 'SCRIPT' && n.tagName !== 'STYLE' && n.getAttribute('translate') !== 'no') {
          for (const a of ATTRS) {
            if (!n.hasAttribute(a)) continue;
            const k = 'data-i18n-' + a;
            if (!n.hasAttribute(k)) n.setAttribute(k, n.getAttribute(a));
            const src = n.getAttribute(k);
            if (/[Ѐ-ӿ]/.test(src)) n.setAttribute(a, t(src));
          }
          walk(n);
        }
      }
    };
    walk(rootEl);
  }

  const api = { t, pick, setLang, lang, translateDom, dicts: D };
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  else root.I18N = api;
})(typeof self !== 'undefined' ? self : this);
