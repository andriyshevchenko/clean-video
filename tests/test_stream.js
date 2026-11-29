// Потокове скачування на справжньому yt-dlp: локальний DASH-маніфест з окремими відео й звуком (як на YouTube).
// Пропускається, якщо yt-dlp не встановлено.
process.env.CV_TOOLS = 'system';
const http = require('http');
const fs = require('fs');
const os = require('os');
const path = require('path');
const assert = require('assert');
const { execFileSync, spawnSync } = require('child_process');
const LIB = path.join(__dirname, '..', 'app', 'lib');
const stream = require(path.join(LIB, 'stream.js'));
const yt = require(path.join(LIB, 'ytdlp.js'));
const { toolPaths } = require(path.join(LIB, 'tools.js'));

const FIX = fs.mkdtempSync(path.join(os.tmpdir(), 'cvstream-'));
// yt-dlp як команда (pip ставить модуль; на CI - теж)
const BIN = path.join(FIX, 'bin'); fs.mkdirSync(BIN);
const hasCli = spawnSync('yt-dlp', ['--version']).status === 0;
const hasMod = spawnSync('python3', ['-m', 'yt_dlp', '--version']).status === 0;
if (!hasCli && !hasMod) { console.log('yt-dlp not installed, skipping stream test'); process.exit(0); }
if (!hasCli) { fs.writeFileSync(path.join(BIN, 'yt-dlp'), '#!/bin/sh\nexec python3 -m yt_dlp "$@"\n'); fs.chmodSync(path.join(BIN, 'yt-dlp'), 0o755); process.env.PATH = BIN + ':' + process.env.PATH; }

const ff = (args) => execFileSync('ffmpeg', ['-v', 'error', '-y', ...args]);
ff(['-f', 'lavfi', '-i', 'testsrc2=size=640x360:rate=25:duration=30', '-c:v', 'libx264', '-preset', 'ultrafast', '-g', '50', '-an', '-movflags', '+faststart', path.join(FIX, 'v.mp4')]);
ff(['-f', 'lavfi', '-i', 'sine=frequency=500:duration=30', '-c:a', 'aac', '-b:a', '96k', '-movflags', '+faststart', path.join(FIX, 'a.m4a')]);
fs.writeFileSync(path.join(FIX, 'm.mpd'), `<?xml version="1.0"?>
<MPD xmlns="urn:mpeg:dash:schema:mpd:2011" type="static" mediaPresentationDuration="PT30S" minBufferTime="PT2S" profiles="urn:mpeg:dash:profile:isoff-on-demand:2011"><Period>
<AdaptationSet mimeType="video/mp4"><Representation id="v360" codecs="avc1.64001e" width="640" height="360" bandwidth="800000"><BaseURL>v.mp4</BaseURL></Representation></AdaptationSet>
<AdaptationSet mimeType="audio/mp4"><Representation id="a96" codecs="mp4a.40.2" bandwidth="96000"><BaseURL>a.m4a</BaseURL></Representation></AdaptationSet>
</Period></MPD>`);

const srv = http.createServer((req, res) => {
  const f = path.join(FIX, decodeURIComponent(req.url.split('?')[0]).replace(/^\/+/, ''));
  let st; try { st = fs.statSync(f); } catch { res.writeHead(404); return res.end(); }
  const m = /bytes=(\d*)-(\d*)/.exec(req.headers.range || '');
  let s = 0, e = st.size - 1, code = 200;
  if (m) { s = m[1] === '' ? st.size - +m[2] : +m[1]; e = m[2] !== '' && m[1] !== '' ? Math.min(+m[2], st.size - 1) : st.size - 1; code = 206; }
  res.writeHead(code, { 'Content-Length': e - s + 1, 'Accept-Ranges': 'bytes', ...(code === 206 ? { 'Content-Range': `bytes ${s}-${e}/${st.size}` } : {}) });
  fs.createReadStream(f, { start: s, end: e }).pipe(res);
});

const probe = (f) => execFileSync('ffprobe', ['-v', 'error', '-show_entries', 'format=duration:stream=codec_name', '-of', 'csv=p=0', f]).toString().trim().split('\n');

srv.listen(0, async () => {
  const url = `http://127.0.0.1:${srv.address().port}/m.mpd`;
  const t = toolPaths(FIX);
  const base = yt.baseArgs(t, { account: 'none' }, {});

  // 1) лише звук (вбудовуване відео): раніше падало через формат ipod
  const wdA = path.join(FIX, 'wa'); fs.mkdirSync(wdA);
  let lastA = 0;
  const a = stream.start({ t, ytArgs: stream.streamArgs(base, { audioOnly: true }), url, workDir: wdA, outFile: path.join(FIX, 'A [x].m4a'), audioOnly: true, onProgress: (p) => { lastA = p.seconds; } });
  const ra = await a.done;
  console.log('audio-only:', ra.ok, ra.error || '', probe(ra.outFile || '/dev/null').join(' '), 'pcm', fs.statSync(a.pcm).size, 'progress', lastA.toFixed(1));
  assert(ra.ok && !ra.truncated, 'audio-only stream ok');
  assert(Math.abs(fs.statSync(a.pcm).size / stream.PCM_BPS - 30) < 0.5, 'pcm covers 30 s');

  // 2) відео + звук: HLS для телефона + MP4 у бібліотеку
  const wdV = path.join(FIX, 'wv'); fs.mkdirSync(wdV);
  const v = stream.start({ t, ytArgs: stream.streamArgs(base, { audioOnly: false, height: 720 }), url, workDir: wdV, outFile: path.join(FIX, 'V [x].mp4'), audioOnly: false });
  const rv = await v.done;
  const m3u8 = fs.readFileSync(path.join(v.hlsDir, 'index.m3u8'), 'utf8');
  console.log('video:', rv.ok, probe(rv.outFile).join(' '), 'segments', (m3u8.match(/#EXTINF/g) || []).length, 'endlist', /#EXT-X-ENDLIST/.test(m3u8));
  assert(rv.ok && /h264/.test(probe(rv.outFile).join(' ')) && /#EXT-X-ENDLIST/.test(m3u8), 'video stream ok');
  assert(!fs.existsSync(v.tmpOut), 'no temp file left');

  srv.close();
  console.log('STREAM OK');
});
