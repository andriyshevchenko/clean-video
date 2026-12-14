'use strict';
const { t: tr } = require('../ui/i18n');
const fs = require('fs');
const path = require('path');

// Будь-який сервіс розпізнавання з тим самим протоколом, що в OpenAI (POST <адреса>/audio/transcriptions):
// Groq, DeepInfra, Fireworks, OpenAI, власний сервер з Whisper. Окремого коду під кожен сервіс немає -
// лише адреса, ключ і назва моделі з налаштувань. Заготовки нижче лише заповнюють ці поля.
const GROQ_URL = 'https://api.groq.com/openai/v1';
const PRESETS = {
  groq: { name: 'Groq', url: GROQ_URL, models: ['whisper-large-v3-turbo', 'whisper-large-v3'], best: 'whisper-large-v3', detect: 'whisper-large-v3-turbo', keys: 'https://console.groq.com/keys' },
  deepinfra: { name: 'DeepInfra', url: 'https://api.deepinfra.com/v1/openai', models: ['openai/whisper-large-v3', 'openai/whisper-large-v3-turbo'], best: 'openai/whisper-large-v3', detect: 'openai/whisper-large-v3-turbo', keys: 'https://deepinfra.com/dash/api_keys' },
  fireworks: { name: 'Fireworks', url: 'https://audio-prod.us-virginia-1.direct.fireworks.ai/v1', models: ['whisper-v3'], best: 'whisper-v3', detect: 'whisper-v3', keys: 'https://app.fireworks.ai/settings/users/api-keys' },
  openai: { name: 'OpenAI', url: 'https://api.openai.com/v1', models: ['whisper-1'], best: 'whisper-1', detect: 'whisper-1', keys: 'https://platform.openai.com/api-keys' },
};
let API = process.env.CV_GROQ_API || GROQ_URL;
const clean = (u) => String(u || '').trim().replace(/\/+$/, '').replace(/\/audio\/transcriptions$/, '');
function setBase(url) { if (!process.env.CV_GROQ_API) API = clean(url) || GROQ_URL; }
const preset = (url = API) => Object.values(PRESETS).find((p) => clean(p.url) === clean(url)) || null;
// ім'я сервісу для повідомлень: «Groq», «DeepInfra» або просто адреса
function name(base = API) { const p = preset(base); if (p) return p.name; try { return new URL(base).host; } catch { return base; } }
const cred = (key) => ({ key, base: API });

class GroqError extends Error {
  constructor(msg, kind) { super(msg); this.kind = kind; }
}

// Перевірка: ключ приймається і сервіс повертає час кожного слова (без цього ні глушити мати, ні транскрипти).
// sample - коротенький звук (FLAC), який програма робить сама
async function verifyKey(fetcher, key, { model, sample } = {}) {
  if (!key) return { ok: false, message: tr('Ключ не введено.') };
  if (!sample) {
    try {
      const r = await fetcher(API + '/models', { headers: { Authorization: 'Bearer ' + key } });
      if (r.status === 401) return { ok: false, message: tr('{name} не прийняв ключ (401). Перевірте, чи скопійовано повністю.', { name: name() }) };
      return r.ok ? { ok: true, message: tr('Ключ працює.') } : { ok: false, message: tr('{name} відповів помилкою {code}.', { name: name(), code: r.status }) };
    } catch (e) { return { ok: false, message: tr('Немає зв\'язку з {name}: {e}', { name: name(), e: e.message }) }; }
  }
  try {
    const res = await transcribe(fetcher, key, sample, { model, maxWait: 5, tries: 2, allowNoWords: true });
    if (!res.hasWords) return { ok: false, message: tr('{name} відповідає, але без часу кожного слова: так програма працювати не зможе. Спробуйте іншу модель чи сервіс.', { name: name() }) };
    return { ok: true, message: tr('Працює: {name} повертає час кожного слова.', { name: name() }) };
  } catch (e) {
    if (e.kind === 'abort') throw e;
    return { ok: false, message: e.message };
  }
}

