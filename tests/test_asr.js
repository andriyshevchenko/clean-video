// Будь-який сервіс розпізнавання з протоколом OpenAI: адреса з налаштувань, два способи попросити час слів
// (масив як в OpenAI/Groq/DeepInfra і рядок «word,segment» як у Fireworks), слова з полем text, «Перевірити».
delete process.env.CV_GROQ_API;
const http = require('http');
const fs = require('fs');
const path = require('path');
const assert = require('assert');
const groq = require(path.join(__dirname, '..', 'app', 'lib', 'groq.js'));
const SAMPLE = path.join(__dirname, '..', 'app', 'assets', 'asr-check.flac');

const seen = [];
// /a - як OpenAI (масив), /c - як Fireworks (лише рядок), /t - слова з полем text, /n - без слів узагалі, /k - 401
const server = http.createServer((req, res) => {
  const b = []; req.on('data', (c) => b.push(c)); req.on('end', () => {
    const body = Buffer.concat(b).toString('latin1');
    const arr = /name="timestamp_granularities\[\]"\r\n\r\nword/.test(body);
    const csv = /name="timestamp_granularities"\r\n\r\nword,segment/.test(body);
    const kind = req.url.split('/')[1];
    seen.push({ kind, arr, csv, url: req.url, auth: req.headers.authorization });
    if (kind === 'k') { res.writeHead(401); return res.end('{"error":"bad key"}'); }
    // /b - як Fireworks, але масив відкидає з 400
    if (kind === 'b' && !csv) { res.writeHead(400); return res.end('{"error":"invalid timestamp_granularities"}'); }
    const ok = (kind === 'a' && arr) || ((kind === 'c' || kind === 'b') && csv) || kind === 't';
    const j = { text: 'one two three', language: 'english', segments: [{ start: 0, end: 2, text: 'one two three' }] };
    if (ok) j.words = kind === 't' ? [{ text: 'one', start: 0.1, end: 0.4 }] : [{ word: 'one', start: 0.1, end: 0.4 }];
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify(j));
  });
});

(async () => {
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const base = (k) => `http://127.0.0.1:${server.address().port}/${k}`;
  const f = (u, i) => fetch(u, i);

  // адреса: зайвий «/» і «/audio/transcriptions» у кінці прибираються
  groq.setBase(base('a') + '/audio/transcriptions/');
  assert.strictEqual(groq.base(), base('a'));
  let r = await groq.transcribe(f, 'K1', SAMPLE, { model: 'm' });
  assert.deepStrictEqual(r.words, [{ word: 'one', start: 0.1, end: 0.4 }]);
  assert.strictEqual(seen.at(-1).url, '/a/audio/transcriptions'); assert.strictEqual(seen.at(-1).auth, 'Bearer K1');

  // як Fireworks: перший запит масивом без слів -> другий рядком; далі одразу рядком
  groq.setBase(base('c'));
  seen.length = 0;
  r = await groq.transcribe(f, 'K', SAMPLE, { model: 'whisper-v3' });
  assert.strictEqual(r.words.length, 1);
  assert.deepStrictEqual(seen.map((x) => [x.arr, x.csv]), [[true, false], [false, true]]);
  seen.length = 0;
  await groq.transcribe(f, 'K', SAMPLE, { model: 'whisper-v3' });
  assert.deepStrictEqual(seen.map((x) => [x.arr, x.csv]), [[false, true]], 'dialect remembered');

  // 400 на масив -> рядок
  groq.setBase(base('b'));
  r = await groq.transcribe(f, 'K', SAMPLE, { model: 'whisper-v3' });
  assert.strictEqual(r.words.length, 1);

  // завдання, що вже йде, лишається на своєму сервісі: адресу змінили - запит іде на стару
  groq.setBase(base('a'));
  const pinned = groq.cred('K2');
  groq.setBase(base('k'));
  seen.length = 0;
  r = await groq.transcribe(f, pinned, SAMPLE, { model: 'm' });
  assert.strictEqual(seen[0].url, '/a/audio/transcriptions'); assert.strictEqual(seen[0].auth, 'Bearer K2');
  // без моделі - перша модель сервісу (а не модель Groq для чужого сервісу)
  groq.setBase('https://api.deepinfra.com/v1/openai');
  assert.strictEqual(groq.preset().models[0], 'openai/whisper-large-v3');

  // слова з полем text замість word
  groq.setBase(base('t'));
  r = await groq.transcribe(f, 'K', SAMPLE, {});
  assert.deepStrictEqual(r.words[0], { word: 'one', start: 0.1, end: 0.4 });

  // сервіс без часу слів: розпізнавання - зрозуміла помилка, «Перевірити» - не ок
  groq.setBase(base('n'));
  await assert.rejects(groq.transcribe(f, 'K', SAMPLE, { model: 'x' }), (e) => e.kind === 'http' && /час кожного слова/.test(e.message));
  let v = await groq.verifyKey(f, 'K', { model: 'x', sample: SAMPLE });
  assert(!v.ok && /без часу кожного слова/.test(v.message), v.message);

  // «Перевірити» на справжньому: ок і з ім'ям сервісу (тут - адреса)
  groq.setBase(base('a'));
  v = await groq.verifyKey(f, 'K', { model: 'm', sample: SAMPLE });
  assert(v.ok && /127\.0\.0\.1/.test(v.message), v.message);
  groq.setBase(base('k'));
  v = await groq.verifyKey(f, 'K', { model: 'm', sample: SAMPLE });
  assert(!v.ok && /401/.test(v.message), v.message);
  await assert.rejects(groq.transcribe(f, 'K', SAMPLE, {}), (e) => e.kind === 'auth');

  // заготовки: ім'я сервісу в повідомленнях і найточніша модель для каналів
  groq.setBase('https://api.deepinfra.com/v1/openai/');
  assert.strictEqual(groq.name(), 'DeepInfra');
  assert.strictEqual(groq.preset().best, 'openai/whisper-large-v3');
  assert.strictEqual(groq.preset('https://api.groq.com/openai/v1').best, 'whisper-large-v3');
  assert.strictEqual(groq.preset('http://localhost:8000/v1'), null);
  // перевірочний звук - справжній FLAC (з ним сервіс перевіряється так само, як у роботі)
  assert.strictEqual(fs.readFileSync(SAMPLE).subarray(0, 4).toString(), 'fLaC');

  server.close();
  console.log('asr ok');
})().catch((e) => { console.error(e); process.exit(1); });
