'use strict';
// «Підготувати для журналу подій»: з відео - кадри (кожні N мс і на різких змінах сцени), звук і manifest.json.
// Оригінал не змінюється. Відео обробляється шматками по 5 хвилин: готовий шматок позначається, тож після
// переривання робота йде з наступного шматка, а вже витягнуті кадри не рахуються вдруге.
const fs = require('fs');
const path = require('path');
const os = require('os');
const { run } = require('./proc');

const SEG = Number(process.env.CV_PREP_SEG || 300);   // секунд у шматку
const SCENE = 0.35;              // поріг різкої зміни картинки
const SCENE_NEAR = 500;          // кадр на зміні сцени не ближче за 0.5 с до звичайного кадру
const SCENE_GAP = 1000;          // і не частіше 1 на секунду
const SCENE_PER_HOUR = 300;      // і не більше 300 на годину: інакше бій зі спалахами роздуває результат удвічі
const FRAME_BUDGET = Number(process.env.CV_PREP_FRAME_KB || 55) * 1024;   // середній кадр: щоб година вклалась у 150 МБ
const QUALITIES = [3, 5, 8, 12, 16, 22];   // -q:v для JPEG: 3 ≈ якість 85; більше число - менший файл
const pad = (ms) => String(Math.max(0, Math.round(ms))).padStart(9, '0');
const readJson = (f) => { try { return JSON.parse(fs.readFileSync(f, 'utf8')); } catch { return null; } };
function writeAtomic(f, data) { const tmp = f + '.tmp'; fs.writeFileSync(tmp, data); fs.renameSync(tmp, f); }

class Stop extends Error {}

// ffmpeg з низьким пріоритетом: ноутбуком можна користуватись, поки йде обробка
function lowPriority(child) {
  try { os.setPriority(child.pid, os.constants.priority.PRIORITY_BELOW_NORMAL); } catch { }
}

async function probe(ffprobe, file) {
  const r = run(ffprobe, ['-v', 'error', '-show_entries', 'format=duration,format_name,start_time:stream=index,codec_type,codec_name,width,height,start_time',
    '-of', 'json', file], { rawStdout: false });
  const res = await r.done;
  let j;
  try { j = JSON.parse(res.lines.join('\n')); } catch { throw new Error('ffprobe: ' + res.lines.slice(-2).join(' ')); }
  const v = (j.streams || []).find((s) => s.codec_type === 'video');
  const a = (j.streams || []).find((s) => s.codec_type === 'audio');
  if (!v) throw new Error('У файлі немає відео.');
  const duration = Number(j.format && j.format.duration) || 0;
  if (!duration) throw new Error('Не вдалося дізнатись тривалість відео.');
  return {
    duration, width: v.width, height: v.height, vcodec: v.codec_name, acodec: a ? a.codec_name : null, hasAudio: !!a,
    container: j.format.format_name, start: Number(v.start_time ?? j.format.start_time) || 0,
  };
}

