'use strict';
// Розпізнавання подій: відео ріжемо на шматки по хвилині (480p, 2 кадри/с, моно звук) і віддаємо мультимодальній
// моделі цілим відео зі звуком через протокол OpenAI (OpenRouter, власний сервер vLLM на RunPod) -> events.json.
// Модель бачить рух і чує гру: постріли, вибухи, сирену викиду, рацію, голоси. Кадри з manifest - лише для мініатюр.
// Кожна готова хвилина зберігається окремо в .state/ai-<модель>/: перервали - продовжимо з того ж місця, нічого не платимо вдруге.
// Відео ділиться на кілька «доріжок», що йдуть одночасно; усередині доріжки хвилини йдуть по черзі, і модель бачить,
// чим закінчилась попередня хвилина (локацію, останню подію), - так одна подія не рветься на шматки.
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawn } = require('child_process');
const agent = require('./agent');
const agy = require('./agy');
const tech = require('./tech');

class Stop extends Error {}
const sleep = (ms, signal) => new Promise((res, rej) => {
  if (signal && signal.aborted) return rej(new Stop('stopped'));
  const t = setTimeout(() => { signal && signal.removeEventListener('abort', on); res(); }, ms);
  const on = () => { clearTimeout(t); rej(new Stop('stopped')); };
  signal && signal.addEventListener('abort', on, { once: true });
});

const CHUNK_MS = Number(process.env.CV_AI_CHUNK_MS || 60000);
const LANES = Number(process.env.CV_AI_LANES || 3);
const TIMEOUT_MS = Number(process.env.CV_AI_TIMEOUT_MS || 300000);
const BACKOFF = Number(process.env.CV_AI_BACKOFF || 10);   // секунд до першого повтору
const PROMPT_V = 2;                 // 2: відео зі звуком замість кадрів; старі хвилини не змішуються з новими
const TAGS = ['combat', 'mutants', 'humans', 'loot', 'trade', 'dialog', 'pda_task', 'travel', 'rest', 'emission', 'low_hp', 'repair', 'stash'];
const HP = ['high', 'mid', 'low', 'critical'];
const LANG = { ru: 'Russian', uk: 'Ukrainian', en: 'English', pl: 'Polish', de: 'German' };

const DEFAULT_URL = process.env.CV_AI_URL || 'https://openrouter.ai/api/v1';
// Найпотужніша модель Google: бачить відео й чує звук; ≈ $2.5 за годину відео (перевірено). Дешевше:
// google/gemini-3.5-flash-lite (≈ $0.15/год). Qwen Omni на OpenRouter - лише в Alibaba, яка зберігає дані:
// з увімкненим Zero Data Retention вона недоступна
const DEFAULT_MODEL = 'google/gemini-4-carbon';

function readJson(f) { try { return JSON.parse(fs.readFileSync(f, 'utf8')); } catch { return null; } }
function writeAtomic(f, data) { const t = f + '.tmp'; fs.writeFileSync(t, data); fs.renameSync(t, f); }
const logId = (model) => String(model).replace(/[^\w.-]+/g, '_').slice(0, 80);
const stateDir = (dir, model) => path.join(dir, '.state', 'ai-' + logId(model) + '-v' + PROMPT_V);

// хвилини відео (за тривалістю) і кадри кожної - для мініатюр подій
function chunks(manifest) {
  const frames = manifest.frames || [];
  const dur = manifest.duration_ms || (frames.length ? frames[frames.length - 1].t_ms + 1000 : 0);
  const out = [];
  for (let k = 0; k * CHUNK_MS < dur; k++) {
    const start = k * CHUNK_MS, end = Math.min((k + 1) * CHUNK_MS, dur);
    if (end - start < 1000 && k > 0) {   // хвіст менше секунди - до попередньої хвилини
      const last = out[out.length - 1];
      last.end = end; last.frames = frames.filter((f) => f.t_ms >= last.start && f.t_ms < end);
      break;
    }
    out.push({ k, start, end, frames: frames.filter((f) => f.t_ms >= start && f.t_ms < end) });
  }
  return out;
}

