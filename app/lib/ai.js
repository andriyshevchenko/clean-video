'use strict';
// Розпізнавання подій: кадри з manifest.json порціями (по хвилині) -> мультимодальна модель через протокол OpenAI
// (OpenRouter, власний сервер vLLM на RunPod тощо) -> events.json у папці відео.
// Кожна готова хвилина зберігається окремо в .state/ai-<модель>/: перервали - продовжимо з того ж місця, нічого не платимо вдруге.
// Відео ділиться на кілька «доріжок», що йдуть одночасно; усередині доріжки хвилини йдуть по черзі, і модель бачить,
// чим закінчилась попередня хвилина (локацію, останню подію), - так одна подія не рветься на шматки.
const fs = require('fs');
const path = require('path');

class Stop extends Error {}
const sleep = (ms, signal) => new Promise((res, rej) => {
  if (signal && signal.aborted) return rej(new Stop('stopped'));
  const t = setTimeout(() => { signal && signal.removeEventListener('abort', on); res(); }, ms);
  const on = () => { clearTimeout(t); rej(new Stop('stopped')); };
  signal && signal.addEventListener('abort', on, { once: true });
});

const CHUNK_MS = Number(process.env.CV_AI_CHUNK_MS || 60000);
const MAX_IMAGES = 30;              // кадрів на запит: більше - дорожче й повільніше, а нового майже не додає
const LANES = Number(process.env.CV_AI_LANES || 3);
const TIMEOUT_MS = Number(process.env.CV_AI_TIMEOUT_MS || 180000);
const BACKOFF = Number(process.env.CV_AI_BACKOFF || 10);   // секунд до першого повтору
const PROMPT_V = 1;                 // змінили підказку - старі хвилини не змішуються з новими
const TAGS = ['combat', 'mutants', 'humans', 'loot', 'trade', 'dialog', 'pda_task', 'travel', 'rest', 'emission', 'low_hp', 'repair', 'stash'];
const HP = ['high', 'mid', 'low', 'critical'];
const LANG = { ru: 'Russian', uk: 'Ukrainian', en: 'English', pl: 'Polish', de: 'German' };

const DEFAULT_URL = 'https://openrouter.ai/api/v1';
const DEFAULT_MODEL = 'qwen/qwen3-vl-30b-a3b-instruct';

function readJson(f) { try { return JSON.parse(fs.readFileSync(f, 'utf8')); } catch { return null; } }
function writeAtomic(f, data) { const t = f + '.tmp'; fs.writeFileSync(t, data); fs.renameSync(t, f); }
const stateDir = (dir, model) => path.join(dir, '.state', 'ai-' + String(model).replace(/[^\w.-]+/g, '_').slice(0, 80) + '-v' + PROMPT_V);

// хвилини відео: кадри з manifest, не більше MAX_IMAGES (рівномірно; кадри зміни сцени - в першу чергу)
function chunks(manifest) {
  const by = new Map();
  for (const f of manifest.frames || []) {
    const k = Math.floor(f.t_ms / CHUNK_MS);
    if (!by.has(k)) by.set(k, []);
    by.get(k).push(f);
  }
  const out = [];
  for (const [k, fr] of [...by.entries()].sort((a, b) => a[0] - b[0])) {
    let pick = fr;
    if (fr.length > MAX_IMAGES) {
      const scene = fr.filter((f) => f.kind === 'scene').slice(0, Math.floor(MAX_IMAGES / 3));
      const rest = fr.filter((f) => f.kind !== 'scene');
      let iv;
      if (rest.length <= MAX_IMAGES - scene.length) {   // звичайних мало - беремо всі, решту місць - кадрам сцени
        iv = rest;
        scene.push(...fr.filter((f) => f.kind === 'scene' && !scene.includes(f)).slice(0, MAX_IMAGES - rest.length - scene.length));
      } else {
        const need = MAX_IMAGES - scene.length, step = rest.length / need;
        iv = Array.from({ length: need }, (_, i) => rest[Math.floor(i * step)]);
      }
      pick = [...new Set([...scene, ...iv])].sort((a, b) => a.t_ms - b.t_ms);
    }
    out.push({ k, start: k * CHUNK_MS, end: Math.min((k + 1) * CHUNK_MS, manifest.duration_ms || Infinity), frames: pick });
  }
  return out;
}