// Кадри одного шматка. Одне читання відео дає обидва потоки: кадри через рівні проміжки й кадри на зміні сцени.
// Час кожного кадру - з його мітки (pts), яку друкує showinfo; файли перейменовуються в мілісекунди від початку.
async function segment(ctx, info, k, dir) {
  // починаємо трохи раніше межі: якщо рівно на межі кадру немає (29.97 к/с, змінна частота), кадр сітки на межі
  // все одно вийде в цьому шматку; усе, що раніше межі, відкидаємо нижче (шматок «володіє» лише [lo, hi))
  const s = k * SEG, pre = Math.min(s, Math.max(1, ctx.intervalMs / 1000));
  const d = Math.min(SEG, info.duration - s) + pre + 0.5;
  const tmp = path.join(dir, `.seg${k}`);
  fs.rmSync(tmp, { recursive: true, force: true });
  fs.mkdirSync(tmp, { recursive: true });
  const fps = 1000 / ctx.intervalMs;
  const graph = `[0:v]split=2[a][b];[a]fps=fps=${fps}:round=up,showinfo[ao];[b]select='gt(scene\\,${SCENE})',showinfo[bo]`;
  const args = ['-hide_banner', '-nostdin', '-y'];
  if (ctx.hwaccel !== false) args.push('-hwaccel', 'auto');
  args.push('-threads', '2', '-ss', String(s - pre), '-t', String(d), '-copyts', '-i', ctx.input, '-filter_complex', graph, '-filter_complex_threads', '1',
    '-map', '[ao]', '-fps_mode', 'passthrough', '-q:v', String(ctx.q || 3), path.join(tmp, 'i_%06d.jpg'),
    '-map', '[bo]', '-fps_mode', 'passthrough', '-q:v', String(ctx.q || 3), path.join(tmp, 's_%06d.jpg'));
  // фільтри графа нумеруються по порядку: split_0, fps_1, showinfo_2 (звичайні кадри), select_3, showinfo_4 (сцени)
  const times = { i: [], s: [] };
  const r = run(ctx.ffmpeg, args, {
    onLine: (l) => {
      const m = /\[Parsed_showinfo_(\d+)[^\]]*\].*\bpts_time:\s*([-\d.]+)/.exec(l);
      if (!m) return;
      const t = Number(m[2]);
      (m[1] === '2' ? times.i : times.s).push(t);
      if (ctx.onTime) ctx.onTime(Math.min(info.duration, Math.max(0, t - info.start)));
    },
  });
  lowPriority(r.child);
  ctx.register && ctx.register(r.child);
  const res = await r.done;
  if (ctx.signal && ctx.signal.aborted) throw new Stop('stopped');
  // нові збірки ffmpeg (з грудня 2026) вважають помилкою порожній вихід: у шматку без жодної зміни сцени
  // кадрів сцени просто немає - це нормально
  // ...але лише якщо звичайні кадри дійшли до кінця шматка: інакше ffmpeg зупинився з іншої причини (битий файл, диск)
  const segEnd = Math.min(s + SEG, info.duration);
  const reached = times.i.length > 0 && Math.max(...times.i) - info.start >= segEnd - 2 * ctx.intervalMs / 1000 - 0.5;
  const noScene = times.s.length === 0 && reached && res.lines.some((l) => /out#1\b.*Nothing was written into output file/.test(l));
  if (res.code !== 0 && !noScene) throw new Error('ffmpeg: ' + res.lines.filter((l) => !/showinfo/.test(l)).slice(-3).join(' | '));
  const toMs = (t) => Math.round((t - info.start) * 1000);
  const lo = s * 1000, hi = (k + 1) * SEG * 1000;   // шматок «володіє» кадрами [lo, hi): кадр на межі - лише в одному
  const interval = [];
  times.i.forEach((t, n) => {
    const f = path.join(tmp, `i_${String(n + 1).padStart(6, '0')}.jpg`);
    const ms = toMs(t);
    if (!fs.existsSync(f)) return;
    if (ms < lo || ms >= hi || ms > info.duration * 1000) { fs.rmSync(f); return; }
    fs.renameSync(f, path.join(dir, 'frames', pad(ms) + '.jpg'));
    interval.push(ms);
  });
  // кадри на зміні сцени: лише ті, що далеко від звичайних і один від одного, і не більше норми на годину
  const cap = Math.max(1, Math.round(SCENE_PER_HOUR * SEG / 3600));
  const scene = [];
  // звичайні кадри стоять на сітці (кратні проміжку від початку потоку) - перевіряємо відстань і до сусідніх шматків
  const offMs = Math.round(info.start * 1000);
  const nearGrid = (ms) => { const r = ((ms + offMs) % ctx.intervalMs + ctx.intervalMs) % ctx.intervalMs; return Math.min(r, ctx.intervalMs - r) < SCENE_NEAR; };
  const prevScene = ctx.prevScene != null ? ctx.prevScene : -Infinity;
  times.s.forEach((t, n) => {
    const f = path.join(tmp, `s_${String(n + 1).padStart(6, '0')}.jpg`);
    const ms = toMs(t);
    if (!fs.existsSync(f)) return;
    const lastScene = scene.length ? scene[scene.length - 1] : prevScene;
    const near = nearGrid(ms) || interval.some((x) => Math.abs(x - ms) < SCENE_NEAR) || ms - lastScene < SCENE_GAP;
    if (ms < lo || ms >= hi || near || scene.length >= cap || interval.includes(ms)) { fs.rmSync(f); return; }
    fs.renameSync(f, path.join(dir, 'frames', pad(ms) + '.jpg'));
    scene.push(ms);
  });
  fs.rmSync(tmp, { recursive: true, force: true });
  return { interval, scene };
}