const mmss = (ms) => { const s = Math.round(ms / 1000); return Math.floor(s / 60) + ':' + String(s % 60).padStart(2, '0'); };
// Цей текст - слово в слово той, з яким розпізнавання було найточнішим (0.7.29). Не додавати сюди інших завдань:
// щойно модель ще й шукала технічні моменти, вона почала вигадувати постріли й зайвих людей. Технічне - окремий прохід (scanTechnical).
function prompt(manifest) {
  const lang = LANG[manifest.language] || manifest.language || 'the language of the game';
  return [
    `You watch clips of gameplay footage${manifest.game ? ' of ' + manifest.game : ''}. Each clip has sound: use both what you see and what you hear (gunshots, explosions, emission sirens, radio, NPC speech, mutant noises, alarms).`,
    'Write a log of what happens: every meaningful event (fights, enemies, deaths and near-deaths, looting, trading, dialogs, new PDA tasks, travel between locations, rest, emissions, repairs, stashes).',
    'Do not invent anything that is not visible or audible. Routine walking with nothing happening is one "travel" event, not many.',
    'All times are in seconds from the start of THIS clip.',
    'Answer with JSON only, no other text:',
    '{"events":[{"t_start_s":0,"t_end_s":0,"best_s":0,"location":"","summary":"","heard":null,"tags":[],"hp":null,"importance":1,"text_seen":null,"continues_previous":false}]}',
    `- location, summary, heard, text_seen: in ${lang}. location - the game location if you can tell (from the map, PDA, signs, speech), else null.`,
    '- heard: important sounds or speech in this event (short), else null.',
    `- tags: only from ${JSON.stringify(TAGS)}.`,
    `- hp: health bar state, one of ${JSON.stringify(HP)}, or null if not visible.`,
    '- importance: 1 (routine) to 5 (climax of a video, e.g. close to death, big fight, rare find).',
    '- text_seen: important on-screen text (PDA messages, dialog lines, item names), else null.',
    '- best_s: the moment that shows the event best.',
    '- continues_previous: true only for the first event if it is the same event that the previous clip ended with.',
  ].join('\n');
}

// шматок відео для моделі: 480p (менше - якщо оригінал менший), 2 кадри/с, моно 16 кГц - дешево, а рух і звук лишаються
function cutClip(o, ch, out) {
  return new Promise((resolve, reject) => {
    if (o.signal && o.signal.aborted) return reject(new Stop('stopped'));
    const args = ['-hide_banner', '-nostdin', '-y', '-threads', '2', '-ss', String(ch.start / 1000), '-t', String((ch.end - ch.start) / 1000), '-i', o.source,
      '-map', '0:v:0', '-map', '0:a:0?', '-vf', "fps=2,scale=-2:'min(480,trunc(ih/2)*2)',format=yuv420p", '-c:v', 'libx264', '-preset', 'veryfast', '-crf', '30',
      '-c:a', 'aac', '-b:a', '32k', '-ac', '1', '-ar', '16000', '-movflags', '+faststart', out];
    const p = spawn(o.ffmpeg || 'ffmpeg', args, { windowsHide: true, stdio: ['ignore', 'ignore', 'pipe'] });
    try { os.setPriority(p.pid, os.constants.priority.PRIORITY_BELOW_NORMAL); } catch { }
    let err = '';
    p.stderr.on('data', (d) => { err = (err + d).slice(-2000); });
    const onAbort = () => { try { p.kill(); } catch { } };
    o.signal && o.signal.addEventListener('abort', onAbort, { once: true });
    p.on('error', (e) => { o.signal && o.signal.removeEventListener('abort', onAbort); reject(e); });
    p.on('close', (code) => {
      o.signal && o.signal.removeEventListener('abort', onAbort);
      if (o.signal && o.signal.aborted) return reject(new Stop('stopped'));
      // шматок за кінцем відео (тривалість контейнера буває більшою) - порожній файл: подій там немає
      if (/Output file is empty/i.test(err) || (code === 0 && fs.existsSync(out) && fs.statSync(out).size < 2048)) { fs.rmSync(out, { force: true }); return resolve(null); }
      if (code !== 0 || !fs.existsSync(out)) return reject(new Error('ffmpeg (шматок відео): ' + err.trim().split('\n').slice(-2).join(' | ')));
      resolve(out);
    });
  });
}

