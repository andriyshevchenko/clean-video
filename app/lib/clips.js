'use strict';
// Shorts з найкращих моментів хроніки: модель вибирає моменти й пише назву, опис і хештеги, програма збирає вертикальні mp4.
// Як і в ролику, моменти - лише з журналів: модель називає номер (V1H3), а не час.
const fs = require('fs');
const os = require('os');
const path = require('path');
const { run } = require('./proc');
const ai = require('./ai');
const story = require('./story');
const tech = require('./tech');
const { str, text, clamp, sha, uid, langName, metered, zero, assText, assTime } = story._;

const RENDER_V = 1, W = 1080, H = 1920;
const LAYOUTS = ['mid', 'fit', 'fill'];   // крупно з фоном, увесь кадр з фоном, на весь екран
const MIN = 3000, MAX = 180000;           // YouTube: до 3 хвилин
const AROUND = 8000;                      // скільки можна взяти до й після моменту: Short має бути зрозумілим сам по собі
const MAX_LIST = 160;                     // моментів у запиті; у довгому проходженні їх сотні

function pickPrompt(lang, game, count) {
  return [
    `You make YouTube Shorts from a gameplay playthrough${game ? ' of ' + game : ''} (the player tries to finish without dying). From the list of moments choose the ${count} best for separate Shorts, strongest first.`,
    'A good Short works alone, for a person who never saw this playthrough: something is at stake or surprising in the first seconds, and there is a clear outcome. Skip moments that need the previous story to be understood. Take different kinds of moments.',
    'Use only facts from the list. The title must be honest: promise only what is really in the clip.',
    `Write all texts in ${langName(lang)}. Keep names from the game.`,
    'Answer with JSON only:',
    '{"shorts":[{"id":"V1H3","seconds":25,"hook":"","title":"","description":"","hashtags":["#gaming"]}]}',
    '- id: a moment id from the list, each only once.',
    '- seconds: 12-55. Usually 15-35: only as long as it stays interesting.',
    '- hook: text on the screen during the clip, up to 40 characters. It makes people stay: a question, a stake, a situation. Not a retelling of the end.',
    '- title: up to 70 characters, catchy and specific, without hashtags.',
    '- description: 1-3 sentences: what happens, the game and that this is a no-death run.',
    '- hashtags: 3-5, the most specific first: the game (its common name), the genre, the kind of moment.',
  ].join('\n');
}

// YouTube не приймає < і > у назві та описі
const plain = (s) => s.replace(/[<>]/g, '');
const cleanTitle = (s) => plain(str(s, 100));
// «stalker anomaly», ["#stalker", "gaming"] -> «#stalkeranomaly», «#stalker #gaming»
function cleanTags(x) {
  const list = Array.isArray(x) ? x : /#/.test(String(x || '')) ? String(x).split('#') : String(x || '').split(/[\s,]+/);
  const out = [];
  for (const t of list) {
    const w = String(t == null ? '' : t).normalize('NFC').replace(/[^\p{L}\p{M}\p{N}_]/gu, '').slice(0, 40);
    if (w && !out.some((y) => y.toLowerCase() === w.toLowerCase())) out.push(w);
  }
  return out.slice(0, 10).map((w) => '#' + w).join(' ');
}
// той самий момент: перекриваються щонайменше наполовину. Номер моменту не годиться: з іншим журналом він означає інше
const overlap = (h, x) => { const a = x.at_ms || [x.start_ms, x.end_ms], c = Math.min(h.end_ms, a[1]) - Math.max(h.start_ms, a[0]); return h.video === x.video && c > 0 && c * 2 >= Math.min(h.end_ms - h.start_ms, a[1] - a[0]); };
const wasUsed = (h, used) => used.some((x) => overlap(h, x));
function cleanPicks(j, ix, durations, used, count, layout, skip = new Map()) {
  const out = [], seen = new Set();
  for (const x of j && Array.isArray(j.shorts) ? j.shorts : []) {
    const h = x && ix.h.get(String(x.id || '').trim());
    if (!h || seen.has(h.hid) || wasUsed(h, used) || !cleanTitle(x.title)) continue;
    seen.add(h.hid);
    const dur = durations.get(h.video) || Infinity;
    // дивитись і різати можна трохи ширше за сам момент
    const wide = { ...h, start_ms: Math.max(0, h.start_ms - AROUND), end_ms: Math.min(dur, h.end_ms + AROUND) };
    let [a, b] = story.windowOf(wide, clamp(Number(x.seconds) || 25, 8, 58));
    if (b > dur) { b = dur; a = Math.max(0, Math.min(a, b - MIN)); }
    const clear = tech.avoid(a, b, skip.get(h.video), MIN); if (!clear) continue;
    [a, b] = clear;
    out.push({ uid: uid(), type: 'clip', hid: h.hid, video: h.video, start_ms: Math.round(a), end_ms: Math.round(b), from_ms: wide.start_ms, to_ms: wide.end_ms, at_ms: [h.start_ms, h.end_ms], frame: h.frame, name: h.title, why: h.why, kind: h.kind, score: h.score,
      caption: str(x.hook, 60), title: cleanTitle(x.title), description: plain(text(x.description, 1500)), tags: cleanTags(x.hashtags), layout, keepCaption: true, at: Date.now() });
    if (out.length >= count) break;
  }
  return out.length ? out : null;
}
// used - Shorts, які вже є: з тих самих моментів вдруге не робимо
async function pick(o, st, used, { count = 5, wish = '', layout = 'mid', skip } = {}) {
  const ix = story.index(st.digests), usage = zero(), oo = metered(o, usage), top = new Set(st.overall.top);
  const all = [...ix.h].filter(([, h]) => !wasUsed(h, used));
  if (!ix.h.size) throw new Error('У хроніці немає моментів для Shorts. Додайте більше відео й оновіть хроніку.');
  if (!all.length) throw new Error('З усіх моментів хроніки Shorts уже зроблено. Додайте нові відео й оновіть хроніку.');
  const rank = ([, h]) => h.score + (top.has(h.hid) ? 3 : 0);
  const best = new Set([...all].sort((a, b) => rank(b) - rank(a)).slice(0, MAX_LIST).map(([k]) => k));
  const lines = all.filter(([k]) => best.has(k)).map(([k, h]) => `${k} (${Math.round((h.end_ms - h.start_ms) / 1000)} s, ${h.kind}, score ${h.score}${top.has(h.hid) ? ', one of the best' : ''}) ${h.title}: ${h.why}`);
  const user = [`Playthrough: ${st.overall.title}. ${st.overall.logline}`, wish && `The author's wishes (most important): ${text(wish, 1500)}`, 'Moments:\n' + lines.join('\n')].filter(Boolean).join('\n\n');
  const durations = new Map(st.digests.map((d) => [d.id, d.duration_ms]));
  const items = await ai.askJson(oo, [{ role: 'system', content: pickPrompt(o.lang, o.game, count) }, { role: 'user', content: user }], { maxTokens: 12000, check: (j) => cleanPicks(j, ix, durations, used, count, layout, skip) });
  return { items, usage };
}

