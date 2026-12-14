// «Транскрипти каналу»: список каналу -> звук в оригіналі + metadata.json + transcript.json, з мок-yt-dlp і мок-Groq.
// Перевіряємо: межі шматків у паузах і ≤ 28 с, мова визначається turbo-моделлю, large-v3 отримує мову й підказку,
// слова в загальній шкалі часу, metadata.json, пропуск готових, докачка після зупинки посеред відео, збій одного відео.
process.env.CV_TOOLS = 'system';
const http = require('http');
const fs = require('fs');
const path = require('path');
const os = require('os');
const assert = require('assert');
const { execFileSync } = require('child_process');
const LIB = path.join(__dirname, '..', 'app', 'lib');
const ch = require(path.join(LIB, 'channel.js'));
const yt = require(path.join(LIB, 'ytdlp.js'));
const tools = require(path.join(LIB, 'tools.js'));

// ---- 1. посилання на канал
assert.deepStrictEqual(ch.parseChannel('https://www.youtube.com/@Some.Name/videos'), { base: 'https://www.youtube.com/@Some.Name', slug: '@Some.Name' });
assert.strictEqual(ch.parseChannel('https://www.youtube.com/channel/UC123_abc-x').slug, 'channel_UC123_abc-x');
assert.strictEqual(ch.parseChannel('https://www.youtube.com/watch?v=dQw4w9WgXcQ'), null);
assert.strictEqual(ch.parseChannel('http://www.youtube.com/@x'), null);
assert.strictEqual(ch.parseChannel('https://evil.com/@x'), null);
assert.strictEqual(ch.parseChannel('https://www.youtube.com/@bad%E0%A4%A'), null, 'malformed % is not a crash');

// ---- 2. межі шматків: тихі місця кожні 7 с - різ має бути в тиші, шматки ≤ 28 с, без дірок
{
  const dur = 100, rms = new Float32Array(dur * 100).fill(0.1);
  for (let t = 7; t < dur; t += 7) for (let i = t * 100 - 20; i < t * 100 + 20; i++) rms[i] = 0;
  const b = ch.cuts(rms, dur);
  assert.strictEqual(b[0][0], 0); assert.strictEqual(b[b.length - 1][1], dur);
  for (let i = 0; i < b.length; i++) {
    assert(b[i][1] - b[i][0] <= 28.001, 'chunk <= 28 s');
    if (i) assert.strictEqual(b[i][0], b[i - 1][1], 'no gaps');
    if (i < b.length - 1) assert(Math.abs(b[i][1] / 7 - Math.round(b[i][1] / 7)) < 0.03, 'cut in silence: ' + b[i][1]);
  }
  // крихітний хвіст приєднується до попереднього шматка
  const c = ch.cuts(new Float32Array(2900).fill(0.1), 29);
  assert.strictEqual(c.length, 2);
  assert.deepStrictEqual(ch.cuts(new Float32Array(1000), 10), [[0, 10]]);
}

// ---- 3. злиття: сегменти й слова в загальній шкалі, текст без змін (навіть повтори)
{
  const m = ch.merge([
    { s: 0, e: 20, res: { segments: [{ start: 0, end: 4, text: ' Ну, е-е, я я думаю ', no_speech_prob: 0.1, avg_logprob: -0.2 }], words: [{ word: 'Ну', start: 0.1, end: 0.3 }, { word: 'е-е', start: 0.5, end: 0.9 }, { word: 'я', start: 1, end: 1.1 }, { word: 'я', start: 1.2, end: 1.3 }, { word: 'думаю', start: 1.4, end: 2 }] } },
    { s: 20, e: 30, res: { segments: [{ start: 0.5, end: 12, text: 'далі' }], words: [{ word: 'далі', start: 0.6, end: 1 }, { word: 'поза', start: 13, end: 14 }] } },
  ]);
  assert.strictEqual(m.length, 2);
  assert.strictEqual(m[0].text, 'Ну, е-е, я я думаю');
  assert.deepStrictEqual(m[0].words.map((w) => w.word), ['Ну', 'е-е', 'я', 'я', 'думаю']);
  assert.strictEqual(m[1].start, 20.5); assert.strictEqual(m[1].end, 30, 'end clamped to chunk');
  assert.deepStrictEqual(m[1].words.map((w) => [w.word, w.start]), [['далі', 20.6], ['поза', 30]]);
  assert.deepStrictEqual(Object.keys(m[0]).slice(0, 5), ['start', 'end', 'speaker', 'text', 'words']);
}