function prompt(manifest) {
  const lang = LANG[manifest.language] || manifest.language || 'the language of the game';
  return [
    `You watch gameplay footage${manifest.game ? ' of ' + manifest.game : ''} as a sequence of screenshots, each labelled with its time in milliseconds from the start of the video.`,
    'Write a log of what happens: every meaningful event (fights, enemies, deaths and near-deaths, looting, trading, dialogs, new PDA tasks, travel between locations, rest, emissions, repairs, stashes).',
    'Do not invent anything that is not visible. Routine walking with nothing happening is one "travel" event, not many.',
    'Answer with JSON only, no other text:',
    '{"events":[{"t_start_ms":0,"t_end_ms":0,"location":"","summary":"","tags":[],"hp":null,"importance":1,"text_seen":null,"frame_t_ms":0,"continues_previous":false}]}',
    `- location, summary, text_seen: in ${lang}. location - the game location if you can tell (from the map, PDA, signs), else null.`,
    `- tags: only from ${JSON.stringify(TAGS)}.`,
    `- hp: health bar state, one of ${JSON.stringify(HP)}, or null if not visible.`,
    '- importance: 1 (routine) to 5 (climax of a video, e.g. close to death, big fight, rare find).',
    '- text_seen: important on-screen text (PDA messages, dialog lines, item names), else null.',
    '- frame_t_ms: the time of the screenshot that shows the event best; it must be one of the given times.',
    '- continues_previous: true only for the first event if it is the same event that the previous minute ended with.',
    '- t_start_ms and t_end_ms must be within the times of the given screenshots.',
  ].join('\n');
}

// JSON з відповіді моделі: буває в ```json ... ``` чи з текстом довкола
function parseJson(text) {
  const s = String(text || '').replace(/^\s*```(?:json)?\s*/i, '').replace(/\s*```\s*$/, '');
  try { return JSON.parse(s); } catch { }
  const a = s.indexOf('{'), b = s.lastIndexOf('}');
  if (a >= 0 && b > a) { try { return JSON.parse(s.slice(a, b + 1)); } catch { } }
  return null;
}

// події однієї хвилини: лише в її межах, теги й стан здоровʼя з дозволеного набору, кадр - з поданих
function clean(raw, ch) {
  const lo = ch.start, hi = Math.max(ch.end, ch.frames.length ? ch.frames[ch.frames.length - 1].t_ms : ch.end);
  const near = (t) => ch.frames.reduce((best, f) => (Math.abs(f.t_ms - t) < Math.abs(best.t_ms - t) ? f : best), ch.frames[0]);
  const str = (x, n) => (x == null || x === '' ? null : String(x).slice(0, n));
  const list = Array.isArray(raw && raw.events) ? raw.events : Array.isArray(raw) ? raw : [];
  const out = [];
  const firstRaw = list[0];
  for (const e of list) {
    if (!e || typeof e !== 'object') continue;
    let a = Number(e.t_start_ms), b = Number(e.t_end_ms);
    if (!Number.isFinite(a)) continue;
    a = Math.max(lo, Math.min(hi, Math.round(a)));
    b = Number.isFinite(b) ? Math.max(a, Math.min(hi, Math.round(b))) : a;
    const ft = Number(e.frame_t_ms);
    const fr = near(Number.isFinite(ft) ? ft : a);
    const imp = Number(e.importance);
    out.push({
      t_start_ms: a, t_end_ms: b, location: str(e.location, 200), summary: str(e.summary, 1000) || '',
      tags: Array.isArray(e.tags) ? [...new Set(e.tags.map(String).filter((t) => TAGS.includes(t)))] : [],
      hp: HP.includes(e.hp) ? e.hp : null,
      importance: Number.isFinite(imp) ? Math.max(1, Math.min(5, Math.round(imp))) : 1,
      text_seen: str(e.text_seen, 1000), frame: fr ? fr.file : null,
      continues_previous: e === firstRaw && e.continues_previous === true,
    });
  }
  out.sort((x, y) => x.t_start_ms - y.t_start_ms);
  // «продовжує попередню хвилину» має сенс лише для найпершої події хвилини
  for (const [i, e] of out.entries()) if (i > 0 || !e.continues_previous) delete e.continues_previous;
  return out;
}

