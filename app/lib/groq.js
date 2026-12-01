'use strict';
const { t: tr } = require('../ui/i18n');
const fs = require('fs');
const path = require('path');

const API = process.env.CV_GROQ_API || 'https://api.groq.com/openai/v1';

class GroqError extends Error {
  constructor(msg, kind) { super(msg); this.kind = kind; }
}

async function verifyKey(fetcher, key) {
  if (!key) return { ok: false, message: tr('Ключ не введено.') };
  try {
    const r = await fetcher(API + '/models', { headers: { Authorization: 'Bearer ' + key } });
    if (r.status === 401) return { ok: false, message: tr('Groq не прийняв ключ (401). Перевірте, чи скопійовано повністю.') };
    if (!r.ok) return { ok: false, message: tr('Groq відповів помилкою {code}.', { code: r.status }) };
    const j = await r.json();
    const ids = (j.data || []).map((m) => m.id);
    const has = ids.some((i) => /whisper/.test(i));
    return { ok: true, message: has ? tr('Ключ працює.') : tr('Ключ працює, але моделей Whisper у списку немає.') };
  } catch (e) {
    return { ok: false, message: tr('Немає зв\'язку з api.groq.com: {e}', { e: e.message }) };
  }
}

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
async function transcribe(fetcher, key, file, { model, language, prompt, signal, onWait, maxWait = 60 } = {}) {
  const buf = fs.readFileSync(file);
  const fields = [['model', model || 'whisper-large-v3-turbo'], ['response_format', 'verbose_json'],
    ['timestamp_granularities[]', 'word'], ['timestamp_granularities[]', 'segment'], ['temperature', '0']];
  if (language && language !== 'auto') fields.push(['language', language]);
  if (prompt) fields.push(['prompt', prompt]);
  // окремі лічильники: довге очікування ліміту не має з'їдати спроби на мережеві збої
  let net = 0, busy = 0, bad = 0;
  for (;;) {
    if (signal && signal.aborted) throw new GroqError(tr('Зупинено'), 'abort');
    const { body, type } = multipart(fields, 'file', path.basename(file), buf);
    let r;
    try {
      r = await fetcher(API + '/audio/transcriptions', { method: 'POST', headers: { Authorization: 'Bearer ' + key, 'Content-Type': type }, body, signal });
    } catch (e) {
      if (signal && signal.aborted) throw new GroqError(tr('Зупинено'), 'abort');
      if (++net > 4) throw new GroqError(tr('Немає зв\'язку з Groq: {e}', { e: e.message }), 'network');
      await sleep(3000 * net, signal);
      continue;
    }
    if (r.ok) {
      let j;
      try { j = JSON.parse(await r.text()); } catch { j = null; }
      if (!j || typeof j !== 'object') {   // напр. сторінка проксі замість відповіді
        if (++bad > 2) throw new GroqError(tr('Groq повернув незрозумілу відповідь (не JSON). Можливо, її підмінює проксі мережі.'), 'http');
        await sleep(3000, signal);
        continue;
      }
      return { text: j.text || '', words: j.words || [], segments: (j.segments || []).map((x) => ({ start: x.start, end: x.end, text: x.text, no_speech_prob: x.no_speech_prob, avg_logprob: x.avg_logprob })), language: j.language };
    }
    const errText = await r.text().catch(() => '');
    if (r.status === 401) throw new GroqError(tr('Groq не прийняв ключ (401). Перевірте ключ у налаштуваннях.'), 'auth');
    // у повідомленні - розмір і що відповів сервер (Groq чи проксі мережі): так видно, хто обмежує
    if (r.status === 413) throw new GroqError(tr('Шматок аудіо завеликий для Groq (413, {mb} МБ): {e}', { mb: (body.length / 1048576).toFixed(1), e: errText.replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 160) || '-' }), 'size');
    if (r.status === 429 || r.status >= 500) {
      if (++busy > 30) throw new GroqError(tr('Groq не відповідає після багатьох спроб.'), 'retry');
      let wait = Number(r.headers.get('retry-after'));
      // коротка пауза - лише коли Groq збоїть (5xx); на ліміт (429) чекаємо стільки, скільки звичайно
      if (!wait || !isFinite(wait)) wait = Math.min(r.status === 429 ? 60 : maxWait, 5 * 2 ** Math.min(busy, 4));
      if (r.status === 429 && /per day|daily/i.test(errText) && wait > 600) throw new GroqError(tr('Вичерпано денний ліміт Groq. Продовжте завтра або перейдіть на платний тариф.'), 'quota');
      onWait && onWait(Math.ceil(wait), r.status);
      await sleep(Math.ceil(wait) * 1000 + 250, signal);
      continue;
    }
    throw new GroqError(tr('Groq відповів помилкою {code}: {text}', { code: r.status, text: errText.slice(0, 200) }), 'http');
  }
}

module.exports = { verifyKey, transcribe, GroqError };
