// «Журнал подій»: кадри з відео. Перевіряємо: назва кадру = його час (точність ≤ 0.1 с, порівняння з оригіналом),
// межі шматків без дублікатів і пропусків, кадри на зміні сцени з обмеженнями, звук, manifest, докачка після
// зупинки, зміна налаштувань, зниклий кадр, ідентифікатор відео.
process.env.CV_PREP_SEG = '40';
const fs = require('fs');
const os = require('os');
const path = require('path');
const assert = require('assert');
const { execFileSync } = require('child_process');
const P = require(path.join(__dirname, '..', 'app', 'lib', 'prep.js'));

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'cvprep-'));
const SRC = path.join(TMP, 'Dead Air 2026-12-14 21-03.mp4');
// яскравість = mod(t*20, 256): кожен момент має свою яскравість; кожні 12.8 с - різкий стрибок (зміна сцени)
execFileSync('ffmpeg', ['-v', 'error', '-y', '-f', 'lavfi', '-i', "color=c=black:s=854x480:r=30:d=100,format=gray,geq=lum='mod(T*20\\,256)',format=yuv420p",
  '-f', 'lavfi', '-i', 'sine=f=440:d=100', '-c:v', 'libx264', '-preset', 'ultrafast', '-g', '60', '-c:a', 'aac', '-shortest', SRC]);
const before = fs.readFileSync(SRC);
const luma = (args) => execFileSync('ffmpeg', ['-v', 'error', ...args, '-vf', 'format=gray,scale=1:1', '-frames:v', '1', '-f', 'rawvideo', '-'])[0];
const base = { ffmpeg: 'ffmpeg', ffprobe: 'ffprobe', input: SRC, videoId: 'da_2026-12-14_01', intervalMs: 2000, game: 'G', language: 'ru', appVersion: '9.9.9' };