// Як передавати «потрібен час слів»: OpenAI, Groq, DeepInfra - масивом (timestamp_granularities[]),
// Fireworks - рядком «word,segment». Спершу масив; якщо слів у відповіді немає - пробуємо рядок і запам'ятовуємо
const dialect = new Map();   // адреса -> 'array' | 'csv'

// multipart/form-data вручну: однаково працює і в net.fetch (Electron), і в fetch (Node)
function multipart(fields, fileField, fileName, data) {
  const b = '----cleanvideo' + Math.random().toString(16).slice(2);
  const parts = [];
  for (const [k, v] of fields) parts.push(Buffer.from(`--${b}\r\nContent-Disposition: form-data; name="${k}"\r\n\r\n${v}\r\n`, 'utf8'));
  parts.push(Buffer.from(`--${b}\r\nContent-Disposition: form-data; name="${fileField}"; filename="${fileName.replace(/"/g, '')}"\r\nContent-Type: audio/flac\r\n\r\n`, 'utf8'));
  parts.push(data, Buffer.from(`\r\n--${b}--\r\n`, 'utf8'));
  return { body: Buffer.concat(parts), type: 'multipart/form-data; boundary=' + b };
}

function sleep(ms, signal) {
  return new Promise((res, rej) => {
    if (signal && signal.aborted) return rej(new GroqError(tr('Зупинено'), 'abort'));
    const onAbort = () => { clearTimeout(t); rej(new GroqError(tr('Зупинено'), 'abort')); };
    const t = setTimeout(() => { signal && signal.removeEventListener('abort', onAbort); res(); }, ms);
    signal && signal.addEventListener('abort', onAbort, { once: true });
  });
}

