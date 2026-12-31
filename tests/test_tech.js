'use strict';
// технічні моменти: розбір відповіді, правки, межі кліпів, різання без втрати синхронності, пошук у старих журналах
const assert = require('assert'), fs = require('fs'), os = require('os'), path = require('path'), http = require('http'), cp = require('child_process');
const T = require('../app/lib/tech'), ai = require('../app/lib/ai'), story = require('../app/lib/story');
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'cv-tech-'));
(async () => {
  const ch = { k: 2, start: 120000, end: 180000 }, ms = ai.secToMs;
  assert.strictEqual(T.clean({}, ch, ms), null); assert.deepStrictEqual(T.clean({ technical: [] }, ch, ms), []);
  assert.deepStrictEqual(T.clean({ technical: [{ start_s: 0.4, end_s: 10, kind: 'menu' }, { start_s: 50, end_s: 59.5, kind: 'дивне' }, { start_s: 5, end_s: 5.1 }, null] }, ch, ms), [{ s: 120000, e: 130000, kind: 'menu' }, { s: 170000, e: 180000, kind: 'other' }]);
  assert.deepStrictEqual(T.merge([{ s: 180000, e: 200000, kind: 'desktop' }, { s: 170000, e: 180000, kind: 'exit' }, { s: 300000, e: 301000, kind: 'crash' }]), [{ s: 170000, e: 200000, kind: 'desktop' }, { s: 300000, e: 301000, kind: 'crash' }]);
  assert.deepStrictEqual(T.fromUser([{ s: -5, e: 99e9, kind: 'x' }, { s: 5, e: 5 }, { s: 1, e: 900, on: false, kind: 'menu' }, 'a'], 60000), [{ s: 0, e: 60000, kind: 'other', on: true }, { s: 1, e: 900, kind: 'menu', on: false }]);
  assert.deepStrictEqual(T.keep([{ s: 0, e: 6200 }, { s: 20400, e: 27900 }, { s: 40000, e: 41000, on: false }, { s: 55000, e: 60000 }], 60000), [[6900, 19700], [28600, 54300]]);
  assert.deepStrictEqual(T.avoid(1000, 20000, [[0, 5000], [12000, 13000]], 2000), [5000, 12000]); assert.strictEqual(T.avoid(1000, 4000, [[0, 5000]], 500), null);
  const it = [{ s: 0, e: 5000, kind: 'menu' }]; assert(T.keyOf(it, 1) === T.keyOf([{ ...it[0], kind: 'exit', on: true }, { s: 9000, e: 9900, on: false }], 1) && T.keyOf(it, 1) !== T.keyOf(it, 2));

  // правки лишаються, знайдене пізніше додається, вимкнене не повертається
  const base = [{ s: 0, e: 5000, kind: 'menu' }, { s: 60000, e: 65000, kind: 'exit' }], user = { items: [{ s: 1000, e: 5000, kind: 'menu', on: true }, { s: 60000, e: 65000, kind: 'exit', on: false }, { s: 20000, e: 30000, kind: 'other', on: true }], base };
  assert.deepStrictEqual(T.combine([...base, { s: 90000, e: 95000, kind: 'crash' }], user).map((x) => [x.s, x.on]), [[1000, true], [20000, true], [60000, false], [90000, true]]); assert.strictEqual(T.combine(base, null), base);

  // справжнє різання: спалах і звук щосекунди, технічне - червоне
  const bad = 'between(T\\,0\\,6.2)+between(T\\,20.4\\,27.9)+between(T\\,35\\,40)', src = (n) => path.join(TMP, n);
  const items = [{ s: 0, e: 6200, kind: 'menu' }, { s: 20400, e: 27900, kind: 'desktop' }, { s: 35000, e: 40000, kind: 'exit' }];
  for (const [n, tracks] of [['а б.mp4', 2], ['c.mkv', 1]]) {
    let r = cp.spawnSync('ffmpeg', ['-v', 'error', '-y', '-f', 'lavfi', '-i', `color=black:s=160x120:r=30:d=40,format=yuv444p,geq=lum='if(${bad}\\,90\\,if(lt(mod(T\\,1)\\,0.1)\\,235\\,16))':cb='if(${bad}\\,90\\,128)':cr='if(${bad}\\,240\\,128)',format=yuv420p,noise=alls=6:allf=t`, '-f', 'lavfi', '-i', "aevalsrc='if(lt(mod(t,1),0.1),sin(2*PI*600*t),0)':s=44100:d=40", '-map', '0:v', ...Array(tracks).fill(['-map', '1:a']).flat(), '-c:v', 'libx264', '-bf', '3', '-g', '70', '-preset', 'veryfast', '-c:a', 'aac', '-shortest', src(n)]);
    assert(r.status === 0, String(r.stderr));
    const before = fs.statSync(src(n)).size, o = await T.build({ ffmpeg: 'ffmpeg', ffprobe: 'ffprobe', work: src('w') }, src(n), items, src('out.mp4'));
    const raw = cp.spawnSync('ffmpeg', ['-v', 'error', '-i', o.file, '-vf', 'scale=1:1:flags=area,format=yuv444p', '-fps_mode', 'passthrough', '-f', 'rawvideo', '-'], { maxBuffer: 1e9 }).stdout, N = raw.length / 3;
    const pr = JSON.parse(cp.spawnSync('ffprobe', ['-v', 'error', '-show_entries', 'frame=pts_time:stream=codec_type', '-select_streams', 'v:0', '-of', 'json', o.file], { maxBuffer: 1e9 }).stdout), pts = pr.frames.map((x) => Number(x.pts_time));
    const vo = []; for (let i = 0; i < N; i++) { assert(raw[i * 3 + 2] < 170, 'технічний кадр ' + i); if (i && raw[i * 3] > 120 && raw[(i - 1) * 3] <= 120) vo.push(pts[i]); }
    const s = new Int16Array(new Uint8Array(cp.spawnSync('ffmpeg', ['-v', 'error', '-i', o.file, '-map', `0:a:${tracks - 1}`, '-ac', '1', '-ar', '8000', '-f', 's16le', '-'], { maxBuffer: 1e9 }).stdout).buffer), ao = []; let q = -9999;
    for (let i = 0; i < s.length; i++) if (Math.abs(s[i]) > 4000) { if (i - q > 800) ao.push(i / 8000); q = i; }
    assert(vo.length > 8 && vo.every((x) => Math.min(...ao.map((y) => Math.abs(x - y))) < 0.04), n + ' звук зʼїхав ' + JSON.stringify([vo, ao]));
    assert(pts.every((x, i) => !i || x > pts[i - 1]) && fs.statSync(src(n)).size === before && !fs.existsSync(src('w')) && Math.abs(o.ms + o.cut_ms - 40000) < 200, JSON.stringify(o));
  }
  await assert.rejects(T.build({ ffmpeg: 'ffmpeg', ffprobe: 'ffprobe', work: src('w') }, src('c.mkv'), [{ s: 0, e: 40000 }], src('o2.mp4')), /нічого не лишається/);
  const ac = new AbortController(); ac.abort(); await assert.rejects(T.build({ ffmpeg: 'ffmpeg', ffprobe: 'ffprobe', work: src('w'), signal: ac.signal }, src('c.mkv'), items, src('o2.mp4')), T.Stop); assert(!fs.existsSync(src('o2.mp4')));

  // старий журнал: дивимось лише край і підозрілі хвилини, а з краю хвилини - і сусідню; удруге - без запитів
  cp.spawnSync('ffmpeg', ['-v', 'error', '-y', '-f', 'lavfi', '-i', 'testsrc=s=160x120:r=5:d=720', '-c:v', 'libx264', '-preset', 'ultrafast', src('long.mp4')]);
  fs.writeFileSync(src('manifest.json'), JSON.stringify({ duration_ms: 720000, frames: Array.from({ length: 360 }, (_, i) => ({ file: `frames/${String(i * 2000).padStart(9, '0')}.jpg`, t_ms: i * 2000 })) }));
  let asked = 0, texts = 0; const srv = http.createServer((q, r) => { let b = ''; q.on('data', (x) => (b += x)); q.on('end', () => {
    const video = /video_url/.test(b); let out; if (video) { asked++; out = { technical: asked === 1 ? [] : [{ start_s: 40, end_s: 60, kind: 'desktop' }] }; if (mode === 'none') out = { technical: [] }; } else { texts++; out = { events: [6] }; }
    r.writeHead(200, { 'Content-Type': 'application/json' }); r.end(JSON.stringify({ choices: [{ finish_reason: 'stop', message: { content: JSON.stringify(out) } }], usage: { prompt_tokens: 1, completion_tokens: 1 } })); }); }); let mode = 'none';
  await new Promise((r) => srv.listen(0, '127.0.0.1', r));
  const o = { dir: TMP, source: src('long.mp4'), url: `http://127.0.0.1:${srv.address().port}/v1`, key: 'k', model: 'm', fetch, ffmpeg: 'ffmpeg', events: Array.from({ length: 12 }, (_, i) => ({ t_start_ms: i * 60000 + 10000, t_end_ms: i * 60000 + 50000, summary: 'подія ' + i })) }; o.textAi = { ...o };
  let last = null; assert.deepStrictEqual(await ai.scanTechnical({ ...o, onProgress: (a, b) => { last = [a, b]; } }), []);
  assert(asked === 5 && texts === 1 && last[0] === last[1], JSON.stringify([asked, texts, last]));
  const n1 = asked; await ai.scanTechnical(o); assert.strictEqual(asked, n1);
  asked = 0; await ai.scanTechnical({ ...o, model: 'm3', unknown: [0, 5] }); assert.strictEqual(asked, 2, 'хвилини, про які вже відомо, не оплачуємо');
  mode = 'found'; asked = 1; const got = await ai.scanTechnical({ ...o, model: 'm2' }); assert(got.length && got.every((x) => x.kind === 'desktop' && x.e - x.s >= 19000), JSON.stringify(got));
  srv.close();

  // без кадрів заздалегідь: маніфест одразу, картинки - лише до подій; пізніше повна підготовка (Hugging Face) усе одно працює
  const prep = require('../app/lib/prep'), L = src('light'), c = { ffmpeg: 'ffmpeg', ffprobe: 'ffprobe', input: src('c.mkv'), dir: L, videoId: 'x', intervalMs: 2000 };
  const m = (await prep.prepare({ ...c, light: true })).manifest; assert(m.light && !m.frames.length && Math.abs(m.duration_ms - 40000) < 200 && !fs.readdirSync(path.join(L, 'frames')).length);
  const [k0] = ai.chunks(m), ev = ai.clean({ events: [{ t_start_ms: 3000, t_end_ms: 9000, summary: 'a', importance: 2 }, { t_start_ms: 39990, summary: 'b' }] }, k0); assert(ev.every((x) => /^frames\/\d{9}\.jpg$/.test(x.frame)), JSON.stringify(ev));
  assert.strictEqual(await prep.thumbs(c, ev.map((x) => x.frame)), 0); assert(ev.every((x) => fs.statSync(path.join(L, x.frame)).size > 100) && fs.readdirSync(path.join(L, 'frames')).length === 2);
  const full = (await prep.prepare(c)).manifest; assert(full.frames.length >= 20 && !full.light && full.audio); assert.strictEqual((await prep.prepare({ ...c, light: true })).manifest.frames.length, full.frames.length);

  fs.rmSync(TMP, { recursive: true, force: true });
  console.log('tech ok');
})().catch((e) => { console.error(e); process.exit(1); });
