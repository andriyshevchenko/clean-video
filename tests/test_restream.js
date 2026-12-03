// Рестрім: «трансляція» (файл, що віддається в реальному часі вдвічі швидше) → очищений HLS із затримкою.
// Перевіряємо: кожен мат (1 кГц) у вихідному звуці заглушено, звичайний звук (440 Гц) - ні;
// звук і відео синхронні (спалах на відео = клацання 2.5 кГц на звуці); затримка як задано;
// відео в плейлисті не випереджає звук; невдача Groq - тиша, а не мат.
process.env.CV_TOOLS = 'system';
const http = require('http');
const fs = require('fs');
const zlib = require('zlib');
const path = require('path');
const os = require('os');
const assert = require('assert');
const { execFileSync } = require('child_process');
const LIB = path.join(__dirname, '..', 'app', 'lib');
const FIX = fs.mkdtempSync(path.join(os.tmpdir(), 'cvrs-'));
const SRC_DIR = path.join(FIX, 'src');
fs.mkdirSync(SRC_DIR);

// ---------------- джерело: 90 с, тон 440 Гц, «мати» 1 кГц, спалахи + клацання 2.5 кГц для синхронності
const SR = 48000, DUR = 90;
const BEEPS = []; for (let x = 3.3; x < DUR - 3; x += 3.1) BEEPS.push(+x.toFixed(3));
const FLASH = []; for (let k = 0; k < 8; k++) FLASH.push(k * 10 + 5.5);
{
  const a = new Int16Array(DUR * SR);
  for (let i = 0; i < a.length; i++) a[i] = Math.round(0.08 * 32767 * Math.sin(2 * Math.PI * 440 * i / SR));
  const add = (t0, len, f, amp) => { for (let i = 0; i < len * SR; i++) { const j = Math.floor(t0 * SR) + i; a[j] = Math.max(-32767, Math.min(32767, a[j] + Math.round(amp * 32767 * Math.sin(2 * Math.PI * f * i / SR)))); } };
  for (const b of BEEPS) add(b, 0.25, 1000, 0.4);
  for (const f of FLASH) add(f, 0.05, 2500, 0.4);
  fs.writeFileSync(path.join(SRC_DIR, 's.raw'), Buffer.from(a.buffer));
  const en = FLASH.map((f) => `between(t,${f},${f + 0.2})`).join('+');
  const ff = (args) => execFileSync('ffmpeg', ['-v', 'error', '-y', ...args]);
  ff(['-f', 'lavfi', '-i', `color=c=black:size=320x180:rate=25:duration=${DUR + 1}`, '-vf', `drawbox=x=0:y=0:w=iw:h=ih:color=white:t=fill:enable='${en}'`,
    '-c:v', 'libx264', '-preset', 'ultrafast', '-g', '50', '-pix_fmt', 'yuv420p', path.join(SRC_DIR, 'v.mp4')]);
  ff(['-f', 's16le', '-ar', String(SR), '-ac', '1', '-i', path.join(SRC_DIR, 's.raw'), '-c:a', 'aac', '-b:a', '96k', '-ac', '2', path.join(SRC_DIR, 'a.m4a')]);
  ff(['-i', path.join(SRC_DIR, 'v.mp4'), '-i', path.join(SRC_DIR, 'a.m4a'), '-map', '0:v', '-map', '1:a', '-c', 'copy', '-shortest', path.join(SRC_DIR, 'S.mp4')]);
}
// «yt-dlp»: віддає файл як MPEG-TS у реальному часі. RS_BURST=5: пачками по 5 с, як справжня трансляція YouTube
const MOCK = path.join(FIX, 'yt-dlp'), BURSTER = path.join(FIX, 'burst.js');
fs.writeFileSync(BURSTER, `const S = Number(process.env.RS_BURST) * 1000; let buf = [];
process.stdin.on('data', (d) => buf.push(d));
const t = setInterval(() => { if (buf.length) { process.stdout.write(Buffer.concat(buf)); buf = []; } }, S);
process.stdin.on('end', () => { clearInterval(t); process.stdout.write(Buffer.concat(buf)); });`);
fs.writeFileSync(MOCK, `#!/bin/sh
SRC='${path.join(SRC_DIR, 'S.mp4')}'
if [ -n "$RS_FAST" ]; then exec ffmpeg -v error -i "$SRC" -c copy -f mpegts -
elif [ -n "$RS_BURST" ]; then ffmpeg -v error -readrate 1 -i "$SRC" -c copy -f mpegts - | "${process.execPath}" '${BURSTER}'
else exec ffmpeg -v error -readrate 1 -i "$SRC" -c copy -f mpegts -; fi
`);
fs.chmodSync(MOCK, 0o755);

