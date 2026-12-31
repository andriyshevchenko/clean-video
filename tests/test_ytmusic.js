'use strict';
// YouTube Music: посилання, виконавець і назва, вхід з cookies, підготовка файлу, завантаження (мок); власні фрази у файлі
process.env.CV_TOOLS = 'system';
const assert = require('assert');
const fs = require('fs'), os = require('os'), path = require('path'), http = require('http');
const { execFileSync } = require('child_process');
const Y = require('../app/lib/ytmusic.js'), clean = require('../app/lib/clean.js');
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'cv-ytm-'));

(async () => {
  const P = (u) => Y.parse(u), V = 'dQw4w9WgXcQ';
  assert.deepStrictEqual(P(`https://music.youtube.com/watch?v=${V}&list=RDAMVM${V}&si=x`), { vid: V, list: null, url: 'https://www.youtube.com/watch?v=' + V }, 'radio is not a playlist');
  assert.deepStrictEqual(P(`https://music.youtube.com/watch?v=${V}&list=OLAK5uy_abc`).list, 'OLAK5uy_abc');
  assert.deepStrictEqual(P('https://music.youtube.com/playlist?list=PL12').url, 'https://www.youtube.com/playlist?list=PL12');
  assert.deepStrictEqual(P('https://music.youtube.com/browse/VLPL12').list, 'PL12');
  assert.deepStrictEqual(P('https://music.youtube.com/browse/MPREb_x1').url, 'https://music.youtube.com/browse/MPREb_x1');
  assert.strictEqual(P('https://music.youtube.com/playlist?list=RDCLAK5uy_x').list, 'RDCLAK5uy_x', 'editorial playlists are real ones');
  assert.deepStrictEqual(P('https://music.youtube.com/channel/UCx'), { other: true });
  for (const u of ['https://www.youtube.com/watch?v=' + V, 'https://music.youtube.com.evil.com/watch?v=' + V, 'не посилання', null]) assert.strictEqual(P(u), null);

  const G = (title, tags, channel) => { const t = Y.guessTags({ title, tags, channel }); return [t.artist, t.title]; };
  assert.deepStrictEqual(G('Скрябін - Люди, як кораблі (Official Video)'), ['Скрябін', 'Люди, як кораблі']);
  assert.deepStrictEqual(G('Гурт — Люди (Офіційний кліп)'), ['Гурт', 'Люди']); assert.deepStrictEqual(G('Гурт - Video (кліп)')[1], 'Video');
  assert.deepStrictEqual(G('Song [HD] (feat. X)', null, 'Artist - Topic'), ['Artist', 'Song (feat. X)']);
  assert.deepStrictEqual(G('щось', { artist: 'A', track: 'T' }), ['A', 'T']);

  const ck = Y.cookies('# Netscape\n#HttpOnly_.youtube.com\tTRUE\t/\tTRUE\t0\t__Secure-3PAPISID\tpapi/1\n.youtube.com\tTRUE\t/\tTRUE\t0\tSID\ts\n.notyoutube.com\tTRUE\t/\tTRUE\t0\tX\ty\n.google.com\tTRUE\t/\tTRUE\t0\tSID\tg\n');
  assert.deepStrictEqual(ck.map((c) => c.name), ['__Secure-3PAPISID', 'SID'], 'only youtube.com cookies are used');
  assert.strictEqual(Y.authHeader(ck, 1700000000000), 'SAPISIDHASH 1700000000_' + require('crypto').createHash('sha1').update('1700000000 papi/1 https://music.youtube.com').digest('hex'));
  assert.throws(() => Y.authHeader([]), (e) => e.kind === 'auth');

  // файл: теги, квадратна обкладинка, звук той самий; погана обкладинка не заважає
  const SRC = path.join(TMP, 'п існя.m4a'), IMG = path.join(TMP, 'c.jpg'), OUT = path.join(TMP, 'o.m4a');
  execFileSync('ffmpeg', ['-v', 'error', '-y', '-f', 'lavfi', '-i', 'sine=f=440:d=10', '-c:a', 'aac', '-metadata', 'comment=x', SRC]);
  execFileSync('ffmpeg', ['-v', 'error', '-y', '-f', 'lavfi', '-i', 'testsrc=s=640x360', '-frames:v', '1', IMG]);
  const info = () => JSON.parse(execFileSync('ffprobe', ['-v', 'error', '-show_streams', '-show_format', '-of', 'json', OUT]));
  await Y.prepare({ ffmpeg: 'ffmpeg' }, SRC, OUT, { artist: 'Гурт', title: 'Назва "1" (Clean)', album: '' }, IMG);
  let i = info(); const v = i.streams.find((s) => s.codec_type === 'video');
  assert(i.format.tags.title === 'Назва "1" (Clean)' && i.format.tags.artist === 'Гурт' && v.width === 600 && v.height === 600 && v.disposition.attached_pic === 1 && Math.abs(i.format.duration - 10) < 0.1, JSON.stringify(i.format));
  fs.writeFileSync(IMG, 'сміття'); await Y.prepare({ ffmpeg: 'ffmpeg' }, SRC, OUT, { title: 'T' }, IMG);
  i = info(); assert(i.streams.length === 1 && i.format.tags.title === 'T');

  // завантаження: два запити, другий - увесь файл; відмови зрозумілі
  let mode = 'ok'; const got = [];
  const srv = http.createServer((q, r) => { const c = []; q.on('data', (x) => c.push(x)); q.on('end', () => {
    got.push([q.url, q.headers['x-goog-upload-command'], q.headers.authorization, Buffer.concat(c)]);
    if (mode === 'auth') { r.writeHead(401); return r.end('<b>no</b>'); }
    if (mode === 'dup' && q.url === '/2') { r.writeHead(409); return r.end(); }
    r.writeHead(200, q.url === '/1' && mode !== 'nourl' ? { 'X-Goog-Upload-URL': `http://127.0.0.1:${srv.address().port}/2` } : {}); r.end();
  }); });
  await new Promise((r) => srv.listen(0, '127.0.0.1', r)); process.env.CV_YTM_UP = `http://127.0.0.1:${srv.address().port}/1`;
  const o = { fetch, auth: 'A' };
  await Y.upload(o, OUT, 'Гурт - T.m4a');
  assert.deepStrictEqual(got.map((x) => x.slice(0, 3)), [['/1', 'start', 'A'], ['/2', 'upload, finalize', 'A']]);
  assert(got[0][3].toString() === 'filename=Гурт - T.m4a' && got[1][3].equals(fs.readFileSync(OUT)));
  mode = 'auth'; await assert.rejects(Y.upload(o, OUT, 'x'), (e) => e.kind === 'auth');
  mode = 'dup'; await assert.rejects(Y.upload(o, OUT, 'x'), (e) => e.kind === 'dup');
  mode = 'nourl'; await assert.rejects(Y.upload(o, OUT, 'x'), (e) => e.kind === 'auth');
  srv.close();

  // що видно в бібліотеці: рядки шукаємо в будь-якій глибині; стара пісня з такою самою назвою не рахується за нову
  const row = (id, title) => ({ musicResponsiveListItemRenderer: { flexColumns: [{ musicResponsiveListItemFlexColumnRenderer: { text: { runs: [{ text: title }] } } }], menu: { menuRenderer: { items: [{ menuServiceItemRenderer: { serviceEndpoint: { queueAddEndpoint: { queueTarget: { videoId: id } } } } }] } } } });
  const calls = [], ok = (j) => ({ ok: true, json: async () => j });
  const oo = { auth: () => 'A', fetch: async (u, i) => { calls.push([u, JSON.parse(i.body)]); return /account_menu/.test(u) ? ok({ actions: [{ openPopupAction: { popup: { multiPageMenuRenderer: { header: { activeAccountHeaderRenderer: { accountName: { runs: [{ text: 'Іван' }] }, channelHandle: { runs: [{ text: '@ivan' }] } } } } } } }] }) : ok({ contents: { x: [{ musicShelfRenderer: { contents: [{ musicResponsiveListItemRenderer: { flexColumns: [] } }, row('n', 'Пісня «Х» (Clean)'), row('old', 'Пісня Х (Clean)')] } }] } }); } };
  assert.deepStrictEqual(await Y.account(oo), { name: 'Іван', handle: '@ivan' });
  const up = await Y.uploads(oo); assert.deepStrictEqual(up, { rows: [{ id: 'n', title: 'Пісня «Х» (Clean)' }, { id: 'old', title: 'Пісня Х (Clean)' }], more: false });
  assert(calls[1][1].browseId === 'FEmusic_library_privately_owned_tracks' && calls[1][1].context.client.clientName === 'WEB_REMIX');
  assert(Y.findSong(up.rows, 'пісня х (clean)', ['old']) === 'n' && Y.findSong(up.rows, 'Пісня Х (Clean)', ['n', 'old']) === null && Y.findSong([{ id: 'a', title: '!!!' }], '???') === null && Y.findSong([{ id: 'a', title: '???' }], '???') === 'a' && Y.findSong(up.rows, 'Інша') === null);
  await assert.rejects(Y.uploads({ ...oo, fetch: async () => ({ ok: false, status: 401 }) }), (e) => e.kind === 'auth');

  // плейлист: знайомий - одразу в нього і без повторів; видалили - шукаємо свій за назвою (чужий не чіпаємо); немає - створюємо закритий; збій - другого не створюємо
  const pl = (id, title, own) => ({ musicTwoRowItemRenderer: { title: { runs: [{ text: title, navigationEndpoint: { browseEndpoint: { browseId: 'VL' + id } } }] }, menu: { menuRenderer: { items: own ? [{ menuNavigationItemRenderer: { navigationEndpoint: { playlistEditorEndpoint: { playlistId: id } } } }] : [{ x: { confirmDialogEndpoint: {} } }] } } } });
  const W = { lists: [], pls: {}, refuse: false, log: [], fail: 0 };
  const po = { auth: () => 'A', fetch: async (u, i) => { const b = JSON.parse(i.body), ep = u.split('/v1/')[1].split('?')[0]; W.log.push(ep); if (W.fail) return { ok: false, status: W.fail };
    if (ep === 'browse' && /^VL/.test(b.browseId)) { const p = W.pls[b.browseId.slice(2)]; return p ? ok({ h: { musicResponsiveHeaderRenderer: {} }, c: p.map((v) => ({ musicResponsiveListItemRenderer: { playlistItemData: { videoId: v } } })) }) : { ok: false, status: 404 }; }
    if (ep === 'browse') return ok(/ctoken=N1/.test(u) ? { x: W.lists.slice(1) } : { x: W.lists.slice(0, 1), n: { nextContinuationData: { continuation: 'N1' } } });
    if (ep === 'playlist/create') { assert(b.title === 'Clean Video' && b.privacyStatus === 'PRIVATE'); W.pls.PLnew = [...b.videoIds]; return ok({ playlistId: 'PLnew' }); }
    if (W.refuse) return ok({ status: 'STATUS_FAILED' }); W.pls[b.playlistId].push(b.actions[0].addedVideoId); return ok({ status: 'STATUS_SUCCEEDED' }); } };
  assert.strictEqual(await Y.toPlaylist(po, 'v1', null), 'PLnew'); await Y.toPlaylist(po, 'v2', 'PLnew'); await Y.toPlaylist(po, 'v2', 'PLnew'); assert.deepStrictEqual(W.pls, { PLnew: ['v1', 'v2'] });
  W.pls = { PLalien: [], PLmine: [] }; W.lists = [pl('PLalien', 'Clean Video', false), pl('PLmine', 'Clean Video', true)]; assert.strictEqual(await Y.toPlaylist(po, 'v', 'PLnew'), 'PLmine'); assert.deepStrictEqual(W.pls, { PLalien: [], PLmine: ['v'] });
  W.log = []; W.refuse = true; await assert.rejects(Y.toPlaylist(po, 'w', 'PLmine')); W.fail = 503; await assert.rejects(Y.toPlaylist(po, 'w', 'PLmine')); assert(!W.log.includes('playlist/create'));

  // власна фраза глушиться цілою у готовому файлі, навіть довша за 1.5 с; окреме слово - як і раніше, до 1.5 с
  const S = { padBefore: 0, padAfter: 0, replaceWith: 'silence' };
  assert.deepStrictEqual(clean.intervals([{ i: 0, n: 5, s: 2, e: 6, kind: 'phrase', on: true }, { i: 9, s: 8, e: 12, kind: 'manual', on: true }, { i: 3, n: 2, s: 0, e: 1, kind: 'phrase', on: false }], S), [[2, 6], [8, 9.5]]);
  // очищення заново: свої фрази й слова лишаються, хоч номери слів змінились
  const wd = ['а', 'б', 'в', 'г', 'д'].map((w, i) => ({ w, s: i, e: i + 0.8 })), own = [{ i: 0, n: 2, w: 'б в', s: 1, e: 2.8, kind: 'phrase', on: true }, { i: 9, w: 'г', s: 3, e: 3.8, kind: 'manual', on: true }, { i: 1, s: 4, e: 5, kind: 'strong', on: true }, { i: 1, n: 1, s: 0, e: 0.5, kind: 'phrase', on: false }];
  assert.deepStrictEqual(clean.keepOwn(own, wd, [{ i: 4, s: 4, e: 4.8, kind: 'strong', on: true }]).map((h) => [h.kind, h.i, h.n || 1]), [['phrase', 1, 2], ['manual', 3, 1], ['strong', 4, 1]]);
  assert.strictEqual(clean.keepOwn(own, wd, [{ i: 3, s: 3, e: 3.8, kind: 'strong', on: true }]).filter((h) => h.i === 3).length, 1);
  const r = await clean.render({ t: { ffmpeg: 'ffmpeg', ffprobe: 'ffprobe' }, settings: S, file: SRC, hits: [{ i: 0, n: 5, s: 2, e: 6, kind: 'phrase', on: true }] });
  const vol = (a, d) => Number(/max_volume: (-?[\d.]+|-inf)/.exec(require('child_process').spawnSync('ffmpeg', ['-hide_banner', '-ss', String(a), '-t', String(d), '-i', r.out, '-af', 'volumedetect', '-f', 'null', '-']).stderr.toString())[1].replace('-inf', '-99'));
  assert(vol(0.3, 1.4) > -25 && vol(2.1, 3.8) < -60 && vol(6.2, 2) > -25, [vol(0.3, 1.4), vol(2.1, 3.8), vol(6.2, 2)].join());

  fs.rmSync(TMP, { recursive: true, force: true });
  console.log('ytmusic ok');
})().catch((e) => { console.error(e); process.exit(1); });