// час від моделі: секунди від початку шматка (число чи «1:23») -> мс від початку відео
// «12», «12.5», «12s», «1:23», «0:01:23»; якщо модель все ж дала час від початку всього відео - розпізнаємо й це
function secToMs(x, ch) {
  if (x == null || x === '') return NaN;
  let s = Number(x);
  if (!Number.isFinite(s)) {
    const t = String(x).trim().replace(/\s*(s|sec|с|сек)\.?$/i, '');
    const m = /^(?:(\d+):)?(\d+):(\d{1,2}(?:\.\d+)?)$/.exec(t);
    s = m ? Number(m[1] || 0) * 3600 + Number(m[2]) * 60 + Number(m[3]) : Number(t);
  }
  if (!Number.isFinite(s)) return NaN;
  const ms = Math.round(s * 1000), len = ch.end - ch.start;
  if (ms > len + 5000 && ms >= ch.start && ms <= ch.end) return ms;   // абсолютний час
  return ch.start + ms;
}
function toAbs(raw, ch) {
  const list = Array.isArray(raw && raw.events) ? raw.events : Array.isArray(raw) ? raw : [];
  const pick = (e, s, ms) => (e[s] != null ? secToMs(e[s], ch) : e[ms] != null ? Number(e[ms]) : NaN);
  return { events: list.map((e) => (e && typeof e === 'object' ? { ...e, t_start_ms: pick(e, 't_start_s', 't_start_ms'), t_end_ms: pick(e, 't_end_s', 't_end_ms'), frame_t_ms: pick(e, 'best_s', 'frame_t_ms') } : e)) };
}

// JSON з відповіді моделі: буває в ```json ... ``` чи з текстом довкола
function parseJson(text) {
  const s = String(text || '').replace(/^\s*```(?:json)?\s*/i, '').replace(/\s*```\s*$/, '');
  try { return JSON.parse(s); } catch { }
  const a = s.indexOf('{'), b = s.lastIndexOf('}');
  if (a >= 0 && b > a) { try { return JSON.parse(s.slice(a, b + 1)); } catch { } }
  return null;
}

// події однієї хвилини: лише в її межах, теги й стан здоровʼя з дозволеного набору, мініатюра - найближчий кадр
function clean(raw, ch) {
  const lo = ch.start, hi = ch.end;
  // кадрів заздалегідь немає - назвою задаємо час, картинку зробимо після розпізнавання (prep.thumbs)
  const thumb = (t) => `frames/${String(Math.max(lo, Math.min(hi - 200, Math.round(t)))).padStart(9, '0')}.jpg`;
  const near = (t) => (ch.frames.length ? ch.frames.reduce((best, f) => (Math.abs(f.t_ms - t) < Math.abs(best.t_ms - t) ? f : best), ch.frames[0]) : null);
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
      heard: str(e.heard, 500), text_seen: str(e.text_seen, 1000), frame: fr ? fr.file : thumb(Number.isFinite(ft) ? ft : a),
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
  // OpenRouter не пускає до моделі через налаштування приватності акаунта
  if (/ZDR|data policy|guardrail/i.test(msg)) return new ApiError('OpenRouter не пускає до цієї моделі через налаштування приватності акаунта (Zero Data Retention). Вимкніть його на openrouter.ai/settings/privacy або виберіть іншу модель.', status, 'fatal');
  if (status === 401) return new ApiError('Сервіс не прийняв ключ (401): ' + msg, status, 'auth');
  if (status === 403) return new ApiError('Сервіс відмовив у доступі (403): ' + msg, status, 'auth');
  if (status === 402) return new ApiError('На рахунку сервісу закінчились гроші (402). Поповніть баланс і натисніть «Продовжити». ' + msg, status, 'money');
  if (status === 408 || status === 429 || status >= 500) return new ApiError('Сервіс: ' + status + ' ' + msg, status, 'retry');
  return new ApiError('Сервіс відхилив запит (' + status + '): ' + msg, status, 'fatal');
}