(async () => {
  // ---- 1. перший запуск зупиняємо, поки йде другий шматок
  const dir = path.join(TMP, 'out');
  const ac = new AbortController();
  const kids = new Set();
  let stages = [];
  const p1 = P.prepare({ ...base, dir, signal: ac.signal, register: (k) => kids.add(k),
    onProgress: (p) => { stages.push(p.stage); if (p.stage === 'frames' && p.done > 45 && !ac.signal.aborted) { ac.abort(); for (const k of kids) k.kill(); } } });
  await assert.rejects(p1, (e) => e instanceof P.Stop);
  const marks1 = fs.readdirSync(path.join(dir, '.state')).filter((f) => /^seg\d+\.json$/.test(f));
  assert.deepStrictEqual(marks1, ['seg0.json'], 'first segment kept after stop');
  assert(stages.includes('quality'), 'quality picked before frames');

  // ---- 2. докачка: перший шматок не рахується вдруге
  const segRuns = [];
  const r = await P.prepare({ ...base, dir, onProgress: (p) => segRuns.push(p) });
  const m = r.manifest;
  assert.strictEqual(m.video_id, 'da_2026-12-14_01'); assert.strictEqual(m.source_file, path.basename(SRC));
  assert.strictEqual(m.duration_ms, 100000); assert.strictEqual(m.width, 854); assert.strictEqual(m.height, 480);
  assert.strictEqual(m.frame_interval_ms, 2000); assert.deepStrictEqual(m.audio, { file: 'audio.opus', sample_rate: 16000 });
  assert.strictEqual(m.source.video_codec, 'h264'); assert.strictEqual(m.jpeg_qscale, 3, 'smooth picture keeps quality ≈85');
  const iv = m.frames.filter((f) => f.kind === 'interval').map((f) => f.t_ms);
  assert.deepStrictEqual(iv, Array.from({ length: 50 }, (_, i) => i * 2000), 'every 2 s, no duplicates or gaps across segments');
  const sc = m.frames.filter((f) => f.kind === 'scene').map((f) => f.t_ms);
  // стрибки на 12.8, 25.6 (0.4 с до 26 - відкинуто), 38.4 (0.4 с до 38 - відкинуто), 51.2, 64.0 (збігається з 64 - відкинуто), 76.8, 89.6 (0.4 до 90)
  assert.deepStrictEqual(sc, [12800, 51200, 76800], 'scene frames away from interval frames: ' + sc);
  for (const f of m.frames) assert(/^frames\/\d{9}\.jpg$/.test(f.file) && f.file === `frames/${String(f.t_ms).padStart(9, '0')}.jpg`);
  for (let i = 1; i < m.frames.length; i++) assert(m.frames[i].t_ms > m.frames[i - 1].t_ms, 'sorted');
  // точність часу: кожен кадр = кадр оригіналу в момент з назви (яскравість та сама)
  for (const f of m.frames.filter((_, i) => i % 3 === 0).concat(m.frames.filter((x) => x.kind === 'scene'))) {
    const a = luma(['-i', path.join(dir, f.file)]);
    const ref = luma(['-ss', String(f.t_ms / 1000), '-i', SRC]);
    let d = Math.abs(a - ref); d = Math.min(d, 256 - d);
    assert(d <= 2, `frame ${f.t_ms}: luma ${a} vs ${ref}`);   // 0.1 с = 2 одиниці яскравості
  }
  assert(fs.statSync(path.join(dir, 'audio.opus')).size > 1000);
  assert(r.bytes < 30e6 && r.bytes > 0);
  assert.strictEqual(fs.readdirSync(dir).filter((x) => x.startsWith('.seg') || x === '.q').length, 0, 'temp folders removed');
  assert(fs.readFileSync(SRC).equals(before), 'original untouched');

  // ---- 3. ще раз: нічого не рахується (миттєво), manifest той самий набір кадрів
  const t0 = Date.now();
  const r2 = await P.prepare({ ...base, dir });
  assert(Date.now() - t0 < 5000); assert.strictEqual(r2.manifest.frames.length, m.frames.length);

  // ---- 4. кадр зник - зрозуміла помилка, а наступний запуск доробляє
  fs.rmSync(path.join(dir, 'frames', '000050000.jpg'));
  await assert.rejects(P.prepare({ ...base, dir }), /Бракує 1 кадр/);
  const r3 = await P.prepare({ ...base, dir });
  assert(fs.existsSync(path.join(dir, 'frames', '000050000.jpg'))); assert.strictEqual(r3.manifest.frames.length, m.frames.length);

  // ---- 5. інший проміжок (1 с) - кадри перераховуються заново
  const r4 = await P.prepare({ ...base, dir, intervalMs: 1000 });
  assert.strictEqual(r4.manifest.frames.filter((f) => f.kind === 'interval').length, 100);
  assert.strictEqual(fs.readdirSync(path.join(dir, 'frames')).length, r4.manifest.frames.length, 'no stale frames left');

  // ---- 6. ідентифікатор: дата з назви файлу, номер за день
  const taken = new Set(['da_2026-12-14_01']);
  assert.strictEqual(P.makeVideoId(SRC, 'da', taken), 'da_2026-12-14_02');
  assert.strictEqual(P.makeVideoId(SRC, 'D.A!', new Set()), 'da_2026-12-14_01');
  const noDate = path.join(TMP, 'clip.mkv'); fs.writeFileSync(noDate, 'x');
  assert(/^vid_\d{4}-\d{2}-\d{2}_01$/.test(P.makeVideoId(noDate, '', new Set())), 'no date in name: file date, default prefix');

  // ---- 7. 29.97 к/с: на межі шматка (40 с) кадру рівно немає - кадр сітки все одно має бути, без дірок
  const NTSC = path.join(TMP, 'ntsc 2026-12-15.mp4');
  execFileSync('ffmpeg', ['-v', 'error', '-y', '-f', 'lavfi', '-i', "color=c=black:s=320x240:r=30000/1001:d=100,format=gray,geq=lum='mod(T*20\\,256)',format=yuv420p",
    '-an', '-c:v', 'libx264', '-preset', 'ultrafast', '-g', '60', NTSC]);
  const r5 = await P.prepare({ ...base, input: NTSC, dir: path.join(TMP, 'ntsc') });
  const iv5 = r5.manifest.frames.filter((f) => f.kind === 'interval').map((f) => f.t_ms);
  assert.deepStrictEqual(iv5, Array.from({ length: Math.floor((r5.manifest.duration_ms - 1) / 2000) + 1 }, (_, i) => i * 2000), 'no holes at segment boundaries at 29.97 fps');
  assert.strictEqual(r5.manifest.audio, null, 'no audio track -> audio null');
  for (const t of [40000, 80000, 38000, 42000]) {
    const a = luma(['-i', path.join(TMP, 'ntsc', 'frames', String(t).padStart(9, '0') + '.jpg')]);
    const ref = luma(['-ss', String(t / 1000), '-i', NTSC]);
    let d = Math.abs(a - ref); d = Math.min(d, 256 - d);
    assert(d <= 2, `ntsc frame ${t}: ${a} vs ${ref}`);
  }

  // ---- 8. файл відео змінився: кадри й звук нові, а оплачені журнали й відповіді моделей не видаляються
  const D = path.join(TMP, 'ntsc'), ai = (x) => path.join(D, '.state', x), put = (f, t) => { fs.mkdirSync(path.dirname(f), { recursive: true }); fs.writeFileSync(f, t); };
  const lay = () => { put(path.join(D, 'events.json'), '{"events":[]}'); put(path.join(D, 'logs', 'g_m.json'), '{"events":[1]}'); put(ai('ai-g_m-v2/0.json'), '{}'); };
  lay(); fs.utimesSync(NTSC, new Date(), new Date(Date.now() - 86400e3));
  await P.prepare({ ...base, input: NTSC, dir: D });   // той самий файл, лише інша дата
  assert(fs.existsSync(path.join(D, 'events.json')) && fs.existsSync(path.join(D, 'logs', 'g_m.json')) && fs.existsSync(ai('ai-g_m-v2/0.json')), 'copied file with a new date: paid logs stay');
  await P.prepare({ ...base, dir: D });   // справді інший файл: старе відкладено, щоб не змішати
  assert(fs.existsSync(path.join(D, 'events.json')) && !fs.existsSync(ai('ai-g_m-v2')) && fs.readdirSync(path.join(D, '.state')).some((f) => /^old-\d+-ai-g_m-v2$/.test(f)) && /^g_m-\d+\.json$/.test(fs.readdirSync(path.join(D, 'logs'))[0]), 'another file: old answers put aside, not deleted');
  assert(fs.existsSync(path.join(TMP, 'ntsc', 'audio.opus')), 'new video audio extracted');

  // ---- 9. відео без жодної зміни сцени: нові збірки ffmpeg вважали порожній вихід помилкою
  const STATIC = path.join(TMP, 'static 2026-12-29.mp4');
  execFileSync('ffmpeg', ['-v', 'error', '-y', '-f', 'lavfi', '-i', 'color=c=gray:s=320x240:r=30:d=50', '-c:v', 'libx264', '-preset', 'ultrafast', STATIC]);
  const r6 = await P.prepare({ ...base, input: STATIC, dir: path.join(TMP, 'static') });
  assert.strictEqual(r6.manifest.frames.filter((f) => f.kind === 'interval').length, 25, 'static video: all interval frames');
  assert.strictEqual(r6.manifest.frames.filter((f) => f.kind === 'scene').length, 0);

  fs.rmSync(TMP, { recursive: true, force: true });
  console.log('prep ok');
})().catch((e) => { console.error(e); process.exit(1); });