// ---------------- «Groq»: чує 1 кГц
let missLong = 0, missed = 0;   // промах на першому довшому шматку (після зміни затримки)
let groqMode = 'ok', calls = 0;
// асинхронно: тест і «Groq» в одному процесі, синхронний ffmpeg пригальмовував би сам рестрім
const { execFile } = require('child_process');
const ffAsync = (args) => new Promise((ok, bad) => execFile('ffmpeg', args, { encoding: 'buffer', maxBuffer: 1e9 }, (e, out) => (e ? bad(e) : ok(out))));
async function detect1k(flac) {
  const pcm = await ffAsync(['-v', 'error', '-i', flac, '-f', 's16le', '-ac', '1', '-ar', '16000', 'pipe:1']);
  const x = new Int16Array(pcm.buffer, pcm.byteOffset, pcm.length / 2);
  const N = 160, k = 2 * Math.cos(2 * Math.PI * 1000 / 16000), words = [];
  let on = -1;
  for (let i = 0; i + N <= x.length; i += N) {
    let s1 = 0, s2 = 0; for (let j = i; j < i + N; j++) { const s0 = x[j] / 32768 + k * s1 - s2; s2 = s1; s1 = s0; }
    const loud = Math.sqrt(Math.max(0, s1 * s1 + s2 * s2 - k * s1 * s2)) / N > 0.05;
    if (loud && on < 0) on = i;
    if (!loud && on >= 0) { words.push({ word: 'сука', start: on / 16000, end: i / 16000 }); on = -1; }
  }
  if (on >= 0) words.push({ word: 'сука', start: on / 16000, end: x.length / 16000 });
  words.dur = x.length / 16000;
  return words;
}
const server = http.createServer((req, res) => {
  const ch = []; req.on('data', (c) => ch.push(c)); req.on('end', async () => {
    calls++;
    if (groqMode === 'down') { res.writeHead(500); return res.end('{}'); }
    if (groqMode === 'drop') return req.socket.destroy();   // мережа зникла: помилка з'єднання
    if (groqMode === 'auth') { res.writeHead(401, { 'content-type': 'application/json' }); return res.end('{"error":{"message":"bad key"}}'); }
    const body = Buffer.concat(ch), i = body.indexOf('fLaC'), end = body.lastIndexOf(Buffer.from('\r\n--'));
    const f = path.join(FIX, `req${calls}.flac`); fs.writeFileSync(f, body.subarray(i, end));
    let words = await detect1k(f); fs.rmSync(f, { force: true });
    // справжній Groq на інакше нарізаному шматку може слово й не почути: імітуємо промах після зміни затримки
    if (missLong && words.dur >= missLong && words.length) { missLong = 0; missed++; words = []; }
    setTimeout(() => { res.writeHead(200, { 'content-type': 'application/json' }); res.end(JSON.stringify({ words, language: 'russian', segments: [] })); }, Number(process.env.GROQ_DELAY || 1500));
  });
});

// ---------------- аналіз виходу
const decode = (file, extra = []) => {
  const b = execFileSync('ffmpeg', ['-v', 'error', ...extra, '-i', file, '-ac', '1', '-ar', '8000', '-f', 'f32le', 'pipe:1'], { maxBuffer: 1e9 });
  return new Float32Array(b.buffer, b.byteOffset, b.length / 4);
};
const gz = (p, t0, t1, f) => {
  const a = Math.max(0, Math.floor(t0 * 8000)), z = Math.min(p.length, Math.floor(t1 * 8000)), k = 2 * Math.cos(2 * Math.PI * f / 8000);
  let s1 = 0, s2 = 0; for (let i = a; i < z; i++) { const s0 = p[i] + k * s1 - s2; s2 = s1; s1 = s0; }
  return Math.sqrt(Math.max(0, s1 * s1 + s2 * s2 - k * s1 * s2)) / Math.max(1, z - a);
};
const firstPts = (file, sel) => Number(execFileSync('ffprobe', ['-v', 'error', '-select_streams', sel, '-show_entries', 'packet=pts_time', '-read_intervals', '%+#1', '-of', 'csv=p=0', file]).toString().trim().split('\n')[0].replace(/,+$/, ''));

