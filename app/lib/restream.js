'use strict';
// Жива трансляція із затримкою, де мати вже вирізано: програма показує її у своєму вікні.
//
//   yt-dlp (трансляція, MPEG-TS) ─► ffmpeg «запис»
//        ├─ відео без змін, шматки HLS по ~2 с                  (v_NNNNNN.ts)
//        ├─ (з того самого звуку в пам'яті: 16 кГц для пошуку матів, лише останні 10 хв → analyzeLive)
//        └─ звук 48 кГц f32 у програму (stdout)
//   програма тримає звук у пам'яті й випускає його на `lag` секунд пізніше, ніж він прийшов:
//   на матах і там, де перевірка ще не дійшла, гучність 0 (з плавними краями)
//        └─► ffmpeg «кодер»: AAC, шматки HLS по 2 с           (a_NNNNNN.ts)
//   Плеєр отримує головний плейлист з відео й окремою звуковою доріжкою. Відео віддаємо лише до
//   того місця, до якого вже є очищений звук, тож випереджати звук плеєр не може.
//
// Якщо Groq не встигає - звук того місця просто тихий: затримка не росте, а мат не проскакує.
//
// Звичайне відео («Дивитися одразу», vod): той самий конвеєр, але звук випускається не за годинником, а щойно
// Groq його перевірив (неперевіреного в плеєрі не буває: якщо Groq відстав, плеєр просто чекає). Відео качається
// трохи наперед (LOOKAHEAD), не все одразу - щоб не витрачати ліміт Groq на те, що, може, й не дивитимуться.
// Плейлист - EVENT від самого початку: можна перемотувати назад.
const fs = require('fs');
const path = require('path');
const { run, killTree } = require('./proc');
const clean = require('./clean');
const { t: tr } = require('../ui/i18n');

const SR = 48000;              // частота звуку, що йде в плеєр
const FRAME = 8;               // байтів на кадр: f32 × 2 канали
const PCM_BPS = 32000;         // звук для пошуку матів: 16 кГц × 16 біт × моно
const PCM_KEEP = 600;          // скільки секунд цього звуку тримати в пам'яті (трансляція може йти годинами)
const SEG = 2;                 // тривалість шматка HLS, с
const HOLD = 2 * SEG;          // на стільки плеєр стоїть позаду кінця плейлиста (плеєр бере це з HOLD-BACK у плейлисті)
const GUARD = 1.0;             // запас перед межею перевіреного (слово, що почалося до неї, належить наступному шматку)
const RAMP = 0.015;            // плавне вимикання/вмикання звуку, с
const WINDOW = 600;            // скільки секунд тримаємо в плейлисті (можна трохи перемотати назад)

// Затримка, яку бачить людина ≈ lag + HOLD. У lag мають вкластися: шматок перевірки, 2 с перекриття,
// запас GUARD, нерівномірність надходження (YouTube віддає трансляцію пачками по 2-5 с) і відповідь Groq.
// менше 25 с - для експерименту: частіше неперевірене (тиша або як є - налаштування), не мати і більше запитів до Groq; шматок не менший за 6 с,
// інакше безкоштовний Groq не витримає годинної трансляції (обмеження на кількість запитів)
const MIN_DELAY = 20, BURST = 5, GROQ = 3;
const VOD_CHUNK = 15;          // звичайне відео: шматок перевірки (довший - точніше, але довше чекати початку)
const VOD_AHEAD = 120;         // звичайне відео: на скільки секунд наперед від початку перегляду качаємо й перевіряємо
function plan(delay) {
  const d = Math.max(MIN_DELAY, Math.min(60, Number(delay) || 30));
  const lag = d - HOLD;
  const chunk = Math.max(6, Math.min(12, Math.floor(lag - 2 - GUARD - BURST - GROQ)));
  return { delay: d, lag, chunk };
}

