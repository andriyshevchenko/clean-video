// Groq чи проксі мережі відповідає 413 на завеликий шматок (або файл сам каже, що він коротший, ніж є,
// і останній шматок виходить величезним). Програма має ділити такий шматок навпіл і все одно знайти
// кожне слово на своєму місці, без дублів на стиках.
process.env.CV_CHUNK = '600';
process.env.CV_TOOLS = 'system';
const http = require('http');
const fs = require('fs');
const path = require('path');
const os = require('os');
const assert = require('assert');
const { execFileSync } = require('child_process');
const LIB = path.join(__dirname, '..', 'app', 'lib');
const FIX = fs.mkdtempSync(path.join(os.tmpdir(), 'cvsplit-'));
const FILE = path.join(FIX, 'v.mkv');

// шум (FLAC погано стискає - шматок великий) і «мати» - тон 1 кГц кожні 7.3 с
function makeFile(file, dur) {
  const beeps = [];
  for (let x = 3.1; x < dur - 1; x += 7.3) beeps.push(+x.toFixed(2));
  const expr = beeps.map((b) => `between(t,${b},${(b + 0.3).toFixed(2)})`).join('+');
  execFileSync('ffmpeg', ['-v', 'error', '-y', '-f', 'lavfi', '-i', `anoisesrc=d=${dur}:a=0.05:r=48000`, '-f', 'lavfi', '-i', `sine=f=1000:r=48000:d=${dur}`,
    '-filter_complex', `[1]volume='4*(${expr})':eval=frame[b];[0][b]amix=inputs=2:normalize=0`, '-c:a', 'flac', file]);
  return beeps;
}
const DUR = 240;
let BEEPS = makeFile(FILE, DUR);

let limit = Infinity;   // 413, якщо тіло запиту більше
const log = [];
function detect(f) {
  const pcm = execFileSync('ffmpeg', ['-v', 'error', '-i', f, '-f', 's16le', '-ac', '1', '-ar', '16000', 'pipe:1'], { maxBuffer: 1e9 });
  const x = new Int16Array(pcm.buffer, pcm.byteOffset, pcm.length / 2);
  const N = 160, k = 2 * Math.cos(2 * Math.PI * 1000 / 16000), words = [];
  let on = -1;
  for (let i = 0; i + N <= x.length; i += N) {
    let s1 = 0, s2 = 0; for (let j = i; j < i + N; j++) { const s0 = x[j] / 32768 + k * s1 - s2; s2 = s1; s1 = s0; }
    const loud = Math.sqrt(Math.max(0, s1 * s1 + s2 * s2 - k * s1 * s2)) / N > 0.1;
    if (loud && on < 0) on = i;
    if (!loud && on >= 0) { words.push({ word: 'сука', start: on / 16000, end: i / 16000 }); on = -1; }
  }
  const filler = ['раз', 'два', 'три', 'чотири', 'пʼять'];
  for (let s = 0.5, n = 0; s < x.length / 16000 - 0.5; s += 1.1, n++) if (!words.some((w) => Math.abs(w.start - s) < 0.6)) words.push({ word: filler[n % 5], start: s, end: s + 0.3 });
  return { words: words.sort((a, b) => a.start - b.start), dur: x.length / 16000 };
}
const server = http.createServer((req, res) => {
  const ch = []; req.on('data', (c) => ch.push(c)); req.on('end', () => {
    const body = Buffer.concat(ch);
    if (body.length > limit) {
      log.push({ mb: +(body.length / 1048576).toFixed(2), status: 413 });
      res.writeHead(413, { 'content-type': 'text/html' });
      return res.end('<html><body><h1>413 Request Entity Too Large</h1>proxy</body></html>');
    }
    const i = body.indexOf('fLaC'), end = body.lastIndexOf(Buffer.from('\r\n--'));
    const f = path.join(FIX, `r${log.length}.flac`); fs.writeFileSync(f, body.subarray(i, end));
    const { words, dur } = detect(f); fs.rmSync(f);
    log.push({ mb: +(body.length / 1048576).toFixed(2), status: 200, dur: +dur.toFixed(1) });
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ language: 'russian', words, segments: [{ start: 0, end: dur, text: ' ...', no_speech_prob: 0.02 }] }));
  });
});