// file - для Antigravity, який читає сам файл; у запит до сервісу ця властивість не потрапляє
const videoPart = (clip) => Object.defineProperty({ type: 'video_url', video_url: { url: 'data:video/mp4;base64,' + fs.readFileSync(clip).toString('base64') } }, 'file', { value: clip });
const ask = (o, ch, ctxText, maxTokens, clip) => request(o, [{ role: 'system', content: o.system }, { role: 'user', content: [{ type: 'text', text: ctxText }, videoPart(clip)] }], maxTokens, true);

// один запит до сервісу; hasVideo - у повідомленні є відео
async function request(o, messages, maxTokens, hasVideo, timeoutMs = TIMEOUT_MS) {
  if (o.agy) {   // Antigravity за підпискою: ні адреси, ні ключа
    try { return await agy.ask(o.agy, messages, { signal: o.signal, timeoutMs: Math.max(timeoutMs, 10 * 60e3) }); } catch (e) { if (e.kind === 'stop') throw new Stop('stopped'); throw e; }
  }
  if (!/^https?:/.test(o.url)) throw new ApiError('Невідома адреса сервісу.', 0, 'fatal');
  const body = { model: o.model, temperature: 0.2, max_tokens: maxTokens, messages };
  if (o.jsonMode.on) body.response_format = { type: 'json_object' };
  // власний сервер vLLM з Qwen-Omni бере звук з відео лише з цим параметром
  if (hasVideo && !/openrouter\.ai/.test(o.url) && o.audioKw.on) body.mm_processor_kwargs = { use_audio_in_video: true };
  if (/openrouter\.ai/.test(o.url)) body.usage = { include: true };   // OpenRouter тоді повертає й ціну запиту
  const ac = new AbortController();
  const onAbort = () => ac.abort();
  o.signal && o.signal.addEventListener('abort', onAbort, { once: true });
  let timedOut = false;
  const timer = setTimeout(() => { timedOut = true; ac.abort(); }, timeoutMs);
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
    // модель думала задовго: запит міг бути оплачений, тож повторюємо не більше кількох разів
    if (timedOut) throw new ApiError('Модель не відповіла за ' + Math.round(timeoutMs / 60000) + ' хв.', 0, 'timeout');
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

// Підказка гравця до саги. Без неї запит - слово в слово той самий
const notes = (h) => { const t = String(h || '').trim().slice(0, 1500); return t ? '\n\nNotes from the player, who knows this game better than you. They help to name things correctly and to notice what matters to him, but they are not events: report only what is really seen or heard.\n"""\n' + t + '\n"""' : ''; };

// одна хвилина: до 3 спроб отримати розбірливий JSON; мережеві збої й 429/5xx - чекаємо й повторюємо без ліку
async function doChunk(o, ch, prev, prior) {
  const pe = prev && prev.events && prev.events.length ? prev.events[prev.events.length - 1] : null;
  const ctx = `This clip is ${Math.round((ch.end - ch.start) / 1000)} seconds long (it starts at ${mmss(ch.start)} of the full video, but give all times from 0 = the start of this clip).\n`
    + (pe ? 'The previous clip ended with: ' + JSON.stringify({ location: pe.location, summary: pe.summary, tags: pe.tags }) : 'This is the first clip of this part of the video.') + notes(o.hint);
  // шматок відео ріжемо один раз на хвилину (повтори запиту - з тим самим файлом), після відповіді видаляємо
  const clip = path.join(o.clipDir, ch.start + '-' + ch.end + '.mp4');
  if (!fs.existsSync(clip)) {
    let got;
    try { got = await cutClip(o, ch, clip + '.tmp.mp4'); } catch (e) {
      if (e instanceof Stop) throw e;
      // зіпсоване місце у файлі - лише ця хвилина невдала, решта йде далі («Дорозпізнати» спробує знову)
      o.log && o.log('ai: cannot cut minute ' + ch.k + ': ' + String(e.message).slice(0, 300));
      return { k: ch.k, events: [], usage: { prompt: prior ? prior.prompt : 0, completion: prior ? prior.completion : 0, cost: prior ? prior.cost || 0 : 0 }, failed: true };
    }
    if (!got) return { k: ch.k, events: [], usage: { prompt: 0, completion: 0, cost: 0 } };   // за кінцем відео
    fs.renameSync(got, clip);
  }
  // гроші, витрачені на попередні невдалі спроби цієї хвилини, теж рахуємо
  const usage = { prompt: prior ? prior.prompt : 0, completion: prior ? prior.completion : 0, cost: prior ? prior.cost || 0 : 0 };
  const hasCtx = !!(prev && prev.events && prev.events.length);
  let net = 0, maxTokens = 8000;
  for (let tries = 0; tries < 3;) {
    if (o.signal && o.signal.aborted) throw new Stop('stopped');
    let res;
    try { res = await ask(o, ch, ctx + (tries ? '\nReturn valid JSON only.' : ''), maxTokens, clip); } catch (e) {
      if (e instanceof Stop) throw e;
      // сервер не знає режиму JSON - вимикаємо його й пробуємо ще раз
      if (e.kind === 'fatal' && e.status === 400 && o.jsonMode.on && /response_format|json/i.test(e.message)) { o.jsonMode.on = false; continue; }
      if (e.kind === 'fatal' && e.status === 400 && o.audioKw.on && /mm_processor_kwargs|use_audio_in_video|extra/i.test(e.message)) { o.audioKw.on = false; continue; }
      if (e.kind === 'bad' || e.kind === 'timeout') { tries++; continue; }
      if (e.kind !== 'retry' || (o.agy && net >= 5)) throw e;   // програма за підпискою не відповідає довго - кажемо, а не чекаємо без кінця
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
    if (j) { fs.rmSync(clip, { force: true }); return { k: ch.k, events: clean(toAbs(j, ch), ch), technical: tech.clean(j, ch, secToMs), usage, ctx: hasCtx }; }
    o.log && o.log('ai: unreadable answer for minute ' + ch.k + (res.finish === 'length' ? ' (cut off)' : '') + ': ' + String(res.text).slice(0, 200));
    if (res.finish === 'length') maxTokens = 16000;   // відповідь обрізано - наступного разу більше місця
    tries++;
  }
  fs.rmSync(clip, { force: true });
  return { k: ch.k, events: [], usage, failed: true };
}

// Запит з відповіддю JSON (хроніка, сценарій ролика, розмова): ті самі правила повторів, що й для хвилин відео.
// o: { url, key, model, signal, fetch, log, onUsage, onWait }; opts.check(j) -> перевірена відповідь або null (тоді ще спроба)
async function askJson(o, messages, opts = {}) {
  o = { ...o, url: o.url || DEFAULT_URL, model: o.model || DEFAULT_MODEL, jsonMode: o.jsonMode || { on: true }, audioKw: o.audioKw || { on: true } };
  let maxTokens = opts.maxTokens || 16000, net = 0, last = '', slow = 0;
  const timeoutMs = opts.timeoutMs || (opts.hasVideo ? TIMEOUT_MS : TIMEOUT_MS * 4);   // довгі тексти пишуться довше
  for (let tries = 0; tries < 3;) {
    if (o.signal && o.signal.aborted) throw new Stop('stopped');
    let res;
    // o.agent - пише Claude Code за підпискою користувача (лише текст: відео він не дивиться)
    try { res = o.agent && !opts.hasVideo ? await agent.ask(o.agent, messages, { signal: o.signal, timeoutMs }) : await request(o, messages, maxTokens, !!opts.hasVideo, timeoutMs); } catch (e) {
      if (e instanceof Stop) throw e;
      if (e.kind === 'stop') throw new Stop('stopped');
      if (e instanceof agent.AgentError && e.kind === 'retry' && net >= 4) throw e;
      if (e.kind === 'fatal' && e.status === 400 && o.jsonMode.on && /response_format|json/i.test(e.message)) { o.jsonMode.on = false; continue; }
      if (e.kind === 'fatal' && e.status === 400 && opts.hasVideo && o.audioKw.on && /mm_processor_kwargs|use_audio_in_video|extra/i.test(e.message)) { o.audioKw.on = false; continue; }
      if (e.kind === 'timeout' && slow++ < 1) continue;
      if (e.kind === 'bad') { tries++; last = e.message; continue; }
      if (e.kind !== 'retry' || (opts.maxNet != null && net >= opts.maxNet)) throw e;
      const wait = Math.min(300, BACKOFF * 2 ** Math.min(net++, 5));
      o.onWait && o.onWait(wait, e.message);
      await sleep(wait * 1000, o.signal);
      o.onWait && o.onWait(0);
      continue;
    }
    try { o.onUsage && o.onUsage(res.usage); } catch { }
    const j = parseJson(res.text);
    const ok = j ? (opts.check ? opts.check(j) : j) : null;
    if (ok) return ok;
    last = String(res.text).slice(0, 200);
    o.log && o.log('ai: unusable answer' + (res.finish === 'length' ? ' (cut off)' : '') + ': ' + last);
    if (res.finish === 'length') maxTokens = Math.min(64000, maxTokens * 2);
    tries++;
  }
  throw new ApiError('Модель тричі відповіла не так, як треба. Спробуйте ще раз. ' + last, 200, 'unusable');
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
        if (e.heard && !(last.heard || '').includes(e.heard)) last.heard = [last.heard, e.heard].filter(Boolean).join(' | ').slice(0, 1000);
        if (!last.location) last.location = e.location;
        continue;
      }
      const { continues_previous, ...rest } = e;
      // локації не видно - лишаємось там, де були щойно
      if (!rest.location && last && rest.t_start_ms - last.t_end_ms <= CHUNK_MS) rest.location = last.location;
      all.push({ ...rest });
    }
    prevK = r.k;
  }
  return all;
}

