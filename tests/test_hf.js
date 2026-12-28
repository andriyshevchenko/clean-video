// Hugging Face: створення приватного датасету, завантаження пачками, докачка після обриву (лише відсутні файли),
// manifest.json - останнім, повтор пачки після збою сервера, отримання events.json. Мок-сервер замість huggingface.co
const http = require('http');
const fs = require('fs');
const os = require('os');
const path = require('path');
const assert = require('assert');
process.env.CV_HF_BATCH = '3';
const hf = require(path.join(__dirname, '..', 'app', 'lib', 'hf.js'));

const store = new Map();   // шлях у датасеті -> розмір
let exists = false, created = null, commits = [], failNext = 0, blockAfter = Infinity;
const server = http.createServer((req, res) => {
  const b = []; req.on('data', (c) => b.push(c)); req.on('end', () => {
    const body = Buffer.concat(b).toString();
    const u = new URL(req.url, 'http://x');
    const json = (code, obj) => { res.writeHead(code, { 'content-type': 'application/json' }); res.end(JSON.stringify(obj)); };
    if (req.headers.authorization !== 'Bearer hf_good') return json(401, { error: 'Invalid user token' });
    if (u.pathname === '/api/whoami-v2') return json(200, { name: 'someone', auth: { type: 'access_token' } });
    if (u.pathname === '/api/datasets/me/frames' && req.method === 'GET') return exists ? json(200, { id: 'me/frames' }) : json(404, { error: 'not found' });
    if (u.pathname === '/api/repos/create') { const c = JSON.parse(body); if (c.name === 'missing') return json(404, { error: 'Repository not found' }); created = c; exists = true; return json(200, { url: 'x' }); }
    if (u.pathname === '/api/datasets/me/missing') return json(404, { error: 'not found' });
    const tree = /^\/api\/datasets\/me\/frames\/tree\/main\/(.+)$/.exec(u.pathname);
    if (tree) {
      const pre = decodeURIComponent(tree[1]) + '/';
      const items = [...store].filter(([p]) => p.startsWith(pre)).map(([p, size]) => ({ type: 'file', path: p, size, oid: 'x' }));
      return items.length ? json(200, items) : json(404, { error: 'Entry not found' });
    }
    if (/\/preupload\/main$/.test(u.pathname)) return json(200, { files: JSON.parse(body).files.map((f) => ({ path: f.path, uploadMode: 'regular' })) });
    if (/\/commit\/main$/.test(u.pathname)) {
      if (failNext > 0) { failNext--; return json(500, { error: 'server hiccup' }); }
      if (commits.length >= blockAfter) return;   // «обрив мережі»: відповіді немає
      const lines = body.split('\n').map((l) => JSON.parse(l));
      const files = lines.filter((l) => l.key === 'file').map((l) => [l.value.path, Buffer.from(l.value.content, 'base64').length]);
      for (const [p, n] of files) store.set(p, n);
      commits.push(files.map((f) => f[0]));
      return json(200, { commitOid: 'abc', commitUrl: 'x', success: true });
    }
    const dl = /^\/datasets\/me\/frames\/resolve\/main\/(.+)$/.exec(u.pathname);
    if (dl) {
      if (decodeURIComponent(dl[1]) === 'v1/events.json' && store.has('v1/events.json')) { res.writeHead(200, { 'content-type': 'application/json' }); return res.end('{"video_id":"v1","events":[{"t_start_ms":5000}]}'); }
      return json(404, { error: 'Entry not found' });
    }
    json(404, { error: 'no route ' + req.method + ' ' + u.pathname });
  });
});

