'use strict';
// Очищення відео: звук -> шматки FLAC -> Groq (слова з таймкодами) -> словник -> приглушення -> новий файл.
const fs = require('fs');
const path = require('path');
const { run, killTree } = require('./proc');
const groq = require('./groq');
const { classify, parseCustom, phraseHits } = require('./profanity');
const { cleanTarget } = require('./library');
const L = require('./lang');
const { t: tr } = require('../ui/i18n');

// 27 с + 1 с на початку + 2 с в кінці = 30 с: рівно одне «вікно» Whisper. Довгий шматок Whisper слухає по 30 с,
// і підказка з матами діє лише на перше вікно, а далі він підглядає у свій же текст і «пом'якшує» мати до кінця шматка.
// Платимо за секунди звуку: +11% на перекриття. Запитів більше: 2 год ≈ 270 запитів, при ліміті 20/хв це ≥ 14 хв;
// а безкоштовно Groq дає 7200 с звуку на годину, тож відео довше ~1 год 45 хв під кінець ще й чекатиме ліміт
const CHUNK = Number(process.env.CV_CHUNK) || 27;
const OLD_CHUNK = Number(process.env.CV_CHUNK) || 600;   // так різали до 0.7.19: потрібно, щоб перевести час зі старих кешів
const OVERLAP = 2;
const SR = 48000;
const RAMP = 0.015;     // м'які краї приглушення, щоб не клацало

async function probe(t, file) {
  const r = await run(t.ffprobe, ['-v', 'error', '-show_entries', 'format=duration:stream=index,codec_type,codec_name,width,height',
    '-of', 'json', file]).done;
  if (r.code) throw new Error(tr('ffprobe не зміг прочитати файл: {e}', { e: r.lines.slice(-2).join(' ') }));
  const j = JSON.parse(r.lines.join('\n'));
  const streams = j.streams || [];
  const v = streams.find((s) => s.codec_type === 'video' && !['mjpeg', 'png'].includes(s.codec_name));
  return {
    duration: Number(j.format && j.format.duration) || 0,
    hasVideo: !!v, vcodec: v && v.codec_name, height: v && v.height,
    hasAudio: streams.some((s) => s.codec_type === 'audio'),
  };
}

// Час звуку = час у плеєрі. У записах трансляцій бувають пропуски в мітках звуку; звичайне декодування
// їх «склеює», і після кожного пропуску всі слова зсуваються відносно відео та плеєра. Заповнюємо пропуски
// тишею (і прибираємо накладки), а відлік ведемо від початку файлу - так само, як у плеєрі.
const ALIGN = 'aresample=async=1:min_hard_comp=0.01:first_pts=0';

// Де у звуку пропуски (час відносно початку файлу, як у плеєрі): [[де, скільки секунд]].
// Від'ємна тривалість - накладка. start - коли починається звук.
// Кидає помилку, якщо ffprobe не дочитав файл (зупинено, збій): неповний список пропусків не можна зберігати.
async function audioGaps(t, file, register, signal) {
  const fp = run(t.ffprobe, ['-v', 'error', '-show_entries', 'format=start_time', '-of', 'csv=p=0', file]);
  register && register(fp.child);
  const fr = await fp.done;
  if (fr.code || (signal && signal.aborted)) throw new Error('ffprobe: ' + (fr.lines.slice(-1)[0] || 'code ' + fr.code));
  const f0 = Number(fr.lines[0]) || 0;
  const gaps = [];
  let start = null, end = null;
  const p = run(t.ffprobe, ['-v', 'error', '-select_streams', 'a:0', '-show_entries', 'packet=pts_time,duration_time', '-of', 'csv=p=0', file], {
    onLine: (l) => {
      const [a, b] = l.split(',');
      const pts = Number(a), dur = Number(b);
      if (!isFinite(pts)) return;
      if (start === null) start = pts;
      // 0.01 с: дрібне тремтіння міток (у mkv вони з точністю до 1 мс) - не пропуск
      else if (end !== null && Math.abs(pts - end) > 0.01) gaps.push([round(end - f0), round(pts - end)]);
      end = isFinite(dur) && dur > 0 ? pts + dur : null;   // без тривалості пакета кінця не знаємо - не вигадуємо пропуск
    },
  });
  register && register(p.child);
  const pr = await p.done;
  if (pr.code || (signal && signal.aborted)) throw new Error('ffprobe: ' + (pr.lines.slice(-1)[0] || 'code ' + pr.code));
  return { start: start === null ? 0 : round(start - f0), gaps };
}

// Переводить час зі «склеєної» шкали (як рахували до 0.4.1) у шкалу плеєра.
// origin - де в плеєрі починався той відрізок звуку, base - який старий час йому відповідав.
// Де в шкалі плеєра почався старий відрізок, що вирізався з позиції from: якщо from потрапив у пропуск,
// звук фактично почався з кінця пропуску.
function originFor(from, tl) {
  let o = Math.max(from, tl.start);
  for (const [at, len] of tl.gaps) if (len > 0 && at < o && o < at + len) o = at + len;
  return o;
}
function toPlayerTime(tm, { gaps }, origin, base) {
  let c = origin + (tm - base);
  for (const [at, len] of gaps) {
    if (at <= origin) continue;
    if (at > c) break;
    c += len;
  }
  return round(Math.max(0, c));
}

