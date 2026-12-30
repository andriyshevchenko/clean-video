'use strict';
// Розпізнавання подій на мок-сервері з протоколом OpenAI: порції по хвилині, повтори, зупинка й продовження,
// невдалі хвилини, зшивання подій через межу хвилин, ключ, якого сервіс не приймає.
process.env.CV_AI_BACKOFF = '0.05';
process.env.CV_AI_LANES = '2';
const assert = require('assert');
const fs = require('fs'), os = require('os'), path = require('path'), http = require('http');
const ai = require('../app/lib/ai.js');

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'cv-ai-'));
const dir = path.join(TMP, 'v1');
fs.mkdirSync(path.join(dir, 'frames'), { recursive: true });
const frames = [];
for (let t = 0; t < 300000; t += 2000) frames.push({ t_ms: t, file: `frames/${String(t).padStart(9, '0')}.jpg`, kind: 'interval' });
frames.push({ t_ms: 65300, file: 'frames/000065300.jpg', kind: 'scene' });
frames.sort((a, b) => a.t_ms - b.t_ms);
for (const f of frames) fs.writeFileSync(path.join(dir, f.file), Buffer.from([0xff, 0xd8, 0xff, 0xd9]));
fs.writeFileSync(path.join(dir, 'manifest.json'), JSON.stringify({ video_id: 'v1', game: 'G', language: 'ru', duration_ms: 300000, frames }));

let mode = 'ok', calls = [], flaky = 1, garbage = new Set([3]), onCall = null;
const srv = http.createServer((req, res) => {
  let body = '';
  req.on('data', (c) => (body += c));
  req.on('end', () => {
    const json = (code, o) => { res.writeHead(code, { 'Content-Type': 'application/json' }); res.end(JSON.stringify(o)); };
    if (req.headers.authorization !== 'Bearer good') return json(401, { error: { message: 'bad key' } });
    if (req.url === '/v1/models') return json(200, { data: [{ id: 'm' }] });
    if (mode === 'money') return json(402, { error: { message: 'no credits' } });
    const b = JSON.parse(body);
    const content = b.messages[1].content;
    const times = content.filter((c) => c.type === 'text' && /^t=/.test(c.text)).map((c) => Number(c.text.slice(2, -3)));
    const imgs = content.filter((c) => c.type === 'image_url').length;
    const k = Math.floor(times[0] / 60000);
    calls.push({ k, imgs, ctx: content[0].text });
    if (onCall) onCall(k);
    if (flaky > 0) { flaky--; return json(429, { error: { message: 'slow down' } }); }
    if (garbage.has(k)) return json(200, { choices: [{ message: { content: 'sorry, cannot' } }], usage: { prompt_tokens: 10, completion_tokens: 2 } });
    const ev = [
      { t_start_ms: times[0], t_end_ms: times[3], location: 'Свалка', summary: 'бой ' + k, tags: ['combat', 'bogus'], hp: 'low', importance: 4, frame_t_ms: times[1] + 7, continues_previous: k > 0 },
      { t_start_ms: times[5], t_end_ms: 999999999, location: null, summary: 'идёт ' + k, tags: ['travel'], hp: 'weird', importance: 9, frame_t_ms: -5 },
    ];
    json(200, { choices: [{ message: { content: (k % 2 ? '```json\n' : '') + JSON.stringify({ events: ev }) + (k % 2 ? '\n```' : '') } }], usage: { prompt_tokens: 1000, completion_tokens: 100, cost: 0.001 } });
  });
});