function args(baseArgs, { height }) {
  return baseArgs.concat(['-f', 'bv*+ba/b', '-S', `res:${height || 720},vcodec:h264,acodec:m4a`, '--downloader', 'ffmpeg',
    '--downloader-args', 'ffmpeg_i:-reconnect 1 -reconnect_streamed 1 -reconnect_delay_max 10 -rw_timeout 20000000',
    '--downloader-args', 'ffmpeg_o:-f mpegts', '-o', '-']);
}

// розбір плейлиста, який пише ffmpeg: [{ name, dur, start }]
// плейлист ffmpeg тільки дописується: перечитуємо, лише коли змінився розмір
const listCache = new Map();
function readList(file) {
  let size = -1;
  try { size = fs.statSync(file).size; } catch { listCache.delete(file); return []; }
  const c = listCache.get(file);
  if (c && c.size === size) return c.list;
  const list = parseList(file);
  listCache.set(file, { size, list });
  return list;
}
function parseList(file) {
  let txt = '';
  try { txt = fs.readFileSync(file, 'utf8'); } catch { return []; }
  const out = []; let dur = null, start = 0;
  for (const line of txt.split(/\r?\n/)) {
    const m = /^#EXTINF:([\d.]+)/.exec(line);
    if (m) { dur = Number(m[1]); continue; }
    if (dur !== null && line && !line.startsWith('#')) { out.push({ name: path.basename(line.trim()), dur, start }); start += dur; dur = null; }
  }
  return out;
}

// 48 кГц стерео f32 → 16 кГц моно s16 для Groq: фільтр нижніх частот і кожен третій відлік.
// Відлік k відповідає вхідному 3k, тож час збігається з тим, що чує людина.
function makeDecimator() {
  const N = 47, M = (N - 1) / 2, fc = 7000 / SR, h = new Float64Array(N);
  let sum = 0;
  for (let i = 0; i < N; i++) {
    const x = i - M;
    h[i] = (x === 0 ? 2 * fc : Math.sin(2 * Math.PI * fc * x) / (Math.PI * x)) * (0.54 - 0.46 * Math.cos(2 * Math.PI * i / (N - 1)));
    sum += h[i];
  }
  for (let i = 0; i < N; i++) h[i] /= sum;
  let hist = new Float64Array(N - 1), g = 0;   // g - номер наступного вхідного відліку
  return (buf) => {
    const n = buf.length / FRAME, x = new Float64Array(N - 1 + n);
    x.set(hist);
    for (let i = 0; i < n; i++) x[N - 1 + i] = (buf.readFloatLE(i * FRAME) + buf.readFloatLE(i * FRAME + 4)) / 2;
    const out = [];
    for (let i = 0; i < n; i++, g++) {
      const c = g - M;
      if (c < 0 || c % 3) continue;
      let acc = 0;
      for (let k = 0; k < N; k++) acc += h[k] * x[N - 1 + i - k];
      out.push(Math.max(-32768, Math.min(32767, Math.round(acc * 32767))));
    }
    hist = x.slice(n);
    const b = Buffer.alloc(out.length * 2);
    for (let i = 0; i < out.length; i++) b.writeInt16LE(out[i], i * 2);
    return b;
  };
}
// звук для пошуку матів у пам'яті: читання за абсолютним зсувом, старе відкидається
function pcmRing(keepBytes) {
  const bufs = [];
  let base = 0, total = 0;
  return {
    size: () => total,
    base: () => base,               // звідки звук ще є в пам'яті (раніше - вже відкинуто)
    clear() { bufs.length = 0; base = total; },
    append(b) {
      if (!b.length) return;
      bufs.push(b); total += b.length;
      while (bufs.length > 1 && total - base - bufs[0].length >= keepBytes) base += bufs.shift().length;
    },
    read(start, len) {
      const out = Buffer.alloc(Math.max(0, len));   // відкинуте (раніше base) - тиша
      let off = base;
      for (const b of bufs) {
        const s0 = Math.max(start, off), e0 = Math.min(start + len, off + b.length);
        if (e0 > s0) b.copy(out, s0 - start, s0 - off, e0 - off);
        off += b.length;
        if (off >= start + len) break;
      }
      return out;
    },
  };
}

