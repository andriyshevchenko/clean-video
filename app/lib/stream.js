'use strict';
const { t: tr } = require('../ui/i18n');
// Скачування «дивитися відразу»: yt-dlp зливає відео і звук на льоту (--downloader ffmpeg -o -),
// а наш ffmpeg з того самого потоку одночасно робить:
//   1) шматки HLS для телефона (з'являються кожні ~4 с, телефон грає вже скачане);
//   2) звичайний файл у папці з відео (MP4 або M4A);
//   3) сирий звук 16 кГц для пошуку матів (audio.pcm, 32 000 байт на секунду).
const fs = require('fs');
const path = require('path');
const { run, killTree } = require('./proc');

const PCM_BPS = 32000;   // 16 кГц × 16 біт × моно

function streamArgs(baseArgs, { audioOnly, height }) {
  const fmt = audioOnly
    ? ['-f', 'ba[ext=m4a]/ba']
    // H.264 + AAC: грає на будь-якому телефоні й без перекодування лягає в HLS
    : ['-f', 'bv*+ba/b', '-S', `res:${height || 720},vcodec:h264,acodec:m4a`];
  // ffmpeg_o:-f mpegts - інакше для одного m4a yt-dlp вибирає формат ipod, який не пишеться в потік;
  // -rw_timeout - щоб завислий зв'язок не тримав скачування вічно
  return baseArgs.concat(fmt, ['--downloader', 'ffmpeg',
    '--downloader-args', 'ffmpeg_i:-reconnect 1 -reconnect_streamed 1 -reconnect_delay_max 10 -rw_timeout 20000000',
    '--downloader-args', 'ffmpeg_o:-f mpegts',
    '-o', '-']);
}

// onProgress({ seconds }) - скільки секунд відео вже оброблено
function start({ t, ytArgs, url, workDir, outFile, audioOnly, onProgress, onLine, register }) {
  const hlsDir = path.join(workDir, 'hls');
  fs.rmSync(hlsDir, { recursive: true, force: true });
  fs.mkdirSync(hlsDir, { recursive: true });
  const pcm = path.join(workDir, 'audio.pcm');
  fs.rmSync(pcm, { force: true });
  const tmpOut = outFile.replace(/(\.\w+)$/, '.part$1');

  const ffArgs = ['-y', '-v', 'error', '-nostats', '-progress', 'pipe:1', '-fflags', '+genpts', '-i', 'pipe:0'];
  if (!audioOnly) {
    ffArgs.push('-map', '0:v:0', '-map', '0:a:0', '-c', 'copy', '-f', 'hls', '-hls_time', '4', '-hls_list_size', '0',
      '-hls_playlist_type', 'event', '-hls_flags', 'independent_segments+temp_file',
      '-hls_segment_filename', path.join(hlsDir, 's%05d.ts'), path.join(hlsDir, 'index.m3u8'));
    ffArgs.push('-map', '0:v:0', '-map', '0:a:0', '-c', 'copy', '-movflags', '+faststart', tmpOut);
  } else {
    ffArgs.push('-map', '0:a:0', '-c', 'copy', '-movflags', '+faststart', tmpOut);
  }
  ffArgs.push('-map', '0:a:0', '-af', 'aresample=async=1:min_hard_comp=0.01:first_pts=0', '-ac', '1', '-ar', '16000', '-c:a', 'pcm_s16le', '-flush_packets', '1', '-f', 's16le', pcm);   // інакше ffmpeg пише шматками по ~8 с

  const yt = run(t.ytdlp, ytArgs.concat(['--', url]), { rawStdout: true, onLine });
  const ff = run(t.ffmpeg, ffArgs, {
    onLine: (l) => {
      const m = /^out_time_us=(\d+)/.exec(l);
      if (m && onProgress) onProgress({ seconds: Number(m[1]) / 1e6 });
      else if (!/^(frame|fps|stream_\d|bitrate|total_size|out_time\w*|dup_frames|drop_frames|speed|progress)=/.test(l)) onLine && onLine('ffmpeg: ' + l);
    },
  });
  register && register(yt.child); register && register(ff.child);
  yt.child.stdout.pipe(ff.child.stdin);
  ff.child.stdin.on('error', () => killTree(yt.child));   // ffmpeg упав - зупиняємо і yt-dlp
  ff.child.on('exit', () => { if (yt.child.exitCode === null) killTree(yt.child); });

  // ніколи не кидає: результат у { ok, error }
  const done = Promise.all([yt.done, ff.done]).then(async ([a, b]) => {
    const all = a.lines.concat(b.lines).join('\n');
    // ffmpeg, не дочекавшись даних після обриву, все одно виходить з кодом 0 - ловимо по журналу
    const truncated = /Stream ends prematurely|Error during demuxing/i.test(all);
    let ok = a.code === 0 && b.code === 0;
    try { ok = ok && fs.statSync(tmpOut).size > 0; } catch { ok = false; }
    let error = null;
    if (ok) {
      for (let i = 0; ; i++) {
        try { fs.renameSync(tmpOut, outFile); break; }
        catch (e) { if (i >= 8) { ok = false; error = tr('Не вдалося зберегти файл: {e}', { e: e.message }); break; } await new Promise((r) => setTimeout(r, 500 * (i + 1))); }
      }
    }
    if (!ok) { try { fs.rmSync(tmpOut, { force: true }); } catch { } }
    return { ok, truncated, error, ytLines: a.lines, ffLines: b.lines, outFile: ok ? outFile : null };
  }).catch((e) => ({ ok: false, error: e.message, ytLines: [], ffLines: [], outFile: null }));
  return { done, hlsDir, pcm, tmpOut, children: [yt.child, ff.child] };
}

module.exports = { start, streamArgs, PCM_BPS };