// Розпізнає один шматок аудіо. onWait(seconds) - коли впираємось у ліміт безкоштовного тарифу.
// maxWait: найдовша пауза між повторами, коли Groq зайнятий (для живої трансляції - коротка, щоб звук швидко повернувся)
// key - рядок або { key, base }: завдання, що вже йде, лишається на своєму сервісі, навіть якщо сервіс змінили
// в налаштуваннях. allowNoWords - лише для «Перевірити»: повернути відповідь без часу слів, а не помилку
async function transcribe(fetcher, cred, file, { model, language, prompt, signal, onWait, maxWait = 60, tries = 30, allowNoWords = false } = {}) {
  const buf = fs.readFileSync(file);
  const key = cred && typeof cred === 'object' ? cred.key : cred;
  const base = (cred && typeof cred === 'object' && cred.base) || API;
  if (!model) model = (preset(base) || PRESETS.groq).models[0];
  const fieldsFor = (d) => {
    const f = [['model', model], ['response_format', 'verbose_json']];
    if (d === 'csv') f.push(['timestamp_granularities', 'word,segment']);
    else f.push(['timestamp_granularities[]', 'word'], ['timestamp_granularities[]', 'segment']);
    f.push(['temperature', '0']);
    if (language && language !== 'auto') f.push(['language', language]);
    if (prompt) f.push(['prompt', prompt]);
    return f;
  };
  let d = dialect.get(base) || 'array', switched = false;
  const svc = name(base);
  // окремі лічильники: довге очікування ліміту не має з'їдати спроби на мережеві збої
  let net = 0, busy = 0, bad = 0;
  for (;;) {
    if (signal && signal.aborted) throw new GroqError(tr('Зупинено'), 'abort');
    const { body, type } = multipart(fieldsFor(d), 'file', path.basename(file), buf);
    let r;
    try {
      r = await fetcher(base + '/audio/transcriptions', { method: 'POST', headers: { Authorization: 'Bearer ' + key, 'Content-Type': type }, body, signal });
    } catch (e) {
      if (signal && signal.aborted) throw new GroqError(tr('Зупинено'), 'abort');
      if (++net > 4) throw new GroqError(tr('Немає зв\'язку з {name}: {e}', { name: svc, e: e.message }), 'network');
      await sleep(3000 * net, signal);
      continue;
    }
    if (r.ok) {
      let j;
      try { j = JSON.parse(await r.text()); } catch { j = null; }
      if (!j || typeof j !== 'object') {   // напр. сторінка проксі замість відповіді
        if (++bad > 2) throw new GroqError(tr('{name} повернув незрозумілу відповідь (не JSON). Можливо, її підмінює проксі мережі.', { name: svc }), 'http');
        await sleep(3000, signal);
        continue;
      }
      const hasWords = Array.isArray(j.words);
      if (!hasWords && !switched && String(j.text || '').trim()) {   // слова не прийшли - інший спосіб попросити
        switched = true; d = d === 'array' ? 'csv' : 'array';
        continue;
      }
      if (hasWords) dialect.set(base, d);
      // текст є, а часу слів немає навіть після другої спроби: без нього не можна ні глушити, ні робити транскрипт
      else if (String(j.text || '').trim() && !allowNoWords) throw new GroqError(tr('{name} не повертає час кожного слова для моделі {model}. Виберіть іншу модель чи сервіс.', { name: svc, model: model || '-' }), 'http');
      // слово: «word» (OpenAI) або «text» (деякі сервери)
      const words = (j.words || []).map((w) => ({ word: w.word != null ? w.word : w.text, start: w.start, end: w.end }));
      return { hasWords, text: j.text || '', words, segments: (j.segments || []).map((x) => ({ start: x.start, end: x.end, text: x.text, no_speech_prob: x.no_speech_prob, avg_logprob: x.avg_logprob })), language: j.language };
    }
    const errText = await r.text().catch(() => '');
    // сервіс не розуміє, як ми просимо час слів (масив чи рядок): пробуємо інший спосіб
    if (r.status === 400 && !switched && /timestamp/i.test(errText)) { switched = true; d = d === 'array' ? 'csv' : 'array'; continue; }
    if (r.status === 401) throw new GroqError(tr('{name} не прийняв ключ (401). Перевірте ключ у налаштуваннях.', { name: svc }), 'auth');
    // у повідомленні - розмір і що відповів сервер (сервіс чи проксі мережі): так видно, хто обмежує
    if (r.status === 413) throw new GroqError(tr('Шматок аудіо завеликий для {name} (413, {mb} МБ): {e}', { name: svc, mb: (body.length / 1048576).toFixed(1), e: errText.replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 160) || '-' }), 'size');
    if (r.status === 429 || r.status >= 500) {
      if (++busy > tries) throw new GroqError(tr('{name} не відповідає після багатьох спроб.', { name: svc }), 'retry');
      let wait = Number(r.headers.get('retry-after'));
      // коротка пауза - лише коли Groq збоїть (5xx); на ліміт (429) чекаємо стільки, скільки звичайно
      if (!wait || !isFinite(wait)) wait = Math.min(r.status === 429 ? 60 : maxWait, 5 * 2 ** Math.min(busy, 4));
      if (r.status === 429 && /per day|daily/i.test(errText) && wait > 600) throw new GroqError(tr('Вичерпано денний ліміт {name}. Продовжте завтра або перейдіть на платний тариф чи інший сервіс.', { name: svc }), 'quota');
      onWait && onWait(Math.ceil(wait), r.status);
      await sleep(Math.ceil(wait) * 1000 + 250, signal);
      continue;
    }
    throw new GroqError(tr('{name} відповів помилкою {code}: {text}', { name: svc, code: r.status, text: errText.slice(0, 200) }), 'http');
  }
}

module.exports = { verifyKey, transcribe, GroqError, setBase, preset, name, cred, PRESETS, GROQ_URL, base: () => API };
