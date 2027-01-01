'use strict';
// Shorts з хроніки: вибір моментів, тексти, правки, назви файлів, вертикальна збірка; публікація через Buffer (мок-сервер);
// кілька журналів на один запис.
const assert = require('assert');
const fs = require('fs'), os = require('os'), path = require('path'), http = require('http');
const { execFileSync } = require('child_process');
const C = require('../app/lib/clips.js'), S = require('../app/lib/story.js'), L = require('../app/lib/evlogs.js'), ai = require('../app/lib/ai.js');
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'cv-clips-'));
const h = (k, a, b, x = {}) => ({ hid: 'v1#' + k, video: 'v1', start_ms: a, end_ms: b, best_ms: (a + b) / 2, frame: null, title: 'Момент ' + k, why: 'бо', kind: 'fight', score: 5, ...x });

(async () => {
  const dg = { id: 'v1', duration_ms: 120000, highlights: [h(1, 0, 10000), h(2, 60000, 70000, { score: 9 }), h(3, 110000, 119000)] };
  const st = { overall: { title: 'T', logline: 'l', top: ['v1#2'] }, digests: [dg] }, ix = S.index([dg]), dur = new Map([['v1', 120000]]);

  // вибір: невідомі, повторні й без назви - геть; межі всередині відео, з запасом до і після
  const picks = C.cleanPicks({ shorts: [{ id: 'V1H2', seconds: 25, hook: 'Чи <виживу>?', title: 'Назва <b>', description: 'Опис > 1', hashtags: ['#stalker anomaly', 'gaming', '#Gaming', '!!'] }, { id: 'V1H2', title: 'x' }, { id: 'V9H1', title: 'x' }, { id: 'V1H1', title: '' }, { id: 'V1H3', seconds: 500, title: 'Кінець' }, null] }, ix, dur, [], 5, 'mid');
  assert.deepStrictEqual(picks.map((x) => [x.hid, x.title, x.tags]), [['v1#2', 'Назва b', '#stalkeranomaly #gaming'], ['v1#3', 'Кінець', '']]);
  assert(picks[0].start_ms >= 52000 && picks[0].end_ms <= 78000 && picks[0].end_ms - picks[0].start_ms === 25000, JSON.stringify(picks[0]));
  assert(picks[1].end_ms <= 120000 && picks[1].start_ms >= 102000);
  assert.strictEqual(picks[0].description, 'Опис  1');
  // той самий момент вдруге не беремо, навіть якщо з іншим журналом у нього інший номер
  assert.strictEqual(C.cleanPicks({ shorts: [{ id: 'V1H2', title: 'x' }] }, ix, dur, [{ hid: 'v1#77', video: 'v1', at_ms: [61000, 69000] }], 5, 'mid'), null);
  assert(C.cleanPicks({ shorts: [{ id: 'V1H1', title: 'x' }] }, ix, dur, [{ hid: 'v1#1', video: 'v1', at_ms: [61000, 69000] }], 5, 'mid'), 'same number, another moment - fine');
  assert.strictEqual(C.cleanPicks({}, ix, dur, [], 5, 'mid'), null);

  // правки: зіпсоване не ламає; назва порожньою не стає; не довше 3 хвилин
  const e = C.applyEdits(picks, [{ uid: picks[0].uid, start_ms: -5, end_ms: 9e9, title: ' ', description: 'a<b', tags: 'один, два', layout: 'хто', caption: null }, { uid: 'чужий' }, null], new Map([['v1', 600000]]));
  assert.deepStrictEqual([e[0].start_ms, e[0].end_ms, e[0].title, e[0].description, e[0].tags, e[0].layout, e[0].caption], [0, 180000, 'Назва b', 'ab', '#один #два', 'mid', 'Чи <виживу>?']);
  assert.strictEqual(e[1], picks[1]);
  assert.strictEqual(C.fullDescription(e[0]), 'ab\n\n#один #два');
  assert.deepStrictEqual(['Чи: виживу? "Так" #1...', 'con', '  ', 'a/b\\c'].map(C.fileName), ["Чи виживу 'Так' #1", 'Short con', 'Short', 'a b c']);

  // збірка: три види кадру, без звуку, 4:3; розмір і довжина точні
  const A = path.join(TMP, "а'б.mp4"), B = path.join(TMP, 'b.mkv'), out = path.join(TMP, 'Shorts');
  execFileSync('ffmpeg', ['-v', 'error', '-y', '-f', 'lavfi', '-i', 'testsrc2=s=640x360:r=30:d=12', '-f', 'lavfi', '-i', 'sine=d=12', '-c:v', 'libx264', '-preset', 'ultrafast', '-c:a', 'aac', '-shortest', A]);
  execFileSync('ffmpeg', ['-v', 'error', '-y', '-f', 'lavfi', '-i', 'testsrc=s=320x240:r=25:d=6', '-c:v', 'libx264', '-preset', 'ultrafast', B]);
  const fonts = ['Manrope.ttf', 'Unbounded.ttf'].map((x) => [x, fs.readFileSync(path.join(__dirname, '..', 'app', 'ui', 'fonts', x))]);
  const ro = { dir: TMP, out, ffmpeg: 'ffmpeg', ffprobe: 'ffprobe', fonts };
  const mk = (x) => ({ uid: x.title, video: 'v', start_ms: 2000, end_ms: 5000, caption: "Чи {виживу}: 100%, так'?", title: 'Один?', layout: 'mid', ...x });
  const items = [mk({}), mk({ layout: 'fill' }), mk({ layout: 'fit', caption: '', start_ms: 9000, end_ms: 14000 })];   // останній - за кінцем відео
  for (const [i, x] of items.entries()) {
    Object.assign(x, await C.render(ro, x, A, items.filter((y) => y !== x)));
    const p = await S.probeSource('ffprobe', path.join(out, x.file));
    assert(p.w === 1080 && p.h === 1920 && p.audio && Math.abs(p.duration_ms - (x.end_ms - x.start_ms)) < 80, i + JSON.stringify(p));
    assert(C.isFresh(x, A, out));
  }
  assert.deepStrictEqual(items.map((x) => x.file), ['Один.mp4', 'Один (2).mp4', 'Один (3).mp4']);
  const quiet = mk({ title: 'Тихий' }); Object.assign(quiet, await C.render(ro, quiet, B, items));
  assert((await S.probeSource('ffprobe', path.join(out, quiet.file))).audio, 'silent track added');
  // змінили назву - лише перейменування; змінили текст - нове відео замість старого
  const t0 = fs.statSync(path.join(out, 'Один.mp4')).mtimeMs; items[0].title = 'Два'; Object.assign(items[0], await C.render(ro, items[0], A, items.slice(1)));
  assert.deepStrictEqual([items[0].file, fs.statSync(path.join(out, 'Два.mp4')).mtimeMs, fs.existsSync(path.join(out, 'Один.mp4'))], ['Два.mp4', t0, false]);
  items[0].caption = 'Інше'; assert(!C.isFresh(items[0], A, out)); Object.assign(items[0], await C.render(ro, items[0], A, items.slice(1)));
  assert.deepStrictEqual(fs.readdirSync(out).sort(), ['Два.mp4', 'Один (2).mp4', 'Один (3).mp4', 'Тихий.mp4']);
  // оригінал прибрали: готовий Short лишається придатним; чужу назву не займаємо, навіть коли файлу вже немає
  assert(C.isFresh(items[0], '/немає.mp4', out)); assert.strictEqual((await C.render(ro, items[0], '/немає.mp4', items.slice(1))).file, 'Два.mp4');
  await assert.rejects(C.render(ro, { ...items[0], caption: 'x' }, '/немає.mp4'), /Не знайдено/);
  fs.rmSync(path.join(out, 'Тихий.mp4')); assert.strictEqual((await C.render(ro, mk({ title: 'Тихий' }), A, [quiet])).file, 'Тихий (2).mp4');

  // вибір через модель: текст від сервісу; уже зроблені моменти в запит не йдуть
  let sent = '';
  const srv = http.createServer((q, r) => { let b = ''; q.on('data', (c) => (b += c)); q.on('end', () => { sent = b; r.end(JSON.stringify({ choices: [{ message: { content: JSON.stringify({ shorts: [{ id: 'V1H1', title: 'Т' }] }) } }], usage: { cost: 0.1 } })); }); });
  await new Promise((r) => srv.listen(0, '127.0.0.1', r));
  const o = { url: `http://127.0.0.1:${srv.address().port}`, model: 'm', lang: 'uk', game: 'G' };
  const p1 = await C.pick(o, st, [picks[0]], { count: 2, wish: 'бої' });
  assert(p1.items.length === 1 && p1.usage.cost === 0.1 && !/V1H2 \(/.test(sent) && /V1H1 \(/.test(sent) && /бої/.test(sent));
  await assert.rejects(C.pick(o, st, [picks[0], picks[1], p1.items[0]], {}), /уже зроблено/);
  // момент вибрав користувач: лише він у запиті, і Short саме з нього, хоч би який номер назвала модель
  const hx = st.digests[0].highlights[1], w = await C.one(o, st, hx.hid, {});
  assert(w.item.hid === hx.hid && w.item.title === 'Т' && /V1H2 \(/.test(sent) && !/V1H1 \(/.test(sent), JSON.stringify(w.item));
  sent = ''; await assert.rejects(C.one(o, st, hx.hid, { skip: new Map([[hx.video, [[0, 9e9]]]]) }), /технічний/); assert.strictEqual(sent, '');
  srv.close();


  // ---- журнали: запис зі старої версії, де Xiaomi недороблений затер готовий журнал Gemini
  const d = path.join(TMP, 'da_1'), state = (m, n) => { for (let k = 0; k < n; k++) { const f = path.join(d, '.state', 'ai-' + ai.logId(m) + '-v2'); fs.mkdirSync(f, { recursive: true }); fs.writeFileSync(path.join(f, k + '.json'), JSON.stringify({ k, events: [{ t_start_ms: k * 60000, t_end_ms: k * 60000 + 5000, summary: m, tags: [], importance: 3 }], usage: { prompt: 1, completion: 1, cost: 0.5 } })); } };
  fs.mkdirSync(d); fs.writeFileSync(path.join(d, 'manifest.json'), JSON.stringify({ video_id: 'da_1', duration_ms: 180000, frames: [{ t_ms: 0, file: 'frames/000000000.jpg' }] }));
  state('google/gemini-4-carbon', 3); state('xiaomi/mimo-v2.6-pro', 1);
  fs.writeFileSync(L.main(d), JSON.stringify({ model: 'xiaomi/mimo-v2.6-pro', minutes_done: 1, minutes_total: 3, events: [{ t_start_ms: 0, summary: 'x' }] }));
  fs.writeFileSync(path.join(d, 'events.2026.bak.json'), JSON.stringify({ events: [{ t_start_ms: 1, summary: 'старий' }] }));
  const active = L.migrate(d), list = L.list(d);
  assert.strictEqual(active, 'google_gemini-4-carbon', 'the complete log stays the main one');
  assert.deepStrictEqual(list.map((x) => [x.id, x.model, x.events, x.done, x.total]).sort(), [['google_gemini-4-carbon', 'google/gemini-4-carbon', 3, 3, 3], ['imported-2026', null, 1, null, null], ['xiaomi_mimo-v2.6-pro', 'xiaomi/mimo-v2.6-pro', 1, 1, 3]]);
  const m = () => JSON.parse(fs.readFileSync(L.main(d), 'utf8'));
  assert(m().model === 'google/gemini-4-carbon' && m().usage.cost === 1.5);
  assert(L.activate(d, 'xiaomi_mimo-v2.6-pro') && m().model === 'xiaomi/mimo-v2.6-pro' && L.list(d).length === 3);
  assert.strictEqual(L.migrate(d) && L.list(d).length, 3, 'a repeated migration adds nothing');
  assert.strictEqual(L.add(d, { events: [] }, 'imported'), 'imported'); assert.strictEqual(L.add(d, { events: [] }, 'imported'), 'imported', 'same content - no copy'); L.remove(d, 'imported'); L.remove(d, '../events'); assert.strictEqual(L.list(d).length, 3); assert(fs.existsSync(L.main(d)));
  // розпізнати заново: попередній журнал поруч, відповіді відкладено, збирати їх назад ніхто не буде
  const sd = path.join(d, '.state'), g4 = 'google_gemini-4-carbon', was = L.read(d, g4); assert.strictEqual(L.setAside(d, g4), g4 + '-old');
  assert.deepStrictEqual([L.read(d, g4), L.read(d, g4 + '-old'), fs.existsSync(path.join(sd, 'ai-' + g4 + '-v2')), fs.existsSync(path.join(sd, 'ai-' + g4 + '-v2-old')), ai.savedModels(d).some((x) => x.id === g4)], [null, was, false, true, false]);
  assert.strictEqual(L.setAside(d, 'немає'), null);
  // журнали, складені запитом 0.7.37-0.7.38, видно
  const mix = (unknown) => { fs.writeFileSync(L.file(d, 'mix'), JSON.stringify({ events: [], minutes_total: 10, minutes_done: 10, technical_unknown: unknown, x: unknown.length })); return L.list(d).find((x) => x.id === 'mix').mixed; };
  assert.deepStrictEqual([mix([]), mix([0, 1, 2, 3, 4, 5, 6, 7, 8, 9])], [true, false]); L.remove(d, 'mix');
  assert.strictEqual(L.read(d, '../events'), null); assert.strictEqual(L.migrate(path.join(TMP, 'нема')), null);

  fs.rmSync(TMP, { recursive: true, force: true });
  console.log('clips ok');
})().catch((e) => { console.error(e); process.exit(1); });
