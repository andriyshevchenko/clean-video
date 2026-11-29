// Тест конвеєра очищення з мок-сервером Groq (без реального ключа).
process.env.CV_CHUNK = '20';
process.env.CV_TOOLS = 'system';
const http = require('http');
const fs = require('fs');
const path = require('path');
const assert = require('assert');
const os = require('os');
const { execFileSync } = require('child_process');
const LIB = path.join(__dirname, '..', 'app', 'lib');
// тестові відео генеруємо на льоту: тон замість голосу + кольорові смуги
const FIX = fs.mkdtempSync(path.join(os.tmpdir(), 'cvfix-'));
execFileSync('ffmpeg', ['-v', 'error', '-y', '-f', 'lavfi', '-i', 'sine=frequency=440:sample_rate=48000:duration=50', '-f', 'lavfi', '-i', 'testsrc2=size=320x180:rate=25:duration=50',
  '-map', '1:v', '-map', '0:a', '-c:v', 'libx264', '-preset', 'ultrafast', '-c:a', 'libopus', '-ac', '2', path.join(FIX, 'test.mkv')]);
execFileSync('ffmpeg', ['-v', 'error', '-y', '-f', 'lavfi', '-i', 'sine=frequency=330:sample_rate=48000:duration=16', '-f', 'lavfi', '-i', 'testsrc2=size=320x180:rate=25:duration=16',
  '-map', '1:v', '-map', '0:a', '-c:v', 'libx264', '-preset', 'ultrafast', '-c:a', 'aac', '-ac', '2', path.join(FIX, 'clip.mp4')]);

let calls = 0, saw429 = false;
const server = http.createServer((req, res) => {
  let body = [];
  req.on('data', (c) => body.push(c));
  req.on('end', () => {
    body = Buffer.concat(body);
    const txt = body.toString('latin1');
    calls++;
    assert(req.headers.authorization === 'Bearer test-key');
    assert(/name="timestamp_granularities\[\]"\r\n\r\nword/.test(txt), 'word granularity sent');
    assert(/name="response_format"\r\n\r\nverbose_json/.test(txt));
    assert(/fLaC/.test(txt), 'flac payload');
    if (!saw429) { saw429 = true; res.writeHead(429, { 'retry-after': '1' }); return res.end('{"error":"rate"}'); }
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({
      text: 'привіт сука ok',
      words: [
        { word: 'привіт', start: 0.5, end: 0.9 },
        { word: 'сука,', start: 2.0, end: 2.4 },
        { word: 'Блядь', start: 5.0, end: 5.3 },
        { word: 'хвіст', start: 20.5, end: 21.0 },   // у зоні перекриття: має відкинутись (крім останнього шматка)
      ],
      segments: [{ start: 0, end: 6, text: 'x', no_speech_prob: 0.01 }],
    }));
  });
});

