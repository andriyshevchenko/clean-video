'use strict';
// Технічні моменти запису: запуск, головне меню, робочий стіл, виліт, закриття. Модель позначає їх, людина перевіряє,
// програма збирає копію без них. Оригінал не змінюється.
const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const { run } = require('./proc');

const KINDS = ['launch', 'menu', 'loading', 'desktop', 'crash', 'exit', 'other'];
const PAD = 700;          // модель бачить 2 кадри/с: запас, щоб край робочого столу не потрапив у копію
const MIN_KEEP = 1500;    // коротші уламки гри між технічними шматками не лишаємо
const RULE = `- technical: parts of the clip that are not the playthrough and must be cut out before publishing: the desktop or any other window (browser, chat, recording program), launching the game and its logos, the main menu and its settings, the first loading after the launch, a crash or an error window, closing the game, a frozen or empty screen. Exact start and end, to half a second. NOT technical: inventory, PDA, map, trade, dialogs, a short pause, quick saves and loads, loading between locations, cutscenes. An empty list if there are none. kind: one of ${JSON.stringify(KINDS)}.`;

const clamp = (x, a, b) => Math.max(a, Math.min(b, x));
// відповідь моделі про один шматок -> [{ s, e, kind }] у мс від початку відео; null - модель про це не сказала
function clean(raw, ch, secToMs) {
  if (!raw || !Array.isArray(raw.technical)) return null;
  const out = [];
  for (const x of raw.technical) {
    if (!x || typeof x !== 'object') continue;
    let s = secToMs(x.start_s != null ? x.start_s : x.t_start_s, ch), e = secToMs(x.end_s != null ? x.end_s : x.t_end_s, ch);
    if (!Number.isFinite(s) || !Number.isFinite(e)) continue;
    s = clamp(s, ch.start, ch.end); e = clamp(e, ch.start, ch.end);
    // край майже збігається з межею хвилини - шматок іде далі в сусідню
    if (s - ch.start < 700) s = ch.start; if (ch.end - e < 700) e = ch.end;
    if (e - s >= 400) out.push({ s: Math.round(s), e: Math.round(e), kind: KINDS.includes(x.kind) ? x.kind : 'other' });
  }
  return merge(out);
}
// сусідні й перекриті - одним шматком; назва - від найдовшого
function merge(list, gap = 1500) {
  const out = [];
  for (const x of [...list].sort((a, b) => a.s - b.s)) {
    const l = out[out.length - 1];
    if (!l || x.s - l.e > gap) { out.push({ ...x, w: x.e - x.s }); continue; }
    if (x.e - x.s > l.w) { l.kind = x.kind; l.w = x.e - x.s; }
    l.e = Math.max(l.e, x.e);
  }
  return out.map(({ w, ...x }) => x);
}
// правки з вікна
function fromUser(list, duration) {
  const d = duration || Infinity, n = (v) => Math.round(Number(v));
  return (Array.isArray(list) ? list : []).slice(0, 2000).map((x) => x && ({ s: clamp(n(x.s) || 0, 0, d), e: clamp(n(x.e) || 0, 0, d), kind: KINDS.includes(x.kind) ? x.kind : 'other', on: x.on !== false })).filter((x) => x && x.e - x.s >= 200).sort((a, b) => a.s - b.s);
}
const hits = (a, list) => list.some((b) => a.s < b.e && b.s < a.e);
// saved: { items, base } - правки і те, що модель знала на той час. Знайдене пізніше додається, правки лишаються
const combine = (found, saved) => (saved && Array.isArray(saved.items) ? [...saved.items, ...found.filter((x) => !hits(x, saved.base || []) && !hits(x, saved.items)).map((x) => ({ ...x, on: true }))].sort((a, b) => a.s - b.s) : found);
const active = (items) => (items || []).filter((x) => x.on !== false);
// що лишається у відео, мс
function keep(items, duration) {
  const out = []; let at = 0;
  for (const x of merge(active(items).map((y) => ({ s: Math.max(0, y.s - PAD), e: Math.min(duration, y.e + PAD), kind: y.kind })), 0)) { if (x.s - at >= MIN_KEEP) out.push([at, x.s]); at = Math.max(at, x.e); }
  if (duration - at >= MIN_KEEP) out.push([at, duration]);
  return out;
}
// кліп для ролика не має зачіпати технічне: найдовший чистий шматок усередині [a, b] або null
function avoid(a, b, ranges, min) {
  let best = null, at = a;
  const put = (s, e) => { if (e - s >= min && (!best || e - s > best[1] - best[0])) best = [Math.round(s), Math.round(e)]; };
  for (const [s, e] of [...(ranges || [])].sort((x, y) => x[0] - y[0])) { if (e <= a || s >= b) continue; put(at, Math.max(at, s)); at = Math.max(at, e); }
  put(at, b);
  return best;
}
const ranges = (items) => active(items).map((x) => [x.s, x.e]);
const keyOf = (items, size) => crypto.createHash('sha1').update(JSON.stringify([2, size, merge(active(items), 0).map((x) => [x.s, x.e])])).digest('hex').slice(0, 16);

