'use strict';
// Облік витрат на Groq, Gemini і розпізнавання подій (OpenRouter тощо): кожен вдалий запит - рядок у usage.jsonl.
// Показуємо дві речі: скільки це коштувало б за цінами сервісів (на безкоштовному тарифі платити не треба)
// і скільки вже використано безкоштовного ліміту Groq за останню годину й добу.
const fs = require('fs');

// Ціни станом на грудень 2026 (console.groq.com/docs/speech-to-text, ai.google.dev/gemini-api/docs/pricing)
// Розпізнавання мовлення: $ за годину звуку. Groq; DeepInfra ($0.00045 і $0.0002 за хв); Fireworks ($0.0015 і
// $0.0009 за хв); OpenAI ($0.006 за хв). Назви моделей у сервісів різні, тож досить назви моделі
const GROQ_PRICE = {
  'whisper-large-v3': 0.111, 'whisper-large-v3-turbo': 0.04,
  'openai/whisper-large-v3': 0.027, 'openai/whisper-large-v3-turbo': 0.012,
  'whisper-v3': 0.09, 'whisper-v3-turbo': 0.054, 'whisper-1': 0.36,
};
const GROQ_MODELS = ['whisper-large-v3', 'whisper-large-v3-turbo'];   // лише в Groq: мінімум 10 с і безкоштовні ліміти
// ціна - лише якщо запит справді пішов у той сервіс (свій сервер з моделлю «whisper-large-v3» - не Groq)
const HOST = [[/^openai\/whisper/, /deepinfra\.com$/], [/^whisper-v3/, /fireworks\.ai$/], [/^whisper-1$/, /openai\.com$/], [/^whisper-large-v3/, /groq\.com$/]];
const svcOk = (model, host) => !!process.env.CV_GROQ_API || HOST.some(([m, h]) => m.test(model || '') && h.test(host || ''));
const GROQ_MIN = 10;   // Groq рахує щонайменше 10 с за запит
// Безкоштовний тариф Groq, для кожної моделі окремо
const GROQ_FREE = { rpd: 2000, ash: 7200, asd: 28800 };
// $ за 1 млн токенів: вхід (звук окремо, якщо дорожчий) і вихід (разом з «роздумами»).
// paid: true - безкоштовного тарифу в цієї моделі немає (гроші справді списуються, якщо в Google увімкнено оплату)
const GEMINI_PRICE = [
  [/^gemini-3\.1-pro/, { in: 2.0, out: 12.0, paid: true }],
  [/^gemini-3(\.0)?-pro/, { in: 2.0, out: 12.0, paid: true }],
  [/^gemini-2\.5-pro/, { in: 1.25, out: 10.0 }],
  [/^gemini-3\.5-flash/, { in: 1.5, out: 9.0 }],
  [/^gemini-3\.1-flash-lite/, { in: 0.25, audio: 0.5, out: 1.5 }],
  [/^gemini-3(\.0)?-flash/, { in: 0.5, audio: 1.0, out: 3.0 }],
  [/^gemini-2\.5-flash-lite/, { in: 0.1, audio: 0.3, out: 0.4 }],
  [/^gemini-2\.5-flash/, { in: 0.3, audio: 1.0, out: 2.5 }],
];

function groqCost(model, sec) {
  const p = GROQ_PRICE[model];
  return p == null ? null : (Math.max(GROQ_MODELS.includes(model) ? GROQ_MIN : 0, sec || 0) / 3600) * p;
}
const geminiPaid = (model) => { const row = GEMINI_PRICE.find(([re]) => re.test(model || '')); return !!(row && row[1].paid); };
function geminiCost(model, { tin = 0, taudio = 0, tout = 0 }) {
  const row = GEMINI_PRICE.find(([re]) => re.test(model || ''));
  if (!row) return null;
  const p = row[1];
  return ((tin - taudio) * p.in + taudio * (p.audio || p.in) + tout * p.out) / 1e6;
}

// тривалість звуку з заголовка FLAC (STREAMINFO): частота й кількість відліків.
// У запиті шукаємо саме файл (після name="file"), а не випадковий «fLaC» у підказці чи назві
function flacSeconds(buf) {
  const f = buf.indexOf('name="file"');
  const from = f < 0 ? 0 : buf.indexOf('\r\n\r\n', f) + 4;
  const i = buf.indexOf('fLaC', Math.max(0, from));
  if (i < 0 || buf.length < i + 8 + 18) return null;
  if ((buf[i + 4] & 0x7f) !== 0 || buf.readUIntBE(i + 5, 3) !== 34) return null;   // перший блок - STREAMINFO довжиною 34
  const s = i + 8;   // після 'fLaC' і заголовка блоку
  const rate = (buf[s + 10] << 12) | (buf[s + 11] << 4) | (buf[s + 12] >> 4);
  const total = (buf[s + 13] & 0x0f) * 2 ** 32 + buf.readUInt32BE(s + 14);
  const sec = rate > 0 && total > 0 ? total / rate : null;
  return sec != null && sec <= 4 * 3600 ? sec : null;
}