(async () => {
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const hubUrl = `http://127.0.0.1:${server.address().port}`;
  const o = { hubUrl, useXet: false };
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cvhf-'));
  fs.mkdirSync(path.join(dir, 'frames')); fs.mkdirSync(path.join(dir, '.state'));
  for (let i = 0; i < 7; i++) fs.writeFileSync(path.join(dir, 'frames', String(i * 2000).padStart(9, '0') + '.jpg'), Buffer.alloc(100 + i, 1));
  fs.writeFileSync(path.join(dir, 'audio.opus'), Buffer.alloc(500, 2));
  fs.writeFileSync(path.join(dir, 'manifest.json'), '{"video_id":"v1"}');
  fs.writeFileSync(path.join(dir, '.state', 'seg0.json'), '{}');

  assert.strictEqual(await hf.whoami('hf_good', o), 'someone');
  await assert.rejects(hf.whoami('hf_bad', o));
  assert(hf.validRepo('someone/game-frames') && !hf.validRepo('x') && !hf.validRepo('a/b/c'));

  // розмір до завантаження
  const p0 = await hf.plan('hf_good', 'me/frames', dir, 'v1', o);
  assert.strictEqual(p0.files, 9); assert.strictEqual(p0.todo.length, 9);

  // перший запуск: після двох комітів «обрив мережі» -> зупиняємо
  blockAfter = 2;
  const ac = new AbortController();
  const waits = [];
  setTimeout(() => ac.abort(), 1500);
  await assert.rejects(hf.upload('hf_good', 'me/frames', dir, 'v1', { ...o, signal: ac.signal, onWait: (s) => waits.push(s) }), (e) => e instanceof hf.Stop || /abort/i.test(e.message));
  assert.deepStrictEqual(created, { name: 'frames', organization: 'me', type: 'dataset', private: true }.private ? created : null);
  assert(created && (created.private === true || created.visibility === 'private'), 'private dataset: ' + JSON.stringify(created));
  assert.strictEqual(store.size, 6, 'two batches of 3 uploaded before the break');
  assert(!store.has('v1/manifest.json'), 'manifest not uploaded yet');
  assert(![...store.keys()].some((k) => k.includes('.state')), 'service folders are not uploaded');

  // другий запуск: лише решта; збій сервера на першій пачці - повтор
  blockAfter = Infinity; failNext = 1;
  const before = commits.length;
  const prog = [];
  const r = await hf.upload('hf_good', 'me/frames', dir, 'v1', { ...o, onProgress: (x) => prog.push(x), onWait: (s) => waits.push(s) });
  assert.strictEqual(r.uploaded, 3); assert.strictEqual(store.size, 9);
  const last = commits[commits.length - 1];
  assert.strictEqual(last[last.length - 1], 'v1/manifest.json', 'manifest is the very last file');
  assert.strictEqual(commits.length - before, 1);
  assert(waits.length >= 1, 'waited after the server error');
  assert.deepStrictEqual(prog.at(-1), { sent: prog.at(-1).total, total: prog.at(-1).total, files: 3, filesTotal: 3 });
  assert(/datasets\/me\/frames\/tree\/main\/v1/.test(r.url));

  // ще раз: усе вже є - нічого не шлемо
  const n = commits.length;
  assert.strictEqual((await hf.upload('hf_good', 'me/frames', dir, 'v1', o)).uploaded, 0);
  assert.strictEqual(commits.length, n);

  // змінений файл (інший розмір) - перезавантажується
  fs.writeFileSync(path.join(dir, 'audio.opus'), Buffer.alloc(600, 2));
  assert.strictEqual((await hf.upload('hf_good', 'me/frames', dir, 'v1', o)).uploaded, 1);

  // поганий токен - зрозуміла помилка, без нескінченних повторів
  await assert.rejects(hf.upload('hf_bad', 'me/frames', dir, 'v1', o));

  // датасету немає й створити не можна (404 на створення) - помилка одразу, без нескінченних повторів
  const t1 = Date.now();
  await assert.rejects(hf.upload('hf_good', 'me/missing', dir, 'v1', o), /Hugging Face: 404/);
  assert(Date.now() - t1 < 5000);

  // events.json: ще немає -> null; є -> об'єкт
  assert.strictEqual(await hf.fetchEvents('hf_good', 'me/frames', 'v1', o), null);
  store.set('v1/events.json', 1);
  assert.strictEqual((await hf.fetchEvents('hf_good', 'me/frames', 'v1', o)).events[0].t_start_ms, 5000);

  server.close();
  fs.rmSync(dir, { recursive: true, force: true });
  console.log('hf ok');
})().catch((e) => { console.error(e); process.exit(1); });
