// Whisper «застрягає»: на довгому шматку замість пів хвилини мови - «Yo. Yo. Yo.», мати там не знайдені.
// Програма має помітити це, розпізнати відрізок ще раз окремо й знайти слова. І для відео, розпізнаного
// раніше (у кеші вже є «Yo»), - перепитати лише цей відрізок, а не все відео.
process.env.CV_CHUNK = '600';
process.env.CV_TOOLS = 'system';
const http = require('http');
const fs = require('fs');
const path = require('path');
const os = require('os');
const assert = require('assert');
const { execFileSync } = require('child_process');
const LIB = path.join(__dirname, '..', 'app', 'lib');
const FIX = fs.mkdtempSync(path.join(os.tmpdir(), 'cvloop-'));
const FILE = path.join(FIX, 'v.mkv');

const DUR = 240, BEEPS = [];
for (let x = 3.1; x < DUR - 1; x += 7.3) BEEPS.push(+x.toFixed(2));
const expr = BEEPS.map((b) => `between(t,${b},${(b + 0.3).toFixed(2)})`).join('+');
execFileSync('ffmpeg', ['-v', 'error', '-y', '-f', 'lavfi', '-i', `anoisesrc=d=${DUR}:a=0.02:r=48000`, '-f', 'lavfi', '-i', `sine=f=1000:r=48000:d=${DUR}`,
  '-filter_complex', `[1]volume='4*(${expr})':eval=frame[b];[0][b]amix=inputs=2:normalize=0`, '-c:a', 'libopus', FILE]);

// довгий запит (> 100 с): з 60-ї по 95-ту секунду - «Yo.»; короткий - як треба. mode 'always': застряє завжди
let mode = 'long';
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
  const dur = x.length / 16000;
  const filler = ['раз', 'два', 'три', 'чотири', 'пʼять'];
  for (let s = 0.5, n = 0; s < dur - 0.5; s += 1.1, n++) if (!words.some((w) => Math.abs(w.start - s) < 0.6)) words.push({ word: filler[n % 5], start: s, end: s + 0.3 });
  return { words: words.sort((a, b) => a.start - b.start), dur };
}
const loopIn = (words, a, b) => {
  const out = words.filter((w) => w.end < a || w.start > b);
  for (let s = a; s < b; s += 0.77) out.push({ word: 'Yo.', start: s, end: s + 0.5 });
  return out.sort((p, q) => p.start - q.start);
};
const server = http.createServer((req, res) => {
  const ch = []; req.on('data', (c) => ch.push(c)); req.on('end', () => {
    const body = Buffer.concat(ch);
    const i = body.indexOf('fLaC'), end = body.lastIndexOf(Buffer.from('\r\n--'));
    const f = path.join(FIX, `r${log.length}.flac`); fs.writeFileSync(f, body.subarray(i, end));
    let { words, dur } = detect(f); fs.rmSync(f);
    const lm = /name="language"\r\n\r\n(\w+)/.exec(body.toString('latin1'));
    if (dur <= 100 && mode === 'error') { log.push({ dur: +dur.toFixed(1), status: 400 }); res.writeHead(400, { 'content-type': 'application/json' }); return res.end('{"error":{"message":"bad"}}'); }
    if (dur > 100) words = loopIn(words, 60, 95);
    else if (mode === 'always') words = loopIn(words, 1, dur - 1);
    else if (mode === 'empty') words = [];
    log.push({ dur: +dur.toFixed(1), lang: lm && lm[1] });
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ language: 'russian', words, segments: [{ start: 0, end: dur, text: ' ...', no_speech_prob: 0.02 }] }));
  });
});