// Розпізнане до 0.4.1 рахувалось у «склеєній» шкалі. Переводимо слова й позначки у шкалу плеєра
// без нового звернення до Groq. Повертає опис змін або null, якщо робити нічого.
// Один виклик на теку одночасно: два паралельні переведення зсунули б позначки двічі.
const migrating = new Map();
function migrateTimeline(opts) {
  const key = path.resolve(opts.workDir);
  if (!migrating.has(key)) migrating.set(key, migrateOnce(opts).finally(() => migrating.delete(key)));
  return migrating.get(key);
}
async function migrateOnce({ t, file, workDir, register, signal }) {
  const tf = path.join(workDir, 'transcript.json'), hf = path.join(workDir, 'hits.json');
  const readTr = () => { try { return JSON.parse(fs.readFileSync(tf, 'utf8')); } catch { return null; } };
  if (!readTr() || readTr().tl === 2) return null;
  const tl = await audioGaps(t, file, register, signal);
  if (signal && signal.aborted) throw new Error(tr('Зупинено'));
  const trj = readTr();                       // перечитуємо: могли змінити, поки читали файл
  if (!trj || trj.tl === 2) return null;
  // яким способом розпізнавали: під час скачування (одна «склеєна» шкала) чи шматками з -ss.
  // Якщо є обидва кеші - вирішує свіжіший (після невдалого живого аналізу був звичайний).
  const mt = (f) => { try { return fs.statSync(path.join(workDir, f)).mtimeMs; } catch { return 0; } };
  const live = mt('live_0.json') > mt('asr_0.json');
  const map = (x, mid) => {
    if (live) return toPlayerTime(x, tl, tl.start, 0);
    const k = Math.max(0, Math.floor(mid / OLD_CHUNK));
    const from = Math.max(0, k * OLD_CHUNK - PRE);
    return toPlayerTime(x, tl, originFor(from, tl), from);
  };
  let shift = 0;
  const fix = (o) => {
    const mid = (o.s + o.e) / 2; const s = map(o.s, mid), e = Math.max(map(o.e, mid), round(s + 0.05));
    shift = Math.max(shift, Math.abs(s - o.s), Math.abs(e - o.e));
    o.s = s; o.e = e;
  };
  (trj.words || []).forEach(fix);
  let hits = [];
  try { hits = JSON.parse(fs.readFileSync(hf, 'utf8')); } catch { }
  hits.forEach(fix);   // і додані вручну: старий перегляд брав їм час зі слів, тобто зі «склеєної» шкали
  const changed = shift > 0.03;   // AAC-затримка в кілька десятків мс - не зсув
  if (changed) fs.writeFileSync(hf, JSON.stringify(hits));
  else { const t0 = readTr(); if (t0) trj.words = t0.words; }   // нічого суттєво не змінилось - лишаємо як було
  trj.tl = 2;
  fs.writeFileSync(tf, JSON.stringify(trj));
  return { changed, gaps: tl.gaps.length, start: tl.start, shift: round(shift), total: round(tl.gaps.reduce((a, g) => a + g[1], 0)) };
}

// Тривалість, якщо контейнер її не знає (потокові webm, «живі» записи): рахуємо, декодувавши звук.
async function measureDuration(t, file, register) {
  const p = run(t.ffmpeg, ['-v', 'error', '-i', file, '-map', '0:a:0', '-af', ALIGN, '-f', 'null', '-progress', 'pipe:1', '-nostats', '-']);
  register && register(p.child);
  const r = await p.done;
  let us = 0;
  for (const l of r.lines) { const m = /^out_time_us=(\d+)/.exec(l); if (m) us = Math.max(us, Number(m[1])); }
  return us / 1e6;
}

// ---------------------------------------------------------------- аналіз
// Groq приймає до 25 МБ (безкоштовний тариф), а проксі в корпоративній мережі буває суворіший.
// Завеликий шматок (чи відповідь 413) ділимо навпіл з перекриттям і розпізнаємо частинами; слова зшиваємо.
const MAX_UPLOAD = Number(process.env.CV_MAX_UPLOAD) || 24e6;
const MIN_PIECE = 10;          // дрібніше не ділимо: на стиках забагато обрізаних слів
let learnedMax = Infinity;     // що вже раз не пройшло (проксі) - наступні шматки ділимо одразу, без зайвих 413
async function transcribeFit(ctx, depth = 0) {
  const res = await transcribeFitRaw(ctx, depth);
  // трансляція: шматок кілька секунд, перепитати його ж - та сама відповідь і запізнення; там не перевіряємо
  return depth === 0 && !ctx.noLoopFix ? fixLoops({ ...ctx, res }) : res;
}
async function transcribeFitRaw({ t, fetcher, key, flac, opts, register, signal }, depth = 0) {
  const size = fs.statSync(flac).size;
  let dur = null;
  const needDur = async () => { if (dur == null) { try { dur = (await probe(t, flac)).duration || 0; } catch { dur = 0; } } return dur; };
  if (size <= Math.min(MAX_UPLOAD, learnedMax) || (await needDur()) < 2 * MIN_PIECE || depth > 8) {
    try { return await groq.transcribe(fetcher, key, flac, opts); }
    catch (e) {
      if (e.kind !== 'size') throw e;
      learnedMax = Math.min(learnedMax, size - 1);
      if ((await needDur()) < 2 * MIN_PIECE || depth > 8) throw e;   // ділити далі нема куди - кажемо, хто відмовив
    }
  }
  const half = dur / 2, OV = 2;
  const out = { text: '', words: [], segments: [], language: null };
  for (let p = 0; p < 2; p++) {
    const from = p === 0 ? 0 : half - OV;
    const part = flac.replace(/\.flac$/, `.${depth}${p}.flac`);
    // друга половина - до самого кінця: тривалість з ffprobe могла бути трохи меншою
    const args = ['-y', '-v', 'error', '-ss', String(from)];
    if (p === 0) args.push('-t', String(half + OV));
    args.push('-i', flac, '-c:a', 'flac', part);
    const r = run(t.ffmpeg, args);
    register && register(r.child);
    const x = await r.done;
    if ((signal && signal.aborted) || x.code) {
      fs.rmSync(part, { force: true });
      if (x.code && !(signal && signal.aborted)) throw new Error(tr('ffmpeg не зміг витягти звук: {e}', { e: x.lines.slice(-2).join(' ') }));
      throw new groq.GroqError(tr('Зупинено'), 'abort');
    }
    let res;
    try { res = await transcribeFitRaw({ t, fetcher, key, flac: part, opts, register, signal }, depth + 1); }
    finally { fs.rmSync(part, { force: true }); }
    // слово - тій половині, де його середина (Whisper інколи тягне останнє слово до кінця звуку: беремо не далі 1 с від початку)
    const mid = (w) => from + (Number(w.start) + Math.min(Number(w.end), Number(w.start) + 1)) / 2;
    const own = (m) => (p === 0 ? m < half : m >= half);
    for (const w of res.words || []) if (own(mid(w))) out.words.push({ ...w, start: Number(w.start) + from, end: Number(w.end) + from });
    // відрізки (для відсіву «галюцинацій») - обрізані до своєї половини, нічого не губиться на стику
    for (const sg of res.segments || []) {
      let a = Number(sg.start) + from, b = Number(sg.end) + from;
      if (p === 0) b = Math.min(b, half); else a = Math.max(a, half);
      if (b > a) out.segments.push({ ...sg, start: a, end: b });
    }
    out.text += (out.text ? ' ' : '') + (res.text || '');
    out.language = out.language || res.language;
  }
  return out;
}