// Якість JPEG: зазвичай ≈85 (q 3). Але дрібна картинка (шум, трава, дощ) дає кадри по 150+ КБ, і година виходить
// 300 МБ замість 150. Тому заздалегідь стискаємо 6 кадрів з різних місць відео й беремо першу якість, що вкладається
async function pickQuality(ctx, info, dir) {
  const tmp = path.join(dir, '.q');
  fs.rmSync(tmp, { recursive: true, force: true });
  fs.mkdirSync(tmp, { recursive: true });
  const points = [0.1, 0.25, 0.4, 0.55, 0.7, 0.85].map((x) => x * info.duration);
  let pick = QUALITIES[QUALITIES.length - 1], avg = null;
  try {
    for (const q of QUALITIES) {
      let sum = 0, n = 0;
      for (let i = 0; i < points.length; i++) {
        const f = path.join(tmp, `${q}_${i}.jpg`);
        const r = run(ctx.ffmpeg, ['-hide_banner', '-nostdin', '-y', '-threads', '1', '-ss', points[i].toFixed(2), '-i', ctx.input, '-frames:v', '1', '-q:v', String(q), f]);
        lowPriority(r.child);
        ctx.register && ctx.register(r.child);
        await r.done;
        if (ctx.signal && ctx.signal.aborted) throw new Stop('stopped');
        if (fs.existsSync(f)) { sum += fs.statSync(f).size; n++; }
      }
      avg = n ? sum / n : 0;
      if (!n || avg <= FRAME_BUDGET) { pick = q; break; }
    }
  } finally { fs.rmSync(tmp, { recursive: true, force: true }); }
  return { q: pick, sampleBytes: avg == null ? null : Math.round(avg) };
}

async function audio(ctx, info, dir) {
  const out = path.join(dir, 'audio.opus');
  if (fs.existsSync(out)) return true;
  if (!info.hasAudio) return false;
  const part = out + '.part.opus';
  const r = run(ctx.ffmpeg, ['-hide_banner', '-nostdin', '-y', '-threads', '1', '-i', ctx.input, '-map', '0:a:0', '-vn', '-ac', '1', '-ar', '16000',
    '-c:a', 'libopus', '-b:a', '32k', '-vbr', 'constrained', part]);   // constrained: справді ~32 кбіт/с, а не 50+ на шумі
  lowPriority(r.child);
  ctx.register && ctx.register(r.child);
  const res = await r.done;
  if (ctx.signal && ctx.signal.aborted) throw new Stop('stopped');
  if (res.code !== 0) throw new Error('ffmpeg (звук): ' + res.lines.slice(-2).join(' | '));
  fs.renameSync(part, out);
  return true;
}

// Прибираємо кадри, звук, manifest. Журнали подій і відповіді моделей - оплачені, їх не видаляємо ніколи.
// other - файл відео справді інший: старі відповіді відкладаємо, щоб вони не змішались з новими
function clear(dir, other) {
  const st = path.join(dir, '.state'), stamp = Date.now();
  if (other && fs.existsSync(path.join(dir, 'tech.json'))) fs.renameSync(path.join(dir, 'tech.json'), path.join(dir, `tech-${stamp}.bak.json`));   // час вирізів - від іншого відео
  for (const f of fs.readdirSync(dir)) if (!['.state', 'logs', 'events.json', 'tech.json'].includes(f) && !/\.bak\.json$/.test(f)) fs.rmSync(path.join(dir, f), { recursive: true, force: true });
  for (const f of fs.existsSync(st) ? fs.readdirSync(st) : []) {
    if (/^tech-/.test(f) && !other) continue;   // теж оплачено
    const m = /^ai-(.+)-v\d+$/.exec(f);
    if (!m && !/^old-/.test(f)) { fs.rmSync(path.join(st, f), { recursive: true, force: true }); continue; }
    if (!m || !other) continue;
    fs.renameSync(path.join(st, f), path.join(st, `old-${stamp}-${f}`));
    const log = path.join(dir, 'logs', m[1] + '.json');
    if (fs.existsSync(log)) fs.renameSync(log, path.join(dir, 'logs', `${m[1].slice(0, 80)}-${stamp}.json`));
  }
}

