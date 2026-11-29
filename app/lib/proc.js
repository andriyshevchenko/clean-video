'use strict';
const { spawn, execFile } = require('child_process');

const isWin = process.platform === 'win32';

// Запускає процес і віддає рядки stdout/stderr по одному.
function run(exe, args, { cwd, env, onLine, rawStdout } = {}) {
  const t0 = Date.now();
  const child = spawn(exe, args, {
    cwd, windowsHide: true,
    env: { ...process.env, PYTHONIOENCODING: 'utf-8', PYTHONUTF8: '1', ...(env || {}) },
  });
  // запуск процесу блокує програму; на Windows антивірус може перевіряти великий exe десятки секунд
  const dt = Date.now() - t0;
  if (dt > 300 && run.onSlowSpawn) run.onSlowSpawn(exe, dt);
  const lines = [];
  const feed = (stream) => {
    let buf = '';
    stream.setEncoding('utf8');
    stream.on('data', (d) => {
      buf += d;
      const parts = buf.split(/\r\n|\n|\r/);
      buf = parts.pop();
      for (const l of parts) { if (l === '') continue; lines.push(l); if (lines.length > 4000) lines.shift(); onLine && onLine(l); }
    });
    stream.on('end', () => { if (buf) { lines.push(buf); onLine && onLine(buf); buf = ''; } });
  };
  if (!rawStdout) feed(child.stdout);
  feed(child.stderr);
  const done = new Promise((resolve) => {
    child.on('error', (e) => { lines.push('ERROR: ' + e.message); resolve({ code: -1, lines }); });
    child.on('close', (code) => resolve({ code: code ?? -1, lines }));
  });
  return { child, done, lines };
}

// Перший запуск великих exe (ffmpeg ~100 МБ) Windows Defender перевіряє, і весь цей час той, хто запускає,
// стоїть. Робимо перший запуск в окремому потоці, щоб вікно не зависало, коли користувач натисне кнопку.
function warmUp(exes, cb) {
  const { Worker } = require('worker_threads');
  const code = `const { spawnSync } = require('child_process'); const { workerData, parentPort } = require('worker_threads');
    const out = []; for (const e of workerData) { const t = Date.now(); const r = spawnSync(e, ['-version'], { windowsHide: true, timeout: 120000 }); out.push([e, Date.now() - t, r.error ? r.error.message : r.status]); }
    parentPort.postMessage(out);`;
  try {
    const w = new Worker(code, { eval: true, workerData: exes });
    w.once('message', (m) => cb && cb(m));
    w.once('error', (e) => cb && cb([['worker', 0, e.message]]));
    w.unref();
  } catch (e) { cb && cb([['worker', 0, e.message]]); }
}

function killTree(child) {
  if (!child || child.exitCode !== null) return;
  if (isWin) execFile('taskkill', ['/PID', String(child.pid), '/T', '/F'], { windowsHide: true }, () => {});
  else try { child.kill('SIGKILL'); } catch { }
}

module.exports = { run, killTree, warmUp, isWin };