// Short з моменту, який вибрав користувач: модель пише лише тексти й довжину
async function one(o, st, hid, { layout = 'mid', skip } = {}) {
  const ix = story.index(st.digests), found = [...ix.h].find(([, h]) => h.hid === hid);
  if (!found) throw new Error('Цього моменту вже немає в хроніці. Відкрийте сагу ще раз.');
  const [k, h] = found, usage = zero(), oo = metered(o, usage), durations = new Map(st.digests.map((d) => [d.id, d.duration_ms])), d = st.digests.find((x) => x.id === h.video);
  const probe = (j) => cleanPicks({ shorts: (j && Array.isArray(j.shorts) ? j.shorts : []).slice(0, 1).map((x) => ({ ...x, id: k })) }, ix, durations, [], 1, layout, skip);
  if (!probe({ shorts: [{ id: k, title: 'x' }] })) throw new Error('Цей момент позначено як технічний, Short з нього не зробити.');   // до запиту: даремно не платимо
  const near = (d.chapters || []).filter((c) => c.start_ms < h.end_ms && c.end_ms > h.start_ms).map((c) => `[${c.location}] ${c.title}: ${c.summary}`).join('\n');
  const user = [`Playthrough: ${st.overall.title}. ${st.overall.logline}`, near && 'What was going on:\n' + near, `Moments:\n${k} (${Math.round((h.end_ms - h.start_ms) / 1000)} s, ${h.kind}) ${h.title}: ${h.why}`].filter(Boolean).join('\n\n');
  const items = await ai.askJson(oo, [{ role: 'system', content: pickPrompt(o.lang, o.game, 1) + '\nThe author has already chosen the moment: the list has only one. Always return it.' }, { role: 'user', content: user }], { maxTokens: 6000, check: probe });
  return { item: items[0], usage };
}