function start({ t, ytArgs, url, workDir, delay, settings, fetcher, key, signal, register, onState, onLine, vod = false, vodAhead = VOD_AHEAD }) {
  const dir = path.join(workDir, 'restream');
  fs.rmSync(dir, { recursive: true, force: true });
  fs.mkdirSync(dir, { recursive: true });
  const pcm = pcmRing(PCM_KEEP * PCM_BPS), decimate = makeDecimator();
  const P = vod ? { delay: 0, lag: 0, chunk: VOD_CHUNK } : plan(delay);
  const t0 = Date.now();
  const ALIGN = clean.ALIGN;
  const kids = [];
  const reg = (c) => { kids.push(c); register && register(c); };

  // ---------------- запис
  const rArgs = ['-y', '-v', 'error', '-nostats', '-fflags', '+genpts', '-i', 'pipe:0',
    '-map', '0:v:0', '-c:v', 'copy', '-f', 'hls', '-hls_time', String(SEG), '-hls_list_size', '0',
    '-hls_flags', 'independent_segments+temp_file', '-hls_segment_filename', path.join(dir, 'v_%06d.ts'), path.join(dir, 'v.m3u8'),
    '-map', '0:a:0', '-af', ALIGN, '-ac', '2', '-ar', String(SR), '-c:a', 'pcm_f32le', '-flush_packets', '1', '-f', 'f32le', 'pipe:1'];
  const yt = run(t.ytdlp, ytArgs.concat(['--', url]), { rawStdout: true, onLine });
  const rec = run(t.ffmpeg, rArgs, { rawStdout: true, onLine: (l) => onLine && onLine('ffmpeg rec: ' + l) });
  reg(yt.child); reg(rec.child);
  yt.child.stdout.pipe(rec.child.stdin);
  rec.child.stdin.on('error', () => killTree(yt.child));
  rec.child.on('exit', () => { if (yt.child.exitCode === null) killTree(yt.child); try { rec.child.stdout.resume(); } catch { } });

  // ---------------- кодер очищеного звуку (якщо впав посеред трансляції - зупиняємо все й кажемо чому)
  const enc = run(t.ffmpeg, ['-y', '-v', 'error', '-f', 'f32le', '-ar', String(SR), '-ac', '2', '-i', 'pipe:0',
    '-c:a', 'aac', '-b:a', '128k', '-f', 'hls', '-hls_time', String(SEG), '-hls_list_size', '0',
    '-hls_flags', 'independent_segments+temp_file', '-hls_segment_filename', path.join(dir, 'a_%06d.ts'), path.join(dir, 'a.m3u8')],
  { onLine: (l) => onLine && onLine('ffmpeg enc: ' + l) });
  reg(enc.child);
  enc.child.stdin.on('error', () => {});
  let encFailed = null;
  enc.done.then((e) => {
    if (encEnded || (signal && signal.aborted)) return;
    encFailed = new Error(tr('Кодер звуку зупинився: {e}', { e: e.lines.slice(-2).join(' ') || tr('код {c}', { c: e.code }) }));
    onLine && onLine('restream encoder died: ' + encFailed.message);
    killTree(yt.child); killTree(rec.child);
  });

  // ---------------- звук у пам'яті
  const chunks = [];            // Buffer-и з кадрами [outFrames, inFrames)
  let inFrames = 0, outFrames = 0, carry = Buffer.alloc(0);
  rec.child.stdout.on('data', (b) => {
    if (carry.length) { b = Buffer.concat([carry, b]); carry = Buffer.alloc(0); }
    const whole = b.length - (b.length % FRAME);
    if (whole < b.length) carry = Buffer.from(b.subarray(whole));
    if (whole) {
      const frames = Buffer.from(b.subarray(0, whole));
      chunks.push(frames); inFrames += whole / FRAME;
      pcm.append(decimate(frames));
    }
    pace();   // звичайне відео приходить у рази швидше за реальний час - пригальмовуємо одразу, а не за таймером
  });
  let recEnded = false;
  const recDone = Promise.all([yt.done, rec.done]).then(([a, b]) => { recEnded = true; return { a, b }; });

  // ---------------- пошук матів (шматки однакової довжини, щоб перевірка не відставала)
  let until = 0, iv = [], hits = [], anErr = null, anDone = false, waiting = null, fatal = null;
  let words = [], lockedLang = null;   // що вже перевірено: після збою продовжуємо звідси
  // знайдене попередніми запусками перевірки глушимо й далі: новий запуск (інша межа шматка) може слово пропустити
  let keep = [];
  const setHits = (h) => { hits = h; iv = clean.intervals(keep.length ? h.concat(keep) : h, settings); };
  // Якщо Groq збоїть (ліміт, мережа, ключ) - звук неперевіреного тихий, а перевірка перезапускається:
  // уже розпізнані шматки беруться з кешу, тож вона швидко наздоганяє
  const aborted = () => signal && signal.aborted;
  // затримку можна міняти під час перегляду: інший розмір шматка - перевірка перезапускається з того самого місця
  let runAbort = null, failAt = -1, fails = 0;
  const an = (async () => {
    for (;;) {
      const ac = runAbort = new AbortController();
      // продовжуємо з шматка, де зупинились; слова до нього - як були
      // звук, який уже пішов у плеєр (неперевірене - тихим), перевіряти пізно: починаємо не раніше нього
      // (із запасом 3 с: слово, що почалося перед уже відданим місцем, має потрапити в перевірку цілим)
      const startChunk = until === Infinity ? 0 : Math.floor(Math.max(until, outFrames / SR - 3) / P.chunk);
      const seedWords = words.filter((w) => (w.s + w.e) / 2 < startChunk * P.chunk);
      keep = keep.concat(hits.filter((h) => h.e > startChunk * P.chunk - 1)).filter((h) => h.e > outFrames / SR - 5);
      try {
        const r = await clean.analyzeLive({ t, fetcher, key, settings, source: pcm, bps: PCM_BPS, workDir: dir, chunk: P.chunk,
          startChunk, seedWords, lockedLang, isStale: (sec) => sec < outFrames / SR,
          isDone: () => recEnded, signal: signal ? AbortSignal.any([signal, ac.signal]) : ac.signal, register: reg,
          onUpdate: ({ hits: h, until: u, words: w, lang }) => { setHits(h); words = w; lockedLang = lang || lockedLang; until = u === Infinity ? Infinity : Math.max(until, u); waiting = null; },
          onWait: (s, code) => { waiting = { s, code, at: Date.now() }; onState && onState({ wait: waiting }); } });
        setHits(r.hits); until = Infinity; anErr = null;
        return;
      } catch (e) {
        if (aborted()) return;
        if (ac.signal.aborted) continue;   // перезапуск через нову затримку
        anErr = e;
        onLine && onLine('restream analysis: ' + e.message);
        // ключ не приймають чи денний ліміт вичерпано - чекати марно: зупиняємо трансляцію з поясненням
        if (['auth', 'quota', 'size'].includes(e.kind)) { fatal = e; killTree(yt.child); killTree(rec.child); return; }
        // звичайне відео: плеєр чекає на перевірене - пробуємо далі, але якщо те саме місце не виходить ~хвилину, кажемо чому
        if (vod) {
          fails = failAt === startChunk ? fails + 1 : 1; failAt = startChunk;
          if (fails >= 12) { fatal = e; killTree(yt.child); killTree(rec.child); return; }
        } else if (recEnded) return;   // трансляція скінчилась - неперевірений хвіст лишиться тихим
        await new Promise((r) => setTimeout(r, 5000));
      }
    }
  })().finally(() => { anDone = true; });

  // гучність у момент x (с): 0 на матах і за межею перевіреного, плавні краї
  let ivIdx = 0;
  function gainAt(x) {
    // неперевірене (Groq не встиг): за замовчуванням тиша; можна пропускати як є (налаштування «Неперевірене»)
    const edge = until === Infinity || (!vod && settings.uncheckedAudio === 'play') ? Infinity : until - GUARD;   // звичайне відео - лише перевірене
    let g = x >= edge ? 0 : x >= edge - RAMP ? 0.5 * (1 + Math.cos(Math.PI * (x - (edge - RAMP)) / RAMP)) : 1;
    while (ivIdx < iv.length && iv[ivIdx][1] + RAMP < x) ivIdx++;
    for (let j = ivIdx; j < iv.length && iv[j][0] - RAMP <= x; j++) {
      const [a, b] = iv[j];
      let gi;
      if (x >= a && x <= b) gi = 0;
      else if (x < a) gi = 0.5 * (1 + Math.cos(Math.PI * (a - x) / RAMP + Math.PI));   // a-RAMP..a: 1 → 0
      else gi = 0.5 * (1 - Math.cos(Math.PI * (x - b) / RAMP));                          // b..b+RAMP: 0 → 1
      g = Math.min(g, gi);
    }
    return g;
  }

  // випускаємо звук у кодер: на lag секунд позаду того, що надійшло (звичайне відео - лише перевірене); наприкінці - усе
  let finishing = false, encEnded = false, encClosed = false, mutedFrames = 0;
  function release(all) {
    const target = all ? inFrames
      : vod ? (until === Infinity ? inFrames : Math.min(inFrames, Math.floor(Math.max(0, until - GUARD) * SR)))
        : Math.floor(inFrames - P.lag * SR);
    let n = target - outFrames;
    if (n <= 0) return;
    const parts = [];
    while (n > 0 && chunks.length) {
      const c = chunks[0];
      const take = Math.min(n, c.length / FRAME);
      const piece = Buffer.from(c.subarray(0, take * FRAME));   // копія: змінюємо гучність на місці
      if (take * FRAME === c.length) chunks.shift(); else chunks[0] = c.subarray(take * FRAME);
      const f = new Float32Array(piece.buffer, piece.byteOffset, take * 2);
      ivIdx = 0;
      for (let i = 0; i < take; i++) {
        const g = gainAt((outFrames + i) / SR);
        if (g < 1) { f[2 * i] *= g; f[2 * i + 1] *= g; if (g === 0) mutedFrames++; }
      }
      outFrames += take; n -= take;
      parts.push(piece);
    }
    if (parts.length && !encEnded) enc.child.stdin.write(Buffer.concat(parts));
  }
  // звичайне відео: не качаємо далі, ніж на VOD_AHEAD с від початку перегляду (yt-dlp і ffmpeg просто чекають)
  // і не далі ніж на 200 с від перевіреного: якщо Groq довго стоїть, неперевірений звук не випадає з пам'яті (її 10 хв)
  let recPaused = false;
  function pace() {
    if (!vod || recEnded || aborted() || rec.child.exitCode !== null) {
      if (recPaused) { recPaused = false; rec.child.stdout.resume(); }   // зупинили - даємо дочитати, інакше процес не закриється
      return;
    }
    const ing = inFrames / SR;
    const over = ing > (Date.now() - t0) / 1000 + vodAhead || (until !== Infinity && ing > Math.max(0, until) + 200);
    if (over && !recPaused) { rec.child.stdout.pause(); recPaused = true; }
    else if (!over && recPaused) { rec.child.stdout.resume(); recPaused = false; }
  }
  const timer = setInterval(() => {
    if (signal && signal.aborted) return;
    pace();
    release(false);
    onState && onState(state());
  }, 100);

  function state() {
    return { vod, ingest: inFrames / SR, released: outFrames / SR, until: until === Infinity ? -1 : until, recEnded, hits: hits.length,
      muted: hits.filter((h) => h.on).length, delay: P.delay, chunk: P.chunk, ended: encClosed, finishing, analysisError: anErr && anErr.message, waiting };
  }

  // ---------------- кінець: запис скінчився → дочекались перевірки (не довше lag) → випустили решту → кодер закрито
  const done = (async () => {
    const { a, b } = await recDone;
    const stopped = signal && signal.aborted;
    if (!stopped) {
      finishing = true;
      const tf = Date.now();
      // звичайне відео: чекаємо, поки Groq перевірить усе (неперевіреного в плеєрі не буває), трансляція - не довше lag
      const waitMax = vod ? 3600 : Math.max(P.lag, 10);
      while (!anDone && Date.now() - tf < waitMax * 1000 && !(signal && signal.aborted)) await new Promise((r) => setTimeout(r, 200));
      release(true);
    }
    clearInterval(timer);
    encEnded = true;
    try { enc.child.stdin.end(); } catch { }
    // кодер закриваємо м'яко, щоб дописав останній шматок; якщо завис - вбиваємо
    const hard = setTimeout(() => killTree(enc.child), 5000);
    const e = await enc.done;
    clearTimeout(hard);
    chunks.length = 0;   // звук для пошуку матів (до 10 хв) лишається до кінця перегляду - для діагностики
    encClosed = true;   // ENDLIST лише коли кодер дописав останній шматок
    const all = a.lines.concat(b.lines).join('\n');
    const failure = fatal || encFailed;
    return { ok: !stopped && !failure && a.code === 0 && b.code === 0, stopped, error: failure ? failure.message : null, ytLines: a.lines, ffLines: b.lines.concat(e.lines),
      truncated: /Stream ends prematurely|Error during demuxing/i.test(all), seconds: inFrames / SR, analysisError: anErr && anErr.message, state: state() };
  })();

  // ---------------- плейлисти для плеєра
  function playlist(name) {
    const v = readList(path.join(dir, 'v.m3u8')), au = readList(path.join(dir, 'a.m3u8'));
    const ended = encClosed;
    let longest = 0;
    for (const s of v) if (s.dur > longest) longest = s.dur;
    for (const s of au) if (s.dur > longest) longest = s.dur;
    const target = Math.max(SEG, Math.ceil(longest));
    if (name === 'master.m3u8') {
      return ['#EXTM3U', '#EXT-X-VERSION:6', '#EXT-X-INDEPENDENT-SEGMENTS',
        '#EXT-X-MEDIA:TYPE=AUDIO,GROUP-ID="aud",NAME="clean",DEFAULT=YES,AUTOSELECT=YES,URI="audio.m3u8"',
        '#EXT-X-STREAM-INF:BANDWIDTH=3500000,AUDIO="aud"', 'video.m3u8', ''].join('\n');
    }
    const aEnd = au.length ? au[au.length - 1].start + au[au.length - 1].dur : 0;
    // відео - лише туди, де вже є очищений звук
    let list = name === 'audio.m3u8' ? au : v.filter((s) => s.start + s.dur <= aEnd + 0.5 || ended);
    const lastEnd = list.length ? list[list.length - 1].start + list[list.length - 1].dur : 0;
    if (!vod) list = list.filter((s) => s.start + s.dur >= lastEnd - WINDOW);   // звичайне відео - від самого початку
    const seq = list.length ? Number(/(\d+)\.ts$/.exec(list[0].name)[1]) : 0;
    const lines = ['#EXTM3U', '#EXT-X-VERSION:6', `#EXT-X-TARGETDURATION:${target}`, `#EXT-X-MEDIA-SEQUENCE:${seq}`,
      '#EXT-X-INDEPENDENT-SEGMENTS'].concat(vod ? ['#EXT-X-PLAYLIST-TYPE:EVENT'] : [`#EXT-X-SERVER-CONTROL:HOLD-BACK=${(HOLD + 0.5).toFixed(1)}`]);
    for (const s of list) lines.push(`#EXTINF:${s.dur.toFixed(6)},`, s.name);
    if (ended) lines.push('#EXT-X-ENDLIST');
    return lines.join('\n') + '\n';
  }
  // старі шматки, що випали з плейлиста, прибираємо (за хвилину після того)
  const sweep = setInterval(() => {
    if (vod) return;   // звичайне відео тримаємо цілим: можна перемотати назад
    for (const kind of ['v', 'a']) {
      const list = readList(path.join(dir, kind + '.m3u8'));
      if (!list.length) continue;
      const lastEnd = list[list.length - 1].start + list[list.length - 1].dur;
      for (const s of list) if (s.start + s.dur < lastEnd - WINDOW - P.lag - 120) fs.rm(path.join(dir, s.name), { force: true }, () => {});
    }
  }, 30000);
  done.finally(() => clearInterval(sweep));

  // нова затримка діє одразу: більша - звук притримується довше (картинка на мить стане), менша - плеєр перескакує ближче до «наживо».
  // Неперевірене йде без звуку (або як є, якщо так вибрано в налаштуваннях) - менша затримка дає більше такого
  function setDelay(d) {
    if (vod) return { ...P };   // у звичайного відео затримки немає
    const np = plan(d);
    if (np.delay === P.delay) return { ...P };
    const chunkChanged = np.chunk !== P.chunk;
    Object.assign(P, np);
    onLine && onLine(`restream delay -> ${P.delay} s (lag ${P.lag}, chunk ${P.chunk})`);
    if (chunkChanged && !anDone && !recEnded && runAbort) runAbort.abort();
    return { ...P };
  }

  // ---------------- діагностика («Мат проскочив»): що було з цим місцем трансляції
  // стан щосекунди за останні 15 хв - видно, чи Groq відставав, коли це місце йшло в плеєр
  const timeline = [];
  const tlTimer = setInterval(() => {
    const s = state();
    timeline.push({ at: Date.now(), ingest: +s.ingest.toFixed(2), released: +s.released.toFixed(2), until: s.until === -1 ? -1 : +s.until.toFixed(2),
      delay: s.delay, chunk: s.chunk, unchecked: settings.uncheckedAudio || 'mute', waiting: s.waiting ? s.waiting.code : null, error: s.analysisError || null });
    if (timeline.length > 900) timeline.shift();
  }, 1000);
  done.finally(() => clearInterval(tlTimer));

  // місце в трансляції (с): { sn, off } - номер шматка відео й зсув у ньому (так його бачить плеєр), або просто секунди
  function streamSec(p) {
    if (typeof p === 'number') return p;
    if (!p || !Number.isInteger(p.sn)) return null;
    const s = readList(path.join(dir, 'v.m3u8')).find((x) => Number((/(\d+)\.ts$/.exec(x.name) || [])[1]) === p.sn);
    return s ? s.start + Math.max(0, Math.min(Number(p.off) || 0, s.dur + 1)) : null;
  }
  // from, to - див. streamSec; to може бути { sec } - тривалість від from. Повертає файли для архіву
  const DIAG_MAX = 200;
  function diag(fromP, toP) {
    let from = streamSec(fromP);
    if (from == null || !isFinite(from)) throw new Error(tr('Цього місця трансляції вже немає.'));
    from = Math.max(0, from);
    let to = toP && toP.sec != null ? from + Number(toP.sec) : streamSec(toP);
    if (to == null || !isFinite(to) || to <= from) to = from + 15;
    to = Math.min(to, from + DIAG_MAX);   // не більше ~3 хв
    const files = [];
    const near = (a, b) => b >= from - 5 && a <= to + 5;
    // 1) звук, який слухав Groq (оригінал, до глушіння), 16 кГц - якщо він ще в пам'яті (останні 10 хв)
    const a0 = Math.floor(from * PCM_BPS / 2) * 2, len = Math.floor((to - from) * PCM_BPS / 2) * 2;
    const inMem = a0 >= pcm.base() && a0 < pcm.size();
    if (inMem) files.push({ name: 'original_16k.wav', data: wav(pcm.read(a0, Math.min(len, pcm.size() - a0)), 16000) });
    // 2) що чула людина: очищений звук з плейлиста (шматки HLS, склеєні в один .ts)
    const heard = readList(path.join(dir, 'a.m3u8')).filter((s) => s.start + s.dur > from - 1 && s.start < to + 1);
    const segs = [];
    for (const s of heard) { try { segs.push(fs.readFileSync(path.join(dir, s.name))); } catch { } }
    if (segs.length) files.push({ name: 'heard_clean_audio.ts', data: Buffer.concat(segs) });
    // 3) сирі відповіді Groq для шматків, що зачіпають це місце
    let names = [];
    try {
      // шматок i розміру c - це приблизно [i*c, (i+1)*c + 2]: зайві файли навіть не читаємо (за години трансляції їх тисячі)
      names = fs.readdirSync(dir).filter((n) => {
        const m = /^live(\d*)_(\d+)(\.[\w-]+)?\.json$/.exec(n);
        if (!m) return false;
        const c = Number(m[1]) || P.chunk, i = Number(m[2]);
        return near(i * c - 3, (i + 1) * c + 3);
      });
    } catch { }
    for (const n of names.sort()) {
      try { const c = JSON.parse(fs.readFileSync(path.join(dir, n), 'utf8')); if (near(c.from, c.to)) files.push({ name: 'groq/' + n, data: JSON.stringify(c, null, 1) }); } catch { }
    }
    // 4) що програма з цього зробила
    const info = {
      range: { from: +from.toFixed(2), to: +to.toFixed(2), segmentsFrom: heard.length ? heard[0].start : null },
      originalAudio: inMem ? 'original_16k.wav (секунда 0 = from)' : 'немає (звук уже не в пам\'яті)',
      now: state(), plan: { ...P }, lockedLang, uncheckedAudio: settings.uncheckedAudio || 'mute',
      words: words.filter((w) => near(w.s, w.e)),
      hits: hits.filter((h) => near(h.s, h.e)),
      carriedHits: keep.filter((h) => near(h.s, h.e)),
      mutedIntervals: iv.filter(([a, b]) => near(a, b)),
      timeline: timeline.filter((x) => x.released >= from - 30 && x.released <= to + 30),
    };
    files.unshift({ name: 'info.json', data: JSON.stringify(info, null, 1) });
    return files;
  }

  return { done, dir, playlist, plan: P, state, setDelay, diag, children: kids };
}

// PCM 16 біт моно → .wav
function wav(pcmBuf, rate) {
  const h = Buffer.alloc(44);
  h.write('RIFF', 0); h.writeUInt32LE(36 + pcmBuf.length, 4); h.write('WAVE', 8);
  h.write('fmt ', 12); h.writeUInt32LE(16, 16); h.writeUInt16LE(1, 20); h.writeUInt16LE(1, 22);
  h.writeUInt32LE(rate, 24); h.writeUInt32LE(rate * 2, 28); h.writeUInt16LE(2, 32); h.writeUInt16LE(16, 34);
  h.write('data', 36); h.writeUInt32LE(pcmBuf.length, 40);
  return Buffer.concat([h, pcmBuf]);
}

module.exports = { MIN_DELAY, start, args, plan, readList, makeDecimator, pcmRing, SEG, HOLD };