// Помилки сервісу: повторювати (мережа, 408/429/5xx) чи зупинитись з поясненням
class ApiError extends Error { constructor(msg, status, kind) { super(msg); this.status = status; this.kind = kind; } }
function apiError(status, body) {
  let msg = '';
  try { const j = JSON.parse(body); msg = (j.error && (j.error.message || j.error)) || j.message || ''; } catch { msg = String(body || '').slice(0, 200); }
  msg = String(msg).slice(0, 300);
  if (status === 401) return new ApiError('Сервіс не прийняв ключ (401): ' + msg, status, 'auth');
  if (status === 403) return new ApiError('Сервіс відмовив у доступі (403): ' + msg, status, 'auth');
  if (status === 402) return new ApiError('На рахунку сервісу закінчились гроші (402). Поповніть баланс і натисніть «Продовжити». ' + msg, status, 'money');
  if (status === 408 || status === 429 || status >= 500) return new ApiError('Сервіс: ' + status + ' ' + msg, status, 'retry');
  return new ApiError('Сервіс відхилив запит (' + status + '): ' + msg, status, 'fatal');
}

async function ask(o, ch, ctxText, maxTokens) {
  const content = [{ type: 'text', text: ctxText }];
  for (const f of ch.frames) {
    let buf = fs.readFileSync(path.join(o.dir, f.file));
    if (o.resize) { try { buf = o.resize(buf); } catch { } }   // великі кадри (1080p, 4K) зменшуємо: інакше в рази дорожче
    content.push({ type: 'text', text: 't=' + f.t_ms + ' ms' });
    content.push({ type: 'image_url', image_url: { url: 'data:image/jpeg;base64,' + buf.toString('base64') } });
  }
  const body = { model: o.model, temperature: 0.2, max_tokens: maxTokens, messages: [{ role: 'system', content: o.system }, { role: 'user', content }] };
  if (o.jsonMode.on) body.response_format = { type: 'json_object' };
  if (/openrouter\.ai/.test(o.url)) body.usage = { include: true };   // OpenRouter тоді повертає й ціну запиту
  const ac = new AbortController();
  const onAbort = () => ac.abort();
  o.signal && o.signal.addEventListener('abort', onAbort, { once: true });
  const timer = setTimeout(() => ac.abort(), TIMEOUT_MS);
  let r, text;
  try {
    r = await (o.fetch || fetch)(o.url.replace(/\/+$/, '') + '/chat/completions', {
      method: 'POST', signal: ac.signal,
      headers: { 'Content-Type': 'application/json', ...(o.key ? { Authorization: 'Bearer ' + o.key } : {}), 'X-Title': 'Clean Video' },
      body: JSON.stringify(body),
    });
    text = await r.text();
  } catch (e) {
    if (o.signal && o.signal.aborted) throw new Stop('stopped');
    throw new ApiError('Немає відповіді від сервісу: ' + String(e.message || e).slice(0, 200), 0, 'retry');
  } finally { clearTimeout(timer); o.signal && o.signal.removeEventListener('abort', onAbort); }
  if (!r.ok) throw apiError(r.status, text);
  let j;
  try { j = JSON.parse(text); } catch { throw new ApiError('Сервіс повернув не JSON', r.status, 'retry'); }
  if (j.error) {
    const code = Number(j.error.code);
    if (Number.isFinite(code) && code >= 400) throw apiError(code, JSON.stringify(j));
    throw new ApiError('Сервіс повернув помилку: ' + String(j.error.message || '').slice(0, 200), r.status, 'bad');
  }
  const ch0 = j.choices && j.choices[0];
  const msg = ch0 && ch0.message;
  const u = j.usage || {};
  return { finish: ch0 && ch0.finish_reason, text: msg ? (typeof msg.content === 'string' ? msg.content : Array.isArray(msg.content) ? msg.content.map((c) => c.text || '').join('') : '') : '',
    usage: { prompt: Number(u.prompt_tokens) || 0, completion: Number(u.completion_tokens) || 0, cost: Number.isFinite(Number(u.cost)) ? Number(u.cost) : null } };
}