function eventsOf(model, manifest, results, total) {
  const usage = results.reduce((a, r) => ({ prompt: a.prompt + r.usage.prompt, completion: a.completion + r.usage.completion, cost: a.cost + (r.usage.cost || 0) }), { prompt: 0, completion: 0, cost: 0 });
  const failed = results.filter((r) => r.failed).length;
  return { video_id: manifest.video_id, model, created_at: new Date().toISOString(), chunk_ms: CHUNK_MS,
    minutes_done: results.length, minutes_total: total, minutes_failed: failed, usage, events: merge(results),
    // що знайдено, і номери хвилин, про які невідомо: старіша версія не питала, хвилина не вдалась або ще не розпізнана
    technical: tech.merge(results.flatMap((r) => r.technical || [])), technical_unknown: Array.from({ length: total }, (_, k) => k).filter((k) => !results.some((r) => r.k === k && Array.isArray(r.technical))) };
}
// o.outs() - куди писати журнал: файл цієї моделі, а якщо він основний - ще й events.json
function writeEvents(o, manifest, results, total) {
  const out = eventsOf(o.model, manifest, results, total), data = JSON.stringify(out, null, 1);
  for (const f of o.outs ? o.outs() : [path.join(o.dir, 'events.json')]) writeAtomic(f, data);
  return out;
}
// моделі, чиї відповіді вже є на диску, і журнал з цих відповідей - без нових запитів
function savedModels(dir) {
  let list = []; try { list = fs.readdirSync(path.join(dir, '.state')); } catch { }
  return list.map((d) => new RegExp('^ai-(.+)-v' + PROMPT_V + '$').exec(d)).filter(Boolean).map((m) => ({ id: m[1], model: m[1].replace('_', '/') }));
}
// відповіді моделі відкладаємо поруч: наступне розпізнавання почнеться з нуля, а оплачене лишиться на диску
function setAside(dir, id) {
  const d = path.join(dir, '.state', 'ai-' + id + '-v' + PROMPT_V); if (!fs.existsSync(d)) return;
  let to = d + '-old'; for (let i = 2; fs.existsSync(to); i++) to = d + '-old-' + i;
  fs.renameSync(d, to);
}
function rebuild(dir, id, model) {
  const manifest = readJson(path.join(dir, 'manifest.json')), sd = path.join(dir, '.state', 'ai-' + id + '-v' + PROMPT_V);
  if (!manifest || !manifest.duration_ms) return null;
  let at = 0;
  const all = chunks(manifest), got = all.map((ch) => { const f = path.join(sd, ch.k + '.json'), r = readJson(f); if (!r || !Array.isArray(r.events)) return null; at = Math.max(at, fs.statSync(f).mtimeMs); return { ...r, usage: r.usage || { prompt: 0, completion: 0, cost: 0 } }; }).filter(Boolean);
  return got.length ? { ...eventsOf(model, manifest, got, all.length), created_at: new Date(at).toISOString() } : null;
}