server.listen(0, async () => {
  process.env.CV_GROQ_API = 'http://127.0.0.1:' + server.address().port;
  const clean = require(path.join(LIB, 'clean.js'));
  const { toolPaths } = require(path.join(LIB, 'tools.js'));
  const t = toolPaths('/tmp/cvhome');
  const work = path.join(FIX, 'work'); fs.rmSync(work, { recursive: true, force: true });
  const settings = { model: 'whisper-large-v3-turbo', language: 'uk', padBefore: 50, padAfter: 50, mild: false, customWords: '' };
  const waits = [];
  const t0 = Date.now();
  const a = await clean.analyze({ t, fetcher: fetch, key: 'test-key', settings, file: path.join(FIX, 'test.mkv'), workDir: work,
    onProgress: (d, n) => {}, onWait: (s) => waits.push(s) });
  console.log('chunks/calls', calls, 'waits', waits, 'words', a.transcript.words.length, 'hits', a.hits.length, 'in', Date.now() - t0, 'ms');
  // 50 с / 20 с = 3 шматки (+1 повтор після 429)
  assert.strictEqual(calls, 4);
  assert.deepStrictEqual(waits, [1]);
  // 3 шматки × (привіт, сука, блядь) + хвіст лише з останнього (40+20.5=60.5 > тривалості? залежить) - перевіримо хіти
  const hs = a.hits.map((h) => h.s);
  assert.deepStrictEqual(hs, [2, 5, 21, 24, 41, 44]);
  const keys = a.transcript.words.map((w) => w.s); assert.strictEqual(new Set(keys).size, keys.length, 'no duplicates');

  // повторний аналіз бере кеш - без запитів
  const before = calls;
  await clean.analyze({ t, fetcher: fetch, key: 'test-key', settings, file: path.join(FIX, 'test.mkv'), workDir: work });
  assert.strictEqual(calls, before, 'cache used');

  // вимикаємо один хіт і рендеримо
  a.hits[1].on = false;
  const prog = [];
  const r = await clean.render({ t, settings, file: path.join(FIX, 'test.mkv'), hits: a.hits, onProgress: (p) => prog.push(p) });
  console.log('out', r.out, 'intervals', r.intervals, 'progress steps', prog.length);
  assert(fs.existsSync(r.out));
  const info = await clean.probe(t, r.out);
  assert(info.hasVideo && info.vcodec === 'h264' && Math.abs(info.duration - 50) < 0.2, JSON.stringify(info));

  // перевіряємо гучність: у [2.0..2.4] тиша, у [5.0..5.3] звук (хіт вимкнено), поза - звук
  const { execFileSync } = require('child_process');
  const pcm = execFileSync('ffmpeg', ['-v', 'error', '-i', r.out, '-ac', '1', '-ar', '8000', '-f', 'f32le', 'pipe:1'], { maxBuffer: 1e8 });
  const f = new Float32Array(pcm.buffer, pcm.byteOffset, pcm.length / 4);
  const rms = (a, b) => { let s = 0, n = 0; for (let i = Math.floor(a * 8000); i < b * 8000; i++) { s += f[i] * f[i]; n++; } return Math.sqrt(s / n); };
  const v = { before: rms(1.0, 1.8), muted: rms(2.0, 2.4), disabled: rms(5.0, 5.3), muted2: rms(21.0, 21.4), after: rms(3, 4) };
  console.log('rms', v);
  assert(v.muted < 0.01, 'muted');
  assert(v.before > 0.05 && v.disabled > 0.05 && v.after > 0.05, 'not muted elsewhere');
  // межі: 1.9 с (до pad) - ще звук
  assert(rms(1.80, 1.92) > 0.05, 'no early cut');

  // режим «сигнал»
  const r2 = await clean.render({ t, settings: { ...settings, replaceWith: 'beep', cleanFormat: 'mkv' }, file: path.join(FIX, 'test.mkv'), hits: a.hits });
  assert(r2.out.endsWith('[clean].mkv'));
  // кодувальник падає (на місці вихідного файлу тека): зрозуміла помилка, без завислого декодера
  const { execFileSync: ex } = require('child_process');
  const EF = path.join(FIX, 'encfail'); fs.mkdirSync(EF, { recursive: true });
  fs.copyFileSync(path.join(FIX, 'clip.mp4'), path.join(EF, 'E.mp4'));
  fs.mkdirSync(path.join(EF, 'E [clean].part.mp4'));
  let msg = '';
  try { await clean.render({ t, settings, file: path.join(EF, 'E.mp4'), hits: [] }); } catch (e) { msg = e.message; }
  console.log('encoder failure:', msg.slice(0, 120));
  assert(/Не вдалося зібрати файл/.test(msg), 'encoder failure reported');
  await new Promise((r) => setTimeout(r, 800));
  const ps = ex('sh', ['-c', 'pgrep -x ffmpeg || true']).toString().trim();
  assert(!ps, 'no hanging ffmpeg: ' + ps);
  assert(!fs.existsSync(path.join(EF, 'E [clean].mp4')), 'no output');

  // файл без тривалості в контейнері
  ex('sh', ['-c', 'ffmpeg -v error -y -f lavfi -i "sine=frequency=500:duration=45" -c:a libopus -f webm pipe:1 > /tmp/live.webm']);
  const pr = await clean.probe(t, '/tmp/live.webm');
  console.log('live.webm probe duration', pr.duration);
  fs.rmSync(path.join(FIX, 'work2'), { recursive: true, force: true });
  const before2 = calls;
  const a2 = await clean.analyze({ t, fetcher: fetch, key: 'test-key', settings, file: '/tmp/live.webm', workDir: path.join(FIX, 'work2') });
  console.log('live.webm measured', a2.info.duration, 'chunks sent', calls - before2);
  assert(Math.abs(a2.info.duration - 45) < 0.5 && calls - before2 === 3);

  // близнюки: T.mkv і T.mp4 не перезаписують очищені версії одне одного
  const L = require(path.join(LIB, 'library.js'));
  fs.rmSync('/tmp/twins', { recursive: true, force: true }); fs.mkdirSync('/tmp/twins');
  fs.copyFileSync(path.join(FIX, 'test.mkv'), '/tmp/twins/T [id].mkv');
  fs.copyFileSync(path.join(FIX, 'clip.mp4'), '/tmp/twins/T [id].mp4');
  fs.copyFileSync(path.join(FIX, 'clip.mp4'), '/tmp/twins/Solo.mp4');
  const o1 = await clean.render({ t, settings, file: '/tmp/twins/T [id].mkv', hits: [] });
  const o2 = await clean.render({ t, settings, file: '/tmp/twins/T [id].mp4', hits: [] });
  const o3 = await clean.render({ t, settings, file: '/tmp/twins/Solo.mp4', hits: [] });
  console.log('twins ->', path.basename(o1.out), '|', path.basename(o2.out), '|', path.basename(o3.out));
  assert(o1.out !== o2.out && path.basename(o3.out) === 'Solo [clean].mp4');
  const sc = await L.scan('/tmp/twins');
  console.log('scan pairs', sc.map((x) => path.basename(x.path) + ' => ' + (x.clean && path.basename(x.clean))));
  assert(sc.length === 3 && sc.every((x) => x.clean));
  assert(await L.scan('/tmp/does-not-exist') === null);
  console.log('ALL OK');
  server.close();
});
