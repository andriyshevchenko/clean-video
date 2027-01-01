// Назва для YouTube: окремого поля хештегів там немає, тож вони йдуть у кінець назви, скільки влізе в 100 символів.
// Спільне для вікна (показує й копіює) і для збірки (імʼя файла = назва).
(function (root) {
  'use strict';
  const MAX = 100;
  const norm = (s) => String(s || '').toLowerCase().replace(/[^\p{L}\p{N}]/gu, '');
  // «Псих з ножем | S.T.A.L.K.E.R» -> назва і приписка
  function split(title) {
    const m = /^(.*\S)\s*[|｜]\s*(\S.*)$/su.exec(String(title || '').trim());
    return m ? { base: m[1], tail: m[2] } : { base: String(title || '').trim(), tail: '' };
  }
  // Хештеги: у рядку їх ділять пробіли, коми й «#»; у списку від моделі «stalker anomaly» - один хештег
  function tags(x) {
    const out = [];
    for (const t of Array.isArray(x) ? x : String(x == null ? '' : x).split(/[\s,#]+/)) {
      const w = String(t == null ? '' : t).normalize('NFC').replace(/[^\p{L}\p{M}\p{N}_]/gu, '').slice(0, 40);
      if (w && !out.some((y) => y.toLowerCase() === w.toLowerCase())) out.push(w);
    }
    return out.slice(0, 10).map((w) => '#' + w);
  }
  // -> { text, left }: left - хештеги, які не влізли
  function full(title, list) {
    let text = String(title || '').trim(); const left = [];
    for (const w of tags(list)) {
      if (text.toLowerCase().split(/\s+/).includes(w.toLowerCase())) continue;
      if (text.length + 1 + w.length <= MAX) text += ' ' + w; else left.push(w);
    }
    return { text: text.trim(), left };
  }
  // гру дописуємо, лише якщо її ще немає в назві й вона влізає
  function withTail(title, tail) {
    const t = String(title || '').trim(), x = String(tail || '').trim();
    return !x || !norm(x) || norm(t).includes(norm(x)) || t.length + 3 + x.length > MAX ? t : t + ' | ' + x;
  }
  const api = { MAX, norm, split, tags, full, withTail };
  if (typeof module !== 'undefined' && module.exports) module.exports = api; else root.YTITLE = api;
})(typeof self !== 'undefined' ? self : this);