// Whisper інколи «застрягає»: замість мови - одне слово знову і знову («Yo. Yo. Yo.» пів хвилини).
// Справжні слова там не розпізнані, тож і мати не знайдені. Такий відрізок розпізнаємо ще раз, вирізаним окремо
// (на іншому шматку модель майже завжди відпускає); не вийшло - пробуємо з більшим запасом.
const normW = (s) => String(s || '').toLowerCase().replace(/[^\p{L}\p{N}]/gu, '');
// застрягання: одне слово 8+ разів поспіль, ≥5 с. Мат, повторений стільки разів, і так глушиться - його не чіпаємо
function findLoops(words) {
  const out = [];
  for (let i = 0; i < words.length;) {
    const k = normW(words[i].word);
    let j = i;
    while (k && j + 1 < words.length && normW(words[j + 1].word) === k) j++;
    if (k && j - i + 1 >= 8 && Number(words[j].end) - Number(words[i].start) >= 5 && !classify(words[i].word)) {
      out.push({ a: Number(words[i].start), b: Number(words[j].end) });
    }
    i = j + 1;
  }
  return out;
}
async function fixLoops({ t, fetcher, key, flac, res, opts, register, signal }) {
  const loops = findLoops(res.words || []).slice(0, 8);
  if (!loops.length) return { ...res, loopsChecked: true };
  const language = opts.language && opts.language !== 'auto' ? opts.language : (L.code(res.language) || opts.language);
  let fdur = 0;
  try { fdur = (await probe(t, flac)).duration || 0; } catch { }
  let words = (res.words || []).slice(), segments = (res.segments || []).slice();
  const unclear = [];
  let retryLater = false;
  const mid = (w) => (Number(w.start) + Math.min(Number(w.end), Number(w.start) + 1)) / 2;
  for (const { a, b } of loops) {
    let fixed = null;
    for (const pad of [1.5, 4]) {
      // відрізок майже на весь шматок - та сама відповідь, що й була: не витрачаємо запит
      if (fdur && b - a + 2 * pad >= 0.7 * fdur) continue;
      const from = Math.max(0, a - pad);
      const part = flac.replace(/\.flac$/, '.loop.flac');
      const r = run(t.ffmpeg, ['-y', '-v', 'error', '-ss', String(from), '-t', String(b - from + pad), '-i', flac, '-c:a', 'flac', part]);
      register && register(r.child);
      const x = await r.done;
      if (signal && signal.aborted) { fs.rmSync(part, { force: true }); throw new groq.GroqError(tr('Зупинено'), 'abort'); }
      if (x.code) { fs.rmSync(part, { force: true }); break; }
      let r2;
      try { r2 = await groq.transcribe(fetcher, key, part, { ...opts, language }); }
      catch (e) {
        if (['abort', 'auth', 'quota'].includes(e.kind)) throw e;   // ці однаково зупинять і решту
        retryLater = true; break;                                    // мережа, Groq зайнятий - спробуємо наступного разу
      }
      finally { fs.rmSync(part, { force: true }); }
      const w2 = (r2.words || []).map((w) => ({ ...w, start: Number(w.start) + from, end: Number(w.end) + from }));
      if (findLoops(w2).length) continue;
      const inside = w2.filter((w) => mid(w) >= a && mid(w) <= b);
      // порожня чи майже порожня відповідь - не «виправлення»: лишаємо як було
      if (inside.length < Math.max(2, (b - a) * 0.5)) continue;
      // слова поруч із застряганням, яких у первісному тексті не було взагалі (позначки часу застрягання бувають закороткими)
      const outside = words.filter((w) => !(mid(w) >= a - 0.01 && mid(w) <= b + 0.01));
      const extra = w2.filter((w) => (mid(w) < a || mid(w) > b) && !outside.some((o) => Number(o.end) > w.start - 0.1 && Number(o.start) < w.end + 0.1));
      fixed = {
        words: inside.concat(extra),
        segments: (r2.segments || []).map((sg) => ({ ...sg, start: Math.max(a, Number(sg.start) + from), end: Math.min(b, Number(sg.end) + from) })).filter((sg) => sg.end > sg.start),
      };
      break;
    }
    if (!fixed) { unclear.push([a, b]); continue; }
    words = words.filter((w) => !(mid(w) >= a - 0.01 && mid(w) <= b + 0.01)).concat(fixed.words).sort((p, q) => p.start - q.start);
    // старі відрізки обрізаємо до того, що поза застряганням (за ними відсіюються галюцинації)
    const trimmed = [];
    for (const sg of segments) {
      const s0 = Number(sg.start), e0 = Number(sg.end);
      if (e0 <= a || s0 >= b) { trimmed.push(sg); continue; }
      if (s0 < a) trimmed.push({ ...sg, start: s0, end: a });
      if (e0 > b) trimmed.push({ ...sg, start: b, end: e0 });
    }
    segments = trimmed.concat(fixed.segments).sort((p, q) => p.start - q.start);
  }
  // збій зв'язку посередині - не позначаємо як перевірене, щоб наступного разу спробувати ще
  return { ...res, words, segments, loopsChecked: !retryLater, loopsFixed: loops.length - unclear.length, unclear };
}

