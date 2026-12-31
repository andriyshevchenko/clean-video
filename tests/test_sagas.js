'use strict';
// Саги: назви, відео папки, перенесення зі старих версій, копія кадрів і журналу своєї моделі
const assert = require('assert'), fs = require('fs'), os = require('os'), path = require('path');
const S = require('../app/lib/sagas.js'), P = require('../app/lib/prep.js'), G = require('../app/lib/story.js').groupOf;
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'cv-saga-'));
(async () => {
  assert.deepStrictEqual([S.newId('Друга гра', new Set()), S.newId('Друга гра', new Set(['druhahra'])), S.newId('!!!', new Set()), S.newId('con', new Set()), S.newId('Video', new Set())], ['druhahra', 'druhahra2', 'saga', 'saga', 'saga']);
  // id саги має бути префіксом назв її записів без жодних змін
  const f = path.join(TMP, 'x 2026-12-14.mp4'); fs.writeFileSync(f, 'x');
  for (const n of ['Друга гра', 'Хроники одной жизни', 'S.T.A.L.K.E.R. 2', '123']) { const id = S.newId(n, new Set([S.newId(n, new Set())])); assert.strictEqual(G(P.makeVideoId(f, id, new Set())), id, n); }
  const old = new Date(Date.now() - 3600e3); fs.utimesSync(f, old, old);
  for (const n of ['b 10.mkv', 'b 2.mkv', 'нотатки.txt', '.прихований.mp4']) { fs.writeFileSync(path.join(TMP, n), 'x'); fs.utimesSync(path.join(TMP, n), old, old); }
  fs.writeFileSync(path.join(TMP, 'пишеться.mp4'), 'x'); fs.writeFileSync(path.join(TMP, 'порожнє.mp4'), ''); fs.utimesSync(path.join(TMP, 'порожнє.mp4'), old, old);
  const base = (l) => l.map((x) => path.basename(x));
  assert.deepStrictEqual(base(S.videosIn(TMP)).slice(0, 2), ['b 2.mkv', 'b 10.mkv']); assert.strictEqual(S.videosIn(path.join(TMP, 'нема')), null);
  assert.deepStrictEqual(base(S.fresh(TMP, [f])), ['b 2.mkv', 'b 10.mkv'], 'known, unfinished and empty files are not new');
  // стара версія: кожна група - сага, папка - та, де більшість відео; вдруге нічого не додається
  const ev = (id, d, t) => ({ id, source: path.join(TMP, d, id + '.mp4'), createdAt: t }), list = [ev('da_2026-01-01_01', 'a', 5), ev('da_2026-01-01_02', 'b', 3), ev('da_2026-01-01_03', 'b', 4), ev('me_2026-01-01_01', 'c', 9)], sagas = [];
  assert(S.sync(sagas, list)); assert.deepStrictEqual(sagas.map((s) => [s.id, path.basename(s.folder), s.createdAt]), [['da', 'b', 3], ['me', 'c', 9]]);
  sagas[0].hidden = true; assert(!S.sync(sagas, list) && sagas.length === 2);
  // друга сага з тієї ж папки: кадри й журнал лише своєї моделі
  const A = path.join(TMP, 'A'), B = path.join(TMP, 'B'), put = (p) => { fs.mkdirSync(path.dirname(path.join(A, p)), { recursive: true }); fs.writeFileSync(path.join(A, p), '{}'); };
  assert.strictEqual(await S.copyTwin(A, B, 'm'), false);
  for (const p of ['manifest.json', 'audio.opus', 'events.json', '.preview.mp4', 'frames/1.jpg', 'logs/m.json', 'logs/other.json', '.state/config.json', '.state/seg0.json', '.state/ai-m-v2/0.json', '.state/ai-other-v2/0.json', '.state/clips/1.mp4']) put(p);
  assert.strictEqual(await S.copyTwin(A, B, 'm'), true);
  const walk = (d) => fs.readdirSync(d, { withFileTypes: true }).flatMap((x) => (x.isDirectory() ? walk(path.join(d, x.name)) : [path.relative(B, path.join(d, x.name)).replace(/\\/g, '/')])).sort();
  assert.deepStrictEqual(walk(B), ['.state/ai-m-v2/0.json', '.state/config.json', '.state/seg0.json', 'audio.opus', 'frames/1.jpg', 'logs/m.json', 'manifest.json']);
  assert.deepStrictEqual([S.hasModel(A, 'm'), S.hasModel(A, 'zz'), S.hasModel('/немає', 'm')], [1, 0, 0]); assert.strictEqual(await S.copyTwin(A, B, 'm'), false, 'never over existing data');
  assert.strictEqual(fs.statSync(path.join(B, 'frames/1.jpg')).nlink, 2, 'frames are shared, not doubled'); assert(!fs.existsSync(B + '.part'));
  // перервана копія: нічого наполовину готового, наступна спроба - з початку
  const D = path.join(TMP, 'D'), cf = fs.promises.copyFile; fs.promises.copyFile = async (a, b) => { if (/ai-m-v2/.test(a)) throw Object.assign(new Error('ENOSPC'), { code: 'ENOSPC' }); return cf(a, b); };
  await assert.rejects(S.copyTwin(A, D, 'm'), /ENOSPC/); assert(!fs.existsSync(D)); fs.promises.copyFile = cf; assert(await S.copyTwin(A, D, 'm')); assert(fs.existsSync(path.join(D, '.state/ai-m-v2/0.json')));
  // файл саг: зіпсований - з копії, а не з нуля
  const F = path.join(TMP, 'sagas.json'); assert.deepStrictEqual(S.load(F), []);
  fs.writeFileSync(F, '[{"id":"a"'); fs.writeFileSync(F + '.bak', '[{"id":"b"}]'); assert.deepStrictEqual(S.load(F), [{ id: 'b' }]); assert(fs.readdirSync(TMP).some((x) => /^sagas\.json\.bad-/.test(x)));
  fs.writeFileSync(F, '[{"id":"a"}]'); assert.deepStrictEqual(S.load(F), [{ id: 'a' }]);
  fs.rmSync(TMP, { recursive: true, force: true }); console.log('sagas ok');
})().catch((e) => { console.error(e); process.exit(1); });