server.listen(0, async () => {
  process.env.CV_GROQ_API = 'http://127.0.0.1:' + server.address().port;
  const clean = require(path.join(LIB, 'clean.js'));
  const { toolPaths } = require(path.join(LIB, 'tools.js'));
  const t = toolPaths('/tmp/cvhome');
  const settings = { language: 'auto', padBefore: 50, padAfter: 50 };
  const found = (a) => BEEPS.filter((b) => a.hits.some((h) => Math.abs(h.s - b) < 0.15));
  const inLoop = BEEPS.filter((b) => b > 60 && b < 95);
  try {
    // 1. Новий аналіз: застрягання помічене й виправлене
    const w1 = path.join(FIX, 'w1');
    let a = await clean.analyze({ t, fetcher: fetch, key: 'k', settings, file: FILE, workDir: w1 });
    let f = found(a), yo = a.transcript.words.filter((w) => /yo/i.test(w.w)).length;
    console.log('new analysis | requests', JSON.stringify(log), '| found', f.length, 'of', BEEPS.length, '| "Yo" left', yo);
    assert(f.length === BEEPS.length && yo === 0, 'words inside the loop are found');
    assert(log.length === 2 && log[1].dur < 45 && log[1].lang === 'ru', 'only the loop is asked again, with the detected language');

    // 2. Відео, розпізнане до виправлення: у кеші «Yo». Перепитується лише відрізок
    const cache = path.join(w1, 'asr_0.json');
    const c = JSON.parse(fs.readFileSync(cache, 'utf8'));
    c.words = loopIn(c.words, 60 + c.from, 95 + c.from).map((w) => w); delete c.loopsChecked;
    fs.writeFileSync(cache, JSON.stringify(c));
    log.length = 0;
    a = await clean.analyze({ t, fetcher: fetch, key: 'k', settings, file: FILE, workDir: w1 });
    f = found(a);
    console.log('old cache | requests', JSON.stringify(log), '| found', f.length, 'of', BEEPS.length);
    assert(f.length === BEEPS.length && log.length === 1 && log[0].dur < 45, 'old cache: one short request fixes it');
    // і більше не перепитує
    log.length = 0;
    await clean.analyze({ t, fetcher: fetch, key: 'k', settings, file: FILE, workDir: w1 });
    assert.strictEqual(log.length, 0, 'fixed result is cached');

    // 3. Застрягає завжди: аналіз не падає, решта слів на місці, відрізок позначений як нерозпізнаний
    mode = 'always'; log.length = 0;
    a = await clean.analyze({ t, fetcher: fetch, key: 'k', settings, file: FILE, workDir: path.join(FIX, 'w3') });
    f = found(a);
    const c3 = JSON.parse(fs.readFileSync(path.join(FIX, 'w3', 'asr_0.json'), 'utf8'));
    console.log('always stuck | requests', log.length, '| found', f.length, '| unclear', JSON.stringify(c3.unclear));
    assert(f.length === BEEPS.length - inLoop.length && c3.unclear.length === 1 && log.length === 3, 'gives up cleanly after two tries');

    // 4. Повторний запит повернув порожнечу: це не «виправлення», лишаємо як було (нічого не губимо)
    mode = 'empty'; log.length = 0;
    a = await clean.analyze({ t, fetcher: fetch, key: 'k', settings, file: FILE, workDir: path.join(FIX, 'w4') });
    const yo4 = a.transcript.words.filter((w) => /yo/i.test(w.w)).length;
    f = found(a);
    console.log('empty retry | requests', log.length, '| "Yo" kept', yo4, '| found', f.length);
    assert(yo4 > 30 && f.length === BEEPS.length - inLoop.length, 'empty retry does not wipe words');

    // 5. Повторний запит не вдався (помилка): не позначаємо перевіреним - наступного разу спробує знову й виправить
    mode = 'error'; log.length = 0;
    const w5 = path.join(FIX, 'w5');
    await clean.analyze({ t, fetcher: fetch, key: 'k', settings, file: FILE, workDir: w5 });
    const c5 = JSON.parse(fs.readFileSync(path.join(w5, 'asr_0.json'), 'utf8'));
    mode = 'long'; log.length = 0;
    a = await clean.analyze({ t, fetcher: fetch, key: 'k', settings, file: FILE, workDir: w5 });
    console.log('failed retry | checked after error', c5.loopsChecked, '| next run requests', log.length, '| found', found(a).length);
    assert(c5.loopsChecked === false && log.length === 1 && found(a).length === BEEPS.length, 'a failed re-check is retried next time');

    // 6. Справжній повтор мату (8 разів «сука») - не застрягання: без зайвих запитів, усе глушиться
    assert.strictEqual(clean.findLoops(Array.from({ length: 10 }, (_, k) => ({ word: 'сука,', start: k * 0.7, end: k * 0.7 + 0.4 }))).length, 0);
    // 7. Whisper «повторив» підказку з матами на тиші - не глушимо; справжня коротка фраза з тими ж словами лишається
    const ws = (txt) => txt.split(' ').map((w, k) => ({ word: w, start: k, end: k + 0.5 }));
    const left = (txt) => clean.dropPromptEcho(ws(txt)).map((x) => x.word).join(' ');
    assert.strictEqual(left('Ну, блядь, короче. Блин, капец, писец. Да ну'), '');
    assert.strictEqual(left('привет Сука, блять, заебал уже, блядская хуйня пока'), 'привет пока');
    assert.strictEqual(left('ну блядь короче я пошёл, сука, блять, заебал уже'), 'ну блядь короче я пошёл, сука, блять, заебал уже');
    assert.strictEqual(left('Та ну нахуй, бля, це піздєц.'), '');
    console.log('ALL OK');
  } catch (e) { console.error(e); process.exitCode = 1; }
  finally { server.close(); fs.rmSync(FIX, { recursive: true, force: true }); }
});