// Whisper «соромиться» лайки: часом пише «капець» замість «пиздець» чи не пише нічого. Коли мова відома,
// даємо підказку з матами: тоді він частіше пише їх як є. У підказці й «пристойні» замінники -
// Whisper бачить обидві форми й не перетворює «блин» на «блядь»
const MAT_PROMPT = {
  // «блядь» між словами Whisper викидає як «е-е» чи «ну». Тому в підказці воно стоїть саме так, як вставне слово
  ru: 'Ну, блядь, короче. Блин, капец, писец. Да ну нахуй, бля, это пиздец. Сука, блять, заебал уже, блядская хуйня какая-то, блядь.',
  uk: 'Ну, блядь, коротше. Блін, капець, трясця. Та ну нахуй, бля, це піздєц. Сука, блять, заїбав уже, блядська хуйня якась, блядь.',
};
const matPrompt = (lang) => MAT_PROMPT[lang] || '';
// На тиші чи музиці Whisper часом «повторює» підказку. Таке не глушимо: прибираємо 6+ слів поспіль, що йдуть
// у підказці теж поспіль
const promptKey = (x) => String(x || '').toLowerCase().replace(/[^\p{L}]+/gu, '');
const PROMPT_WORDS = Object.values(MAT_PROMPT).map((p) => p.split(/\s+/).map(promptKey).filter(Boolean));
function dropPromptEcho(words) {
  const ws = words.map((x) => promptKey(x.word));
  const drop = new Set();
  for (let i = 0; i < ws.length; i++) {
    let best = 0;
    for (const pw of PROMPT_WORDS) {
      for (let j = 0; j < pw.length; j++) {
        let m = 0;
        while (i + m < ws.length && j + m < pw.length && ws[i + m] && ws[i + m] === pw[j + m]) m++;
        if (m > best) best = m;
      }
    }
    if (best >= 6) for (let k = i; k < i + best; k++) drop.add(k);
  }
  return drop.size ? words.filter((_, k) => !drop.has(k)) : words;
}
const realWords = (r) => dropPromptEcho(L.dropHallucinations(r.words, r.segments));

const PRE = 1;   // кожен шматок починається на 1 с раніше: слово на межі є в обох сусідніх шматках
async function analyze({ t, fetcher, key, settings, file, workDir, signal, onProgress, onWait, register }) {
  if (!key || (typeof key === 'object' && !key.key)) throw new Error(tr('Додайте ключ розпізнавання мовлення в налаштуваннях.'));
  fs.mkdirSync(workDir, { recursive: true });
  const info = await probe(t, file);
  if (!info.hasAudio) throw new Error(tr('У файлі немає звукової доріжки.'));
  if (!info.duration) info.duration = await measureDuration(t, file, register);
  if (!info.duration) throw new Error(tr('Не вдалося визначити тривалість звуку у файлі.'));
  // шматки рахуємо за довжиною звукової доріжки: якщо звук коротший за відео, шматки після його кінця були б
  // порожніми, і Groq міг би відмовити - а через один такий шматок зупинився б весь розбір
  const ap = run(t.ffprobe, ['-v', 'error', '-select_streams', 'a:0', '-show_entries', 'stream=duration', '-of', 'csv=p=0', file]);
  register && register(ap.child);
  const aDur = Number(((await ap.done).lines || [])[0]);
  const audioDur = isFinite(aDur) && aDur > 0 ? Math.min(info.duration, aDur) : info.duration;
  const n = Math.max(1, Math.ceil(audioDur / CHUNK));   // останній шматок однаково йде до самого кінця файлу
  const model = settings.model || 'whisper-large-v3-turbo';
  const lang = settings.language || 'auto';
  const st = fs.statSync(file);
  const src = `${st.size}:${Math.round(st.mtimeMs)}`;
  let done = 0;
  onProgress && onProgress(0, n);

  // своя «стоп-кнопка»: помилка в одному потоці зупиняє й інший, щоб не палити ліміт Groq
  const local = new AbortController();
  const sig = signal ? AbortSignal.any([signal, local.signal]) : local.signal;

  // force - мова, визначена для всього відео (повторне розпізнавання шматка, де Whisper помилився з мовою)
  const doChunk = async (k, force) => {
    const cache = path.join(workDir, force ? `asr_${k}.${force}.json` : `asr_${k}.json`);
    const from = Math.max(0, k * CHUNK - PRE);
    const meta = { model, lang: force || lang, prompt: settings.prompt || '', chunk: CHUNK, from, src, tl: 2 };
    let prior = null;
    if (fs.existsSync(cache)) {
      try {
        const c = JSON.parse(fs.readFileSync(cache, 'utf8'));
        // кеш до 0.4.1 (без tl) теж годиться: його час переведемо в шкалу плеєра нижче
        if (['model', 'lang', 'prompt', 'chunk', 'from', 'src'].every((x) => c[x] === meta[x])) {
          // розпізнано до 0.7.3: якщо Groq там «застряг» - перепитуємо лише той відрізок
          // (лише кеш у шкалі плеєра - tl 2; старіший перекладається нижче, різати по ньому звук не можна)
          if (c.loopsChecked || c.tl !== 2 || !findLoops(c.words || []).length) return c;
          prior = c;
        }
      } catch { }
    }
    if (sig.aborted) throw new groq.GroqError(tr('Зупинено'), 'abort');
    const flac = path.join(workDir, `chunk_${k}.flac`);
    const args = ['-y', '-v', 'error', '-ss', String(from)];
    if (k < n - 1) args.push('-t', String((k + 1) * CHUNK + OVERLAP - from));   // останній шматок - до самого кінця
    args.push('-i', file, '-map', '0:a:0', '-vn', '-af', ALIGN, '-ac', '1', '-ar', '16000', '-sample_fmt', 's16', '-c:a', 'flac', flac);
    const p = run(t.ffmpeg, args);
    register && register(p.child);
    const r = await p.done;
    if (sig.aborted) { fs.rmSync(flac, { force: true }); throw new groq.GroqError(tr('Зупинено'), 'abort'); }
    if (r.code) throw new Error(tr('ffmpeg не зміг витягти звук: {e}', { e: r.lines.slice(-2).join(' ') }));
    try {
      const opts = { model, language: force || lang, prompt: settings.prompt || matPrompt(force || lang), signal: sig, onWait };
      const res = prior ? await fixLoops({ t, fetcher, key, flac, res: prior, opts, register, signal: sig })
        : await transcribeFit({ t, fetcher, key, flac, register, signal: sig, opts });
      const out = { ...meta, ...res };
      fs.writeFileSync(cache, JSON.stringify(out));
      return out;
    } finally { fs.rmSync(flac, { force: true }); }
  };

  // 2 запити паралельно: швидше, але не впираємось у ліміт 20 запитів/хв
  const results = new Array(n);
  let next = 0, firstErr = null;
  const worker = async () => {
    while (next < n && !firstErr) {
      const k = next++;
      try { results[k] = await doChunk(k); }
      catch (e) { if (!firstErr) { firstErr = e; local.abort(); } return; }
      done++;
      onProgress && onProgress(done, n);
    }
  };
  await Promise.all([worker(), worker()]);
  if (firstErr) throw (signal && signal.aborted ? new groq.GroqError(tr('Зупинено'), 'abort') : firstErr);

  // «Авто»: одна мова на все відео. Шматки, де Whisper вирішив інакше (музика на початку тощо), - ще раз з нею.
  let detected = null;
  if (lang === 'auto') {
    detected = L.dominant(results);
    // шматки без слів (тиша, музика) не перероблюємо: платити Groq нема за що
    const redo = detected ? results.map((r, k) => (r.language && L.code(r.language) !== detected && L.dropHallucinations(r.words, r.segments).length ? k : -1)).filter((k) => k >= 0) : [];
    for (const k of redo) {
      if (sig.aborted) throw new groq.GroqError(tr('Зупинено'), 'abort');
      onProgress && onProgress(done, n + redo.length);
      results[k] = await doChunk(k, detected);
      done++;
    }
    if (redo.length) onProgress && onProgress(done, n + redo.length);
  }

  // старі шматки (до 0.4.1) розпізнавались у «склеєній» шкалі: переводимо в шкалу плеєра
  // пропуски рахуємо завжди: це й діагностика в журналі
  const tl = await audioGaps(t, file, register, sig);
  if (sig.aborted) throw new groq.GroqError(tr('Зупинено'), 'abort');
  const conv = (r, x) => (r.tl === 2 ? r.from + x : toPlayerTime(r.from + x, tl, originFor(r.from, tl), r.from));

  // кожне слово належить тому шматку, у чию «власну» частину потрапляє його середина
  const words = [];
  results.forEach((r, k) => {
    const lo = k * CHUNK, hi = k === n - 1 ? Infinity : (k + 1) * CHUNK;
    for (const wd of realWords(r)) {
      const s = conv(r, Number(wd.start)), e = conv(r, Number(wd.end));
      if (!isFinite(s) || !isFinite(e)) continue;
      const mid = (s + Math.max(e, s)) / 2;
      if (!(mid >= lo && mid < hi)) continue;
      words.push({ w: String(wd.word || '').trim(), s: round(s), e: round(Math.max(e, s + 0.05)) });
    }
  });
  words.sort((a, b) => a.s - b.s);
  const transcript = { duration: info.duration, model, lang, detected, words, tl: 2, audioStart: tl.start, gaps: tl.gaps.length, gapTotal: round(tl.gaps.reduce((x, g) => x + g[1], 0)) };
  fs.writeFileSync(path.join(workDir, 'transcript.json'), JSON.stringify(transcript));
  const hits = detect(words, settings);
  fs.writeFileSync(path.join(workDir, 'hits.json'), JSON.stringify(hits));
  return { transcript, hits, info };
}