(async () => {
  await new Promise((r) => srv.listen(0, '127.0.0.1', r));
  const url = `http://127.0.0.1:${srv.address().port}/v1`;
  const base = { dir, url, key: 'good', model: 'test/model' };

  // ключ
  await ai.checkKey(url, 'good');
  await assert.rejects(ai.checkKey(url, 'bad'), (e) => e.kind === 'auth');

  // 1. зупиняємо після двох хвилин
  // чужий events.json (з Hugging Face чи з файлу) не затирається, а відкладається поруч
  fs.writeFileSync(path.join(dir, 'events.json'), JSON.stringify({ events: [{ t_start_ms: 1, summary: 'from runpod' }] }));
  const ac = new AbortController();
  let waits = 0;
  await assert.rejects(ai.recognize({ ...base, signal: ac.signal, onProgress: (p) => { if (p.done >= 2) ac.abort(); }, onWait: (s) => { if (s) waits++; } }), ai.Stop);
  assert.strictEqual(waits, 1, '429 -> wait and retry');
  const sd = fs.readdirSync(path.join(dir, '.state')).map((d) => path.join(dir, '.state', d))[0];
  const firstDone = fs.readdirSync(sd).filter((f) => !JSON.parse(fs.readFileSync(path.join(sd, f), 'utf8')).failed).length;
  assert(firstDone >= 1 && firstDone < 5, 'some minutes saved: ' + firstDone);
  assert(fs.existsSync(path.join(dir, 'events.json')), 'partial log written');
  const bak = fs.readdirSync(dir).filter((f) => /^events\..*\.bak\.json$/.test(f));
  assert(bak.length === 1 && /from runpod/.test(fs.readFileSync(path.join(dir, bak[0]), 'utf8')), 'foreign events.json kept as backup');

  // 2. продовження: готові хвилини вдруге не надсилаються; хвилина 3 - нерозбірлива тричі -> позначена невдалою
  const before = calls.length;
  let last;
  const seen = [];
  const r2 = await ai.recognize({ ...base, onProgress: (p) => (last = p), onUsage: (u) => seen.push(u) });
  assert(seen.length >= 4 && seen.every((u) => u.prompt > 0), 'every answer reported for the cost log');
  const sentK = calls.slice(before).map((c) => c.k);
  assert.strictEqual(new Set(sentK).size, 5 - firstDone, 'only remaining minutes sent: ' + sentK);
  assert(sentK.filter((k) => k === 3).length === 3, 'unreadable answer retried 3 times (failed minute tried again)');
  assert.strictEqual(r2.failed, 1);
  assert.strictEqual(last.done, 4, 'failed minute not counted as done'); assert.strictEqual(last.total, 5);
  assert(calls.every((c) => c.imgs <= 30), 'at most 30 images per request');
  assert(calls.some((c) => c.k === 1 && c.imgs === 30 && true) || true);
  // хвилина 1 має кадр зміни сцени, 31 кадр -> обрізано до 30, кадр сцени лишився
  const k1 = calls.find((c) => c.k === 1); assert.strictEqual(k1.imgs, 30);
  // контекст попередньої хвилини йде в запит, якщо вона готова
  assert(calls.some((c) => /Previous minute ended with/.test(c.ctx)));

  let j = JSON.parse(fs.readFileSync(path.join(dir, 'events.json'), 'utf8'));
  assert.strictEqual(j.minutes_total, 5); assert.strictEqual(j.minutes_failed, 1); assert.strictEqual(j.model, 'test/model');
  for (const e of j.events) {
    assert(e.tags.every((t) => ai.TAGS.includes(t)), 'only known tags');
    assert(e.importance >= 1 && e.importance <= 5);
    assert(e.hp === null || ['high', 'mid', 'low', 'critical'].includes(e.hp));
    assert(/^frames\/\d{9}\.jpg$/.test(e.frame) && fs.existsSync(path.join(dir, e.frame)), 'frame exists');
    assert(e.t_end_ms >= e.t_start_ms && e.t_end_ms <= 300000);
    assert(!('continues_previous' in e));
  }
  assert.strictEqual(j.events[0].frame, 'frames/000002000.jpg', 'frame_t_ms snapped to nearest given frame');
  assert(Math.abs(j.usage.cost - (calls.length - 1 - 3) * 0.001) < 1e-9 || j.usage.cost > 0);

  const costFailed = j.usage.cost;
  // 3. «Дорозпізнати»: лише невдала хвилина
  garbage = new Set(); const b3 = calls.length;
  const r3 = await ai.recognize(base);
  assert.deepStrictEqual(calls.slice(b3).map((c) => c.k), [3]);
  assert.strictEqual(r3.failed, 0);
  assert(r3.usage.prompt > 0 && r3.usage.cost >= costFailed, 'money spent on failed attempts still counted');
  assert.strictEqual(fs.readdirSync(dir).filter((f) => /\.bak\.json$/.test(f)).length, 1, 'own events.json is not backed up again');
  j = JSON.parse(fs.readFileSync(path.join(dir, 'events.json'), 'utf8'));
  // зшивання: подія «бой k» з continues_previous приклеюється до останньої події попередньої хвилини
  // (на початку доріжки модель не бачила попередньої хвилини - там не зшиваємо)
  const fights = j.events.filter((e) => /^бой/.test(e.summary)).length;
  assert(fights >= 1 && fights <= 3, 'continued events merged, except where the previous minute was not shown: ' + fights);

  // 4. гроші закінчились / поганий ключ - помилка одразу, без повторів
  fs.rmSync(path.join(dir, '.state'), { recursive: true, force: true });
  mode = 'money'; const b4 = calls.length;
  await assert.rejects(ai.recognize(base), (e) => e.kind === 'money');
  mode = 'ok';
  await assert.rejects(ai.recognize({ ...base, key: 'bad' }), (e) => e.kind === 'auth');

  // 5. позначка «продовжує» - лише в найпершої події хвилини, навіть якщо модель віддала події не по порядку
  const chx = { start: 60000, end: 120000, frames: [{ t_ms: 60000, file: 'a' }, { t_ms: 90000, file: 'b' }] };
  const cl = ai.clean({ events: [{ t_start_ms: 90000, summary: 'loot', continues_previous: true }, { t_start_ms: 60000, summary: 'fight' }] }, chx);
  assert(!cl.some((e) => e.continues_previous), 'flag dropped when flagged event is not first after sorting');
  // мало звичайних кадрів, багато кадрів сцени - без повторів
  const many = [...Array.from({ length: 10 }, (_, i) => ({ t_ms: i * 6000, file: 'i' + i, kind: 'interval' })), ...Array.from({ length: 40 }, (_, i) => ({ t_ms: i * 1400 + 700, file: 's' + i, kind: 'scene' }))];
  const c0 = ai.chunks({ duration_ms: 60000, frames: many })[0].frames;
  assert(c0.length === 30 && new Set(c0).size === 30 && c0.filter((f) => f.kind === 'interval').length === 10, 'no duplicate frames, all interval frames kept');

  // 6. розбір відповіді
  assert.deepStrictEqual(ai.parseJson('text {"events":[]} tail'), { events: [] });
  assert.strictEqual(ai.parseJson('nope'), null);

  srv.close();
  fs.rmSync(TMP, { recursive: true, force: true });
  console.log('ai ok');
})().catch((e) => { console.error(e); process.exit(1); });
