'use strict';
// Пошук моментів для шортсів через Gemini.
// 1) Текст: транскрипт ріжемо на вікна по 15 хв (з перекриттям), модель повертає ВСІ кандидати кожного вікна.
// 2) Відео й звук: кожен кандидат (з запасом до і після) вирізаємо маленьким кліпом і даємо моделі
//    подивитись і послухати - вона відкидає хибні («у тексті переляк, а голос спокійний») і ставить точні межі.
// Результат - work/<id>/moments.json, той самий формат, що читає вкладка «Моменти».
const fs = require('fs');
const path = require('path');
const { t: tr } = require('../ui/i18n');

const API = process.env.CV_GEMINI_API || 'https://generativelanguage.googleapis.com/v1beta';
const FALLBACK = { pro: 'gemini-3.1-pro-preview', flash: 'gemini-3-flash-preview' };
const CATS = ['funny', 'rage', 'scare', 'epic', 'custom'];
const WIN = 900, OVERLAP = 60;          // вікно тексту, с
const PRE = 25, POST = 8, MAXCLIP = 150; // запас навколо кандидата для перевірки, с
const MAX_CHECK = 40;                   // скільки кандидатів перевіряємо відео й звуком
const LANGS = { uk: 'Ukrainian', ru: 'Russian', en: 'English' };

class GeminiError extends Error { constructor(msg, kind) { super(msg); this.kind = kind; } }

const fmt = (x) => { x = Math.max(0, Math.round(x)); const h = Math.floor(x / 3600), m = Math.floor(x % 3600 / 60), s = x % 60; return (h ? h + ':' + String(m).padStart(2, '0') : m) + ':' + String(s).padStart(2, '0'); };