// ctx: { ffmpeg, ffprobe, input, dir, videoId, intervalMs, appVersion, ffmpegVersion, game, language, signal, register,
//        onProgress({ done, total, stage, eta }) }
async function prepare(ctx) {
  const { dir } = ctx;
  fs.mkdirSync(path.join(dir, 'frames'), { recursive: true });
  fs.mkdirSync(path.join(dir, '.state'), { recursive: true });
  const info = await probe(ctx.ffprobe, ctx.input);
  const n = Math.max(1, Math.ceil(info.duration / SEG));
  // інший проміжок між кадрами, ніж у збережених шматків - починаємо заново
  const cfg = path.join(dir, '.state', 'config.json');
  const st = fs.statSync(ctx.input);
  const want = { intervalMs: ctx.intervalMs, seg: SEG, scene: SCENE, size: st.size, mtime: Math.round(st.mtimeMs), source: path.basename(ctx.input) };
  const had = readJson(cfg);
  const same = had && ['intervalMs', 'seg', 'scene', 'size', 'mtime', 'source'].every((k) => had[k] === want[k]);
  // інші налаштування чи інше відео в тій самій папці: прибираємо все (кадри, звук, manifest, events, превʼю)
  const hasAny = fs.readdirSync(dir).some((f) => f !== '.state' && f !== 'frames') || fs.readdirSync(path.join(dir, 'frames')).length > 0 || fs.readdirSync(path.join(dir, '.state')).length > 0;
  if (!same && hasAny) {
    clear(dir, !!had && had.size !== want.size);
    fs.mkdirSync(path.join(dir, 'frames'), { recursive: true });
    fs.mkdirSync(path.join(dir, '.state'), { recursive: true });
  }
  // light: модель дивиться саме відео, тож кадри всього запису не потрібні. Готові (зі старих версій) лишаємо
  if (ctx.light) {
    const old = readJson(path.join(dir, 'manifest.json'));
    if (same && old && old.duration_ms) return { manifest: old, info, bytes: folderBytes(dir) };
    writeAtomic(cfg, JSON.stringify({ ...want, ...(same && had.q ? { q: had.q, sampleBytes: had.sampleBytes } : {}) }));
    const manifest = { video_id: ctx.videoId, source_file: path.basename(ctx.input), game: ctx.game || null, language: ctx.language || null,
      duration_ms: Math.round(info.duration * 1000), width: info.width, height: info.height, frame_interval_ms: ctx.intervalMs, light: true, frames: [], audio: null,
      source: { container: info.container, video_codec: info.vcodec, audio_codec: info.acodec }, created_at: new Date().toISOString(), app_version: ctx.appVersion || null, ffmpeg_version: ctx.ffmpegVersion || null };
    writeAtomic(path.join(dir, 'manifest.json'), JSON.stringify(manifest, null, 1));
    return { manifest, info, bytes: folderBytes(dir) };
  }
  // якість JPEG вибираємо один раз на відео й пам'ятаємо: після переривання кадри будуть тієї самої якості
  if (same && had.q) { want.q = had.q; want.sampleBytes = had.sampleBytes; }
  else { ctx.onProgress && ctx.onProgress({ done: 0, total: info.duration, stage: 'quality', eta: null }); Object.assign(want, await pickQuality(ctx, info, dir)); }
  writeAtomic(cfg, JSON.stringify(want));
  ctx = { ...ctx, q: want.q };
  const started = Date.now();
  let doneSec = 0, freshSec = 0;
  const report = (stage, cur = 0) => {
    const total = info.duration;
    const done = Math.min(total, doneSec + cur);
    const fresh = freshSec + cur;
    const el = (Date.now() - started) / 1000;
    const eta = fresh > 5 && el > 3 ? Math.round((total - done) * el / fresh) : null;
    ctx.onProgress && ctx.onProgress({ done, total, stage, eta });
  };
  const segs = [];
  for (let k = 0; k < n; k++) {
    if (ctx.signal && ctx.signal.aborted) throw new Stop('stopped');
    const mark = path.join(dir, '.state', `seg${k}.json`);
    let seg = readJson(mark);
    const len = Math.min(SEG, info.duration - k * SEG);
    if (!seg) {
      const base = k * SEG;
      const prev = segs.length ? segs[segs.length - 1].scene : [];
      seg = await segment({ ...ctx, prevScene: prev.length ? prev[prev.length - 1] : null, onTime: (t) => report('frames', Math.max(0, Math.min(len, t - base))) }, info, k, dir);
      writeAtomic(mark, JSON.stringify(seg));
      freshSec += len;
    }
    segs.push(seg);
    doneSec += len;
    report('frames');
  }
  report('audio');
  const hasAudio = await audio(ctx, info, dir);
  const frames = [];
  for (const s of segs) {
    for (const t of s.interval) frames.push({ t_ms: t, file: `frames/${pad(t)}.jpg`, kind: 'interval' });
    for (const t of s.scene) frames.push({ t_ms: t, file: `frames/${pad(t)}.jpg`, kind: 'scene' });
  }
  frames.sort((a, b) => a.t_ms - b.t_ms);
  const missing = frames.filter((f) => !fs.existsSync(path.join(dir, f.file)));
  if (missing.length) {   // кадр зник (видалили вручну?) - шматок перерахуємо наступного разу
    for (const f of missing) fs.rmSync(path.join(dir, '.state', `seg${Math.floor(f.t_ms / 1000 / SEG)}.json`), { force: true });
    throw new Error(`Бракує ${missing.length} кадрів - запустіть ще раз, програма їх доробить.`);
  }
  const manifest = {
    video_id: ctx.videoId, source_file: path.basename(ctx.input), game: ctx.game || null, language: ctx.language || null,
    duration_ms: Math.round(info.duration * 1000), width: info.width, height: info.height, frame_interval_ms: ctx.intervalMs,
    frames, audio: hasAudio ? { file: 'audio.opus', sample_rate: 16000 } : null,
    source: { container: info.container, video_codec: info.vcodec, audio_codec: info.acodec },
    jpeg_qscale: want.q,
    created_at: new Date().toISOString(), app_version: ctx.appVersion || null, ffmpeg_version: ctx.ffmpegVersion || null,
  };
  writeAtomic(path.join(dir, 'manifest.json'), JSON.stringify(manifest, null, 1));
  report('done');
  return { manifest, info, bytes: folderBytes(dir) };
}