function create(file) {
  let rows = [];
  let txt = '';
  try { txt = fs.readFileSync(file, 'utf8'); } catch { }
  for (const l of txt.split('\n')) { if (!l) continue; try { rows.push(JSON.parse(l)); } catch { } }
  // програма впала посеред запису - наступний рядок не має приклеїтись до обрізаного
  if (txt && !txt.endsWith('\n')) try { fs.appendFileSync(file, '\n'); } catch { }
  const byJob = new Map();
  const total = { groq: 0, gemini: 0, groqSec: 0, geminiPaid: 0, unpriced: 0, events: 0, eventsReq: 0, eventsTok: 0, eventsUnpriced: 0 };
  let since = rows.length ? rows[0].at : null;
  const add = (r) => {
    const usd = r.usd || 0;
    if (r.s === 'events') {   // журнал подій: ціну повертає сам сервіс (OpenRouter); свій сервер - лише токени
      total.events += usd; total.eventsReq++; total.eventsTok += (r.tin || 0) + (r.tout || 0);
      if (r.usd == null && r.mode === 'server') total.eventsUnpriced++;
      if (r.job) { const j = byJob.get(r.job) || { groqSec: 0, groq: 0, gemini: 0, geminiPaid: 0 }; j.events = (j.events || 0) + usd; byJob.set(r.job, j); }
      return;
    }
    if (r.usd == null) total.unpriced++;
    if (r.s === 'groq') { total.groq += usd; total.groqSec += r.sec || 0; } else { total.gemini += usd; if (r.paid) total.geminiPaid += usd; }
    if (r.job) {
      const j = byJob.get(r.job) || { groqSec: 0, groq: 0, gemini: 0, geminiPaid: 0 };
      if (r.s === 'groq') { j.groqSec += r.sec || 0; j.groq += usd; } else { j.gemini += usd; if (r.paid) j.geminiPaid += usd; }
      byJob.set(r.job, j);
    }
  };
  rows.forEach(add);
  // у пам'яті - лише останні 25 год (для лімітів); підсумки вже пораховані
  const trim = () => { const cut = Date.now() - 25 * 3600e3; if (rows.length && rows[0].at < cut) rows = rows.filter((r) => r.at >= cut); };
  trim();

  function record(r) {
    r = { at: Date.now(), ...r };
    if (r.s === 'groq') r.usd = groqCost(r.model, r.sec);
    else if (r.s === 'events') r.usd = Number.isFinite(r.usd) ? r.usd : null;
    else { r.usd = geminiCost(r.model, r); if (geminiPaid(r.model)) r.paid = true; }
    if (since == null) since = r.at;
    rows.push(r); add(r);
    if (rows.length % 500 === 0) trim();
    try { fs.appendFileSync(file, JSON.stringify(r) + '\n'); } catch { }
    return r;
  }

  // ловить запити, що йдуть через fetch: Groq - тривалість звуку з тіла запиту, Gemini - токени з відповіді
  function wrap(fetcher, job) {
    return async (url, init) => {
      const r = await fetcher(url, init);
      try {
        const u = String(url);
        if (r.ok && /\/audio\/transcriptions$/.test(u) && init && init.body) {
          const body = Buffer.isBuffer(init.body) ? init.body : Buffer.from(init.body);
          const head = body.subarray(0, 4000).toString('latin1');
          const model = (/name="model"\r\n\r\n([^\r]+)/.exec(head) || [])[1] || '';
          let sec = flacSeconds(body);
          if (sec == null) {   // запасний шлях: тривалість з відповіді Groq
            try {
              const j = await r.clone().json();
              sec = Number(j.duration) || Math.max(0, ...(j.segments || []).map((x) => x.end || 0), ...(j.words || []).map((x) => x.end || 0));
            } catch { sec = 0; }
          }
          let host = '';
          try { host = new URL(u).hostname; } catch { }
          record({ s: 'groq', job, model: svcOk(model, host) ? model : model + ' @' + host, sec: +sec.toFixed(2) });
        } else if (r.ok && /:generateContent$/.test(u)) {
          const model = (/\/models\/([^/:]+):generateContent$/.exec(u) || [])[1] || '';
          const j = await r.clone().json().catch(() => null);
          const m = j && j.usageMetadata;
          if (m) {
            const audio = (m.promptTokensDetails || []).filter((d) => d.modality === 'AUDIO').reduce((a, d) => a + (d.tokenCount || 0), 0);
            record({ s: 'gemini', job, model, tin: m.promptTokenCount || 0, taudio: audio, tout: (m.candidatesTokenCount || 0) + (m.thoughtsTokenCount || 0) });
          }
        }
      } catch { /* облік не має ламати роботу */ }
      return r;
    };
  }

  function summary() {
    const now = Date.now(), H = 3600e3, D = 24 * H;
    const models = {};
    const day0 = new Date(); day0.setHours(0, 0, 0, 0);
    let geminiToday = 0, geminiTodayUsd = 0, eventsToday = 0, eventsTodayUsd = 0;
    for (const r of rows) {
      if (r.s === 'groq' && r.at > now - D && GROQ_MODELS.includes(r.model)) {
        const m = models[r.model] || (models[r.model] = { hourSec: 0, daySec: 0, dayReq: 0 });
        m.daySec += r.sec || 0; m.dayReq++;
        if (r.at > now - H) m.hourSec += r.sec || 0;
      }
      if (r.s === 'gemini' && r.at >= day0.getTime()) { geminiToday++; geminiTodayUsd += r.usd || 0; }
      if (r.s === 'events' && r.at >= day0.getTime()) { eventsToday++; eventsTodayUsd += r.usd || 0; }
    }
    trim();
    return { total: { ...total }, groqModels: models, groqFree: GROQ_FREE, geminiToday, geminiTodayUsd, eventsToday, eventsTodayUsd, since };
  }

  return { record, wrap, summary, forJob: (id) => byJob.get(id) || null };
}

module.exports = { create, groqCost, geminiCost, geminiPaid, flacSeconds, GROQ_PRICE, GROQ_FREE };