// ---------------------------------------------------------------- моделі
// Найновіша модель потрібного рівня з тих, що бачить ключ (назви моделей у Google часто міняються)
function pickModel(ids, tier) {
  const want = tier === 'flash' ? /^gemini-[\d.]+-flash(-preview)?(-\d{2}-\d{4})?$/ : /^gemini-[\d.]+-pro(-preview)?(-\d{2}-\d{4})?$/;
  const ver = (id) => Number((/^gemini-([\d.]+)/.exec(id) || [])[1]) || 0;
  const ok = ids.map((i) => i.replace(/^models\//, '')).filter((i) => want.test(i));
  ok.sort((a, b) => ver(b) - ver(a) || (/preview/.test(a) ? 1 : 0) - (/preview/.test(b) ? 1 : 0));
  return ok[0] || FALLBACK[tier === 'flash' ? 'flash' : 'pro'];
}

async function listModels(fetcher, key) {
  const r = await fetcher(API + '/models?pageSize=200', { headers: { 'x-goog-api-key': key } });
  if (r.status === 400 || r.status === 401 || r.status === 403) throw new GeminiError(tr('Gemini не прийняв ключ ({code}). Перевірте, чи скопійовано повністю.', { code: r.status }), 'key');
  if (!r.ok) throw new GeminiError(tr('Gemini відповів помилкою {code}.', { code: r.status }), 'http');
  const j = await r.json();
  return (j.models || []).filter((m) => (m.supportedGenerationMethods || []).includes('generateContent')).map((m) => m.name);
}

async function verifyKey(fetcher, key, tier) {
  if (!key) return { ok: false, message: tr('Ключ не введено.') };
  try {
    const ids = await listModels(fetcher, key);
    return { ok: true, message: tr('Ключ працює. Модель: {m}.', { m: pickModel(ids, tier) }) };
  } catch (e) {
    return { ok: false, message: e instanceof GeminiError ? e.message : tr('Немає зв\'язку з Gemini: {e}', { e: e.message }) };
  }
}

function sleep(ms, signal) {
  return new Promise((res, rej) => {
    if (signal && signal.aborted) return rej(new GeminiError(tr('Зупинено'), 'abort'));
    const onAbort = () => { clearTimeout(t); rej(new GeminiError(tr('Зупинено'), 'abort')); };
    const t = setTimeout(() => { signal && signal.removeEventListener('abort', onAbort); res(); }, ms);
    signal && signal.addEventListener('abort', onAbort, { once: true });
  });
}

// Один запит із JSON-відповіддю за схемою; повтори на 429/5xx і мережевих збоях
async function generate(fetcher, key, model, parts, schema, { signal, usage } = {}) {
  const body = JSON.stringify({ contents: [{ role: 'user', parts }], generationConfig: { responseMimeType: 'application/json', responseSchema: schema } });
  let tries = 0;
  for (;;) {
    if (signal && signal.aborted) throw new GeminiError(tr('Зупинено'), 'abort');
    let r;
    try {
      r = await fetcher(`${API}/models/${model}:generateContent`, { method: 'POST', headers: { 'x-goog-api-key': key, 'Content-Type': 'application/json' }, body, signal });
    } catch (e) {
      if (signal && signal.aborted) throw new GeminiError(tr('Зупинено'), 'abort');
      if (++tries > 4) throw new GeminiError(tr('Немає зв\'язку з Gemini: {e}', { e: e.message }), 'net');
      await sleep(2000 * tries, signal); continue;
    }
    if (r.status === 429 || r.status >= 500) {
      if (++tries > 6) throw new GeminiError(tr('Gemini перевантажений або вичерпано ліміт ({code}). Спробуйте пізніше.', { code: r.status }), 'busy');
      await sleep(Math.min(60000, 5000 * 2 ** (tries - 1)), signal); continue;
    }
    if (r.status === 400 || r.status === 401 || r.status === 403) {
      let msg = ''; try { msg = (await r.json()).error.message || ''; } catch { }
      if (/api key|API_KEY|permission|unauth/i.test(msg) || r.status !== 400) throw new GeminiError(tr('Gemini не прийняв ключ ({code}). Перевірте, чи скопійовано повністю.', { code: r.status }), 'key');
      throw new GeminiError(tr('Gemini відхилив запит: {e}', { e: msg.slice(0, 200) }), 'bad');
    }
    if (!r.ok) throw new GeminiError(tr('Gemini відповів помилкою {code}.', { code: r.status }), 'http');
    const j = await r.json();
    if (usage && j.usageMetadata) { usage.in += j.usageMetadata.promptTokenCount || 0; usage.out += (j.usageMetadata.candidatesTokenCount || 0) + (j.usageMetadata.thoughtsTokenCount || 0); }
    const text = ((((j.candidates || [])[0] || {}).content || {}).parts || []).map((p) => p.text || '').join('');
    try { return JSON.parse(text); } catch {
      if (++tries > 3) throw new GeminiError(tr('Gemini повернув незрозумілу відповідь.'), 'parse');
    }
  }
}

// ---------------------------------------------------------------- транскрипт
// Рядки по ~12 с із часом у секундах; паузи від 4 с позначені - перед переляком часто тиша
function compact(words, from = 0, to = Infinity) {
  const out = [];
  let cur = [], st = null, last = null;
  const flush = () => { if (cur.length) out.push(`[${Math.round(st)}] ${cur.join(' ')}`); cur = []; st = null; };
  for (const w of words) {
    if (w.s < from || w.s >= to) continue;
    if (last !== null && w.s - last >= 4) { flush(); out.push(`(silence ${Math.round(w.s - last)} s)`); }
    if (st === null) st = w.s;
    cur.push(w.w);
    last = w.e;
    if (w.e - st >= 12) flush();
  }
  flush();
  return out.join('\n');
}

function windows(duration) {
  const out = [];
  for (let a = 0; a < duration; a += WIN - OVERLAP) { out.push([a, Math.min(duration, a + WIN)]); if (a + WIN >= duration) break; }
  return out;
}

const overlap = (a, b) => Math.max(0, Math.min(a.e, b.e) - Math.max(a.s, b.s)) / Math.max(1, Math.min(a.e - a.s, b.e - b.s));

// Кандидати з сусідніх вікон перетинаються - лишаємо впевненіший
function dedupe(list) {
  const out = [];
  for (const c of [...list].sort((a, b) => b.confidence - a.confidence)) {
    if (!out.some((o) => overlap(o, c) >= 0.5)) out.push(c);
  }
  return out;
}

const CAT_HELP = `Categories:
- funny: jokes, absurd or ironic remarks, post-irony, self-irony, memes, comedic situations, funny fails.
- rage: the author genuinely gets angry or frustrated at the game, teammates, a bug, chat. Some authors swear constantly as normal speech - casual swearing alone is NOT rage; look for real frustration.
- scare: a genuine fright or jump scare: sudden exclamation after quiet, startled reaction, "what was that?!".
- epic: intense fights, clutch plays, close escapes, big wins or achievements. These are often visible only on screen, so the transcript may only hint (shouting commands, "we did it", rank-ups).
- custom: only if the user's extra request below is given and matches.`;

const textSchema = {
  type: 'OBJECT', required: ['moments'],
  properties: { moments: { type: 'ARRAY', items: { type: 'OBJECT', required: ['cat', 'start', 'end', 'title', 'why', 'confidence'],
    properties: { cat: { type: 'STRING', enum: CATS }, start: { type: 'NUMBER' }, end: { type: 'NUMBER' }, title: { type: 'STRING' },
      why: { type: 'STRING' }, quote: { type: 'STRING' }, confidence: { type: 'NUMBER' } } } } },
};
const checkSchema = {
  type: 'OBJECT', required: ['keep', 'cat', 'start', 'end', 'title', 'why', 'score'],
  properties: { keep: { type: 'BOOLEAN' }, cat: { type: 'STRING', enum: CATS }, start: { type: 'NUMBER' }, end: { type: 'NUMBER' },
    title: { type: 'STRING' }, why: { type: 'STRING' }, score: { type: 'NUMBER' } },
};

function textPrompt({ lines, from, to, lang, extra, title }) {
  return `You select moments for YouTube Shorts from a video${title ? ` titled "${title}"` : ''}. Below is its transcript between ${Math.round(from)} s and ${Math.round(to)} s. Each line starts with [seconds from the start of the video].

${CAT_HELP}
${extra ? `\nUser's extra request (category "custom"): ${extra}\n` : ''}
Rules:
- Return ALL good candidates in this part, not only the best ones. Missing a good moment is worse than including a doubtful one: every candidate will be checked on video and audio later.
- A Short must make sense on its own: start a few seconds before the setup (the situation, the silence before a scare, the reason for anger), end right after the payoff. Usually 15-90 s.
- Skip reading donations or chat housekeeping unless it is genuinely funny, skip ads, and skip garbled text (speech recognition sometimes outputs nonsense or another language over music).
- start and end are seconds from the start of the video.
- title: short and catchy, at most 60 characters, in ${lang}. why: one sentence in ${lang} saying what happens. quote: the key phrase as said, in the original language.
- confidence: 0..1, how likely this is a good Short.

Transcript:
${lines}`;
}

function checkPrompt({ c, a, b, lines, lang, extra }) {
  return `This clip is cut from a longer video: clip time 0 s = ${Math.round(a)} s of the video, the clip lasts ${Math.round(b - a)} s. Watch AND listen to it.

A text-only pass suggested it contains a "${c.cat}" moment for a YouTube Short, around clip time ${Math.round(c.s - a)}-${Math.round(c.e - a)} s: "${c.title}" - ${c.why}${c.quote ? ` (quote: "${c.quote}")` : ''}.

${CAT_HELP}
${extra ? `\nUser's extra request (category "custom"): ${extra}\n` : ''}
Decide whether this is really a good Short:
- Is the reaction real? Use the voice (tone, loudness, laughter, screams), the face camera if there is one, and what happens in the game. A calm voice saying a scary word is not a scare; casual swearing is not rage.
- Would a viewer understand it without more context, and is it engaging?
- If the moment belongs to another category, change cat.
Then set exact boundaries in CLIP seconds: start shortly before the setup or build-up (it may be silent action), end right after the payoff or punchline, not in the middle of a sentence. Usually 15-90 s.
keep: true only if it is a good Short. score: 1-10. title (at most 60 characters) and why (one sentence about what happens, mention what is seen and heard) in ${lang}.

Transcript of the clip (seconds from the start of the video, may contain recognition errors):
${lines}`;
}

// ---------------------------------------------------------------- головне
async function findMoments({ fetcher, key, tier, extra, lang, job, workDir, cutClip, signal, onProgress = () => {}, log = () => {} }) {
  let words;
  try { words = JSON.parse(fs.readFileSync(path.join(workDir, 'transcript.json'), 'utf8')).words || []; } catch { words = null; }
  if (!words || !words.length) throw new GeminiError(tr('Для цього відео ще немає тексту. Спершу перевірте його на мати.'), 'nodata');
  const duration = job.duration || words[words.length - 1].e;
  const L = LANGS[lang] || LANGS.uk;
  extra = String(extra || '').trim().slice(0, 500);
  const usage = { in: 0, out: 0 };

  onProgress({ stage: 'model' });
  const model = pickModel(await listModels(fetcher, key).catch((e) => { if (e.kind === 'key') throw e; return []; }), tier);
  log('shorts', job.id, 'model', model);

  // 1) текст
  const wins = windows(duration);
  let cands = [], done = 0;
  onProgress({ stage: 'text', done, total: wins.length });
  await pool(wins, 3, async ([from, to]) => {
    const lines = compact(words, from, to);
    if (lines.length > 40) {
      const r = await generate(fetcher, key, model, [{ text: textPrompt({ lines, from, to, lang: L, extra, title: job.title }) }], textSchema, { signal, usage });
      for (const m of (r && r.moments) || []) {
        const s = Number(m.start), e = Number(m.end);
        if (!Number.isFinite(s) || !Number.isFinite(e) || e - s < 3 || s < from - 30 || s > to + 30) continue;
        cands.push({ cat: CATS.includes(m.cat) ? m.cat : 'funny', s: Math.max(0, s), e: Math.min(duration, e), title: String(m.title || '').slice(0, 120),
          why: String(m.why || '').slice(0, 400), quote: String(m.quote || '').slice(0, 200), confidence: Number(m.confidence) || 0 });
      }
    }
    onProgress({ stage: 'text', done: ++done, total: wins.length });
  }, signal);
  cands = dedupe(cands).sort((a, b) => b.confidence - a.confidence);
  log('shorts', job.id, 'candidates', cands.length);
  const toCheck = cands.slice(0, MAX_CHECK);

  // 2) відео й звук
  const kept = [];
  done = 0;
  onProgress({ stage: 'check', done, total: toCheck.length, found: 0 });
  const tmp = path.join(workDir, 'shorts-tmp');
  fs.mkdirSync(tmp, { recursive: true });
  try {
    await pool(toCheck, 3, async (c, i) => {
      const a = Math.max(0, c.s - PRE), b = Math.min(duration, Math.max(c.e + POST, a + 20), a + MAXCLIP);
      const file = path.join(tmp, `c${i}.mp4`);
      try {
        await cutClip(a, b - a, file);
        const data = fs.readFileSync(file).toString('base64');
        const r = await generate(fetcher, key, model, [
          { inline_data: { mime_type: 'video/mp4', data } },
          { text: checkPrompt({ c, a, b, lines: compact(words, a, b), lang: L, extra }) },
        ], checkSchema, { signal, usage });
        let s = a + Number(r.start), e = a + Number(r.end);
        if (r.keep && Number(r.score) >= 6 && Number.isFinite(s) && Number.isFinite(e) && e - s >= 5) {
          s = Math.max(a, s); e = Math.min(b, e);
          kept.push({ cat: CATS.includes(r.cat) ? r.cat : c.cat, s: +s.toFixed(1), e: +e.toFixed(1), title: String(r.title || c.title).slice(0, 120),
            why: String(r.why || c.why).slice(0, 400), checked: 'frames', score: Number(r.score), quote: c.quote });
        }
      } catch (e) {
        if (e.kind === 'abort' || e.kind === 'key' || e.kind === 'busy') throw e;
        log('shorts', job.id, 'check failed', i, e.message);
      } finally { fs.rmSync(file, { force: true }); }
      onProgress({ stage: 'check', done: ++done, total: toCheck.length, found: kept.length });
    }, signal);
  } finally { fs.rmSync(tmp, { recursive: true, force: true }); }

  const moments = dedupe(kept.map((k) => ({ ...k, confidence: k.score }))).sort((x, y) => x.s - y.s)
    .map((m, i) => { const { confidence, ...rest } = m; return { id: `g${i + 1}_${Math.round(m.s)}`, ...rest }; });
  const data = { version: 1, source: 'gemini', model, created: new Date().toISOString(), extra: extra || undefined,
    candidates: cands.length, checked: toCheck.length, usage, moments };
  const f = path.join(workDir, 'moments.json');
  fs.writeFileSync(f + '.tmp', JSON.stringify(data, null, 1));
  fs.renameSync(f + '.tmp', f);
  log('shorts', job.id, 'done', moments.length, 'tokens', usage.in, usage.out);
  return { moments: moments.length, candidates: cands.length, checked: toCheck.length, usage, model };
}

// до n завдань одночасно; перша помилка зупиняє решту
async function pool(items, n, fn, signal) {
  let i = 0, err = null;
  const worker = async () => {
    while (!err && i < items.length) {
      if (signal && signal.aborted) { err = new GeminiError(tr('Зупинено'), 'abort'); break; }
      const k = i++;
      try { await fn(items[k], k); } catch (e) { err = err || e; }
    }
  };
  await Promise.all(Array.from({ length: Math.min(n, items.length) }, worker));
  if (err) throw err;
}

module.exports = { findMoments, verifyKey, pickModel, compact, windows, dedupe, generate, GeminiError, fmt };