// ---------------------------------------------------------------- пошук матів під час скачування
// Звук приходить поступово (audio.pcm росте). Шматки по CHUNK (27 с), тож перші таймкоди готові вже за кілька секунд.
// Якщо шматок задано довгим (CV_CHUNK у тестах): малі на початку - 20 с, 40 с, 2 хв, 4, 8, далі по CHUNK.
function liveBounds(i) {
  if (CHUNK <= 60) return [i * CHUNK, (i + 1) * CHUNK];   // короткі шматки однакові від початку
  const head = [0, 20, 60, 180, 420, 900];
  if (i + 1 < head.length) return [head[i], head[i + 1]];
  const k = i - (head.length - 1);
  return [900 + k * CHUNK, 900 + (k + 1) * CHUNK];
}

// isDone() - скачування завершилось; onUpdate({ words, hits, until, final })
// chunk - однакова довжина шматків (рестрім: перевірка не має відставати); без нього шматки ростуть (20 с, 40 с, 2 хв…)
// Для рестріму (chunk задано): startChunk/seedWords/lockedLang - продовжити після збою з того самого місця,
// не перебираючи вже перевірене (за кілька годин трансляції це хвилини тиші)
async function analyzeLive({ t, fetcher, key, settings, pcm, source, bps, workDir, isDone, signal, onUpdate, onWait, register, chunk, startChunk = 0, seedWords = [], lockedLang = null, isStale = null }) {
  // власна «стоп-кнопка»: зупиняє шматки, що ще чекали чи розпізнавались, коли аналіз уже закінчився
  const inner = new AbortController();
  signal = signal ? AbortSignal.any([signal, inner.signal]) : inner.signal;
  if (!key || (typeof key === 'object' && !key.key)) throw new Error(tr('Додайте ключ розпізнавання мовлення в налаштуваннях.'));
  fs.mkdirSync(workDir, { recursive: true });
  const model = settings.model || 'whisper-large-v3-turbo';
  const lang = settings.language || 'auto';
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  // звідки брати звук: файл, що росте (pcm), або джерело з пам'яті ({ size(), read(start, len) })
  const src = source || {
    size: () => { try { return fs.statSync(pcm).size; } catch { return 0; } },
    read: (start, len) => { const b = Buffer.alloc(len); const fd = fs.openSync(pcm, 'r'); try { fs.readSync(fd, b, 0, len, start); } finally { fs.closeSync(fd); } return b; },
  };
  const size = () => src.size();
  const aborted = () => signal && signal.aborted;
  const chunks = [];     // [{ lo, hi, from, last, res }]
  let locked = lockedLang;   // мова відео, щойно її видно по достатній кількості слів

  // розпізнати шматок i з уже наявного звуку (from..endByte)
  const transcribe = async (i, from, endByte, force) => {
    const language = force || lang;
    // трансляція: у назві й розмір шматка - після зміни затримки шматки інші, файли не перетинаються
    const tag = chunk ? `live${chunk}_${i}` : `live_${i}`;
    const cache = path.join(workDir, force ? `${tag}.${force}.json` : `${tag}.json`);
    const meta = { model, lang: language, prompt: settings.prompt || '', from, to: endByte / bps, tl: 2 };
    try {
      const c = JSON.parse(fs.readFileSync(cache, 'utf8'));
      if (['model', 'lang', 'prompt', 'from', 'tl'].every((x) => c[x] === meta[x]) && c.to >= meta.to) return c;
    } catch { }
    const start0 = Math.floor(from * bps / 2) * 2;
    const raw = path.join(workDir, `${tag}.raw`), flac = path.join(workDir, `${tag}.flac`);
    const buf = src.read(start0, Math.max(0, Math.floor((endByte - start0) / 2) * 2));
    fs.writeFileSync(raw, buf);
    const p = run(t.ffmpeg, ['-y', '-v', 'error', '-f', 's16le', '-ar', '16000', '-ac', '1', '-i', raw, '-c:a', 'flac', flac]);
    register && register(p.child);
    const r = await p.done;
    fs.rmSync(raw, { force: true });
    if (aborted()) { fs.rmSync(flac, { force: true }); throw new groq.GroqError(tr('Зупинено'), 'abort'); }
    if (r.code) throw new Error(tr('ffmpeg не зміг підготувати звук: {e}', { e: r.lines.slice(-2).join(' ') }));
    try {
      const res = { ...meta, ...(await transcribeFit({ t, fetcher, key, flac, register, signal, noLoopFix: !!chunk, opts: { model, language, prompt: settings.prompt || matPrompt(language), signal, onWait, maxWait: chunk ? 10 : 60 } })) };
      fs.writeFileSync(cache, JSON.stringify(res));
      return res;
    } finally { fs.rmSync(flac, { force: true }); }
  };
  // слова шматка запам'ятовуємо: інакше за години трансляції кожне оновлення перебирало б усе спочатку
  const own = (c) => {
    if (c.words && c.wordsOf === c.res) return c.words;
    const ownHi = c.last ? Infinity : c.hi, out = [];
    for (const wd of realWords(c.res)) {
      const s = c.from + Number(wd.start), e = c.from + Number(wd.end);
      if (!isFinite(s) || !isFinite(e)) continue;
      const mid = (s + Math.max(e, s)) / 2;
      if (!(mid >= c.lo && mid < ownHi)) continue;
      out.push({ w: String(wd.word || '').trim(), s: round(s), e: round(Math.max(e, s + 0.05)) });
    }
    c.words = out; c.wordsOf = c.res;
    return out;
  };
  const collect = () => {
    const words = seedWords.slice();
    for (const c of chunks) for (const w of own(c)) words.push(w);
    return words.sort((x, y) => x.s - y.s);
  };
  // межа перевіреного після шматка c: слово, що почалося до hi, а серединою вже в наступному шматку,
  // належить наступному - тож перевіреним вважаємо лише те, що до його початку
  const edgeOf = (c) => {
    let edge = c.hi;
    for (const wd of (c.res.words || [])) {
      const s = c.from + Number(wd.start), e = c.from + Number(wd.end);
      if (isFinite(s) && isFinite(e) && s < edge && (s + Math.max(e, s)) / 2 >= c.hi) edge = s;
    }
    return Math.max(c.lo, edge);
  };
  const publish = (final, until, dur) => {
    const words = collect();
    const hits = detect(words, settings);
    if (!chunk || final) fs.writeFileSync(path.join(workDir, 'transcript.json'), JSON.stringify({ duration: dur, model, lang, detected: locked, words, partial: !final, tl: 2 }));
    fs.writeFileSync(path.join(workDir, 'hits.json'), JSON.stringify(hits));
    onUpdate && onUpdate({ words, hits, until, final, lang: locked });
    return { words, hits };
  };

  // Шматок i: чекаємо звук, розпізнаємо. Два шматки можуть розпізнаватись одночасно: якщо Groq відповідає
  // довше, ніж триває шматок, перевірка однаково не відстає. Результати обробляємо строго по черзі.
  const fetchChunk = async (i) => {
    const [lo, hi] = chunk ? [i * chunk, (i + 1) * chunk] : liveBounds(i);
    const from = Math.max(0, lo - PRE), to = hi + OVERLAP;
    // чекаємо, доки звуку вистачить на шматок (або скачування закінчиться)
    while (size() < to * bps && !isDone()) {
      if (aborted()) throw new groq.GroqError(tr('Зупинено'), 'abort');
      await sleep(chunk ? 250 : 700);
    }
    const have = size();
    const last = isDone() && have < to * bps;
    if (have <= lo * bps + bps / 2) return null;   // звук закінчився
    const end = Math.min(have, to * bps);
    return { i, lo, hi, from, last, end, res: await transcribe(i, from, end, locked) };
  };
  const pending = new Map();
  let launched = startChunk;
  const launch = () => { const i = launched++; const p = fetchChunk(i); p.catch(() => {}); pending.set(i, p); };
  try {
    for (let i = startChunk; ; i++) {
      while (launched <= i + 1) launch();
      const c = await pending.get(i);
      pending.delete(i);
      if (!c) break;
      // розпізнано до того, як мову зафіксували, а мова інша - ще раз уже з нею
      if (locked && L.code(c.res.language) && L.code(c.res.language) !== locked) c.res = await transcribe(i, c.from, c.end, locked);
      chunks.push(c);
      // «Авто»: щойно мову видно по ~40 словах - фіксуємо її; попередні шматки іншою мовою - ще раз
      if (lang === 'auto' && !locked) {
        const total = chunks.reduce((a, x) => a + (x.res.words || []).length, 0);
        const d = L.dominant(chunks.map((x) => x.res));
        if (d && (total >= 40 || c.last)) {   // коротке відео: вирішуємо в кінці з тим, що є
          locked = d;
          for (const cj of chunks) {
            // трансляція: те, що вже пішло в плеєр, перевіряти пізно (і того звуку може вже не бути в пам'яті)
            if (isStale && isStale(cj.end / bps)) continue;
            if (L.code(cj.res.language) && L.code(cj.res.language) !== locked) cj.res = await transcribe(cj.i, cj.from, cj.end, locked);
          }
        }
      }
      publish(c.last, c.last ? Infinity : edgeOf(c), c.last ? c.end / bps : null);
      if (c.last) break;
    }
  } finally {
    // шматки, які вже не потрібні (кінець або помилка), не мають висіти
    for (const p of pending.values()) p.catch(() => {});
    inner.abort();
  }
  const dur = size() / bps;
  const { words, hits } = publish(true, Infinity, dur);
  return { words, hits, duration: dur };
}

