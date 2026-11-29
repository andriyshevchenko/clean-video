'use strict';
// Мова розпізнавання і «галюцинації» Whisper.
// Whisper визначає мову за першими 30 с кожного шматка. Якщо там музика, він вирішує, що це англійська,
// і далі перекладає російську/українську мову англійською або пише «Thank you.». Тому визначаємо мову
// відео один раз - за більшістю розпізнаних слів - і шматки з іншою мовою розпізнаємо ще раз уже з нею.

const NAMES = {
  english: 'en', russian: 'ru', ukrainian: 'uk', polish: 'pl', german: 'de', french: 'fr', spanish: 'es', italian: 'it',
  portuguese: 'pt', belarusian: 'be', kazakh: 'kk', turkish: 'tr', japanese: 'ja', chinese: 'zh', korean: 'ko', czech: 'cs',
  slovak: 'sk', bulgarian: 'bg', serbian: 'sr', croatian: 'hr', romanian: 'ro', hungarian: 'hu', dutch: 'nl', swedish: 'sv',
  norwegian: 'no', danish: 'da', finnish: 'fi', greek: 'el', hebrew: 'he', arabic: 'ar', hindi: 'hi', georgian: 'ka',
  armenian: 'hy', azerbaijani: 'az', uzbek: 'uz', lithuanian: 'lt', latvian: 'lv', estonian: 'et', moldavian: 'ro',
};
function code(name) {
  const s = String(name || '').trim().toLowerCase();
  if (!s) return null;
  if (/^[a-z]{2,3}$/.test(s)) return s;
  return NAMES[s] || null;
}

// Мова відео: та, якою розпізнано найбільше слів. Шматки з кількома словами (музика, тиша) не рахуємо,
// якщо є змістовніші.
function dominant(results) {
  const by = new Map();
  const add = (min) => {
    for (const r of results) {
      const c = r && code(r.language); const n = (r && r.words || []).length;
      if (c && n >= min) by.set(c, (by.get(c) || 0) + n);
    }
  };
  add(15);
  if (!by.size) add(1);
  let best = null, bn = 0;
  for (const [c, n] of by) if (n > bn) { best = c; bn = n; }
  return best;
}

// Типові фрази, які Whisper «чує» в музиці та тиші
const PHRASES = [
  'thank you', 'thanks for watching', 'thank you for watching', 'thank you very much', 'the end', 'bye', 'you',
  'please subscribe', 'subscribe to the channel', 'музыка', 'музика', 'продолжение следует', 'спасибо за просмотр',
  'дякую за перегляд', 'субтитры сделал dimatorzok', 'субтитры делал dimatorzok', 'субтитры создавал dimatorzok',
  'редактор субтитров а.семкин корректор а.егорова', 'подписывайтесь на канал', 'ставьте лайки', 'аплодисменты',
];
const norm = (s) => String(s || '').toLowerCase().replace(/[^\p{L}\p{N}. ]+/gu, ' ').replace(/\s+/g, ' ').replace(/^[ .]+|[ .]+$/g, '');
const PSET = new Set(PHRASES.map(norm));

// Відрізки, які майже напевно вигадані: відома фраза-«галюцинація» або дуже висока ймовірність тиші.
function badSegments(segments) {
  return (segments || []).filter((sg) => {
    const t = norm(sg.text);
    if (!t) return false;
    if (PSET.has(t)) return true;
    if (Number(sg.no_speech_prob) > 0.85 && Number(sg.avg_logprob ?? -2) < -0.7) return true;
    return false;
  }).map((sg) => [Number(sg.start), Number(sg.end)]);
}

// Прибирає слова з таких відрізків (час слів і відрізків - відносно початку того самого шматка)
function dropHallucinations(words, segments) {
  const bad = badSegments(segments);
  if (!bad.length) return words || [];
  return (words || []).filter((w) => {
    const m = (Number(w.start) + Number(w.end)) / 2;
    return !bad.some(([a, b]) => m >= a - 0.05 && m <= b + 0.05);
  });
}

module.exports = { code, dominant, dropHallucinations, badSegments };

if (require.main === module) {
  const assert = require('assert');
  assert.strictEqual(code('Russian'), 'ru'); assert.strictEqual(code('uk'), 'uk'); assert.strictEqual(code(''), null);
  assert.strictEqual(dominant([{ language: 'English', words: new Array(3) }, { language: 'russian', words: new Array(400) }, { language: 'english', words: new Array(20) }]), 'ru');
  const w = [{ word: 'Thank', start: 0.2, end: 0.5 }, { word: 'you.', start: 0.5, end: 1 }, { word: 'сука', start: 31, end: 31.4 }];
  const sg = [{ start: 0, end: 4, text: ' Thank you.', no_speech_prob: 0.3 }, { start: 30, end: 33, text: ' ну сука', no_speech_prob: 0.01 }];
  assert.deepStrictEqual(dropHallucinations(w, sg).map((x) => x.word), ['сука']);
  console.log('lang OK');
}