server.listen(0, async () => {
  process.env.CV_GROQ_API = 'http://127.0.0.1:' + server.address().port;
  const clean = require(path.join(LIB, 'clean.js'));
  const { toolPaths } = require(path.join(LIB, 'tools.js'));
  const t = toolPaths('/tmp/cvhome');
  const settings = { language: 'ru', padBefore: 50, padAfter: 50 };
  const check = (a, label) => {
    const hits = a.hits.map((h) => h.s);
    const missing = BEEPS.filter((b) => !hits.some((s) => Math.abs(s - b) < 0.1));
    const extra = hits.filter((s) => !BEEPS.some((b) => Math.abs(s - b) < 0.1));
    const dups = hits.filter((s, k) => hits.findIndex((q) => Math.abs(q - s) < 0.2) !== k);
    console.log(label, '| requests', JSON.stringify(log), '| hits', hits.length, 'of', BEEPS.length, '| missing', missing.join(' ') || 'none', '| extra', extra.join(' ') || 'none', '| dups', dups.length);
    assert(!missing.length && !extra.length && !dups.length, label + ': every word found once, in place');
  };
  try {
    // 1. Без обмежень: один запит на весь шматок
    let a = await clean.analyze({ t, fetcher: fetch, key: 'k', settings, file: FILE, workDir: path.join(FIX, 'w0') });
    check(a, 'no limit');
    assert.strictEqual(log.length, 1);
    const whole = log[0].mb;

    // 2. Проксі пропускає лише третину: 413, шматок ділиться (і ще раз), слова на місці
    log.length = 0; limit = Math.round(whole * 1048576 / 3);
    a = await clean.analyze({ t, fetcher: fetch, key: 'k', settings, file: FILE, workDir: path.join(FIX, 'w1') });
    check(a, 'proxy 413');
    assert(log.some((x) => x.status === 413) && log.filter((x) => x.status === 200).length >= 4, 'split into smaller requests');

    // 3. Шматок більший за ліміт Groq ще до відправки: ділиться одразу, без зайвого запиту
    log.length = 0; limit = Infinity;
    process.env.CV_MAX_UPLOAD = String(Math.round(whole * 1048576 / 2.5));
    delete require.cache[require.resolve(path.join(LIB, 'clean.js'))];
    const clean2 = require(path.join(LIB, 'clean.js'));
    a = await clean2.analyze({ t, fetcher: fetch, key: 'k', settings, file: FILE, workDir: path.join(FIX, 'w2') });
    check(a, 'too big before sending');
    assert(log.every((x) => x.status === 200) && log.length >= 4, 'no 413 round trip');

    // 4. Проксі з обмеженням 1 МБ (типове в nginx), відео на 11 хв: два шматки (10 хв і 56 с), обидва діляться.
    // Другий ділиться одразу - програма вже знає, скільки пропускає мережа
    log.length = 0; limit = 1048576; delete process.env.CV_MAX_UPLOAD;
    delete require.cache[require.resolve(path.join(LIB, 'clean.js'))];
    const cleanP = require(path.join(LIB, 'clean.js'));
    const FILE2 = path.join(FIX, 'v2.mkv');
    BEEPS = makeFile(FILE2, 656);
    a = await cleanP.analyze({ t, fetcher: fetch, key: 'k', settings, file: FILE2, workDir: path.join(FIX, 'w4') });
    const n413 = log.filter((x) => x.status === 413).length;
    check({ hits: a.hits }, '1 MB proxy, 11 min');
    console.log('  413 answers:', n413, 'of', log.length, 'requests');
    assert(n413 <= 6, 'learns the limit instead of hitting it on every piece');
    BEEPS = makeFile(FILE, DUR);

    // 5. Проксі не пропускає навіть 20 с: зрозуміла помилка з розміром і відповіддю проксі
    log.length = 0; limit = 20000; delete process.env.CV_MAX_UPLOAD;
    delete require.cache[require.resolve(path.join(LIB, 'clean.js'))];
    const clean3 = require(path.join(LIB, 'clean.js'));
    let err = null;
    try { await clean3.analyze({ t, fetcher: fetch, key: 'k', settings, file: FILE, workDir: path.join(FIX, 'w3') }); } catch (e) { err = e; }
    console.log('tiny proxy limit:', err && err.message);
    assert(err && /413/.test(err.message) && /МБ/.test(err.message) && /Request Entity Too Large/.test(err.message), 'explains who refused');
    console.log('ALL OK');
  } catch (e) { console.error(e); process.exitCode = 1; }
  finally { server.close(); fs.rmSync(FIX, { recursive: true, force: true }); }
});