// Перевірка готового файлу тими самими шматками, що й під час скачування: уже перевірені шматки беруться з кешу.
async function analyzeFileLive({ t, fetcher, key, settings, file, workDir, signal, register, onUpdate, onWait }) {
  fs.mkdirSync(workDir, { recursive: true });
  const pcm = path.join(workDir, 'audio.pcm');
  const p = run(t.ffmpeg, ['-y', '-v', 'error', '-i', file, '-map', '0:a:0', '-vn', '-af', ALIGN, '-ac', '1', '-ar', '16000', '-c:a', 'pcm_s16le', '-f', 's16le', pcm]);
  register && register(p.child);
  const r = await p.done;
  try {
    if (signal && signal.aborted) throw new groq.GroqError(tr('Зупинено'), 'abort');
    if (r.code) throw new Error(tr('ffmpeg не зміг витягти звук: {e}', { e: r.lines.slice(-2).join(' ') }));
    let size = 0; try { size = fs.statSync(pcm).size; } catch { }
    if (size < 32000 * 0.5) throw new Error(tr('У файлі немає звукової доріжки.'));
    // звук прочитано не весь (пошкоджений файл): не можна вважати решту перевіреною
    // тривалість саме звукової доріжки (відео може бути довшим за звук)
    const ap = run(t.ffprobe, ['-v', 'error', '-select_streams', 'a:0', '-show_entries', 'stream=duration', '-of', 'csv=p=0', file]);
    const aDur = Number((await ap.done).lines[0]);
    const info = isFinite(aDur) && aDur > 0 ? { duration: aDur } : null;
    if (info && size / 32000 < info.duration - 5) throw new Error(tr('ffmpeg не зміг витягти звук: {e}', { e: `${Math.round(size / 32000)} / ${Math.round(info.duration)} s` }));
    return await analyzeLive({ t, fetcher, key, settings, pcm, bps: 32000, workDir, isDone: () => true, signal, onUpdate, onWait, register });
  } finally { fs.rmSync(pcm, { force: true }); }
}