// одна хвилина: до 3 спроб отримати розбірливий JSON; мережеві збої й 429/5xx - чекаємо й повторюємо без ліку
async function doChunk(o, ch, prev, prior) {
  const ctx = prev && prev.events && prev.events.length
    ? 'Previous minute ended with: ' + JSON.stringify({ location: prev.events[prev.events.length - 1].location, summary: prev.events[prev.events.length - 1].summary, tags: prev.events[prev.events.length - 1].tags })
    : 'This is the first minute of this part of the video.';
  // гроші, витрачені на попередні невдалі спроби цієї хвилини, теж рахуємо
  const usage = { prompt: prior ? prior.prompt : 0, completion: prior ? prior.completion : 0, cost: prior ? prior.cost || 0 : 0 };
  const hasCtx = !!(prev && prev.events && prev.events.length);
  let net = 0, maxTokens = 8000;
  for (let tries = 0; tries < 3;) {
    if (o.signal && o.signal.aborted) throw new Stop('stopped');
    let res;
    try { res = await ask(o, ch, ctx + (tries ? '\nReturn valid JSON only.' : ''), maxTokens); } catch (e) {
      if (e instanceof Stop) throw e;
      // сервер не знає режиму JSON - вимикаємо його й пробуємо ще раз
      if (e.kind === 'fatal' && e.status === 400 && o.jsonMode.on && /response_format|json/i.test(e.message)) { o.jsonMode.on = false; continue; }
      if (e.kind === 'bad') { tries++; continue; }
      if (e.kind !== 'retry') throw e;
      const wait = Math.min(300, BACKOFF * 2 ** Math.min(net++, 5));
      o.onWait && o.onWait(wait, e.message);
      await sleep(wait * 1000, o.signal);
      o.onWait && o.onWait(0);
      continue;
    }
    usage.prompt += res.usage.prompt; usage.completion += res.usage.completion;
    if (res.usage.cost != null) usage.cost += res.usage.cost;
    try { o.onUsage && o.onUsage(res.usage); } catch { }
    const j = parseJson(res.text);
    if (j) return { k: ch.k, events: clean(j, ch), usage, ctx: hasCtx };
    o.log && o.log('ai: unreadable answer for minute ' + ch.k + (res.finish === 'length' ? ' (cut off)' : '') + ': ' + String(res.text).slice(0, 200));
    if (res.finish === 'length') maxTokens = 16000;   // відповідь обрізано - наступного разу більше місця
    tries++;
  }
  return { k: ch.k, events: [], usage, failed: true };
}

// Подія, що триває через межу хвилин, приходить двома шматками - зшиваємо
function merge(results) {
  const all = [];
  let prevK = null;
  for (const r of results) {
    for (const [i, e] of r.events.entries()) {
      const last = all[all.length - 1];
      // зшиваємо лише першу подію хвилини, якщо модель бачила попередню хвилину і та справді щойно передувала
      if (i === 0 && e.continues_previous && r.ctx && prevK === r.k - 1 && last && e.t_start_ms - last.t_end_ms <= CHUNK_MS) {
        last.t_end_ms = Math.max(last.t_end_ms, e.t_end_ms);
        last.tags = [...new Set([...last.tags, ...e.tags])];
        if (e.importance > last.importance) { last.importance = e.importance; last.frame = e.frame || last.frame; }
        if (e.hp && (!last.hp || HP.indexOf(e.hp) > HP.indexOf(last.hp))) last.hp = e.hp;
        if (e.text_seen && !(last.text_seen || '').includes(e.text_seen)) last.text_seen = [last.text_seen, e.text_seen].filter(Boolean).join(' | ').slice(0, 2000);
        if (!last.location) last.location = e.location;
        continue;
      }
      const { continues_previous, ...rest } = e;
      all.push({ ...rest });
    }
    prevK = r.k;
  }
  return all;
}

function writeEvents(o, manifest, results, total) {
  const usage = results.reduce((a, r) => ({ prompt: a.prompt + r.usage.prompt, completion: a.completion + r.usage.completion, cost: a.cost + (r.usage.cost || 0) }), { prompt: 0, completion: 0, cost: 0 });
  const failed = results.filter((r) => r.failed).length;
  const out = { video_id: manifest.video_id, model: o.model, created_at: new Date().toISOString(), chunk_ms: CHUNK_MS,
    minutes_done: results.length, minutes_total: total, minutes_failed: failed, usage, events: merge(results) };
  writeAtomic(path.join(o.dir, 'events.json'), JSON.stringify(out, null, 1));
  return out;
}