// ---------------------------------------------------------------- копія без технічних моментів
// Відео не перекодовується: ріжемо по ключових кадрах, завжди в бік гри (втрачаємо до кількох секунд гри, зате жодного
// кадру робочого столу). Звук вирізаємо точно по тих самих межах і кодуємо заново - тоді він не зʼїжджає на стиках.
async function probe(ffprobe, file) {
  const res = await run(ffprobe, ['-v', 'error', '-show_entries', 'stream=index,codec_type,codec_name,channels:format=duration,start_time', '-of', 'json', file]).done;
  let j = null; try { j = JSON.parse(res.lines.join('\n')); } catch { }
  const st = (j && j.streams) || [];
  if (!st.some((s) => s.codec_type === 'video')) throw new Error('Не вдалося прочитати відео: ' + path.basename(file));
  return { duration: Math.round(Number(j.format.duration) * 1000), start: Number(j.format.start_time) || 0, audio: st.filter((s) => s.codec_type === 'audio').length, channels: st.reduce((a, s) => a + (s.codec_type === 'audio' ? Number(s.channels) || 2 : 0), 0) };
}
// ключові кадри: час від початку файлу і номер пакета (за номером точно знаємо, скільки кадрів узяти)
async function keyframes(o, file, start, duration) {
  const out = [], sizes = []; let n = 0;
  const r = run(o.ffprobe, ['-v', 'error', '-select_streams', 'v:0', '-show_entries', 'packet=pts_time,size,flags', '-of', 'csv=p=0', file], { onLine: (l) => {
    const m = /^([-\d.]+|N\/A),(\d+),([A-Za-z_]+)/.exec(l); if (!m) return;
    if (m[3].includes('K') && m[1] !== 'N/A') { const t = Number(m[1]) - start; out.push({ t, n }); o.onProgress && o.onProgress(0.15 * Math.min(1, t * 1000 / duration)); }
    sizes.push(Number(m[2])); n++;
  } });
  o.register && o.register(r.child);
  const res = await r.done;
  if (res.code !== 0 || !out.length) throw new Error('ffprobe: ' + res.lines.slice(-1).join(' ').slice(0, 200));
  return { keys: out, sizes };
}
// чи починається шматок саме з кадру n: порівнюємо розміри перших кадрів
async function startsAt(ffprobe, file, sizes, n) {
  const res = await run(ffprobe, ['-v', 'error', '-select_streams', 'v:0', '-read_intervals', '%+#150', '-show_entries', 'packet=size', '-of', 'csv=p=0', file]).done;
  const got = res.lines.map((l) => parseInt(l, 10)).filter(Number.isFinite);
  return got.length > 0 && got.every((x, i) => x === sizes[n + i]);
}
function plan(kept, keys, duration) {
  const out = [];
  for (const [a, b] of kept) {
    const x = a <= 0 ? keys[0] : keys.find((k) => k.t * 1000 >= a - 1);
    let y = null; if (b < duration) { for (const k of keys) { if (k.t * 1000 <= b + 1) y = k; else break; } if (!y) continue; }
    if (!x || (y && y.n <= x.n)) continue;
    out.push({ from: a <= 0 ? 0 : x.t, to: y ? y.t : duration / 1000, frames: y ? y.n - x.n : null, first: a <= 0, n: x.n });
  }
  return out;
}
class Stop extends Error {}
// o: { ffmpeg, ffprobe, work, signal, register, onProgress(0..1) } -> { file, ms, cut_ms }
async function build(o, src, items, out) {
  if (/\.ts$/i.test(src)) throw new Error('Файл .ts так розрізати не можна. Перезбережіть запис у MP4 (в OBS: Файл → Перепакувати записи).');
  const info = await probe(o.ffprobe, src), kept = keep(items, info.duration);
  if (!kept.length) throw new Error('Після вирізання нічого не лишається: перевірте список технічних моментів.');
  const halt = () => { if (o.signal && o.signal.aborted) throw new Stop('stopped'); };
  const { keys, sizes } = await keyframes(o, src, info.start, info.duration); halt();
  const segs = plan(kept, keys, info.duration);
  if (!segs.length) throw new Error('Після вирізання нічого не лишається: перевірте список технічних моментів.');
  fs.rmSync(o.work, { recursive: true, force: true }); fs.mkdirSync(o.work, { recursive: true }); fs.mkdirSync(path.dirname(out), { recursive: true });
  const sum = segs.reduce((a, x) => a + x.to - x.from, 0);
  let done = 0;
  const ff = async (args, from, share, len) => {
    halt();
    const r = run(o.ffmpeg, ['-hide_banner', '-nostdin', '-y', ...args], { cwd: o.work, onLine: (l) => { const m = o.onProgress && /time=(\d+):(\d+):([\d.]+)/.exec(l); if (m && len) o.onProgress(from + share * Math.min(1, (Number(m[1]) * 3600 + Number(m[2]) * 60 + Number(m[3])) / len)); } });
    try { os.setPriority(r.child.pid, os.constants.priority.PRIORITY_BELOW_NORMAL); } catch { }
    o.register && o.register(r.child);
    const res = await r.done; halt();
    if (res.code !== 0) throw new Error('ffmpeg: ' + res.lines.filter((l) => !/^(frame|size)=/.test(l)).slice(-3).join(' | '));
  };
  try {
    for (const [i, x] of segs.entries()) {
      const len = x.to - x.from, share = 0.65 * len / sum, at = 0.15 + 0.65 * done / sum;
      // ffmpeg у mkv шукає на 3/23 с раніше і може стати на попередній ключовий кадр: звіряємо, що перший кадр шматка - той самий
      let hit = false;
      for (const shift of x.first ? [0] : [0.004, 0.004 + 3 / 23, 0.012 + 3 / 23]) {
        await ff([...(x.first ? [] : ['-ss', (x.from + shift).toFixed(6)]), '-i', src, '-map', '0:v:0', '-c', 'copy', ...(x.frames ? ['-frames:v', String(x.frames)] : []), '-avoid_negative_ts', 'make_zero', `v${i}.mp4`], at, share / 2, len);
        if (x.first || await startsAt(o.ffprobe, path.join(o.work, `v${i}.mp4`), sizes, x.n)) { hit = true; break; }
      }
      if (!hit) throw new Error('Не вдалося точно розрізати це відео.');
      if (info.audio) await ff([...(x.first ? [] : ['-ss', x.from.toFixed(6)]), '-i', src, ...Array.from({ length: info.audio }, (_, k) => ['-map', `0:a:${k}`, '-af', 'aresample=48000:async=1:first_pts=0,apad', '-t', len.toFixed(6), '-c:a', 'pcm_s16le', '-rf64', 'auto', `a${k}_${i}.wav`]).flat()], at + share / 2, share / 2, len);
      done += len;
    }
    const list = (name, f) => fs.writeFileSync(path.join(o.work, name), segs.map((x, i) => `file '${f(i)}'\nduration ${(x.to - x.from).toFixed(6)}`).join('\n') + '\n');
    list('v.txt', (i) => `v${i}.mp4`); for (let k = 0; k < info.audio; k++) list(`a${k}.txt`, (i) => `a${k}_${i}.wav`);
    const part = 'out' + path.extname(out);
    await ff([...['v', ...Array.from({ length: info.audio }, (_, k) => 'a' + k)].flatMap((n) => ['-f', 'concat', '-safe', '0', '-i', n + '.txt']), '-map', '0:v:0', ...Array.from({ length: info.audio }, (_, k) => ['-map', `${k + 1}:a:0`]).flat(),
      '-c:v', 'copy', '-c:a', 'aac', '-b:a', '256k', ...(/\.(mp4|m4v|mov)$/i.test(out) ? ['-movflags', '+faststart'] : []), part], 0.8, 0.2, sum);
    const got = await probe(o.ffprobe, path.join(o.work, part));
    if (Math.abs(got.duration / 1000 - sum) > 1 + segs.length * 0.1) throw new Error(`Довжина копії не збіглась: ${Math.round(got.duration / 1000)} с замість ${Math.round(sum)} с.`);
    for (let i = 0; ; i++) try { fs.renameSync(path.join(o.work, part), out); break; } catch (e) { if (i > 6) throw new Error('Не вдалося записати файл: можливо, попередня копія відкрита в іншій програмі.'); await new Promise((r) => setTimeout(r, 200 * (i + 1))); }
    return { file: out, ms: got.duration, cut_ms: info.duration - got.duration };
  } finally { try { fs.rmSync(o.work, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }); } catch { } }
}

module.exports = { KINDS, RULE, PAD, clean, merge, combine, probe, fromUser, active, keep, avoid, ranges, keyOf, plan, build, Stop };
