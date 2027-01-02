'use strict';
// «Проходження»: посилання моделі на події, кеш, межі кліпів, сценарій, правки, розмова, файли для монтажки.
// Склейка mp4 - коротким справжнім відео через ffmpeg.
process.env.CV_AI_BACKOFF = '0.02';
const assert = require('assert');
const fs = require('fs'), os = require('os'), path = require('path'), http = require('http');
const { execFileSync } = require('child_process');
const S = require('../app/lib/story.js');
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'cv-story-'));
const ev = (n, len = 20000) => Array.from({ length: n }, (_, i) => ({ t_start_ms: i * len, t_end_ms: (i + 1) * len, location: 'Кордон', summary: 'Подія ' + (i + 1), tags: ['combat'], importance: i % 5 + 1, frame: `frames/${String(i * len + 15000).padStart(9, '0')}.jpg` }));

(async () => {
  assert.strictEqual(S.groupOf('da_2026-12-14_01'), 'da'); assert.strictEqual(S.groupOf('дивне'), 'video');
  assert.deepStrictEqual([{ id: 'a_2026-01-01_10' }, { id: 'a_2026-01-01_02' }].sort(S.byOrder).map((x) => x.id), ['a_2026-01-01_02', 'a_2026-01-01_10']);

  // дайджест: номери поза журналом - у межі, без назви чи розділів - відкидаємо
  const E = ev(6);
  const raw = { title: 'T', summary: 'Досить довгий підсумок', chapters: [{ from: 0, to: 99, title: 'Усе', location: 'Кордон', summary: 's' }, { from: 'x', title: 'погане' }], close_calls: [{ event: 3, text: 'ледь' }, { event: null, text: 'x' }],
    highlights: [{ from: 5, to: 5, title: 'B', kind: 'fight', score: 9 }, { from: 2, to: 3, title: 'A', kind: 'невідомий', score: 99 }, { from: 1, to: 1 }] };
  const d = S.cleanDigest(raw, 'a_2026-01-01_01', E); d.duration_ms = 120000;
  assert.deepStrictEqual([d.chapters.length, d.chapters[0].start_ms, d.chapters[0].end_ms], [1, 0, 120000]);
  assert.deepStrictEqual(d.highlights.map((h) => [h.hid, h.title, h.kind, h.score, h.start_ms, h.end_ms]), [['a_2026-01-01_01#1', 'A', 'story', 10, 20000, 60000], ['a_2026-01-01_01#2', 'B', 'fight', 9, 80000, 100000]]);
  assert.strictEqual(d.highlights[1].best_ms, 95000, 'best moment comes from the thumbnail');
  assert.strictEqual(d.close_calls.length, 1);
  assert.strictEqual(S.cleanDigest({ summary: 'без розділів тут' }, 'x', E), null);

  // межі: навколо найкращого кадру, всередині моменту
  assert.deepStrictEqual(S.windowOf(d.highlights[1], 10), [89000, 99000]);
  assert.deepStrictEqual(S.windowOf(d.highlights[1], 500), [80000, 100000]);

  // сценарій: невідомі й повторні - геть, тизер можна повторити; задовгий - слабкі вимкнено
  const ix = S.index([d]), dur = new Map([['a_2026-01-01_01', 120000]]);
  const f = S.cleanFilm({ title: 'F', items: [{ type: 'clip', id: 'V1H2', seconds: 5, hook: true }, { type: 'title', text: 'Кордон' }, { type: 'clip', id: 'V1H1', seconds: 30 }, { type: 'clip', id: 'V1H2', seconds: 12 }, { type: 'clip', id: 'V1H2', seconds: 12 }, { type: 'clip', id: 'V9H1' }, null] }, ix, dur, 10);
  assert.deepStrictEqual(f.items.map((x) => x.type + (x.hook ? '*' : '')), ['clip*', 'title', 'clip', 'clip']);
  assert.strictEqual(S.cleanFilm({ items: [{ type: 'title', text: 'лише заставка' }] }, ix, dur, 10), null);
  const long = S.cleanFilm({ items: Array.from({ length: 2 }, (_, i) => ({ type: 'clip', id: 'V1H' + (i + 1), seconds: 40 })) }, ix, dur, 0.5);
  assert.deepStrictEqual(long.items.map((x) => !!x.off), [false, true], 'weakest clip off when too long');

  // правки: межі відео, зіпсовані дані не псують сценарій
  const [, t0, , c3] = f.items;
  const e1 = S.applyEdits(f, [{ uid: c3.uid, start_ms: -5, end_ms: 9e9, caption: 'x'.repeat(200) }, { uid: t0.uid, text: '' }, { uid: 'чужий' }, { uid: c3.uid }, null], dur);
  assert.deepStrictEqual([e1.items.length, e1.items[0].uid, e1.items[0].start_ms, e1.items[0].end_ms, e1.items[0].caption.length, e1.items[1].text], [2, c3.uid, 0, 120000, 90, 'Кордон'], 'matched by id, an empty title keeps its text');
  assert.deepStrictEqual([S.stdFps('60/1'), S.stdFps('30000/1001').toFixed(3), S.stdFps('1146/20', '60/1'), S.stdFps('1719/30', '1000/1')], [60, '29.970', 60, 60], 'variable frame rate snapped to a standard one');
  assert.strictEqual(S.applyEdits(f, [], dur), f);

  // розмова: позначки часу -> посилання; вигаданий час чи відео - просто текст
  assert.strictEqual(S.cleanAnswer('Ось [[V1 1:20]], [V1 0:05-0:09], [[V1 9:00:00]] і V1.', ix), 'Ось [[a_2026-01-01_01|80000]], [[a_2026-01-01_01|5000]], 9:00:00 і a_2026-01-01_01.');

  // хроніка: кеш по відео; зміна другого відео не змушує платити за перше
  let asked = [], bad = 1, sent = '', num = 0;
  const srv = http.createServer((q, r) => { let b = ''; q.on('data', (c) => (b += c)); q.on('end', () => {
    const m = JSON.parse(b).messages, one = /ONE recording/.test(m[0].content), chat = /You talk with a player/.test(m[0].content), add = /already written and read/.test(m[0].content);
    if (add) sent = m.map((x) => x.content).join('\n');
    asked.push(one ? /Recording (\d+)/.exec(m[1].content)[1] : chat ? 'chat' : add ? 'add' : 'all');
    const out = one ? raw : chat ? (/Full log of V1/.test(m[0].content) ? { answer: 'Так [[V1 0:20]]' } : { answer: '', need: ['V1'] }) : add ? { parts: [{ title: 'n' + (++num), videos: ['V1'], text: 'нове ' + num }], now: 'тепер ' + num, progress: [{ video: 'V1', text: 'п' }], top: ['V1H1'] } : { title: 'Усе', logline: 'l', parts: [{ title: 'p', videos: ['V1', 'V8'], text: 'історія' }], top: ['V1H2', 'V2H1', 'V5H5'] };
    r.writeHead(200, { 'Content-Type': 'application/json' });
    r.end(JSON.stringify({ choices: [{ message: { content: bad-- > 0 ? 'не JSON' : JSON.stringify(out) } }], usage: { prompt_tokens: 10, completion_tokens: 5, cost: 0.5 } }));
  }); });
  await new Promise((r) => srv.listen(0, '127.0.0.1', r));
  const videos = [{ id: 'a_2026-01-01_02', events: ev(6), duration_ms: 120000 }, { id: 'a_2026-01-01_01', events: E, duration_ms: 120000 }];
  const o = { dir: path.join(TMP, 'st'), url: `http://127.0.0.1:${srv.address().port}/v1`, key: 'k', model: 'm', lang: 'uk', videos };
  const st = await S.build(o);
  assert.deepStrictEqual(asked, ['1', '1', '2', 'all'], 'unreadable answer asked again, videos in order');
  assert.strictEqual(st.usage.cost, 2, 'failed answer is counted too');
  assert.deepStrictEqual(st.overall.top, ['a_2026-01-01_01#2', 'a_2026-01-01_02#1']);
  assert.deepStrictEqual(st.overall.parts[0].videos, ['a_2026-01-01_01']);
  asked = []; const again = await S.build(o);
  assert.deepStrictEqual([asked, again.usage.cost], [[], 0], 'nothing changed - nothing paid');
  // новий запис: лише його дайджест і його розділ; написане раніше - слово в слово
  videos.push({ id: 'a_2026-01-02_01', events: ev(5), duration_ms: 100000 }); const grown = await S.build(o);
  assert.deepStrictEqual(asked, ['3', 'add'], 'one new recording: its digest and its own chapters');
  assert.deepStrictEqual(grown.overall.parts.slice(0, st.overall.parts.length), st.overall.parts, 'old text untouched');
  assert.deepStrictEqual([grown.overall.parts.length, grown.overall.parts[1].videos, grown.overall.now, grown.overall.title, grown.videos.length], [2, ['a_2026-01-02_01'], 'тепер 1', 'Усе', 3]);
  assert(grown.overall.top.includes('a_2026-01-02_01#1') && grown.overall.top.includes('a_2026-01-01_01#2'), 'its best moments are added');
  assert(/історія/.test(sent) && !/== V2/.test(sent) && /continuation/.test(sent), 'the model gets the old text and only the new digest');
  // виправлений журнал: переписується лише його розділ
  videos[2].events = ev(4); asked = []; const fixed = await S.build(o);
  assert.deepStrictEqual([asked, fixed.overall.parts.length, fixed.overall.parts[1].text, fixed.overall.parts[0]], [['3', 'add'], 2, 'нове 2', st.overall.parts[0]]); assert(/PASSAGE \(write it again\)/.test(sent));
  // прибраний запис зникає разом зі своїм розділом, без запитів
  const third = videos.pop(); asked = []; const less = await S.build(o); assert.deepStrictEqual([asked, less.overall.parts.length, less.digests.length, less.overall.top.length], [[], 1, 2, 2]);
  videos.push(third); await S.build(o); assert.deepStrictEqual(asked, ['add'], 'back again: its digest is already paid'); videos.pop(); await S.build(o);
  asked = []; videos[0].events = ev(5); await S.build(o);
  assert.deepStrictEqual(asked, ['2', 'add'], 'only the changed video');
  // виправлений запис згадано у двох місцях: чужі розділи між ними лишаються слово в слово; попередня хроніка - поруч
  const J = path.join(o.dir, 'story.json'), j0 = JSON.parse(fs.readFileSync(J, 'utf8')), [i1, i2] = ['a_2026-01-01_01', 'a_2026-01-01_02'], mk = (t, v) => ({ title: t, videos: v, text: 'текст ' + t });
  const keep0 = fs.readFileSync(J, 'utf8'); j0.overall.parts = [mk('P1', [i1]), mk('P2', [i2]), mk('P3', [i2]), mk('P4', [i1])]; fs.writeFileSync(J, JSON.stringify(j0));
  videos[1].events = ev(3); asked = []; const mid = await S.build(o);
  assert.deepStrictEqual([asked, mid.overall.parts.map((x) => x.title).slice(1), mid.overall.parts.length], [['1', 'add'], ['P2', 'P3'], 3]); assert.deepStrictEqual(JSON.parse(fs.readFileSync(path.join(o.dir, 'story.prev.json'), 'utf8')), j0);
  // запис є в сазі, але зараз не читається: нічого не зникає і не оплачується; прибраний - зникає
  const away = videos.shift(); asked = []; const held = await S.build({ ...o, known: [i1, i2] }); assert.deepStrictEqual([asked, held.overall.parts.length, held.digests.length, held.videos.length], [[], 3, 2, 2]);
  const gone = await S.build({ ...o, known: [i1] }); assert.deepStrictEqual([asked, gone.overall.parts.length], [[], 1]); videos.unshift(away); videos[1].events = E; fs.writeFileSync(J, keep0);
  // мало журналів - модель бачить їх одразу; багато - спершу просить потрібне
  asked = []; const c1 = await S.chat(o, st, () => E, [], 'Як?');
  assert.deepStrictEqual([asked, c1.answer], [['chat'], 'Так [[a_2026-01-01_01|20000]]']);
  asked = []; const big = E.map((x) => ({ ...x, summary: 'довго '.repeat(110) }));
  await S.chat(o, st, () => Array.from({ length: 20 }, () => big).flat(), [{ role: 'user', text: 'a' }, { role: 'model', text: 'b [[a_2026-01-01_01|20000]]' }], 'Як?');
  assert.deepStrictEqual(asked, ['chat', 'chat'], 'asks for the log it needs');
  // змінився перший запис - другий удруге не читаємо
  videos[1].events = ev(4); asked = []; await S.build(o);
  assert.deepStrictEqual(asked, ['1', 'add'], 'a changed earlier recording does not re-bill later ones');
  // «Переписати»: усе заново; перервали після першого - вдруге його не оплачуємо; звичайне оновлення потім нічого не коштує
  await new Promise((r) => setTimeout(r, 1100));   // записане щойно старіше за позначку «переписати»
  asked = []; const cut = new AbortController(), stopAt = { ...o, again: true, signal: cut.signal, onProgress: (p) => { if (p.stage === 'digest' && p.done === 1) cut.abort(); } };
  await assert.rejects(S.build(stopAt)); assert.deepStrictEqual(asked, ['1']); asked = []; await S.build({ ...o, again: true }); assert.deepStrictEqual(asked, ['2', 'all']);
  asked = []; await S.build(o); assert.deepStrictEqual(asked, []);
  srv.close();
  // модель мовчить довше за ліміт: одна повторна спроба, не безкінечно
  let hits = 0; const mute = http.createServer(() => { hits++; }); await new Promise((r) => mute.listen(0, '127.0.0.1', r));
  await assert.rejects(require('../app/lib/ai.js').askJson({ url: `http://127.0.0.1:${mute.address().port}`, model: 'm' }, [], { timeoutMs: 150 }), (e) => e.kind === 'timeout');
  assert.strictEqual(hits, 2); mute.closeAllConnections(); mute.close();

  // склейка: різні джерела, без звуку, підпис зі спецсимволами; довжина збігається
  const A = path.join(TMP, "а'б 1.mp4"), B = path.join(TMP, 'b.mkv');
  execFileSync('ffmpeg', ['-v', 'error', '-y', '-f', 'lavfi', '-i', 'testsrc2=s=320x240:r=25:d=20', '-f', 'lavfi', '-i', 'sine=d=20', '-c:v', 'libx264', '-preset', 'ultrafast', '-c:a', 'aac', '-shortest', A]);
  execFileSync('ffmpeg', ['-v', 'error', '-y', '-f', 'lavfi', '-i', 'testsrc=s=426x240:r=30000/1001:d=10', '-c:v', 'libx264', '-preset', 'ultrafast', B]);
  const film = { title: 'Ф & <1>', description: 'd', items: [{ type: 'title', text: 'Кордон', sub: '', ms: 1000 }, { type: 'clip', video: 'A', start_ms: 3000, end_ms: 5500, caption: "a:b,{c}'%\\", name: 'n<1>', voice: 'v' }, { type: 'clip', video: 'B', start_ms: 8500, end_ms: 11000, caption: '', name: 'за кінцем файлу', voice: '' }, { type: 'clip', video: 'C', start_ms: 0, end_ms: 1000, off: true, name: 'вимкнено' }] };
  const src = new Map([['A', A], ['B', B]]), out = path.join(TMP, 'out.mp4');
  const fonts = ['Manrope.ttf', 'Unbounded.ttf'].map((x) => [x, fs.readFileSync(path.join(__dirname, '..', 'app', 'ui', 'fonts', x))]);
  const ro = { dir: path.join(TMP, 'st'), ffmpeg: 'ffmpeg', ffprobe: 'ffprobe', fonts };
  const r = await S.render(ro, film, src, { quality: '720', out });
  const p = await S.probeSource('ffprobe', out);
  assert(p.audio && p.w === 1280 && p.h === 720 && Math.abs(p.duration_ms - 6000) < 80 && r.ms === 6000, JSON.stringify([p, r]));
  await assert.rejects(S.render(ro, film, new Map([['A', A]]), { out }), /Не знайдено оригінальне відео для B/);
  const ac = new AbortController(); ac.abort();
  await assert.rejects(S.render({ ...ro, signal: ac.signal }, { ...film, items: [{ ...film.items[1], start_ms: 0 }] }, src, { out }), (e) => e.constructor.name === 'Stop');

  // XML для монтажки: коректний, без вимкнених; кадри з частоти джерела
  const xml = await S.fcpXml(ro, film, src);
  fs.writeFileSync(path.join(TMP, 'f.xml'), xml.replace('<!DOCTYPE xmeml>', ''));
  execFileSync('python3', ['-c', 'import sys,xml.dom.minidom as m; m.parse(sys.argv[1])', path.join(TMP, 'f.xml')]);
  assert(xml.includes('<in>75</in><out>138</out>') && xml.includes('<ntsc>TRUE</ntsc>') && !xml.includes('вимкнено'), 'cut points in source frames');
  assert.strictEqual(S.fileUrl('C:\\Відео\\a b#1.mp4'), 'file://localhost/C:/' + encodeURIComponent('Відео') + '/a%20b%231.mp4');

  fs.rmSync(TMP, { recursive: true, force: true });
  // довгий запис - більше моментів; до 40 хвилин текст запиту той самий, що й був
  { const { digestPrompt: dp, longK } = S._; assert(/8-20 moments/.test(dp('uk', 'G', longK(30 * 60e3))) && /chapters: 3-8,/.test(dp('uk', 'G')) && /15-37 moments/.test(dp('uk', 'G', longK(73 * 60e3))) && longK(9e9) === 2.5 && longK(undefined) === 1); }
  console.log('story ok');
})().catch((e) => { console.error(e); process.exit(1); });