function folderBytes(dir) {
  let sum = 0;
  const walk = (d) => {
    for (const e of fs.readdirSync(d, { withFileTypes: true })) {
      if (e.name.startsWith('.')) continue;
      const p = path.join(d, e.name);
      if (e.isDirectory()) walk(p); else sum += fs.statSync(p).size;
    }
  };
  try { walk(dir); } catch { }
  return sum;
}

// Ідентифікатор відео: <префікс>_<дата з назви файлу чи дата файлу>_<номер за день>, напр. da_2026-12-14_01.
// taken - уже видані ідентифікатори (щоб номер не повторився)
function makeVideoId(file, prefix, taken) {
  const base = path.basename(file);
  const m = /(\d{4})[-_.](\d{2})[-_.](\d{2})/.exec(base);
  let date;
  if (m) date = `${m[1]}-${m[2]}-${m[3]}`;
  else { const t = fs.statSync(file).mtime; date = `${t.getFullYear()}-${String(t.getMonth() + 1).padStart(2, '0')}-${String(t.getDate()).padStart(2, '0')}`; }
  const p = String(prefix || 'vid').toLowerCase().replace(/[^a-z0-9]+/g, '').slice(0, 12) || 'vid';
  for (let i = 1; ; i++) {
    const id = `${p}_${date}_${String(i).padStart(2, '0')}`;
    if (!taken.has(id)) return id;
  }
}

// картинки до подій: лише ті, яких ще немає на диску. frames - ['frames/000012000.jpg', …], час - у назві -> скільки не вдалось
async function thumbs(ctx, frames) {
  const todo = [...new Set(frames)].filter((f) => /^frames\/\d{9}\.jpg$/.test(f) && !fs.existsSync(path.join(ctx.dir, f)));
  if (!todo.length) return 0;
  fs.mkdirSync(path.join(ctx.dir, 'frames'), { recursive: true });
  let done = 0, bad = 0; const queue = [...todo];
  const lane = async () => {
    for (let f; (f = queue.shift());) {
      if (ctx.signal && ctx.signal.aborted) throw new Stop('stopped');
      const out = path.join(ctx.dir, f), part = out + '.part.jpg';
      const r = run(ctx.ffmpeg, ['-hide_banner', '-nostdin', '-y', '-threads', '1', '-ss', (Number(f.slice(7, 16)) / 1000).toFixed(3), '-i', ctx.input, '-map', '0:v:0', '-frames:v', '1', '-vf', "scale='min(960,iw)':-2", '-q:v', '4', part]);
      lowPriority(r.child); ctx.register && ctx.register(r.child);
      await r.done;
      if (ctx.signal && ctx.signal.aborted) { fs.rmSync(part, { force: true }); throw new Stop('stopped'); }
      try { fs.renameSync(part, out); } catch { bad++; }   // битий кадр чи самий кінець відео: подія лишиться без картинки
      ctx.onProgress && ctx.onProgress(++done, todo.length);
    }
  };
  await Promise.all([lane(), lane()]);
  return bad;
}

const VIDEO_EXT = /\.(mp4|mkv|mov|webm|avi|flv|ts|m4v)$/i;

module.exports = { prepare, thumbs, probe, makeVideoId, folderBytes, Stop, VIDEO_EXT, SEG, pad };
