'use strict';
// «Транскрипти каналу»: для кожного відео каналу - звук в оригіналі, metadata.json і дослівний transcript.json
// (Whisper large-v3, слова з таймкодами, за бажанням - хто говорить). Кожне відео - окрема папка за video_id.
// Готові відео (є transcript.json) пропускаються, а розпізнані шматки зберігаються одразу: після збою чи
// закриття програми досить запустити знову - нічого не розпізнається вдруге.
const fs = require('fs');
const path = require('path');
const { run } = require('./proc');
const groq = require('./groq');
const L = require('./lang');
const yt = require('./ytdlp');
const speakers = require('./speakers');

// моделі задає програма (ctx.model, ctx.detectModel) за сервісом розпізнавання; без них - Groq
const MODEL = 'whisper-large-v3';
const DETECT_MODEL = 'whisper-large-v3-turbo';   // визначення мови: у Groq окремий ліміт, не з'їдає ліміт large-v3
const FORMAT = 1;   // версія transcript.json
const MAX_CHUNK = 28, MIN_CHUNK = 18;   // секунди: шматок не довший за одне «вікно» Whisper (30 с)
const FRAME = 0.01;   // 10 мс - крок оцінки гучності для пошуку пауз

// Whisper навчений писати «охайно» і викидає «е-е», «ну», повтори. Підказка з такими словами (без матів)
// показує йому, що треба писати дослівно. Для інших мов підказки немає.
const FILLER = {
  uk: 'Ну, е-е, от. Ммм, коротше, типу... Так-так, я, я думаю, що, е-е, ну.',
  ru: 'Ну, э-э, вот. Ммм, короче, типа... Да-да, я, я думаю, что, э-э, ну.',
  en: 'Um, uh, so. Hmm, like, you know... Yeah, yeah, I, I think that, uh, well.',
};

class Stop extends Error {}

const sleep = (ms, signal) => new Promise((res, rej) => {
  if (signal && signal.aborted) return rej(new Stop('stopped'));
  const t = setTimeout(() => { signal && signal.removeEventListener('abort', on); res(); }, ms);
  const on = () => { clearTimeout(t); rej(new Stop('stopped')); };
  signal && signal.addEventListener('abort', on, { once: true });
});
function writeAtomic(f, data) { const tmp = f + '.tmp'; fs.writeFileSync(tmp, data); fs.renameSync(tmp, f); }
const readJson = (f) => { try { return JSON.parse(fs.readFileSync(f, 'utf8')); } catch { return null; } };
const r3 = (x) => Math.round(x * 1000) / 1000;

