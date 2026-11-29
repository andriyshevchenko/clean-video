// Звук із пропусками в часових мітках (буває в записах трансляцій): приглушення має збігатися з тим,
// що чути в плеєрі, а розпізнане старими версіями - переводитись у шкалу плеєра без нових запитів до Groq.
process.env.CV_CHUNK = '20';
process.env.CV_TOOLS = 'system';
const http = require('http');
const fs = require('fs');
const path = require('path');
const os = require('os');
const assert = require('assert');
const { execFileSync } = require('child_process');
const LIB = path.join(__dirname, '..', 'app', 'lib');
const FIX = fs.mkdtempSync(path.join(os.tmpdir(), 'cvtl-'));

// 70 с звуку: короткі сигнали «замість матів»; після кожних 15 с звуку - пропуск 1.5 с у мітках
const SR = 16000, DUR = 70, GAP = 1.5, EVERY = 15;
const beeps = []; for (let x = 3.3; x < DUR - 2; x += 4.7) beeps.push(+x.toFixed(3));
const a = new Int16Array(DUR * SR);
for (const b of beeps) for (let i = 0; i < 0.2 * SR; i++) a[Math.floor(b * SR) + i] = Math.round(16000 * Math.sin(2 * Math.PI * 1000 * i / SR));
fs.writeFileSync(path.join(FIX, 'b.raw'), Buffer.from(a.buffer));
const player = (x) => x + Math.floor(x / EVERY) * GAP;   // коли сигнал чути в плеєрі
const ff = (args) => execFileSync('ffmpeg', ['-v', 'error', '-y', ...args], { maxBuffer: 1e9 });
ff(['-f', 's16le', '-ar', String(SR), '-ac', '1', '-i', path.join(FIX, 'b.raw'), '-af', `aresample=48000,asetpts='PTS+floor(T/${EVERY})*${GAP}/TB'`,
  '-c:a', 'libopus', '-b:a', '48k', '-ac', '2', path.join(FIX, 'g.webm')]);
ff(['-f', 'lavfi', '-i', `color=c=gray:size=64x36:rate=25:duration=${DUR + 8}`, '-c:v', 'libx264', '-preset', 'ultrafast', path.join(FIX, 'v.mp4')]);
const FILE = path.join(FIX, 'G.mkv');
ff(['-i', path.join(FIX, 'v.mp4'), '-i', path.join(FIX, 'g.webm'), '-map', '0:v', '-map', '1:a', '-c', 'copy', '-shortest', FILE]);

// «Whisper»: кожен гучний відрізок - слово «сука» з часом відносно початку надісланого звуку
function detectBeeps(flacOrPcm) {
  const pcm = execFileSync('ffmpeg', ['-v', 'error', '-i', flacOrPcm, '-f', 's16le', '-ac', '1', '-ar', '16000', 'pipe:1'], { maxBuffer: 1e9 });
  const s = new Int16Array(pcm.buffer, pcm.byteOffset, pcm.length / 2), words = [];
  let on = -1;
  for (let k = 0; k < s.length; k += 80) {
    let e = 0; for (let j = k; j < k + 80 && j < s.length; j++) e += s[j] * s[j];
    const loud = Math.sqrt(e / 80) > 3000;
    if (loud && on < 0) on = k;
    if (!loud && on >= 0) { words.push({ word: 'сука', start: on / 16000, end: k / 16000 }); on = -1; }
  }
  return words;
}
let calls = 0;
const server = http.createServer((req, res) => {
  const ch = []; req.on('data', (c) => ch.push(c)); req.on('end', () => {
    calls++;
    const body = Buffer.concat(ch), i = body.indexOf('fLaC'), end = body.lastIndexOf(Buffer.from('\r\n--'));
    const f = path.join(FIX, 'req.flac'); fs.writeFileSync(f, body.subarray(i, end));
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ words: detectBeeps(f), language: 'russian' }));
  });
});

const pcmPlayer = (f) => {   // як чує плеєр: пропуски в мітках - тиша
  const b = execFileSync('ffmpeg', ['-v', 'error', '-i', f, '-map', '0:a:0', '-af', 'aresample=async=1:first_pts=0', '-ac', '1', '-ar', '8000', '-f', 'f32le', 'pipe:1'], { maxBuffer: 1e9 });
  return new Float32Array(b.buffer, b.byteOffset, b.length / 4);
};
const rms = (p, s, e) => { let q = 0, n = 0; for (let i = Math.floor(s * 8000); i < e * 8000 && i < p.length; i++) { q += p[i] * p[i]; n++; } return Math.sqrt(q / Math.max(1, n)); };
const maxErr = (hits) => Math.max(...hits.map((h) => Math.min(...beeps.map((b) => Math.abs(h.s - player(b))))));