// o: { dir, url, key, model, signal, fetch, log, onProgress({ done, total, usage }), onWait(sec, msg) }
async function recognize(o) {
  const manifest = readJson(path.join(o.dir, 'manifest.json'));
  if (!manifest || !(manifest.duration_ms || (manifest.frames || []).length)) throw new Error('Немає manifest.json: спершу підготуйте відео.');
  o = { ...o, url: o.url || DEFAULT_URL, model: o.model || DEFAULT_MODEL };
  o.system = prompt(manifest);
  if (!o.source || !fs.existsSync(o.source)) throw new Error('Не знайдено оригінальне відео: ' + (o.source || '') + '. Модель дивиться саме його (зі звуком).');
  o.jsonMode = { on: true }; o.audioKw = { on: true };
  const sd = stateDir(o.dir, o.model);
  fs.mkdirSync(sd, { recursive: true });
  o.clipDir = path.join(o.dir, '.state', 'clips');
  fs.mkdirSync(o.clipDir, { recursive: true });
  // журнал, що прийшов не від нас (з Hugging Face, з файлу): не затираємо, а відкладаємо поруч
  const evFile = path.join(o.dir, 'events.json');
  const old = fs.existsSync(evFile) ? readJson(evFile) : null;
  if (!o.outs && fs.existsSync(evFile) && !(old && old.minutes_total != null)) fs.renameSync(evFile, path.join(o.dir, `events.${new Date().toISOString().replace(/[:.]/g, '-')}.bak.json`));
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
  const lanes = Math.max(1, Math.min(o.agy ? 2 : LANES, todo.length));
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
  try { fs.rmSync(o.clipDir, { recursive: true, force: true }); } catch { }   // недорізані й непотрібні шматки
  if (fatal) throw fatal;
  if (o.signal && o.signal.aborted) throw new Stop('stopped');
  const res = writeEvents(o, manifest, [...done.values()].sort((a, b) => a.k - b.k), all.length);
  return { events: res.events.length, usage: res.usage, failed: res.minutes_failed, total: all.length };
}