async function runOnce(label, { delay, groq, burst, schedule = [], delays = [], unchecked, diagAt, vod, vodAhead }) {
  if (burst) process.env.RS_BURST = String(burst); else delete process.env.RS_BURST;
  if (vod) process.env.RS_FAST = '1'; else delete process.env.RS_FAST;
  const timers = schedule.map(([ms, mode]) => setTimeout(() => { groqMode = mode; }, ms));
  const restream = require(path.join(LIB, 'restream.js'));
  const { toolPaths } = require(path.join(LIB, 'tools.js'));
  const t = { ...toolPaths('/tmp/cvhome'), ytdlp: MOCK };
  groqMode = groq || 'ok';
  const wd = path.join(FIX, label); fs.mkdirSync(wd);
  const ac = new AbortController();
  const states = [], seen = [];
  const settings = { padBefore: 60, padAfter: 60, language: 'auto', uncheckedAudio: unchecked || 'mute' };
  const rs = restream.start({ t, ytArgs: [], url: 'x', workDir: wd, delay, settings, fetcher: fetch, key: 'k', signal: ac.signal,
    onState: (s) => { if (s.ingest !== undefined) states.push({ ...s, at: Date.now() }); }, onLine: () => {}, vod, vodAhead });
  const tStart = Date.now();
  // «телефон»: раз на 0.5 с бере плейлисти, як плеєр; відео ніколи не має випереджати звук
  let videoAhead = 0;
  // затримку міняють посеред перегляду
  const switches = [], dTimers0 = [];
  // «Мат проскочив» посеред трансляції
  let diagFiles = null;
  if (diagAt) dTimers0.push(setTimeout(() => { diagFiles = rs.diag(diagAt[1], diagAt[2]); }, diagAt[0]));
  const dTimers = delays.map(([ms, d, miss]) => setTimeout(() => { if (miss) missLong = miss; switches.push(rs.state()); rs.setDelay(d); }, ms));
  const poll = setInterval(() => {
    const a = rs.playlist('audio.m3u8'), v = rs.playlist('video.m3u8');
    const end = (txt) => txt.split('\n').filter((l) => l.startsWith('#EXTINF')).reduce((x, l) => x + Number(l.slice(8).split(',')[0]), 0);
    const seqStart = (txt) => 0;
    const ae = end(a), ve = end(v);
    if (ve > ae + 2.5 + seqStart(v)) { videoAhead++; }
    seen.push({ ae, ve, at: Date.now() - tStart, s: states.length ? states[states.length - 1] : null });
  }, 500);
  const r = await rs.done;
  clearInterval(poll); timers.forEach(clearTimeout); dTimers.forEach(clearTimeout); dTimers0.forEach(clearTimeout);
  const st = r.state;
  console.log(label, 'done', JSON.stringify({ ok: r.ok, seconds: +r.seconds.toFixed(1), ...st }));

  // плейлисти на диск, щоб ffmpeg прочитав їх, як плеєр
  for (const n of ['master.m3u8', 'video.m3u8', 'audio.m3u8']) fs.writeFileSync(path.join(rs.dir, n), rs.playlist(n));
  const audioFile = path.join(rs.dir, 'audio.m3u8'), videoFile = path.join(rs.dir, 'video.m3u8');
  const pa = decode(audioFile);
  // начало шкали: перший пакет першого шматка (з тими самими зсувами, що бачить плеєр)
  const firstSeg = (pl) => path.join(rs.dir, rs.playlist(pl).split('\n').find((l) => /\.ts$/.test(l)));
  const aStart = firstPts(firstSeg('audio.m3u8'), 'a:0'), vStart = firstPts(firstSeg('video.m3u8'), 'v:0');
  return { rs, r, st, states, seen, videoAhead, pa, aStart, vStart, switches, diagFiles, tStart };
}