// ---- 4. увесь канал
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'cvchan-'));
// «голос»: 60 с тону з паузами по 0.5 с кожні 6 с
const SRC = path.join(TMP, 'src.webm');
execFileSync('ffmpeg', ['-v', 'error', '-y', '-f', 'lavfi', '-i', "aevalsrc='if(lt(mod(t,6),5.5),0.3*sin(2*PI*440*t),0)':s=48000:d=60", '-c:a', 'libopus', SRC]);
const BIN = path.join(TMP, 'bin');
fs.mkdirSync(BIN);
// мок yt-dlp: список каналу, звук (копія SRC), метадані JSON; відео «ppppppppppp» приватне
const YT = path.join(BIN, 'yt-dlp');
fs.writeFileSync(YT, `#!/usr/bin/env node
const fs = require('fs'), path = require('path');
const a = process.argv.slice(2), url = a[a.length - 1];
fs.appendFileSync(${JSON.stringify(path.join(TMP, 'yt.log'))}, a.join(' ') + '\\n');
if (a.includes('--flat-playlist')) {
  if (url.endsWith('/streams')) { console.log('CVLIST\\tsssssssssss\\tСтрім\\t60\\twas_live\\tpublic'); console.log('CVLIST\\tuuuuuuuuuuu\\tСкоро\\tNA\\tis_upcoming\\tpublic'); console.log('CVLIST\\tvvvvvvvvvv1\\tДубль\\t60\\tnot_live\\tpublic'); console.log('CVLIST\\tlllllllllll\\tЙде зараз\\t60\\tnot_live\\tpublic'); process.exit(0); }
  for (const [id, t] of [['vvvvvvvvvv1', 'Перше відео'], ['ppppppppppp', 'Приватне'], ['vvvvvvvvvv2', 'Друге "відео"\\tз табом']]) console.log(['CVLIST', id, t, 60, 'not_live', 'public'].join('\\t'));
  process.exit(0);
}
const vid = url.split('v=')[1];
// трансляція почалась уже після того, як отримали список: --match-filter її пропускає
if (vid === 'lllllllllll') { if (!a.includes('--match-filter')) process.exit(3); console.log('[download] Йде зараз does not pass filter (live_status!=is_live & live_status!=is_upcoming), skipping ..'); process.exit(0); }
if (vid === 'ppppppppppp') { console.error('ERROR: [youtube] ppppppppppp: Private video. Sign in if you\\'ve been granted access'); process.exit(1); }
const meta = { id: vid, title: 'Назва ' + vid, description: 'Опис\\nу два рядки\\tі таб', channel: 'Канал', channel_id: 'UCxyz', upload_date: '20240131', duration: 60, webpage_url: 'https://www.youtube.com/watch?v=' + vid, live_status: 'not_live' };
console.log('CVMETA\\t' + JSON.stringify(meta));
if (a.includes('--skip-download')) process.exit(0);
const o = a[a.indexOf('-o') + 1].replace('%(ext)s', 'webm');
console.log('[download]  50.0% of 1.00MiB at 1.00MiB/s ETA 00:01');
fs.copyFileSync(${JSON.stringify(SRC)}, o + '.part'); fs.renameSync(o + '.part', o);
console.log('CVFILE\\t' + o);
`);
fs.chmodSync(YT, 0o755);

const reqs = [];
let stopAfter = Infinity, ac = null;
const server = http.createServer((req, res) => {
  const b = []; req.on('data', (c) => b.push(c)); req.on('end', () => {
    const txt = Buffer.concat(b).toString('latin1');
    const f = (n) => { const m = new RegExp(`name="${n.replace(/[[\]]/g, '\\$&')}"\\r\\n\\r\\n([^\\r]*)`).exec(txt); return m ? Buffer.from(m[1], 'latin1').toString('utf8') : null; };
    const r = { model: f('model'), language: f('language'), prompt: f('prompt') };
    reqs.push(r);
    // «закриття програми»: на запити після N-го не відповідаємо й зупиняємо; що прийшло до того - має зберегтись
    if (reqs.length > stopAfter) { if (ac) setTimeout(() => ac.abort(), 100); return; }
    // кожен шматок: два сегменти, у другому повтор і «е-е» - мають лишитись як є
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ language: 'russian', text: 'x',
      segments: [{ start: 0, end: 2, text: ' Ну вот.', no_speech_prob: 0.02, avg_logprob: -0.3 }, { start: 2, end: 4, text: ' э-э я я', no_speech_prob: 0.05, avg_logprob: -0.5 }],
      words: [{ word: 'Ну', start: 0.2, end: 0.4 }, { word: 'вот.', start: 0.5, end: 0.9 }, { word: 'э-э', start: 2.1, end: 2.5 }, { word: 'я', start: 2.6, end: 2.7 }, { word: 'я', start: 2.8, end: 2.9 }] }));
  });
});