const round = (x) => Math.round(x * 1000) / 1000;

function detect(words, settings) {
  const opts = { mild: !!settings.mild, customWords: parseCustom(settings.customWords) };
  const hits = [];
  words.forEach((wd, i) => {
    const kind = classify(wd.w, opts);
    if (kind) hits.push({ i, w: wd.w, s: wd.s, e: wd.e, kind, on: true });
  });
  // «еб твою мать»: «твою» і «мать» - разом з «еб»
  const have = new Set(hits.map((h) => h.i));
  for (const i of phraseHits(words)) {
    if (have.has(i)) continue;
    const wd = words[i];
    hits.push({ i, w: wd.w, s: wd.s, e: wd.e, kind: 'strong', on: true });
    have.add(i);
  }
  return hits.sort((a, b) => a.s - b.s);
}

// Очищення заново: фрази й слова, які людина додала сама, переносимо в новий список (номери слів могли змінитись - шукаємо за часом)
function keepOwn(old, words, hits) {
  const own = (old || []).filter((h) => h && h.on && (h.kind === 'phrase' || h.kind === 'manual'));
  if (!own.length || !words.length) return hits;
  const near = (t) => { let lo = 0, hi = words.length - 1; while (lo < hi) { const m = (lo + hi) >> 1; if (words[m].e < t) lo = m + 1; else hi = m; } return lo; };
  const have = new Set(hits.map((h) => h.i)), out = hits.slice();
  for (const h of own) {
    const i = near(h.s + 0.05), j = h.kind === 'phrase' ? Math.max(i, near(h.e - 0.05)) : i;
    if (h.kind === 'manual') { if (have.has(i)) continue; have.add(i); }
    out.push({ ...h, i, ...(h.kind === 'phrase' ? { n: j - i + 1 } : {}) });
  }
  return out.sort((a, b) => a.s - b.s);
}

// ---------------------------------------------------------------- інтервали
function intervals(hits, settings) {
  const pre = (Number(settings.padBefore) || 0) / 1000;
  const post = (Number(settings.padAfter) || 0) / 1000;
  const iv = hits.filter((h) => h.on).map((h) => {
    // Whisper іноді тягне кінець слова в паузу; фразу глушимо цілою - її межі вибрала людина
    const e = h.kind === 'phrase' ? h.e : Math.min(h.e, h.s + 1.5);
    return [Math.max(0, h.s - pre), e + post];
  }).sort((a, b) => a[0] - b[0]);
  const out = [];
  for (const x of iv) {
    const last = out[out.length - 1];
    if (last && x[0] - last[1] < 0.12) last[1] = Math.max(last[1], x[1]);
    else out.push(x.slice());
  }
  return out;
}

// ---------------------------------------------------------------- рендер
function outPath(file, info, settings) {
  const ext = info.hasVideo ? (settings.cleanFormat === 'mkv' ? '.mkv' : '.mp4') : '.m4a';
  return cleanTarget(file, ext);
}

const sleepMs = (ms) => new Promise((r) => setTimeout(r, ms));
// Windows не дає перейменувати файл, поки його тримає плеєр: кілька спроб, потім зрозуміла помилка
async function renameRetry(from, to) {
  for (let i = 0; ; i++) {
    try { fs.renameSync(from, to); return; }
    catch (e) {
      if (i >= 8 || !['EBUSY', 'EPERM', 'EACCES'].includes(e.code)) {
        try { fs.rmSync(from, { force: true }); } catch { }
        throw new Error(e.code === 'EBUSY' || e.code === 'EPERM' || e.code === 'EACCES'
          ? tr('Попередня очищена версія відкрита в іншій програмі (плеєрі). Закрийте її і збережіть ще раз.') : tr('Не вдалося зберегти файл: {e}', { e: e.message }));
      }
      await sleepMs(500 * (i + 1));
    }
  }
}

