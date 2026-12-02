// Моменти для шортсів: список із файлу має доходити до вікна чистим (межі в межах відео,
// без сміття й дублів), а рішення «беру / ні» й підрізані межі - зберігатися й читатися назад.
const fs = require('fs');
const path = require('path');
const os = require('os');
const assert = require('assert');
const M = require(path.join(__dirname, '..', 'app', 'lib', 'moments'));

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cvmom-'));

// немає файлу - порожній список, без помилки
assert.deepStrictEqual(M.load(dir, 100), { found: false, source: '', moments: [] });

// нормалізація
const n = M.normalize([
  { id: 'a', cat: 'rage', s: 50, e: 80, title: 'x'.repeat(500), why: 'w', checked: 'frames' },
  { id: 'a', cat: 'weird', s: '10', e: '20' },          // дубль id, невідома категорія, числа рядками
  { s: 95, e: 130 },                                     // кінець за межами відео
  { s: 5, e: 6 },                                        // закороткий
  { s: 'x', e: 9 }, null, 'junk',                        // сміття
], 100);
assert.strictEqual(n.length, 3);
assert.deepStrictEqual(n.map((m) => m.s), [10, 50, 95], 'за часом');
assert.strictEqual(n[0].cat, 'funny');
assert.strictEqual(n[0].id, 'a_');
assert.strictEqual(n[1].title.length, 200);
assert.strictEqual(n[1].checked, 'frames');
assert.strictEqual(n[0].checked, 'text');
assert.strictEqual(n[2].e, 100);
assert.strictEqual(n[2].s0, 95, 'початкові межі запам\'ятовуються');
assert.strictEqual(n[0].verdict, null);

// збереження рішень і підрізаних меж
fs.writeFileSync(path.join(dir, M.FILE), JSON.stringify({ source: 'claude', moments: [{ id: 'm1', cat: 'epic', s: 30, e: 70, title: 'Бій' }] }));
const first = M.load(dir, 100);
assert.strictEqual(first.found, true);
assert.strictEqual(first.source, 'claude');
const m = first.moments[0];
m.verdict = 'ok'; m.s = 28; m.e = 66;
M.save(dir, first.moments, 100);
const again = M.load(dir, 100);
assert.strictEqual(again.source, 'claude', 'джерело списку не губиться');
assert.deepStrictEqual([again.moments[0].s, again.moments[0].e, again.moments[0].s0, again.moments[0].e0, again.moments[0].verdict], [28, 66, 30, 70, 'ok']);
assert.ok(!fs.existsSync(path.join(dir, M.FILE + '.tmp')));

// незнайоме рішення скидається
assert.strictEqual(M.normalize([{ s: 1, e: 9, verdict: 'maybe' }])[0].verdict, null);

fs.rmSync(dir, { recursive: true, force: true });
console.log('moments ok');