// правки з вікна: лише те, що можна міняти
function applyEdits(items, edits, durations) {
  const by = new Map((Array.isArray(edits) ? edits : []).filter((y) => y && y.uid).map((y) => [y.uid, y]));
  return items.map((x) => {
    const y = by.get(x.uid);
    if (!y) return x;
    const dur = durations.get(x.video) || Infinity, n = (v, d) => (Number.isFinite(Number(v)) && v != null ? Math.round(Number(v)) : d);
    const s = clamp(n(y.start_ms, x.start_ms), 0, Math.max(0, dur - MIN)), e = clamp(n(y.end_ms, x.end_ms), s + MIN, Math.min(dur, s + MAX));
    const has = (k) => typeof y[k] === 'string';
    return { ...x, start_ms: s, end_ms: Math.max(e, s + 1000), caption: has('caption') ? str(y.caption, 60) : x.caption,
      title: has('title') ? cleanTitle(y.title) || x.title : x.title, description: has('description') ? plain(text(y.description, 4000)) : x.description, tags: has('tags') ? cleanTags(y.tags) : x.tags,
      layout: LAYOUTS.includes(y.layout) ? y.layout : x.layout };
  });
}
// опис, як він іде на YouTube: перші хештеги з опису YouTube показує над назвою
const fullDescription = (x) => [x.description, x.tags].filter(Boolean).join('\n\n');

