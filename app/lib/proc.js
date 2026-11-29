'use strict';
const { spawn, execFile } = require('child_process');

const isWin = process.platform === 'win32';

// Запускає процес і віддає рядки stdout/stderr по одному.
function run(exe, args, { cwd, env, onLine, rawStdout } = {}) {
  const child = spawn(exe, args, {
    cwd, windowsHide: true,
    env: { ...process.env, PYTHONIOENCODING: 'utf-8', PYTHONUTF8: '1', ...(env || {}) },
  });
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

function killTree(child) {
  if (!child || child.exitCode !== null) return;
  if (isWin) execFile('taskkill', ['/PID', String(child.pid), '/T', '/F'], { windowsHide: true }, () => {});
  else try { child.kill('SIGKILL'); } catch { }
}

module.exports = { run, killTree, isWin };