// o: { dir, url, key, model, signal, fetch, log, onProgress({ done, total, usage }), onWait(sec, msg) }
async function recognize(o) {
  const manifest = readJson(path.join(o.dir, 'manifest.json'));
  if (!manifest || !Array.isArray(manifest.frames) || !manifest.frames.length) throw new Error('Немає manifest.json з кадрами: спершу підготуйте відео.');
  o = { ...o, url: o.url || DEFAULT_URL, model: o.model || DEFAULT_MODEL };
  o.system = prompt(manifest);
  o.jsonMode = { on: true };
  const sd = stateDir(o.dir, o.model);
  fs.mkdirSync(sd, { recursive: true });
  // журнал, що прийшов не від нас (з Hugging Face, з файлу): не затираємо, а відкладаємо поруч
  const evFile = path.join(o.dir, 'events.json');
  const old = fs.existsSync(evFile) ? readJson(evFile) : null;
  if (fs.existsSync(evFile) && !(old && old.minutes_total != null)) fs.renameSync(evFile, path.join(o.dir, `events.${new Date().toISOString().replace(/[:.]/g, '-')}.bak.json`));
  const all = chunks(manifest);
  const done = new Map(), prior = new Map();
  for (const ch of all) {
    const r = readJson(path.join(sd, ch.k + '.json'));
    if (!r || !Array.isArray(r.events)) continue;
    if (r.failed) { prior.set(ch.k, r.usage); done.set(ch.k, r); }   // невдалі хвилини пробуємо знову, витрачене - памʼятаємо
    else done.set(ch.k, r);
  }
  const usage0 = () => [...done.values()].reduce((a, r) => ({ prompt: a.prompt + r.usage.prompt, completion: a.completion + r.usage.completion, cost: a.cost + (r.usage.cost || 0) }), { prompt: 0, completion: 0, cost: 0 });
  const report = () => o.onProgress && o.onProgress({ done: [...done.values()].filter((r) => !r.failed).length, total: all.length, usage: usage0() });
  report();
  const todo = all.filter((ch) => !done.has(ch.k) || done.get(ch.k).failed);
  const lanes = Math.max(1, Math.min(LANES, todo.length));
  const per = Math.ceil(todo.length / lanes);
  let fatal = null;
  const stopLanes = new AbortController();
  const signal = o.signal ? AbortSignal.any([o.signal, stopLanes.signal]) : stopLanes.signal;
  const oo = { ...o, signal };
  await Promise.all(Array.from({ length: lanes }, async (_, li) => {
    try {
      for (const ch of todo.slice(li * per, (li + 1) * per)) {
        const p = done.get(ch.k - 1);
        const r = await doChunk(oo, ch, p && !p.failed ? p : null, prior.get(ch.k));
        writeAtomic(path.join(sd, ch.k + '.json'), JSON.stringify(r));
        done.set(ch.k, r);
        report();
        writeEvents(o, manifest, [...done.values()].sort((a, b) => a.k - b.k), all.length);   // частковий журнал видно одразу
      }
    } catch (e) {   // будь-яка помилка (і запису на диск) зупиняє всі доріжки: платних запитів «у фоні» не лишається
      if (!fatal && !(e instanceof Stop)) { fatal = e; stopLanes.abort(); }
    }
  }));
  if (fatal) throw fatal;
  if (o.signal && o.signal.aborted) throw new Stop('stopped');
  const res = writeEvents(o, manifest, [...done.values()].sort((a, b) => a.k - b.k), all.length);
  return { events: res.events.length, usage: res.usage, failed: res.minutes_failed, total: all.length };
}

// Перевірка ключа: OpenRouter має /key (без витрат); інші сервіси - список моделей
async function checkKey(url, key, opts = {}) {
  const base = String(url || DEFAULT_URL).replace(/\/+$/, '');
  const f = opts.fetch || fetch;
  const ep = /openrouter\.ai/.test(base) ? '/key' : '/models';
  const r = await f(base + ep, { headers: key ? { Authorization: 'Bearer ' + key } : {}, signal: AbortSignal.timeout(20000) });
  const text = await r.text();
  if (!r.ok) throw apiError(r.status, text);
  if (ep !== '/key') return {};
  // баланс рахунку (не ліміт ключа); не вийшло - не страшно, ключ уже перевірено
  try { const b = await balance(key, opts); if (b != null) return { balance: b }; } catch { }
  return {};
}
// залишок на рахунку OpenRouter, $ (null - невідомо)
async function balance(key, opts = {}) {
  const c = await (opts.fetch || fetch)(DEFAULT_URL + '/credits', { headers: { Authorization: 'Bearer ' + key }, signal: AbortSignal.timeout(20000) });
  if (!c.ok) throw apiError(c.status, await c.text());
  const d = (JSON.parse(await c.text()) || {}).data;
  return d && Number.isFinite(Number(d.total_credits)) ? Number(d.total_credits) - (Number(d.total_usage) || 0) : null;
}

module.exports = { recognize, checkKey, balance, chunks, clean, parseJson, merge, Stop, ApiError, DEFAULT_URL, DEFAULT_MODEL, TAGS };