// ---------------------------------------------------------------- збірка
// YouTube бере назву відео з імені файла, тож файл називаємо так само (без символів, яких Windows не дозволяє)
function fileName(title) {
  let s = String(title || '').replace(/["“”„]/g, "'").replace(/[<>:/\\|?*\x00-\x1f]/g, ' ').replace(/\s+/g, ' ').trim();
  s = [...s].slice(0, 90).join('').replace(/[. ]+$/, '');
  if (!s || /^(con|prn|aux|nul|com\d|lpt\d)(\.|$)/i.test(s)) s = ('Short ' + s).trim();
  return s;
}
function freeName(dir, title, own, taken) {   // taken - назви інших Shorts, навіть якщо їхні файли хтось видалив
  const base = fileName(title), busy = new Set([...taken].map((x) => x.toLowerCase()));
  for (let i = 1; ; i++) { const f = base + (i > 1 ? ` (${i})` : '') + '.mp4'; if ((own && f.toLowerCase() === own.toLowerCase()) || (!busy.has(f.toLowerCase()) && !fs.existsSync(path.join(dir, f)))) return f; }
}
const keyOf = (x, src) => { let st = null; try { st = fs.statSync(src); } catch { }   // оригінал прибрали - звіряємо з його запамʼятаним розміром
  return sha([RENDER_V, x.layout, x.video, st ? st.size : x.src_size || null, x.start_ms, x.end_ms, x.caption]); };
// чи готовий файл відповідає тому, що зараз на картці
const isFresh = (x, src, dir) => !!(x.file && x.key === keyOf(x, src) && fs.existsSync(path.join(dir, x.file)));

// де стоїть відео в кадрі 1080x1920: від цього залежить місце тексту
function box(layout, w, h) {
  if (layout === 'fill') return { top: 0, h: H };
  if (layout === 'mid') return { top: (H - W) / 2, h: W };
  const k = Math.min(W / w, H / h), vh = Math.round(h * k / 2) * 2;
  return { top: Math.round((H - vh) / 2), h: vh };
}
function assFile(x, ms, info) {
  const b = box(x.layout, info.w, info.h), over = b.top < 330;   // над відео немає місця - текст поверх нього
  const y = over ? 250 : b.top - 36;
  return ['[Script Info]', 'ScriptType: v4.00+', `PlayResX: ${W}`, `PlayResY: ${H}`, 'WrapStyle: 0', 'ScaledBorderAndShadow: yes', '', '[V4+ Styles]',
    'Format: Name, Fontname, Fontsize, PrimaryColour, SecondaryColour, OutlineColour, BackColour, Bold, Italic, Underline, StrikeOut, ScaleX, ScaleY, Spacing, Angle, BorderStyle, Outline, Shadow, Alignment, MarginL, MarginR, MarginV, Encoding',
    `Style: Hook,Unbounded,80,&H00FFFFFF,&H00FFFFFF,&H00100E0D,&H80000000,-1,0,0,0,100,100,0,0,1,6,2,${over ? 8 : 2},70,70,${over ? y : H - y},1`,
    '', '[Events]', 'Format: Layer, Start, End, Style, Name, MarginL, MarginR, MarginV, Effect, Text',
    `Dialogue: 0,${assTime(0)},${assTime(over ? Math.min(ms, 5000) : ms)},Hook,,0,0,0,,${over ? '{\\fad(0,350)}' : ''}${assText(x.caption)}`].join('\n') + '\n';
}
function graph(layout, fps, ass) {
  const src = `[0:v:0]fps=${fps},setsar=1,tpad=stop_mode=clone:stop_duration=2`;
  if (layout === 'fill') return `${src},scale=${W}:${H}:force_original_aspect_ratio=increase:flags=lanczos,crop=${W}:${H},format=yuv420p${ass}[v]`;
  const front = layout === 'mid' ? `crop='min(iw,ih)':'min(iw,ih)',scale=${W}:${W}:flags=lanczos` : `scale=${W}:${H}:force_original_aspect_ratio=decrease:force_divisible_by=2:flags=lanczos`;
  // фон: те саме відео, розмите в малому розмірі (швидко) й притемнене
  return `${src},split[a][b];[a]scale=270:480:force_original_aspect_ratio=increase,crop=270:480,gblur=sigma=9,scale=${W}:${H},eq=brightness=-0.16:saturation=0.85[bg];[b]${front}[fg];[bg][fg]overlay=(W-w)/2:(H-h)/2,setsar=1,format=yuv420p${ass}[v]`;
}

// Збирає один Short. o: { dir, out, ffmpeg, ffprobe, fonts, signal, register, onProgress(частка) } -> { file, key }
async function render(o, x, src, others = []) {
  fs.mkdirSync(o.out, { recursive: true });
  const key = keyOf(x, src), taken = new Set(others.map((y) => y.file).filter(Boolean)), own = x.file && !taken.has(x.file) ? x.file : null;
  if (own && isFresh(x, src, o.out)) {   // змінили лише назву - перейменовуємо, не перекодовуємо
    const want = freeName(o.out, x.title, own, taken);
    if (want !== own) { try { fs.renameSync(path.join(o.out, own), path.join(o.out, want)); return { file: want, key }; } catch { } }   // файл зайнятий (саме заливається) - лишаємо як є
    return { file: own, key };
  }
  if (!src || !fs.existsSync(src)) throw new Error('Не знайдено оригінальне відео для ' + x.video + (src ? ': ' + src : ''));   // готовий Short можна публікувати й без нього
  const work = path.join(o.dir, '.state', 'shorts');
  fs.mkdirSync(path.join(work, 'fonts'), { recursive: true });
  for (const [name, buf] of o.fonts || []) { const f = path.join(work, 'fonts', name); if (!fs.existsSync(f)) fs.writeFileSync(f, buf); }
  const info = await story.probeSource(o.ffprobe, src), fps = info.fps > 45 ? 60 : 30;
  const n = Math.max(1, Math.round((x.end_ms - x.start_ms) / 1000 * fps)), sec = n / fps, part = key + '.part.mp4', sub = key + '.ass';
  if (x.caption) fs.writeFileSync(path.join(work, sub), assFile(x, sec * 1000, info));
  // гучність - як радить YouTube (-14 LUFS): записи гри часто тихі
  const af = `aresample=48000:async=1:first_pts=0,loudnorm=I=-14:TP=-1.5:LRA=11,aresample=48000,afade=t=in:d=0.08,afade=t=out:st=${Math.max(0, sec - 0.25).toFixed(3)}:d=0.25,apad`;
  const args = ['-hide_banner', '-nostdin', '-y', '-ss', (x.start_ms / 1000).toFixed(3), '-i', src, ...(info.audio ? [] : ['-f', 'lavfi', '-i', 'anullsrc=r=48000:cl=stereo']),
    '-filter_complex', graph(x.layout, fps, x.caption ? `,ass=f=${sub}:fontsdir=fonts` : ''), '-map', '[v]', '-map', info.audio ? '0:a:0' : '1:a', ...(info.audio ? ['-af', af] : []),
    '-t', sec.toFixed(5), '-frames:v', String(n), '-c:v', 'libx264', '-preset', 'veryfast', '-crf', '18', '-r', String(fps), '-g', String(fps * 2), '-c:a', 'aac', '-b:a', '192k', '-ar', '48000', '-ac', '2', '-movflags', '+faststart', part];
  try {
    if (o.signal && o.signal.aborted) throw new ai.Stop('stopped');
    const r = run(o.ffmpeg, args, { cwd: work, onLine: (l) => { const m = o.onProgress && /time=(\d+):(\d+):([\d.]+)/.exec(l); if (m) o.onProgress(Math.min(1, (Number(m[1]) * 3600 + Number(m[2]) * 60 + Number(m[3])) / sec)); } });
    try { os.setPriority(r.child.pid, os.constants.priority.PRIORITY_BELOW_NORMAL); } catch { }
    o.register && o.register(r.child);
    const res = await r.done;
    if (o.signal && o.signal.aborted) throw new ai.Stop('stopped');
    if (res.code !== 0) throw new Error('ffmpeg: ' + res.lines.filter((l) => !/^frame=/.test(l)).slice(-3).join(' | '));
    if (own) { try { fs.rmSync(path.join(o.out, own), { force: true }); } catch { } }   // старий файл зайнятий - новий ляже поруч
    const file = freeName(o.out, x.title, null, taken);
    fs.renameSync(path.join(work, part), path.join(o.out, file));
    return { file, key, src_size: fs.statSync(src).size };
  } finally { for (const f of [part, sub]) { try { fs.rmSync(path.join(work, f), { force: true }); } catch { } } }
}

module.exports = { one, pick, applyEdits, render, isFresh, fullDescription, fileName, cleanTags, cleanPicks, LAYOUTS };