// https://www.youtube.com/@name/videos -> { base: https://www.youtube.com/@name, slug: '@name' }
function parseChannel(url) {
  let u;
  try { u = new URL(String(url || '').trim()); } catch { return null; }
  if (u.protocol !== 'https:' || !/^(www\.|m\.)?youtube\.com$/.test(u.hostname)) return null;
  const m = /^\/(@[^/]+|channel\/[\w-]+|c\/[^/]+|user\/[^/]+)/.exec(u.pathname);
  if (!m) return null;
  let p;
  try { p = decodeURIComponent(m[1]); } catch { return null; }
  return { base: 'https://www.youtube.com/' + m[1], slug: p.replace(/\//g, '_').replace(/[<>:"\\|?*\x00-\x1f]/g, '_').slice(0, 80) };
}

function parseList(lines) {
  const out = [];
  for (const l of lines) {
    if (!l.startsWith('CVLIST\t')) continue;
    const [, id, title, dur, live, avail] = l.split('\t');
    if (!/^[\w-]{11}$/.test(id)) continue;
    const na = (x) => (x === 'NA' || x === undefined ? null : x);
    out.push({ vid: id, title: na(title) || id, duration: Number(na(dur)) || 0, live: na(live), availability: na(avail) });
  }
  return out;
}

// гучність кожні 10 мс (середній квадрат) і тривалість - одним проходом ffmpeg, без файлу на диску
function loudness(ffmpeg, audio, { signal, register } = {}) {
  return new Promise((resolve, reject) => {
    const p = run(ffmpeg, ['-v', 'error', '-nostdin', '-i', audio, '-map', '0:a:0', '-ac', '1', '-ar', '16000', '-f', 's16le', '-'], { rawStdout: true });
    register && register(p.child);
    const per = 160;   // семплів у кадрі 10 мс
    let vals = new Float32Array(1 << 16), n = 0, acc = 0, cnt = 0, rest = Buffer.alloc(0), samples = 0;
    p.child.stdout.on('data', (d) => {
      const b = rest.length ? Buffer.concat([rest, d]) : d;
      const m = Math.floor(b.length / 2);
      for (let i = 0; i < m; i++) {
        const x = b.readInt16LE(i * 2) / 32768;
        acc += x * x;
        if (++cnt === per) {
          if (n === vals.length) { const v = new Float32Array(vals.length * 2); v.set(vals); vals = v; }
          vals[n++] = acc / per; acc = 0; cnt = 0;
        }
      }
      samples += m;
      rest = b.subarray(m * 2);
    });
    const onAbort = () => { try { p.child.kill(); } catch { } };
    signal && signal.addEventListener('abort', onAbort, { once: true });
    p.done.then((r) => {
      signal && signal.removeEventListener('abort', onAbort);
      if (signal && signal.aborted) return reject(new Stop('stopped'));
      if (!samples) return reject(new Error('ffmpeg: ' + (r.lines.slice(-2).join(' ') || 'немає звуку')));
      if (cnt) vals[n++] = acc / cnt;
      resolve({ rms: vals.subarray(0, n), duration: samples / 16000 });
    });
  });
}

// Межі шматків: не довше MAX_CHUNK, і різ - у найтихішому місці (середнє за 300 мс) між MIN і MAX.
// Тоді слово не розрізається навпіл, і шматки не треба перекривати.
function cuts(rms, duration, { min = MIN_CHUNK, max = MAX_CHUNK } = {}) {
  const out = [];
  const W = 30;   // 300 мс
  const pre = new Float64Array(rms.length + 1);
  for (let i = 0; i < rms.length; i++) pre[i + 1] = pre[i] + rms[i];
  const avg = (i) => { const a = Math.max(0, i - W / 2), b = Math.min(rms.length, i + W / 2); return b > a ? (pre[b] - pre[a]) / (b - a) : 0; };
  let pos = 0;
  while (duration - pos > max) {
    const a = Math.floor((pos + min) / FRAME), b = Math.floor((pos + max) / FRAME);
    let best = b, bv = Infinity;
    for (let i = a; i <= b && i < rms.length; i++) { const v = avg(i); if (v < bv) { bv = v; best = i; } }
    const cut = r3(Math.min(best * FRAME, pos + max));
    out.push([r3(pos), cut]);
    pos = cut;
  }
  if (duration - pos < 2 && out.length) out[out.length - 1][1] = r3(duration);   // крихітний хвіст - до попереднього
  else out.push([r3(pos), r3(duration)]);
  return out;
}

// Сегменти Whisper з усіх шматків в одну шкалу часу; кожне слово - до сегмента, в який воно потрапляє.
// Текст не чіпаємо: ні чистки, ні прибирання повторів.
function merge(chunks) {
  const segments = [];
  for (const c of chunks) {
    const segs = (c.res.segments || []).map((x) => ({
      start: r3(Math.min(c.e, c.s + Math.max(0, x.start || 0))), end: r3(Math.min(c.e, c.s + (x.end || 0))), speaker: null,
      text: String(x.text || '').trim(), words: [], no_speech_prob: x.no_speech_prob ?? null, avg_logprob: x.avg_logprob ?? null,
    }));
    for (const s of segs) if (s.end < s.start) s.end = s.start;
    for (const w of c.res.words || []) {
      const ws = Math.min(c.e, c.s + (w.start || 0)), we = Math.min(c.e, c.s + (w.end || 0));   // Whisper інколи «виходить» за кінець шматка
      if (!segs.length) segs.push({ start: r3(ws), end: r3(we), speaker: null, text: '', words: [], no_speech_prob: null, avg_logprob: null });
      let k = segs.findIndex((s) => ws >= s.start - 0.02 && ws < s.end);
      if (k < 0) {   // слово поза межами сегментів: до найближчого
        let bd = Infinity;
        segs.forEach((s, i) => { const d = ws < s.start ? s.start - ws : ws - s.end; if (d < bd) { bd = d; k = i; } });
      }
      segs[k].words.push({ word: String(w.word || '').trim(), start: r3(ws), end: r3(Math.max(ws, we)) });
    }
    for (const s of segs) {
      if (!s.text && s.words.length) s.text = s.words.map((w) => w.word).join(' ');
      segments.push(s);
    }
  }
  return segments;
}

const upload = (d) => (/^\d{8}$/.test(d || '') ? `${d.slice(0, 4)}-${d.slice(4, 6)}-${d.slice(6, 8)}` : d || null);
function metaFrom(j, vid) {
  return {
    url: j.webpage_url || `https://www.youtube.com/watch?v=${vid}`, video_id: j.id || vid, title: j.title ?? null,
    description: j.description ?? null, channel_name: j.channel ?? null, channel_id: j.channel_id ?? null,
    upload_date: upload(j.upload_date), duration_sec: j.duration ?? null,
  };
}
const findAudio = (dir) => {
  try { return fs.readdirSync(dir).filter((f) => /^audio\.\w+$/.test(f) && !/\.(part|ytdl|temp|tmp)$/.test(f)).map((f) => path.join(dir, f))[0] || null; }
  catch { return null; }
};

// Groq: ліміти безкоштовного тарифу чекаємо (годину чи добу), а не здаємось - канал може йти днями
async function transcribeRetry(ctx, file, opts, what) {
  for (;;) {
    try {
      return await groq.transcribe(ctx.fetcher, ctx.key, file, { ...opts, signal: ctx.signal, onWait: (sec) => ctx.onWait && ctx.onWait(sec, what) });
    } catch (e) {
      if (ctx.signal && ctx.signal.aborted) throw new Stop('stopped');
      const k = e && e.kind;
      if (k === 'quota') { ctx.onWait && ctx.onWait(20 * 60, 'quota'); await sleep(20 * 60 * 1000, ctx.signal); continue; }
      if (k === 'retry' || k === 'network') { ctx.onWait && ctx.onWait(60, k); await sleep(60 * 1000, ctx.signal); continue; }
      throw e;
    }
  }
}

async function cutFlac(ctx, audio, s, e, out) {
  const r = run(ctx.ffmpeg, ['-v', 'error', '-nostdin', '-y', '-ss', String(s), '-t', String(r3(e - s)), '-i', audio,
    '-map', '0:a:0', '-ac', '1', '-ar', '16000', '-c:a', 'flac', out]);
  ctx.register && ctx.register(r.child);
  const res = await r.done;
  if (ctx.signal && ctx.signal.aborted) throw new Stop('stopped');
  if (res.code !== 0 || !fs.existsSync(out)) throw new Error('ffmpeg: ' + res.lines.slice(-2).join(' '));
}

// Мова відео для lang=auto: два-три шматки з середини (не заставка) моделлю turbo, більшість голосів
async function detectLang(ctx, audio, parts, bounds) {
  const f = path.join(parts, 'lang.json');
  const saved = readJson(f);
  if (saved && 'lang' in saved) return saved.lang;
  const n = bounds.length;
  const picks = [...new Set([0.3, 0.6, 0.45, 0.15, 0.75].map((x) => Math.floor(n * x)))].slice(0, 3);   // різні шматки
  const got = [];
  for (const i of picks) {
    if (got.length === 2 && L.code(got[0].language) && L.code(got[0].language) === L.code(got[1].language)) break;
    const tmp = path.join(parts, `probe_${i}.flac`);
    await cutFlac(ctx, audio, bounds[i][0], bounds[i][1], tmp);
    got.push(await transcribeRetry(ctx, tmp, { model: ctx.detectModel || DETECT_MODEL }, 'detect'));
    fs.rmSync(tmp, { force: true });
  }
  const lang = L.code(L.dominant(got)) || null;   // незнайома Groq мова - тоді без мови (auto)
  writeAtomic(f, JSON.stringify({ lang }));
  return lang;
}

async function transcribeVideo(ctx, dir, audio, v) {
  const parts = path.join(dir, '.parts');
  fs.mkdirSync(parts, { recursive: true });
  ctx.stage(v, 'scan');
  const { rms, duration } = await loudness(ctx.ffmpeg, audio, ctx);
  const bounds = cuts(rms, duration);
  let lang = ctx.lang && ctx.lang !== 'auto' ? ctx.lang : null;
  if (!lang) { ctx.stage(v, 'lang'); lang = await detectLang(ctx, audio, parts, bounds); }
  const prompt = (lang && FILLER[lang]) || '';
  const model = ctx.model || MODEL;
  const results = new Array(bounds.length);
  let next = 0, doneN = 0;
  const one = async (i) => {
    const [s, e] = bounds[i];
    const cf = path.join(parts, `c${i}.json`);
    const c = readJson(cf);
    if (c && c.s === s && c.e === e && c.model === model && c.lang === lang && c.prompt === prompt) { results[i] = c; return; }
    const flac = path.join(parts, `c${i}.flac`);
    await cutFlac(ctx, audio, s, e, flac);
    const res = await transcribeRetry(ctx, flac, { model, language: lang || 'auto', prompt }, 'chunk');
    fs.rmSync(flac, { force: true });
    const rec = { s, e, model, lang, prompt, res };
    writeAtomic(cf, JSON.stringify(rec));
    results[i] = rec;
  };
  // помилка в одному потоці зупиняє й другий: інакше він ішов би по шматках уже невдалого відео
  let failed = null;
  const worker = async () => {
    while (!failed && next < bounds.length) {
      const i = next++;
      try { await one(i); } catch (e) { failed = failed || e; return; }
      doneN++;
      ctx.stage(v, 'asr', { done: doneN, total: bounds.length });
    }
  };
  await Promise.all([worker(), worker()]);
  if (failed) throw failed;
  const segments = merge(results);
  let nSpk = null, spkError = null;
  if (ctx.speakers && duration > speakers.MAX_SEC) spkError = speakers.tooLong();
  else if (ctx.speakers) {
    ctx.stage(v, 'speakers');
    try { nSpk = speakers.assign(segments, await speakers.diarize({ home: ctx.home, ffmpeg: ctx.ffmpeg, audio, duration, signal: ctx.signal, register: ctx.register })); }
    catch (e) {
      if (ctx.signal && ctx.signal.aborted) throw new Stop('stopped');
      spkError = String(e.message || e); ctx.log && ctx.log('speakers failed', v.vid, spkError);
    }
  }
  const out = {
    format: FORMAT, video_id: v.vid, language: lang || (results[0] && L.code(results[0].res.language)) || null,
    model, prompt: prompt || null, duration_sec: r3(duration),
    diarization: ctx.speakers ? (spkError ? { ok: false, error: spkError } : { ok: true, speakers: nSpk, threshold: speakers.THRESHOLD }) : null,
    created_at: new Date().toISOString(), segments,
  };
  writeAtomic(path.join(dir, 'transcript.json'), JSON.stringify(out, null, 1));
  fs.rmSync(parts, { recursive: true, force: true });
}

// звук уже розпізнано, а «Спікери» увімкнули пізніше: Groq не потрібен, лише визначення спікерів
async function addSpeakers(ctx, dir, v, tr) {
  const audio = findAudio(dir);
  if (!audio) {   // звук уже видалено після розпізнавання: пояснюємо в самому файлі й більше не пробуємо
    tr.diarization = { ok: false, error: 'Звук цього відео вже видалено, тож спікерів не визначено. Щоб визначити, увімкніть «Залишати звук», видаліть transcript.json цього відео й запустіть канал знову.' };
    writeAtomic(path.join(dir, 'transcript.json'), JSON.stringify(tr, null, 1));
    return false;
  }
  if ((tr.duration_sec || 0) > speakers.MAX_SEC) tr.diarization = { ok: false, error: speakers.tooLong() };
  else try {
    ctx.stage(v, 'speakers');
    const n = speakers.assign(tr.segments, await speakers.diarize({ home: ctx.home, ffmpeg: ctx.ffmpeg, audio, duration: tr.duration_sec || 0, signal: ctx.signal, register: ctx.register }));
    tr.diarization = { ok: true, speakers: n, threshold: speakers.THRESHOLD };
  }
  catch (e) {
    if (ctx.signal && ctx.signal.aborted) throw new Stop('stopped');
    tr.diarization = { ok: false, error: String(e.message || e) };
  }
  writeAtomic(path.join(dir, 'transcript.json'), JSON.stringify(tr, null, 1));
  return true;
}

// stage: куди показувати прогрес (для відео, що качається наперед, - нікуди: на екрані поточне)
async function fetchAudio(ctx, dir, v, stage = ctx.stage) {
  const metaFile = path.join(dir, 'metadata.json');
  let audio = findAudio(dir);
  if (audio && fs.existsSync(metaFile)) return audio;
  await waitDisk(ctx);
  stage(v, 'audio', { pct: 0 });
  const url = `https://www.youtube.com/watch?v=${v.vid}`;
  let meta = null, file = null;
  const r = run(ctx.t.ytdlp, ctx.audioArgs(url, dir, !!audio), {
    cwd: dir,
    onLine: (l) => {
      if (l.startsWith('CVMETA\t')) { try { meta = JSON.parse(l.slice(7)); } catch { } }
      else if (l.startsWith('CVFILE\t')) file = l.slice(7).trim();
      else { const p = yt.parseProgress(l); if (p) stage(v, 'audio', { pct: p.pct }); }
    },
  });
  ctx.register && ctx.register(r.child);
  const res = await r.done;
  if (ctx.signal && ctx.signal.aborted) throw new Stop('stopped');
  ctx.log && ctx.log('chan audio', v.vid, 'code', res.code, res.lines.filter((l) => !/^CVMETA|^\[download\]\s+\d/.test(l)).slice(-3).join(' | '));
  // трансляція, що йде зараз, чи прем'єра: yt-dlp її пропускає (--match-filter) - візьмемо наступного разу, коли буде запис
  const all = res.lines.join('\n');
  if (/does not pass filter|This live event will begin|Premieres in|is upcoming/i.test(all) || (meta && (meta.live_status === 'is_live' || meta.live_status === 'is_upcoming'))) {
    for (const f of fs.readdirSync(dir)) if (/^audio\./.test(f)) fs.rmSync(path.join(dir, f), { force: true });
    throw Object.assign(new Error('live'), { live: true });
  }
  if (res.code !== 0 || !meta) throw Object.assign(new Error(yt.explain(res.lines, res.code)), { yt: true });
  audio = (file && fs.existsSync(file) ? file : null) || findAudio(dir);
  if (!audio) throw new Error('yt-dlp не створив файл зі звуком');
  writeAtomic(metaFile, JSON.stringify(metaFrom(meta, v.vid), null, 1));
  return audio;
}

// Мало місця на диску (< 5 ГБ): пауза з поясненням, поки місце не звільнять (перевіряємо щохвилини)
const MIN_FREE = Number(process.env.CV_CHAN_MIN_FREE || 5 * 1024 ** 3);
function freeBytes(dir) {
  try { const s = fs.statfsSync(dir); return s.bavail * s.bsize; } catch { return Infinity; }
}
async function waitDisk(ctx) {
  for (;;) {
    const free = freeBytes(ctx.root);
    // окремий прапорець, а не «очікування»: звук наступного відео може чекати місця, поки поточне розпізнається
    if (free >= MIN_FREE) { ctx.onDisk && ctx.onDisk(null); return; }
    ctx.onDisk && ctx.onDisk(free);
    await sleep(60 * 1000, ctx.signal);
  }
}

// Звук не тримаємо: після розпізнавання видаляємо (якщо не просили лишати)
function dropAudio(ctx, dir) {
  if (ctx.keepAudio) return;
  try { for (const f of fs.readdirSync(dir)) if (/^audio\./.test(f)) fs.rmSync(path.join(dir, f), { force: true }); } catch { }
}

// Перший крок відео: уже готове, чи скачати звук. { kind: 'ready'|'audio'|'live'|'error', ... }
async function prepare(ctx, v, stage) {
  const dir = path.join(ctx.root, v.vid);
  const tr = readJson(path.join(dir, 'transcript.json'));
  if (tr && Array.isArray(tr.segments)) return { kind: 'ready', dir, tr };
  try { fs.mkdirSync(dir, { recursive: true }); return { kind: 'audio', dir, audio: await fetchAudio(ctx, dir, v, stage) }; }
  catch (e) { return e.live ? { kind: 'live', dir } : { kind: 'error', dir, error: e }; }
}

// Другий крок: розпізнати. 'done' | 'skip' | 'live'
async function finish(ctx, v, p) {
  if (p.kind === 'error') throw p.error;
  if (p.kind === 'live') return 'live';
  if (p.kind === 'ready') {
    // спікерів додаємо, лише якщо їх ще не пробували визначати і звук ще є (невдалу спробу не повторюємо щоразу)
    if (ctx.speakers && !p.tr.diarization) return (await addSpeakers(ctx, p.dir, v, p.tr)) ? 'done' : 'skip';
    return 'skip';
  }
  await transcribeVideo(ctx, p.dir, p.audio, v);
  dropAudio(ctx, p.dir);
  return 'done';
}

async function processVideo(ctx, v) { return finish(ctx, v, await prepare(ctx, v)); }

// список відео каналу: вкладки «Відео» і «Трансляції» (Shorts - ні)
async function listChannel(ctx, base) {
  let items = [], lastErr = null, okTabs = 0;
  for (const tab of ['/videos', '/streams']) {
    const r = run(ctx.t.ytdlp, ctx.listArgs(base + tab), { cwd: ctx.root });
    ctx.register && ctx.register(r.child);
    const res = await r.done;
    if (ctx.signal && ctx.signal.aborted) throw new Stop('stopped');
    const got = parseList(res.lines);
    ctx.log && ctx.log('chan list', tab, 'code', res.code, 'n', got.length, res.lines.filter((l) => !l.startsWith('CVLIST')).slice(-2).join(' | '));
    if (got.length || res.code === 0) okTabs++;
    else if (!/does not have a .*tab/i.test(res.lines.join('\n'))) lastErr = yt.explain(res.lines, res.code);
    items = items.concat(got);
  }
  if (!okTabs && lastErr) throw new Error(lastErr);
  const seen = new Set();
  return items.filter((x) => (seen.has(x.vid) ? false : seen.add(x.vid)));
}

// Увесь канал. ctx.state(patch) - для вікна програми. Помилки окремих відео не зупиняють канал;
// але 5 поспіль - зупиняють (найчастіше це блок YouTube, і далі буде те саме)
async function runChannel(ctx) {
  ctx.state({ stage: 'list' });
  fs.mkdirSync(ctx.root, { recursive: true });
  const list = await listChannel(ctx, ctx.base);
  const index = path.join(ctx.root, 'channel.json');
  const st = { total: list.length, done: 0, skipped: 0, live: 0, failed: [] };
  const save = () => writeAtomic(index, JSON.stringify({
    url: ctx.url, settings: { model: ctx.model || MODEL, language: ctx.lang || 'auto', speakers: !!ctx.speakers }, updated_at: new Date().toISOString(),
    videos: list.map((v) => ({ video_id: v.vid, title: v.title, status: v.status || 'pending', error: v.error })),
  }, null, 1));
  save();
  ctx.state({ ...st, stage: 'run' });
  let inRow = 0;
  // буфер на одне відео: поки Groq розпізнає поточне, звук наступного вже качається (Groq - найповільніша частина)
  const liveNow = (v) => v.live === 'is_live' || v.live === 'is_upcoming';
  const quiet = () => {};
  let ahead = null;   // { v, p }
  const prefetch = (from) => {
    const nx = list.slice(from).find((x) => !liveNow(x));
    ahead = nx ? { v: nx, p: prepare(ctx, nx, quiet) } : null;
  };
  for (let i = 0; i < list.length; i++) {
    const v = list[i];
    if (ctx.signal && ctx.signal.aborted) throw new Stop('stopped');
    if (liveNow(v)) { st.live++; v.status = 'live'; save(); ctx.state({ live: st.live }); continue; }
    ctx.state({ current: { vid: v.vid, title: v.title } });
    try {
      const p = ahead && ahead.v === v ? await ahead.p : await prepare(ctx, v);
      if (p.kind === 'error' && (p.error instanceof Stop || (ctx.signal && ctx.signal.aborted))) throw new Stop('stopped');
      prefetch(i + 1);
      const r = await finish(ctx, v, p);
      v.status = r;
      if (r === 'done') st.done++; else if (r === 'skip') st.skipped++; else st.live++;
      inRow = 0;
    } catch (e) {
      if (e instanceof Stop || (ctx.signal && ctx.signal.aborted)) throw new Stop('stopped');
      if (e && e.kind === 'auth') throw e;
      v.status = 'failed'; v.error = String(e.message || e);
      st.failed.push({ vid: v.vid, title: v.title, error: v.error });
      ctx.log && ctx.log('chan video failed', v.vid, v.error);
      if (++inRow >= 5) { save(); throw new Error(v.error); }
    }
    save();
    ctx.state({ done: st.done, skipped: st.skipped, live: st.live, failed: st.failed.slice(-50), nFailed: st.failed.length });
  }
  ctx.state({ current: null });
  return st;
}

module.exports = { runChannel, parseChannel, parseList, loudness, cuts, merge, metaFrom, processVideo, freeBytes, listChannel, findAudio, Stop, FILLER, MODEL, MAX_CHUNK };