server.listen(0, async () => {
  process.env.CV_GROQ_API = 'http://127.0.0.1:' + server.address().port;
  try {
    // 0. Звук для пошуку матів: 48 кГц стерео → 16 кГц моно без зсуву часу, лише останні хвилини в пам'яті
    {
      const { makeDecimator, pcmRing } = require('../app/lib/restream');
      const dec = makeDecimator(), N = 96000, b = Buffer.alloc(N * 8);
      for (let i = 0; i < N; i++) { const v = (i < 48000 ? Math.sin(2 * Math.PI * 440 * i / 48000) : Math.sin(2 * Math.PI * 9000 * i / 48000)) * 0.5; b.writeFloatLE(v, i * 8); b.writeFloatLE(v, i * 8 + 4); }
      const parts = []; for (let o = 0; o < b.length;) { const n = Math.min(b.length - o, 8 * (1 + ((o * 7919) % 4999))); parts.push(dec(b.subarray(o, o + n))); o += n; }
      const out = Buffer.concat(parts), y = []; for (let i = 0; i < out.length / 2; i++) y.push(out.readInt16LE(i * 2) / 32767);
      const rms = (a, z) => Math.sqrt(y.slice(a, z).reduce((q, v) => q + v * v, 0) / (z - a));
      let bi = 1000; for (let k = 1000; k < 1037; k++) if (y[k] > y[bi]) bi = k;
      const phase = (bi / 16000 * 440) % 1;
      console.log('decimator: samples', y.length, 'speech rms', rms(2000, 14000).toFixed(3), 'above 8 kHz', rms(18000, 30000).toFixed(4), 'phase', phase.toFixed(3));
      assert(Math.abs(y.length - 32000) < 30 && Math.abs(rms(2000, 14000) - 0.3536) < 0.01 && rms(18000, 30000) < 0.01 && Math.abs(phase - 0.25) < 0.03, 'analysis audio is 16 kHz, clean and in time');
      const ring = pcmRing(1000); for (let i = 0; i < 10; i++) ring.append(Buffer.alloc(300, i + 1));
      assert(ring.size() === 3000 && ring.read(2650, 4).every((x) => x === 9) && ring.read(0, 4).every((x) => x === 0), 'only the last minutes are kept');
    }

    // 1. Звичайна робота: затримка 25 с, трансляція приходить пачками по 5 с
    const A = await runOnce('normal', { delay: 25, burst: 5, diagAt: [72000, 30, 40] });
    assert(A.r.ok, 'stream completed');
    assert(A.st.ended && A.st.until === -1, 'fully checked at the end');
    // кожен мат заглушено
    const heard = BEEPS.filter((b) => gz(A.pa, b + 0.06, b + 0.19, 1000) > 0.01);
    console.log('beeps heard in output:', heard.length, 'of', BEEPS.length, heard);
    assert.strictEqual(heard.length, 0, 'every swear word muted');
    // звичайний звук не глушиться (поза ±0.5 с від матів)
    let ok = 0, tot = 0;
    for (let x = 1; x < DUR - 1; x += 0.25) {
      if (BEEPS.some((b) => x > b - 0.5 && x < b + 0.75)) continue;
      tot++; if (gz(A.pa, x, x + 0.2, 440) > 0.02) ok++;
    }
    console.log('normal sound audible', ok, '/', tot);
    if (ok / tot <= 0.97) {
      const hs = JSON.parse(fs.readFileSync(path.join(A.rs.dir, 'hits.json'), 'utf8'));
      console.log('hits', hs.map((h) => `${h.s.toFixed(2)}-${h.e.toFixed(2)}`).join(' '));
      const rms = (t0) => { let q = 0; for (let i = Math.floor(t0 * 8000); i < (t0 + 0.2) * 8000; i++) q += A.pa[i] ** 2; return Math.sqrt(q / 1600).toFixed(4); };
      console.log('rms at', [1, 1.5, 2.5, 3, 10, 35.5, 36, 42, 60].map((x) => x + ':' + rms(x)).join(' '), 'aStart', A.aStart, 'len', (A.pa.length / 8000).toFixed(2));
    }
    if (ok / tot <= 0.97) { let last = -1; for (const st of A.states) { if (Math.floor(st.ingest) !== last && st.ingest < 60) { last = Math.floor(st.ingest); process.stdout.write(`[in ${st.ingest.toFixed(1)} rel ${st.released.toFixed(1)} until ${st.until}] `); } } console.log(); }
    if (ok / tot <= 0.97) { const bad = []; for (let x = 1; x < DUR - 1; x += 0.25) { if (BEEPS.some((b) => x > b - 0.5 && x < b + 0.75)) continue; if (gz(A.pa, x, x + 0.2, 440) <= 0.02) bad.push(x); } console.log('silent at', bad.join(' ')); }
    assert(ok / tot > 0.97, 'normal sound kept');
    // синхронність: спалах на відео й клацання на звуці в одній точці шкали плеєра (PTS)
    const lum = execFileSync('ffmpeg', ['-v', 'error', '-copyts', '-i', path.join(A.rs.dir, 'video.m3u8'), '-vf', 'signalstats,metadata=print:key=lavfi.signalstats.YAVG', '-f', 'null', '-'], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
    const frames = [];
    // metadata друкує в stderr; читаємо обидва потоки
    const out = execFileSync('sh', ['-c', `ffmpeg -v info -copyts -i "${path.join(A.rs.dir, 'video.m3u8')}" -vf signalstats,metadata=print:key=lavfi.signalstats.YAVG -f null - 2>&1`], { encoding: 'utf8', maxBuffer: 1e8 });
    let pts = null;
    for (const l of out.split('\n')) {
      const m = /pts_time:([\d.]+)/.exec(l); if (m) pts = Number(m[1]);
      const y = /YAVG=([\d.]+)/.exec(l); if (y && pts !== null) frames.push([pts, Number(y[1])]);
    }
    const flashV = []; for (let i = 1; i < frames.length; i++) if (frames[i][1] > 100 && frames[i - 1][1] <= 100) flashV.push(frames[i][0]);
    const flashA = [];
    for (let i = 0; i < A.pa.length - 80; i += 40) if (gz(A.pa, i / 8000, i / 8000 + 0.01, 2500) > 0.05 && (!flashA.length || i / 8000 - flashA[flashA.length - 1] > 1)) flashA.push(i / 8000);
    // клік може потрапити під заглушене слово - порівнюємо з найближчим
    const offs = flashA.map((x) => A.aStart + x).map((c) => flashV.reduce((b, v) => Math.abs(v - c) < Math.abs(b) ? v - c : b, Infinity)).map((x) => +x.toFixed(3));
    console.log('video flashes (pts)', flashV.map((x) => x.toFixed(2)).join(' '), '| audio clicks (pts)', flashA.map((x) => (A.aStart + x).toFixed(2)).join(' '), '| A/V offset', offs.join(' '));
    assert(flashV.length >= 6 && flashA.length >= 6, 'markers found');
    assert(offs.every((o) => Math.abs(o) < 0.06), 'audio and video in sync');
    // затримка: звук випускається на lag секунд позаду надходження
    const mid = A.states.filter((s) => s.ingest > 30 && s.ingest < 80);
    const lags = mid.map((s) => s.ingest - s.released);
    const lagMin = Math.min(...lags), lagMax = Math.max(...lags);
    console.log('release lag', lagMin.toFixed(2), '..', lagMax.toFixed(2), 'expected', A.rs.plan.lag);
    assert(lagMin > A.rs.plan.lag - 0.5 && lagMax < A.rs.plan.lag + 1.5, 'constant delay');
    // перевірка встигала: у середині трансляції неперевіреного у випущеному немає
    const behind = mid.filter((s) => s.until !== -1 && s.until - 1.0 < s.released).length;
    console.log('ticks where checking lagged behind release:', behind, 'of', mid.length);
    assert(behind === 0, 'checking keeps up with chunk ' + A.rs.plan.chunk);
    assert.strictEqual(A.videoAhead, 0, 'video never ahead of clean audio in playlists');
    const master = A.rs.playlist('master.m3u8');
    assert(/TYPE=AUDIO/.test(master) && /audio\.m3u8/.test(master), 'master playlist with audio rendition');

    // 1б. Діагностика: архів з усім про місце 30-40 с
    {
      const restreamLib = require(path.join(LIB, 'restream.js'));
      const F = A.diagFiles, by = (n) => F && F.find((f) => f.name === n);
      assert(F, 'diagnostics collected');
      const info = JSON.parse(by('info.json').data);
      const wavF = by('original_16k.wav'), heardF = by('heard_clean_audio.ts'), groqF = F.filter((f) => f.name.startsWith('groq/'));
      const beepsIn = BEEPS.filter((b) => b >= 30 && b < 40);
      const hitOk = beepsIn.every((b) => info.hits.some((h) => h.on && h.s <= b + 0.3 && h.e >= b));
      console.log('diag:', F.map((f) => f.name).join(', '), '| wav', wavF && wavF.data.length, '| words', info.words.length, '| hits', info.hits.length, '| timeline', info.timeline.length);
      assert(wavF && wavF.data.length === 44 + 10 * 32000, 'original audio of the range (16 kHz)');
      assert(heardF && heardF.data.length > 10000 && heardF.data[0] === 0x47, 'what the viewer heard (MPEG-TS)');
      assert(groqF.length >= 1 && groqF.every((f) => JSON.parse(f.data).words), 'raw Groq answers for the range');
      assert(beepsIn.length && hitOk && info.words.length > 3 && info.timeline.length > 5, 'words, hits and timeline for the range');
      // у wav справжній звук того місця: на маті (1 кГц) є сигнал
      const pcmW = wavF.data.subarray(44), smp = (k) => pcmW.readInt16LE(k * 2) / 32768;
      const b0 = beepsIn[0] - 30, k0 = Math.floor((b0 + 0.06) * 16000), n0 = Math.floor(0.12 * 16000);
      let re = 0, im = 0; for (let k = 0; k < n0; k++) { const x = smp(k0 + k); re += x * Math.cos(2 * Math.PI * 1000 * k / 16000); im += x * Math.sin(2 * Math.PI * 1000 * k / 16000); }
      const beepLevel = Math.hypot(re, im) / n0;
      console.log('diag wav: 1 kHz at the swear word', beepLevel.toFixed(4));
      assert(beepLevel > 0.01, 'diagnostic audio is the real audio of that moment');
      // місце так, як його знає плеєр: номер шматка відео + зсув (і після кінця трансляції звук ще є)
      const segs = restreamLib.readList(path.join(A.rs.dir, 'v.m3u8'));
      const s15 = segs.find((x) => /_000015\.ts$/.test(x.name));
      const F2 = A.rs.diag({ sn: 15, off: 0.5 }, { sec: 10 });
      const i2 = JSON.parse(F2.find((f) => f.name === 'info.json').data);
      console.log('diag by segment: seg 15 starts', s15 && s15.start, '| range', JSON.stringify(i2.range));
      assert(s15 && Math.abs(i2.range.from - (s15.start + 0.5)) < 0.01 && Math.abs(i2.range.to - i2.range.from - 10) < 0.01 && F2.some((f) => f.name === 'original_16k.wav'), 'position by player segment');
      assert.throws(() => A.rs.diag({ sn: 99999, off: 0 }, { sec: 5 }), 'unknown segment is an error');
      // архів .zip читається: розбираємо центральний каталог і розпаковуємо кожен файл
      const { zip, crc32 } = require(path.join(LIB, 'zip.js'));
      void restreamLib;
      const z = zip(F);
      const eocd = z.lastIndexOf(Buffer.from([0x50, 0x4b, 0x05, 0x06]));
      const n = z.readUInt16LE(eocd + 10); let off = z.readUInt32LE(eocd + 16); const out = {};
      for (let k = 0; k < n; k++) {
        const method = z.readUInt16LE(off + 10), crc = z.readUInt32LE(off + 16), csz = z.readUInt32LE(off + 20), nl = z.readUInt16LE(off + 28), el = z.readUInt16LE(off + 30), cl = z.readUInt16LE(off + 32), lo = z.readUInt32LE(off + 42);
        const name = z.toString('utf8', off + 46, off + 46 + nl);
        const lnl = z.readUInt16LE(lo + 26), lel = z.readUInt16LE(lo + 28);
        const body = z.subarray(lo + 30 + lnl + lel, lo + 30 + lnl + lel + csz);
        const data = method === 8 ? zlib.inflateRawSync(body) : body;
        assert(crc32(data) === crc, 'zip crc ' + name);
        out[name] = data; off += 46 + nl + el + cl;
      }
      assert(n === F.length && F.every((f) => Buffer.compare(out[f.name], Buffer.isBuffer(f.data) ? f.data : Buffer.from(f.data)) === 0), 'zip archive round-trips');
    }

    // 1в. Звичайне відео («Дивитися одразу»): качається швидше за реальний час, але не далі ніж на vodAhead с наперед;
    // у плеєр іде лише перевірене (жодної тиші через «Groq не встиг»), плейлист - EVENT від самого початку
    {
      const V = await runOnce('vod', { vod: true, vodAhead: 30 });
      assert(V.r.ok && V.st.until === -1, 'vod: completed and fully checked');
      const heardV = BEEPS.filter((b) => gz(V.pa, b + 0.06, b + 0.19, 1000) > 0.01);
      let okV = 0, totV = 0;
      for (let x = 1; x < DUR - 1; x += 0.25) { if (BEEPS.some((b) => x > b - 0.5 && x < b + 0.75)) continue; totV++; if (gz(V.pa, x, x + 0.2, 440) > 0.02) okV++; }
      const firstAt = (V.seen.find((x) => x.ae >= 8) || {}).at;
      const overAhead = Math.max(...V.states.map((s) => s.ingest - (s.at - V.tStart) / 1000));
      const pl = V.rs.playlist('audio.m3u8');
      console.log('vod: beeps heard', heardV.length, '| normal sound', okV, '/', totV, '| first 8 s playable after', firstAt, 'ms | max ingest ahead of clock', overAhead.toFixed(1), 's | audio', (V.pa.length / 8000).toFixed(1), 's');
      assert.strictEqual(heardV.length, 0, 'vod: every swear word muted');
      assert(okV / totV > 0.97, 'vod: no silence from unchecked audio');
      assert(firstAt != null && firstAt < 20000, 'vod: starts within seconds');
      assert(overAhead < 30 + 4, 'vod: downloads only a little ahead');
      assert(/#EXT-X-PLAYLIST-TYPE:EVENT/.test(pl) && /#EXT-X-MEDIA-SEQUENCE:0\n/.test(pl) && Math.abs(V.pa.length / 8000 - DUR) < 3, 'vod: whole video from the start');
    }

    // 2. Groq не працює: мати не звучать (тиша), затримка не росте
    const B = await runOnce('groqdown', { delay: 25, groq: 'down' });
    const heardB = BEEPS.filter((b) => gz(B.pa, b + 0.06, b + 0.19, 1000) > 0.01);
    let loud = 0; for (let x = 1; x < DUR - 1; x += 0.5) if (gz(B.pa, x, x + 0.2, 440) > 0.02) loud++;
    console.log('groq down: beeps heard', heardB.length, '| any sound', loud);
    assert.strictEqual(heardB.length, 0, 'no swear words when Groq is down');
    assert.strictEqual(loud, 0, 'unchecked audio is silent');
    const lagsB = B.states.filter((s) => s.ingest > 30 && s.ingest < 80).map((s) => s.ingest - s.released);
    assert(Math.max(...lagsB) < B.rs.plan.lag + 1.5, 'delay does not grow when Groq is down');
    assert(B.states.some((s) => s.waiting), 'UI can see that Groq is not answering');

    // 2б. Groq не працює, а в налаштуваннях «Як є»: звук не зникає (мати тоді, звісно, теж не глушаться)
    const B2 = await runOnce('groqdown-asis', { delay: 25, groq: 'down', unchecked: 'play' });
    let okB2 = 0, totB2 = 0;
    for (let x = 1; x < DUR - 1; x += 0.25) { if (BEEPS.some((b) => x > b - 0.5 && x < b + 0.75)) continue; totB2++; if (gz(B2.pa, x, x + 0.2, 440) > 0.02) okB2++; }
    console.log('groq down, as is: normal sound', okB2, '/', totB2);
    assert(okB2 / totB2 > 0.97, '"as is" keeps the sound when Groq is down');

    // 3. Мережа до Groq зникла на 25-45 с: перевірка продовжується з того місця, а не з початку
    const calls0 = calls;
    const C = await runOnce('drop', { delay: 25, schedule: [[25000, 'drop'], [45000, 'ok']] });
    const heardC = BEEPS.filter((b) => gz(C.pa, b + 0.06, b + 0.19, 1000) > 0.01);
    let okC = 0, totC = 0;
    for (let x = 65; x < DUR - 1; x += 0.25) { if (BEEPS.some((b) => x > b - 0.5 && x < b + 0.75)) continue; totC++; if (gz(C.pa, x, x + 0.2, 440) > 0.02) okC++; }
    const chunksC = Math.ceil(DUR / C.rs.plan.chunk);
    console.log('network drop: beeps heard', heardC.length, '| sound after recovery', okC, '/', totC, '| Groq calls', calls - calls0, 'for', chunksC, 'chunks');
    assert(C.r.ok && heardC.length === 0, 'no swear words around a network drop');
    assert(okC / totC > 0.97, 'sound comes back after the network returns');
    assert(calls - calls0 < chunksC + 25, 'resumes where it stopped');

    // 3б. Затримку міняють під час перегляду: 30 → 20 → 40 с. Нова затримка встановлюється, матів не чути
    const E = await runOnce('delays', { delay: 30, delays: [[30000, 20], [50000, 40]] });
    const lagAt = (a, b) => E.states.filter((x) => x.ingest > a && x.ingest < b).map((x) => x.ingest - x.released);
    const l30 = lagAt(27, 29.5), l15 = lagAt(34, 49), l45 = lagAt(80, 89);
    const heardE = BEEPS.filter((b) => gz(E.pa, b + 0.06, b + 0.19, 1000) > 0.01);
    let okE = 0, totE = 0;
    for (let x = 1; x < DUR - 1; x += 0.25) { if (BEEPS.some((b) => x > b - 0.5 && x < b + 0.75)) continue; totE++; if (gz(E.pa, x, x + 0.2, 440) > 0.02) okE++; }
    const rng = (a) => a.length ? `${Math.min(...a).toFixed(1)}..${Math.max(...a).toFixed(1)}` : 'none';
    console.log('delay changes: lag at 30 s', rng(l30), '| at 20 s', rng(l15), '| at 40 s', rng(l45), '| beeps heard', heardE.length, '| normal sound', okE, '/', totE);
    assert(E.r.ok && heardE.length === 0, 'no swear words while the delay changes');
    assert(l30.length && l30.every((x) => Math.abs(x - 26) < 0.5) && l15.length && l15.every((x) => Math.abs(x - 16) < 0.5), 'shorter delay applies right away');
    assert(l45.length && l45.every((x) => Math.abs(x - 36) < 0.5), 'longer delay applies after the pause');
    assert(okE / totE > 0.8, 'sound keeps playing after the changes');

    // 3в. Затримка 25 → 30 с (шматки 8 → 12 с), а Groq на новому шматку пропускає вже знайдене слово:
    // знайдене раніше має й далі глушитись
    missed = 0;
    const F = await runOnce('miss', { delay: 25, delays: [[45000, 30, 13]] });
    const sw = F.switches[0];
    // уже перевірене на момент зміни (до until - 1 с запасу): ці слова програма знала - мусять лишитись тихими
    const known = BEEPS.filter((b) => b + 0.3 < sw.until - 1 && b + 0.3 > sw.released);
    const heardF = BEEPS.filter((b) => gz(F.pa, b + 0.06, b + 0.19, 1000) > 0.01);
    console.log('delay change with a missed word: checked to', sw.until, 'released', sw.released.toFixed(1), '| known unreleased words', known.join(' '), '| Groq misses', missed, '| heard', heardF.join(' ') || 'none');
    assert(missed === 1 && F.r.ok && known.length && known.every((b) => !heardF.includes(b)), 'an already detected word stays muted after a delay change');

    // 4. Ключ Groq не приймають: трансляція зупиняється з поясненням, а не мовчить годинами
    const D = await runOnce('auth', { delay: 25, groq: 'auth' });
    console.log('bad key:', D.r.error, 'after', D.r.seconds.toFixed(1), 's');
    assert(!D.r.ok && /401/.test(D.r.error || '') && D.r.seconds < 20, 'bad Groq key stops the stream with an error');

    // 5. Зупинка посеред трансляції: усе закривається, процесів не лишається
    const restream = require(path.join(LIB, 'restream.js'));
    const { toolPaths } = require(path.join(LIB, 'tools.js'));
    groqMode = 'ok';
    const wd = path.join(FIX, 'stop'); fs.mkdirSync(wd);
    const ac = new AbortController(); const kids = [];
    const rs = restream.start({ t: { ...toolPaths('/tmp/cvhome'), ytdlp: MOCK }, ytArgs: [], url: 'x', workDir: wd, delay: 25, settings: { padBefore: 60, padAfter: 60 },
      fetcher: fetch, key: 'k', signal: ac.signal, register: (c) => kids.push(c) });
    await new Promise((r) => setTimeout(r, 8000));
    ac.abort(); for (const c of kids) { try { process.kill(c.pid, 'SIGKILL'); } catch { } }
    const rr = await rs.done;
    assert(rr.stopped && !rr.ok, 'stopped');
    assert(/#EXT-X-ENDLIST/.test(rs.playlist('audio.m3u8')), 'playlists closed after stop');
    console.log('plan for delays:', [15, 25, 30, 45, 60].map((d) => JSON.stringify(restream.plan(d))).join(' '));
    console.log('ALL OK');
  } catch (e) { console.error(e); process.exitCode = 1; }
  server.close();
  fs.rmSync(FIX, { recursive: true, force: true });
});