(async () => {
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  process.env.CV_GROQ_API = `http://127.0.0.1:${server.address().port}`;
  delete require.cache[require.resolve(path.join(LIB, 'groq.js'))];
  delete require.cache[require.resolve(path.join(LIB, 'channel.js'))];
  const C = require(path.join(LIB, 'channel.js'));
  const t = { ...tools.toolPaths(TMP), ytdlp: YT, ffmpeg: 'ffmpeg', ffprobe: 'ffprobe', sys: true };
  const s = { account: 'none', careful: false };
  const root = path.join(TMP, 'out', '@chan');
  const states = [];
  const mk = (over = {}) => {
    ac = new AbortController();
    return { t, ffmpeg: 'ffmpeg', key: 'k', fetcher: (u, i) => fetch(u, i), root, url: 'https://www.youtube.com/@chan', base: 'https://www.youtube.com/@chan',
      lang: 'auto', speakers: false, home: TMP, signal: ac.signal, register: () => {}, log: () => {},
      listArgs: (u) => yt.chanListArgs(t, s, {}, u), audioArgs: (u, dir, skip) => yt.chanAudioArgs(t, s, {}, u, dir, skip),
      state: (p) => states.push(p), stage: () => {}, onWait: () => {}, ...over };
  };

  // перший запуск: зупиняємось посеред першого відео (після 3 запитів у Groq)
  stopAfter = 3;
  await assert.rejects(C.runChannel(mk()), (e) => e instanceof C.Stop);
  const v1 = path.join(root, 'vvvvvvvvvv1');
  assert(fs.existsSync(path.join(v1, 'audio.webm')), 'audio kept');
  assert(!fs.existsSync(path.join(v1, 'transcript.json')), 'not finished yet');
  await new Promise((r) => setTimeout(r, 200));
  const firstCalls = reqs.length;
  const saved = fs.readdirSync(path.join(v1, '.parts')).filter((f) => /^c\d+\.json$/.test(f)).length;
  const det = reqs.filter((r) => r.model === 'whisper-large-v3-turbo');
  assert(det.length >= 1 && det.every((r) => r.language === null && r.prompt === null), 'language probe: turbo, no language, no prompt');

  // другий запуск: докачка - розпізнане раніше не просимо вдруге
  stopAfter = Infinity;
  const st = await C.runChannel(mk());
  assert.strictEqual(st.total, 6);
  assert.strictEqual(st.done, 3, 'three videos transcribed');
  assert.strictEqual(st.live, 2, 'upcoming and live-now skipped');
  assert(!fs.existsSync(path.join(root, 'lllllllllll', 'audio.webm')), 'no partial live recording');
  assert.strictEqual(st.failed.length, 1); assert(/приватне|Private/i.test(st.failed[0].error), st.failed[0].error);
  const big = reqs.filter((r) => r.model === 'whisper-large-v3');
  for (const r of big) { assert.strictEqual(r.language, 'ru'); assert.strictEqual(r.prompt, C.FILLER.ru); }
  // 60 с -> 3 шматки на відео, 3 відео = 9 шматків; збережені до зупинки вдруге не розпізнаються
  assert(saved >= 1, 'at least one chunk saved before stop');
  assert.strictEqual(reqs.slice(firstCalls).filter((r) => r.model === 'whisper-large-v3').length, 9 - saved, 'saved chunks reused');
  assert.strictEqual(reqs.filter((r) => r.model === 'whisper-large-v3-turbo').length, 6, 'two probes per video, not repeated after stop');

  const tr = JSON.parse(fs.readFileSync(path.join(v1, 'transcript.json'), 'utf8'));
  assert.strictEqual(tr.model, 'whisper-large-v3'); assert.strictEqual(tr.language, 'ru'); assert.strictEqual(tr.diarization, null);
  assert(Math.abs(tr.duration_sec - 60) < 0.2, 'duration ' + tr.duration_sec);
  assert.strictEqual(tr.segments.length, 6);
  for (let i = 1; i < tr.segments.length; i++) assert(tr.segments[i].start >= tr.segments[i - 1].start, 'segments in order');
  assert.strictEqual(tr.segments[1].text, 'э-э я я', 'verbatim text');
  assert.deepStrictEqual(tr.segments[1].words.map((w) => w.word), ['э-э', 'я', 'я']);
  assert(tr.segments[2].start > 10 && tr.segments[2].words[0].start > 10, 'second chunk shifted to global time');
  for (const sg of tr.segments) for (const w of sg.words) assert(w.start >= sg.start - 0.03 && w.start <= sg.end + 0.03);
  assert(!fs.existsSync(path.join(v1, '.parts')), 'temp parts removed');

  const meta = JSON.parse(fs.readFileSync(path.join(v1, 'metadata.json'), 'utf8'));
  assert.deepStrictEqual(Object.keys(meta), ['url', 'video_id', 'title', 'description', 'channel_name', 'channel_id', 'upload_date', 'duration_sec']);
  assert.strictEqual(meta.video_id, 'vvvvvvvvvv1'); assert.strictEqual(meta.upload_date, '2024-01-31');
  assert.strictEqual(meta.description, 'Опис\nу два рядки\tі таб'); assert.strictEqual(meta.duration_sec, 60);
  // звук після розпізнавання видалено (буфер лише на одне відео); metadata і transcript лишились
  assert(!fs.readdirSync(v1).some((f) => /^audio\./.test(f)), 'audio deleted after transcription');
  // буфер наперед: звук наступного відео качався ще до того, як закінчилось розпізнавання попереднього
  const log = fs.readFileSync(path.join(TMP, 'yt.log'), 'utf8').split('\n').filter((l) => l.includes('--no-simulate')).map((l) => l.split('v=')[1]);
  assert(log.includes('vvvvvvvvvv2') && log.includes('sssssssssss'), 'all audio fetched: ' + log.join(','));

  const idx = JSON.parse(fs.readFileSync(path.join(root, 'channel.json'), 'utf8'));
  assert.strictEqual(idx.videos.length, 6);
  assert.deepStrictEqual(idx.videos.map((v) => v.status).sort(), ['done', 'done', 'done', 'failed', 'live', 'live']);

  // третій запуск: усе готове - жодного запиту в Groq
  const before = reqs.length;
  const st3 = await C.runChannel(mk());
  assert.strictEqual(reqs.length, before, 'nothing re-transcribed');
  assert.strictEqual(st3.skipped, 3);
  assert(firstCalls >= 3);

  // «Залишати звук»: оригінальний файл від yt-dlp лишається без змін
  const keepRoot = path.join(TMP, 'out-keep');
  await C.runChannel(mk({ root: keepRoot, keepAudio: true, lang: 'ru' }));
  assert(fs.readFileSync(path.join(keepRoot, 'vvvvvvvvvv1', 'audio.webm')).equals(fs.readFileSync(SRC)), 'original audio kept untouched');
  assert(fs.existsSync(path.join(keepRoot, 'vvvvvvvvvv1', 'transcript.json')));

  // 5 збоїв поспіль - канал зупиняється з поясненням
  const broken = mk({ audioArgs: (u, dir) => ['--fail', u], root: path.join(TMP, 'out2') });
  const bt = { ...t, ytdlp: path.join(BIN, 'nope') };
  fs.writeFileSync(bt.ytdlp, '#!/bin/sh\nif echo "$@" | grep -q flat-playlist; then for i in 1 2 3 4 5 6; do printf "CVLIST\\tabcdefghij$i\\tx\\t10\\tnot_live\\tpublic\\n"; done; exit 0; fi\necho "ERROR: Sign in to confirm you\'re not a bot" >&2; exit 1\n');
  fs.chmodSync(bt.ytdlp, 0o755);
  await assert.rejects(C.runChannel({ ...broken, t: bt, listArgs: (u) => ['--flat-playlist', u] }), /бот|bot/i);

  // мало місця на диску: пауза з поясненням, нічого не качається
  process.env.CV_CHAN_MIN_FREE = String(1e18);
  delete require.cache[require.resolve(path.join(LIB, 'channel.js'))];
  const C2 = require(path.join(LIB, 'channel.js'));
  const waits = [];
  const ytBefore = fs.readFileSync(path.join(TMP, 'yt.log'), 'utf8').split('\n').length;
  const dctx = mk({ root: path.join(TMP, 'out-disk'), onDisk: (free) => { waits.push(['disk', free]); if (free) ac.abort(); } });
  await assert.rejects(C2.runChannel(dctx), (e) => e instanceof C2.Stop);
  assert(waits.length && waits[0][0] === 'disk' && waits[0][1] > 0, 'disk wait: ' + JSON.stringify(waits));
  const ytAfter = fs.readFileSync(path.join(TMP, 'yt.log'), 'utf8').split('\n').filter((l) => l.includes('--no-simulate')).length;
  assert.strictEqual(fs.readFileSync(path.join(TMP, 'yt.log'), 'utf8').split('\n').slice(ytBefore - 1).filter((l) => l.includes('--no-simulate')).length, 0, 'nothing downloaded on low disk');
  assert(ytAfter > 0);
  delete process.env.CV_CHAN_MIN_FREE;

  server.close();
  fs.rmSync(TMP, { recursive: true, force: true });
  console.log('channel ok');
})().catch((e) => { console.error(e); process.exit(1); });
