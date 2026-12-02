// «Авто»-мова: Whisper вирішив, що перший шматок (музика на початку) англійський, і переклав мову англійською.
// Програма має визначити мову відео по більшості слів і розпізнати такий шматок ще раз уже з нею;
// типові «галюцинації» («Thank you.») - прибрати.
process.env.CV_CHUNK = '20';
process.env.CV_TOOLS = 'system';
const http = require('http');
const fs = require('fs');
const path = require('path');
const os = require('os');
const assert = require('assert');
const { execFileSync } = require('child_process');
const LIB = path.join(__dirname, '..', 'app', 'lib');
const FIX = fs.mkdtempSync(path.join(os.tmpdir(), 'cvlang-'));
const FILE = path.join(FIX, 'v.mkv');
execFileSync('ffmpeg', ['-v', 'error', '-y', '-f', 'lavfi', '-i', 'sine=frequency=440:sample_rate=48000:duration=50', '-c:a', 'libopus', FILE]);
const PCM = path.join(FIX, 'audio.pcm');
execFileSync('ffmpeg', ['-v', 'error', '-y', '-i', FILE, '-ac', '1', '-ar', '16000', '-f', 's16le', PCM]);

const log = [];
const server = http.createServer((req, res) => {
  const ch = []; req.on('data', (c) => ch.push(c)); req.on('end', () => {
    const body = Buffer.concat(ch), txt = body.toString('latin1');
    const lm = /name="language"\r\n\r\n(\w+)/.exec(txt);
    const i = body.indexOf('fLaC'), end = body.lastIndexOf(Buffer.from('\r\n--'));
    const f = path.join(FIX, 'r.flac'); fs.writeFileSync(f, body.subarray(i, end));
    const dur = Number(execFileSync('ffprobe', ['-v', 'error', '-show_entries', 'format=duration', '-of', 'csv=p=0', f]).toString());
    const first = Math.abs(dur - 22) < 0.3;   // перший шматок: 0..22 с
    const forced = lm && lm[1];
    let out;
    if (first && !forced) {
      out = { language: 'English', words: [{ word: 'Thank', start: 0.5, end: 0.8 }, { word: 'you.', start: 0.8, end: 1.2 }, { word: 'fucking', start: 9, end: 9.4 }, { word: 'idiot', start: 9.4, end: 9.8 }],
        segments: [{ start: 0, end: 4, text: ' Thank you.', no_speech_prob: 0.4 }, { start: 8, end: 10, text: ' fucking idiot', no_speech_prob: 0.05 }] };
    } else {
      const words = []; for (let k = 0; k < 30 && 1 + k * 0.6 < dur - 0.5; k++) words.push({ word: k === 13 ? 'блять' : ['раз', 'два', 'три', 'чотири', 'пʼять'][k % 5], start: 1 + k * 0.6, end: 1.3 + k * 0.6 });
      out = { language: forced ? 'Russian' : 'russian', words, segments: [{ start: 0, end: dur, text: ' ...', no_speech_prob: 0.02 }] };
    }
    log.push({ dur: +dur.toFixed(1), forced: forced || null, lang: out.language });
    res.writeHead(200, { 'content-type': 'application/json' }); res.end(JSON.stringify(out));
  });
});

server.listen(0, async () => {
  process.env.CV_GROQ_API = 'http://127.0.0.1:' + server.address().port;
  const clean = require(path.join(LIB, 'clean.js'));
  const { toolPaths } = require(path.join(LIB, 'tools.js'));
  const t = toolPaths('/tmp/cvhome');
  const settings = { language: 'auto', padBefore: 50, padAfter: 50 };

  // повне відео: 3 шматки, перший - «англійською»
  const w1 = path.join(FIX, 'w1');
  const a = await clean.analyze({ t, fetcher: fetch, key: 'k', settings, file: FILE, workDir: w1 });
  console.log('batch requests', JSON.stringify(log), '| detected', a.transcript.detected);
  assert.strictEqual(a.transcript.detected, 'ru');
  assert.strictEqual(log.length, 4, '3 chunks + 1 redo');
  assert.deepStrictEqual(log.filter((x) => x.forced).map((x) => x.forced), ['ru']);
  const early = a.transcript.words.filter((w) => w.s < 20).map((w) => w.w);
  assert(!early.some((w) => /thank|fucking|idiot/i.test(w)), 'english replaced: ' + early.join(' '));
  assert(early.includes('блять'), 'russian words in first chunk');
  // повторний аналіз - з кешу, без запитів
  const n0 = log.length;
  await clean.analyze({ t, fetcher: fetch, key: 'k', settings, file: FILE, workDir: w1 });
  assert.strictEqual(log.length, n0, 'cache incl. redo');

  // явно вибрана мова: без перевірок і повторів
  log.length = 0;
  await clean.analyze({ t, fetcher: fetch, key: 'k', settings: { ...settings, language: 'uk' }, file: FILE, workDir: path.join(FIX, 'w2') });
  assert.strictEqual(log.length, 3);

  // під час скачування: мова фіксується, щойно видно ~40 слів, перший шматок розпізнається ще раз
  log.length = 0;
  const ups = [];
  const r = await clean.analyzeLive({ t, fetcher: fetch, key: 'k', settings, pcm: PCM, bps: 32000, workDir: path.join(FIX, 'w3'), isDone: () => true, onUpdate: (u) => ups.push(u.words.length) });
  console.log('live requests', JSON.stringify(log), '| words', r.words.length, '| updates', ups.join(','));
  assert(log.some((x) => x.forced === 'ru' && Math.abs(x.dur - 22) < 0.3), 'first live chunk redone in ru');
  assert(!r.words.some((w) => /thank|fucking/i.test(w.w)), 'no english left');
  assert(r.hits.some((h) => h.s < 20), 'hit in first chunk after redo');
  const tr = JSON.parse(fs.readFileSync(path.join(FIX, 'w3', 'transcript.json'), 'utf8'));
  assert.strictEqual(tr.detected, 'ru');

  console.log('ALL OK');
  server.close();
  fs.rmSync(FIX, { recursive: true, force: true });
});
