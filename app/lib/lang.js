'use strict';
// Мова розпізнавання і «галюцинації» Whisper.
// Whisper визначає мову за першими 30 с кожного шматка. Якщо там музика, він вирішує, що це англійська,
// і далі перекладає російську/українську мову англійською або пише «Thank you.». Тому визначаємо мову
// відео один раз - за більшістю розпізнаних слів - і шматки з іншою мовою розпізнаємо ще раз уже з нею.

// Усі мови Whisper: код -> назва (так їх повертає verbose_json)
const LANGS = { en: 'english', zh: 'chinese', de: 'german', es: 'spanish', ru: 'russian', ko: 'korean', fr: 'french', ja: 'japanese',
  pt: 'portuguese', tr: 'turkish', pl: 'polish', ca: 'catalan', nl: 'dutch', ar: 'arabic', sv: 'swedish', it: 'italian', id: 'indonesian',
  hi: 'hindi', fi: 'finnish', vi: 'vietnamese', he: 'hebrew', uk: 'ukrainian', el: 'greek', ms: 'malay', cs: 'czech', ro: 'romanian',
  da: 'danish', hu: 'hungarian', ta: 'tamil', no: 'norwegian', th: 'thai', ur: 'urdu', hr: 'croatian', bg: 'bulgarian', lt: 'lithuanian',
  la: 'latin', mi: 'maori', ml: 'malayalam', cy: 'welsh', sk: 'slovak', te: 'telugu', fa: 'persian', lv: 'latvian', bn: 'bengali',
  sr: 'serbian', az: 'azerbaijani', sl: 'slovenian', kn: 'kannada', et: 'estonian', mk: 'macedonian', br: 'breton', eu: 'basque',
  is: 'icelandic', hy: 'armenian', ne: 'nepali', mn: 'mongolian', bs: 'bosnian', kk: 'kazakh', sq: 'albanian', sw: 'swahili',
  gl: 'galician', mr: 'marathi', pa: 'punjabi', si: 'sinhala', km: 'khmer', sn: 'shona', yo: 'yoruba', so: 'somali', af: 'afrikaans',
  oc: 'occitan', ka: 'georgian', be: 'belarusian', tg: 'tajik', sd: 'sindhi', gu: 'gujarati', am: 'amharic', yi: 'yiddish', lo: 'lao',
  uz: 'uzbek', fo: 'faroese', ht: 'haitian creole', ps: 'pashto', tk: 'turkmen', nn: 'nynorsk', mt: 'maltese', sa: 'sanskrit',
  lb: 'luxembourgish', my: 'myanmar', bo: 'tibetan', tl: 'tagalog', mg: 'malagasy', as: 'assamese', tt: 'tatar', haw: 'hawaiian',
  ln: 'lingala', ha: 'hausa', ba: 'bashkir', jw: 'javanese', su: 'sundanese', yue: 'cantonese' };
const NAMES = Object.fromEntries(Object.entries(LANGS).map(([c, n]) => [n, c]));
Object.assign(NAMES, { burmese: 'my', valencian: 'ca', flemish: 'nl', haitian: 'ht', letzeburgesch: 'lb', pushto: 'ps', panjabi: 'pa', moldavian: 'ro', moldovan: 'ro', sinhalese: 'si', castilian: 'es', mandarin: 'zh' });
// код мови для Groq або null, якщо назва незнайома (тоді мову не нав'язуємо)
function code(name) {
  const s = String(name || '').trim().toLowerCase();
  if (!s) return null;
  if (LANGS[s]) return s;
  return NAMES[s] || null;
}

// Мова відео: та, якою розпізнано найбільше слів. Шматки з кількома словами (музика, тиша) не рахуємо,
// якщо є змістовніші.
function dominant(results) {
  // рахуємо і незнайомі мови (під їхньою назвою): інакше 60 слів в'єтнамською програли б 2 словам англійською
  const by = new Map();
  const add = (min) => {
    for (const r of results) {
      const raw = r && String(r.language || '').trim().toLowerCase(); const n = (r && r.words || []).length;
      if (raw && n >= min) { const k = code(raw) || raw; by.set(k, (by.get(k) || 0) + n); }
    }
  };
  add(15);
  if (!by.size) add(1);
  let best = null, bn = 0;
  for (const [c, n] of by) if (n > bn) { best = c; bn = n; }
  return best && LANGS[best] ? best : null;   // мову без коду Groq не нав'язуємо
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
    // у кешах до 0.4.1 немає avg_logprob - за самою no_speech_prob не викидаємо (пісні часто мають її високою)
    if (sg.avg_logprob != null && Number(sg.no_speech_prob) > 0.85 && Number(sg.avg_logprob) < -0.7) return true;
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
  assert.strictEqual(dominant([{ language: 'vietnamese', words: new Array(60) }, { language: 'english', words: new Array(2) }]), 'vi');
  assert.strictEqual(dominant([{ language: 'klingon', words: new Array(60) }, { language: 'english', words: new Array(20) }]), null);
  assert.strictEqual(code('xyz'), null); assert.strictEqual(code('Lao'), 'lo'); assert.strictEqual(code('Russian'), 'ru');
  assert.strictEqual(dropHallucinations([{ word: 'сука', start: 1, end: 1.3 }], [{ start: 0, end: 3, text: ' сука', no_speech_prob: 0.95 }]).length, 1);
  console.log('lang OK');
}
