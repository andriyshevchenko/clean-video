// Моменти для шортсів: список із файлу має доходити до вікна чистим (межі в межах відео,
// без сміття й дублів), а рішення «беру / ні» й підрізані межі - лягати назад у файл,
// не гублячи в ньому нічого іншого.
const fs = require('fs');
const path = require('path');
const os = require('os');
const assert = require('assert');
const M = require(path.join(__dirname, '..', 'app', 'lib', 'moments'));

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cvmom-'));
const file = path.join(dir, M.FILE);
const write = (x, bom) => fs.writeFileSync(file, (bom ? '﻿' : '') + JSON.stringify(x));
const read = () => JSON.parse(fs.readFileSync(file, 'utf8'));

// немає файлу - порожній список, без помилки; збереження нічого не створює
assert.deepStrictEqual(M.load(dir, 100), { found: false, source: '', moments: [] });
assert.deepStrictEqual(M.save(dir, [{ id: 'x', verdict: 'ok' }], 100), []);
assert.ok(!fs.existsSync(file));

// нормалізація
const n = M.normalize([
  { id: 'a', cat: 'rage', s: 50, e: 80, title: 'x'.repeat(500), why: 'w', checked: 'frames' },
  { id: 'a', cat: 'weird', s: '10', e: '20' },          // дубль id, невідома категорія, числа рядками
  { s: 95, e: 130 },                                     // кінець за межами відео
  { s: 5, e: 6 },                                        // закороткий
  { s: 'x', e: 9 }, null, 'junk',                        // сміття
  { s: null, e: 30 }, { s: '', e: 30 }, { s: true, e: 30 },   // порожнє - не нуль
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
assert.deepStrictEqual(M.normalize([{ s: 1, e: 9, s0: null, e0: null }]).map((m) => [m.s0, m.e0]), [[1, 9]], 'null у s0/e0 - не нуль');
assert.strictEqual(M.normalize([{ s: 1, e: 9, verdict: 'maybe' }])[0].verdict, null);

// збереження: міняються лише verdict і межі, решта файлу - як була
write({ source: 'claude', extra: 1, moments: [
  { id: 'm1', cat: 'epic', s: 30, e: 70, title: 'Бій', score: 0.9, frames: [1, 2] },
  { id: 'short', s: 1, e: 2 },                 // вікно не показує, але у файлі лишається
  { id: 'late', s: 120, e: 130 },              // за межами відео - так само
] }, true);                                    // з BOM, як пише PowerShell
const first = M.load(dir, 100);
assert.strictEqual(first.found, true, 'BOM не заважає');
assert.strictEqual(first.source, 'claude');
assert.strictEqual(first.moments.length, 1);
const m = first.moments[0];
m.verdict = 'ok'; m.s = 28; m.e = 66;
M.save(dir, first.moments, 100);
let raw = read();
assert.strictEqual(raw.extra, 1);
assert.strictEqual(raw.moments.length, 3, 'приховані моменти не зникають');
assert.deepStrictEqual(raw.moments[0].frames, [1, 2]);
assert.strictEqual(raw.moments[0].score, 0.9);
assert.deepStrictEqual([raw.moments[0].s, raw.moments[0].e, raw.moments[0].s0, raw.moments[0].e0, raw.moments[0].verdict], [28, 66, 30, 70, 'ok']);
assert.ok(!fs.existsSync(file + '.tmp'));
const again = M.load(dir, 100).moments[0];
assert.deepStrictEqual([again.s, again.e, again.s0, again.e0, again.verdict], [28, 66, 30, 70, 'ok']);

// зняте рішення прибирається; неприпустимі межі не записуються
M.save(dir, [{ id: 'm1', verdict: null, s: 40, e: 41 }], 100);
raw = read();
assert.ok(!('verdict' in raw.moments[0]));
assert.deepStrictEqual([raw.moments[0].s, raw.moments[0].e], [28, 66]);

// файл тим часом переписав пошук: рішення лягають на свіжий список, а не затирають його старим
write({ moments: [{ id: 'm1', s: 30, e: 70 }, { id: 'new', s: 80, e: 95 }] });
M.save(dir, [{ id: 'm1', s: 30, e: 70, verdict: 'no' }], 100);
raw = read();
assert.strictEqual(raw.moments.length, 2);
assert.strictEqual(raw.moments[1].id, 'new');
assert.strictEqual(raw.moments[0].verdict, 'no');

// файл - просто масив моментів
write([{ s: 10, e: 20 }, { s: 30, e: 40 }]);
const arr = M.load(dir, 100);
assert.strictEqual(arr.moments.length, 2);
M.save(dir, [{ id: arr.moments[1].id, s: 30, e: 40, verdict: 'ok' }], 100);
assert.ok(Array.isArray(read()) && read()[1].verdict === 'ok');

fs.rmSync(dir, { recursive: true, force: true });
console.log('moments ok');