async function render({ t, settings, file, hits, signal, onProgress, register }) {
  const aborted = () => signal && signal.aborted;
  const info = await probe(t, file);
  if (aborted()) throw new Error(tr('Зупинено'));
  if (!info.duration) info.duration = await measureDuration(t, file, register);
  if (aborted()) throw new Error(tr('Зупинено'));
  const iv = intervals(hits, settings);
  const out = outPath(file, info, settings);
  const tmp = out.replace(/(\.\w+)$/, '.part$1');
  const beep = settings.replaceWith === 'beep';

  const dec = run(t.ffmpeg, ['-v', 'error', '-i', file, '-map', '0:a:0', '-af', ALIGN, '-f', 'f32le', '-ac', '2', '-ar', String(SR), 'pipe:1'], { rawStdout: true });
  const vArgs = [];
  if (info.hasVideo) {
    vArgs.push('-map', '0:v:0');
    if (settings.phoneCompat && !(info.vcodec === 'h264' && (info.height || 0) <= 1080)) {
      vArgs.push('-c:v', 'libx264', '-preset', 'veryfast', '-crf', '21', '-pix_fmt', 'yuv420p', '-vf', "scale=-2:'min(1080,ih)'");
    } else vArgs.push('-c:v', 'copy');
  }
  const encArgs = ['-y', '-v', 'error', '-i', file, '-f', 'f32le', '-ar', String(SR), '-ac', '2', '-i', 'pipe:0',
    ...vArgs, '-map', '1:a:0', '-c:a', 'aac', '-b:a', '192k'];
  if (path.extname(out) !== '.mkv') encArgs.push('-movflags', '+faststart');
  encArgs.push(tmp);
  const enc = run(t.ffmpeg, encArgs);
  register && register(dec.child); register && register(enc.child);

  let pos = 0;           // кадрів (семплів на канал) вже оброблено
  let rest = null;
  let ivIdx = 0;
  const total = Math.max(1, info.duration * SR);
  let lastP = 0;
  const apply = (buf) => {
    if (rest) { buf = Buffer.concat([rest, buf]); rest = null; }
    const usable = buf.length - (buf.length % 8);
    if (usable < buf.length) rest = Buffer.from(buf.subarray(usable));
    if (!usable) return null;
    const ab = new ArrayBuffer(usable);
    const f = new Float32Array(ab);
    new Uint8Array(ab).set(buf.subarray(0, usable));
    const frames = usable / 8;
    const t0 = pos / SR, t1 = (pos + frames) / SR;
    while (ivIdx < iv.length && iv[ivIdx][1] + RAMP < t0) ivIdx++;
    for (let j = ivIdx; j < iv.length && iv[j][0] - RAMP <= t1; j++) {
      const [a, b] = iv[j];
      const from = Math.max(0, Math.floor((a - RAMP) * SR) - pos);
      const to = Math.min(frames, Math.ceil((b + RAMP) * SR) - pos);
      for (let k = from; k < to; k++) {
        const tt = (pos + k) / SR;
        let g;
        if (tt < a) g = 0.5 * (1 + Math.cos(Math.PI * (tt - (a - RAMP)) / RAMP));
        else if (tt > b) g = 0.5 * (1 - Math.cos(Math.PI * (tt - b) / RAMP));
        else g = 0;
        const bp = beep ? 0.18 * Math.sin(2 * Math.PI * 1000 * tt) * (1 - g) : 0;
        f[2 * k] = f[2 * k] * g + bp;
        f[2 * k + 1] = f[2 * k + 1] * g + bp;
      }
    }
    pos += frames;
    const p = pos / total;
    if (onProgress && p - lastP > 0.005) { lastP = p; onProgress(Math.min(0.999, p)); }
    return Buffer.from(ab);
  };

  await new Promise((resolve, reject) => {
    let failed = false;
    const fail = (e) => { if (!failed) { failed = true; reject(e); } };
    // якщо кодувальник впав, декодер інакше назавжди лишиться на паузі й триматиме файл відкритим
    let encGone = false;
    enc.child.on('exit', () => {
      encGone = true;
      if (dec.child.exitCode === null) killTree(dec.child);
      dec.child.stdout.resume();   // інакше потік на паузі не закриється і очікування зависне
    });
    dec.child.stdout.on('data', (d) => {
      if (encGone) return;
      const outBuf = apply(d);
      if (outBuf && !enc.child.stdin.write(outBuf)) {
        dec.child.stdout.pause();
        enc.child.stdin.once('drain', () => dec.child.stdout.resume());
      }
    });
    dec.child.stdout.on('end', () => enc.child.stdin.end());
    enc.child.stdin.on('error', () => killTree(dec.child));   // причину покаже код виходу й журнал кодувальника
    Promise.all([dec.done, enc.done]).then(([d, e]) => {
      if (signal && signal.aborted) return fail(new Error(tr('Зупинено')));
      if (e.code) return fail(new Error(tr('Не вдалося зібрати файл: {e}', { e: e.lines.slice(-2).join(' ') || tr('код {c}', { c: e.code }) })));
      if (d.code) return fail(new Error(tr('Не вдалося прочитати звук: {e}', { e: d.lines.slice(-2).join(' ') || tr('код {c}', { c: d.code }) })));
      resolve();
    });
  }).catch((e) => { killTree(dec.child); killTree(enc.child); try { fs.rmSync(tmp, { force: true }); } catch { } throw e; });

  await renameRetry(tmp, out);
  onProgress && onProgress(1);
  return { out, intervals: iv };
}

module.exports = { keepOwn, findLoops, matPrompt, dropPromptEcho, ALIGN, audioGaps, toPlayerTime, migrateTimeline, analyze, analyzeFileLive, analyzeLive, liveBounds, render, detect, intervals, probe, killTree };