server.listen(0, async () => {
  process.env.CV_GROQ_API = 'http://127.0.0.1:' + server.address().port;
  const clean = require(path.join(LIB, 'clean.js'));
  const { toolPaths } = require(path.join(LIB, 'tools.js'));
  const t = toolPaths('/tmp/cvhome');
  const settings = { padBefore: 60, padAfter: 60, cleanFormat: 'mp4' };

  const g = await clean.audioGaps(t, FILE);
  console.log('gaps', g.gaps.length, g.gaps.slice(0, 2));
  assert.strictEqual(g.gaps.length, Math.floor((DUR - 0.001) / EVERY));
  assert(g.gaps.every(([, len]) => Math.abs(len - GAP) < 0.02));

  // 1. свіжий аналіз
  const w1 = path.join(FIX, 'w1');
  const r1 = await clean.analyze({ t, fetcher: fetch, key: 'k', settings, file: FILE, workDir: w1 });
  console.log('fresh: hits', r1.hits.length, 'of', beeps.length, 'max error', maxErr(r1.hits).toFixed(3));
  assert.strictEqual(r1.hits.length, beeps.length);
  assert(maxErr(r1.hits) < 0.03, 'analysis matches player time');

  // 2. готовий файл: у плеєрі не чути жодного сигналу, а звук іде синхронно з відео
  const out = await clean.render({ t, settings, file: FILE, hits: r1.hits });
  const po = pcmPlayer(out.out), ps = pcmPlayer(FILE);
  const heardSrc = beeps.filter((b) => rms(ps, player(b) + 0.03, player(b) + 0.17) > 0.05).length;
  const heardOut = beeps.filter((b) => rms(po, player(b) + 0.03, player(b) + 0.17) > 0.05).length;
  let loud = 0, on = false;
  for (let i = 0; i + 80 <= po.length; i += 80) { let q = 0; for (let j = i; j < i + 80; j++) q += po[j] * po[j]; const l = Math.sqrt(q / 80) > 0.05; if (l && !on) loud++; on = l; }
  console.log('source heard', heardSrc, '| clean heard at player time', heardOut, '| any loud spots in clean', loud);
  assert.strictEqual(heardSrc, beeps.length);
  assert.strictEqual(heardOut, 0);
  assert.strictEqual(loud, 0);
  const dur = (s) => Number(execFileSync('ffprobe', ['-v', 'error', '-select_streams', s, '-show_entries', 'stream=duration', '-of', 'csv=p=0', out.out]).toString());
  console.log('clean durations: video', dur('v:0'), 'audio', dur('a:0'));
  assert(Math.abs(dur('v:0') - dur('a:0')) < 0.2, 'audio not shortened against video');

  // 3. кеш розпізнавання старих версій («склеєна» шкала, без tl) - переводиться без запитів
  const w2 = path.join(FIX, 'w2'); fs.mkdirSync(w2);
  const st = fs.statSync(FILE), src = `${st.size}:${Math.round(st.mtimeMs)}`;
  const n = Math.ceil(r1.info.duration / 20);
  const oldWords = [];
  for (let k = 0; k < n; k++) {
    const from = Math.max(0, k * 20 - 1), flac = path.join(FIX, `old_${k}.flac`);
    const args = ['-ss', String(from)]; if (k < n - 1) args.push('-t', String((k + 1) * 20 + 2 - from));
    ff([...args, '-i', FILE, '-map', '0:a:0', '-vn', '-ac', '1', '-ar', '16000', '-sample_fmt', 's16', '-c:a', 'flac', flac]);   // як було до 0.4.1
    const words = detectBeeps(flac);
    fs.writeFileSync(path.join(w2, `asr_${k}.json`), JSON.stringify({ model: 'whisper-large-v3-turbo', lang: 'auto', prompt: '', chunk: 20, from, src, words }));
    const lo = k * 20, hi = k === n - 1 ? Infinity : (k + 1) * 20;
    for (const w of words) { const s = from + w.start, e = from + w.end; if ((s + e) / 2 >= lo && (s + e) / 2 < hi) oldWords.push({ w: w.word, s: +s.toFixed(3), e: +e.toFixed(3) }); }
  }
  const oldHits = clean.detect(oldWords, settings);
  console.log('old version error', maxErr(oldHits).toFixed(2), 's');
  assert(maxErr(oldHits) > 1, 'old timeline really is off');
  const before = calls;
  const r2 = await clean.analyze({ t, fetcher: fetch, key: 'k', settings, file: FILE, workDir: w2 });
  console.log('from old cache: calls', calls - before, 'max error', maxErr(r2.hits).toFixed(3));
  assert.strictEqual(calls, before, 'no new Groq requests');
  assert(maxErr(r2.hits) < 0.03);

  // 4. старі transcript.json/hits.json (вимкнений хіт і доданий вручну зберігаються)
  const w3 = path.join(FIX, 'w3'); fs.mkdirSync(w3);
  oldHits[2].on = false;
  // доданий вручну в старій версії: час брався зі слова, тобто теж зі «склеєної» шкали
  const manual = { ...oldWords.find((w) => w.s > 40), i: 99, kind: 'manual', on: true };
  fs.writeFileSync(path.join(w3, 'transcript.json'), JSON.stringify({ duration: r1.info.duration, words: oldWords }));
  fs.writeFileSync(path.join(w3, 'hits.json'), JSON.stringify([...oldHits, manual]));
  const m = await clean.migrateTimeline({ t, file: FILE, workDir: w3 });
  const mh = JSON.parse(fs.readFileSync(path.join(w3, 'hits.json'), 'utf8'));
  const auto = mh.filter((h) => h.kind !== 'manual');
  console.log('migrated', m, 'max error', maxErr(auto).toFixed(3));
  assert(m.changed && maxErr(auto) < 0.03);
  assert.strictEqual(auto[2].on, false);
  const mm = mh.find((h) => h.kind === 'manual');
  assert(Math.min(...beeps.map((b) => Math.abs(mm.s - player(b)))) < 0.03 && mm.on, 'manual hit converted too');
  // два одночасні виклики (подвійний клік) не зсувають двічі
  const w5 = path.join(FIX, 'w5'); fs.mkdirSync(w5);
  fs.writeFileSync(path.join(w5, 'transcript.json'), JSON.stringify({ duration: r1.info.duration, words: oldWords }));
  fs.writeFileSync(path.join(w5, 'hits.json'), JSON.stringify(clean.detect(oldWords, settings)));
  await Promise.all([clean.migrateTimeline({ t, file: FILE, workDir: w5 }), clean.migrateTimeline({ t, file: FILE, workDir: w5 })]);
  assert(maxErr(JSON.parse(fs.readFileSync(path.join(w5, 'hits.json'), 'utf8'))) < 0.03, 'no double shift');
  // зупинка під час читання файлу: нічого не записано, наступного разу переведеться
  const w6 = path.join(FIX, 'w6'); fs.mkdirSync(w6);
  fs.writeFileSync(path.join(w6, 'transcript.json'), JSON.stringify({ duration: r1.info.duration, words: oldWords }));
  fs.writeFileSync(path.join(w6, 'hits.json'), JSON.stringify(clean.detect(oldWords, settings)));
  const ac = new AbortController(); ac.abort();
  let threw = false;
  try { await clean.migrateTimeline({ t, file: FILE, workDir: w6, signal: ac.signal }); } catch { threw = true; }
  assert(threw && !JSON.parse(fs.readFileSync(path.join(w6, 'transcript.json'), 'utf8')).tl, 'aborted: not marked converted');
  assert.strictEqual(await clean.migrateTimeline({ t, file: FILE, workDir: w3 }), null, 'only once');

  // 5. файл без пропусків: старі результати не змінюються
  const w4 = path.join(FIX, 'w4'); fs.mkdirSync(w4);
  const plain = path.join(FIX, 'plain.mkv');
  ff(['-f', 's16le', '-ar', String(SR), '-ac', '1', '-i', path.join(FIX, 'b.raw'), '-c:a', 'libopus', plain]);
  fs.writeFileSync(path.join(w4, 'transcript.json'), JSON.stringify({ words: [{ w: 'x', s: 5, e: 5.3 }] }));
  fs.writeFileSync(path.join(w4, 'hits.json'), JSON.stringify([{ s: 5, e: 5.3, on: true }]));
  const m4 = await clean.migrateTimeline({ t, file: plain, workDir: w4 });
  assert(m4 && !m4.changed);
  assert.deepStrictEqual(JSON.parse(fs.readFileSync(path.join(w4, 'hits.json'), 'utf8')), [{ s: 5, e: 5.3, on: true }]);

  // AAC (затримка кодувальника ~23 мс, у mkv - пакет без тривалості): це не зсув, тривоги немає
  for (const ext of ['m4a', 'mkv']) {
    const w = path.join(FIX, 'aac_' + ext); fs.mkdirSync(w);
    const f = path.join(FIX, 'aac.' + ext);
    ff(['-f', 's16le', '-ar', String(SR), '-ac', '1', '-i', path.join(FIX, 'b.raw'), '-c:a', 'aac', f]);
    fs.writeFileSync(path.join(w, 'transcript.json'), JSON.stringify({ words: [{ w: 'x', s: 30, e: 30.3 }] }));
    fs.writeFileSync(path.join(w, 'hits.json'), JSON.stringify([{ s: 30, e: 30.3, on: true }]));
    const m = await clean.migrateTimeline({ t, file: f, workDir: w });
    console.log('aac', ext, JSON.stringify(m));
    assert(m && !m.changed, 'no false alarm for AAC ' + ext);
  }
  console.log('ALL OK');
  server.close();
  fs.rmSync(FIX, { recursive: true, force: true });
});