// Технічні моменти для журналу, де їх не шукали: передивляємось лише підозрілі хвилини - початок, кінець, місця без подій і ті,
// на які вказав журнал. o - як у recognize, плюс events, unknown (номери хвилин без відповіді; решту вже оплачено), textAi (o для askJson: хто читає журнал), onProgress(done, total)
async function scanTechnical(o) {
  const manifest = readJson(path.join(o.dir, 'manifest.json'));
  if (!manifest || !manifest.duration_ms) throw new Error('Немає manifest.json: спершу підготуйте відео.');
  if (!o.source || !fs.existsSync(o.source)) throw new Error('Не знайдено оригінальне відео: ' + (o.source || ''));
  o = { ...o, url: o.url || DEFAULT_URL, jsonMode: { on: true }, audioKw: { on: true } };
  const all = chunks(manifest), last = all.length - 1, want = new Set([0, 1, last - 1, last].filter((k) => k >= 0 && k <= last)), ev = o.events || [];
  for (const ch of all) if (!ev.some((e) => e.t_start_ms < ch.end - 5000 && (e.t_end_ms == null ? e.t_start_ms : e.t_end_ms) > ch.start + 5000)) want.add(ch.k);
  if (ev.length) {
    const j = await askJson(o.textAi, [{ role: 'system', content: 'You get the event log of a gameplay recording. Find the events during which, or right next to which, something technical may be on the screen: the game is launched or closed, the main menu or its settings, the desktop or another window, a crash or an error, a long loading after a restart or a death. Better one too many than one missed. Answer with JSON only: {"events":[3,17]}' },
      { role: 'user', content: ev.map((e, i) => `#${i + 1} ${mmss(e.t_start_ms)} ${String(e.summary || '').slice(0, 300)}${e.text_seen ? ' | screen: ' + String(e.text_seen).slice(0, 160) : ''}`).join('\n') }],
    { maxTokens: 8000, check: (x) => (Array.isArray(x.events) ? x : null) });
    for (const n of j.events) { const e = ev[Math.round(Number(String(n).replace('#', ''))) - 1]; if (e) for (const ch of all) if (ch.end > e.t_start_ms - 3000 && ch.start < (e.t_end_ms == null ? e.t_start_ms : e.t_end_ms) + 3000) want.add(ch.k); }
  }
  const sd = path.join(o.dir, '.state', 'tech-' + logId(o.model)), found = new Map(); fs.mkdirSync(sd, { recursive: true });
  const system = ['You watch one clip of a gameplay recording, with sound. Find only its technical parts.', 'All times are in seconds from the start of THIS clip.', 'Answer with JSON only: {"technical":[{"start_s":0,"end_s":0,"kind":"menu"}]}', tech.RULE].join('\n');
  const look = async (ch) => {
    const f = path.join(sd, ch.k + '.json'); let r = readJson(f);
    if (!r) {
      const clip = path.join(sd, ch.k + '.mp4');
      try {
        r = { technical: [] };
        if (await cutClip(o, ch, clip)) r = { technical: await askJson(o, [{ role: 'system', content: system }, { role: 'user', content: [{ type: 'text', text: `The clip is ${Math.round((ch.end - ch.start) / 1000)} seconds long.` }, videoPart(clip)] }], { hasVideo: true, maxTokens: 6000, check: (x) => tech.clean(x, ch, secToMs) }) };
        writeAtomic(f, JSON.stringify(r));
      } finally { fs.rmSync(clip, { force: true }); }
    }
    found.set(ch.k, r.technical);
  };
  // хвилини, про які модель уже відповіла під час розпізнавання, вдруге не оплачуємо
  const ask1 = o.unknown ? new Set(o.unknown) : null, may = (k) => !ask1 || ask1.has(k);
  const queue = [...want].filter(may).sort((a, b) => a - b), seen = new Set(queue);
  let done = 0; o.onProgress && o.onProgress(0, queue.length);
  while (queue.length) {
    await Promise.all(queue.splice(0, o.agy ? 2 : LANES).map(async (k) => {
      await look(all[k]); done++;
      // шматок впирається в край хвилини - дивимось і сусідню
      for (const x of found.get(k)) for (const n of [x.s <= all[k].start ? k - 1 : -1, x.e >= all[k].end ? k + 1 : -1]) if (n >= 0 && n <= last && !seen.has(n) && may(n)) { seen.add(n); queue.push(n); }
      o.onProgress && o.onProgress(done, seen.size);
    }));
  }
  return tech.merge([...found.values()].flat());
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

module.exports = { notes, recognize, scanTechnical, logId, savedModels, setAside, rebuild, askJson, cutClip, videoPart, secToMs, sleep, checkKey, balance, chunks, clean, toAbs, parseJson, merge, Stop, ApiError, DEFAULT_URL, DEFAULT_MODEL, TAGS };
