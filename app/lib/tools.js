'use strict';
const { t: tr } = require('../ui/i18n');
// Інструменти, які застосунок качає сам при першому запуску (як у тестовій версії на PowerShell).
const fs = require('fs');
const path = require('path');
const os = require('os');
const { Readable } = require('stream');
const { pipeline } = require('stream/promises');
const { run, isWin } = require('./proc');

const exe = (n) => (isWin ? n + '.exe' : n);

function toolPaths(home) {
  const bin = path.join(home, 'bin');
  const sys = process.env.CV_TOOLS === 'system';   // для перевірок на Linux: беремо з PATH
  const p = (n) => (sys ? n : path.join(bin, exe(n)));
  return {
    bin,
    ytdlp: p('yt-dlp'), ffmpeg: p('ffmpeg'), ffprobe: p('ffprobe'), deno: p('deno'),
    pot: path.join(bin, exe('bgutil-pot')),
    potPlugins: path.join(bin, 'yt-dlp-plugins'),
    potPluginDir: path.join(bin, 'yt-dlp-plugins', 'bgutil-ytdlp-pot-provider-rs', 'yt_dlp_plugins'),
    firefox: path.join(bin, 'firefox', exe('firefox')),
    sys,
  };
}

const has = (f) => { try { return fs.statSync(f).size > 0; } catch { return false; } };

function status(home) {
  const t = toolPaths(home);
  if (t.sys) return { core: true, pot: false, firefox: false };
  return {
    core: has(t.ytdlp) && has(t.ffmpeg) && has(t.ffprobe) && has(t.deno),
    pot: has(t.pot) && fs.existsSync(t.potPluginDir),
    firefox: has(t.firefox),
  };
}

const GH = 'https://github.com';
const STEPS = [
  { id: 'yt-dlp', label: 'yt-dlp', size: 18, need: (t) => !has(t.ytdlp),
    url: GH + '/yt-dlp/yt-dlp/releases/latest/download/yt-dlp.exe', file: (t) => t.ytdlp },
  { id: 'ffmpeg', label: 'ffmpeg', size: 140, need: (t) => !has(t.ffmpeg) || !has(t.ffprobe),
    url: GH + '/yt-dlp/FFmpeg-Builds/releases/download/latest/ffmpeg-master-latest-win64-gpl.zip', zip: true,
    pick: ['ffmpeg.exe', 'ffprobe.exe'] },
  { id: 'deno', label: 'deno', size: 45, need: (t) => !has(t.deno),
    url: GH + '/denoland/deno/releases/latest/download/deno-x86_64-pc-windows-msvc.zip', zip: true, pick: ['deno.exe'] },
  { id: 'pot', label: 'генератор PO-токенів', size: 46, optional: true, need: (t) => !has(t.pot),   // i18n-keys
    url: GH + '/jim60105/bgutil-ytdlp-pot-provider-rs/releases/latest/download/bgutil-pot-windows-x86_64.exe', file: (t) => t.pot },
  { id: 'pot-plugin', label: 'плагін генератора', size: 1, optional: true, need: (t) => !fs.existsSync(t.potPluginDir),   // i18n-keys
    url: GH + '/jim60105/bgutil-ytdlp-pot-provider-rs/releases/latest/download/bgutil-ytdlp-pot-provider-rs.zip', zip: true,
    unzipTo: (t) => path.join(t.potPlugins, 'bgutil-ytdlp-pot-provider-rs') },
  { id: 'firefox', label: 'Firefox для входу в YouTube', size: 98, optional: true, need: (t) => !has(t.firefox),   // i18n-keys
    url: 'https://download.mozilla.org/?product=firefox-latest-ssl&os=win64&lang=uk', firefox: true },
];

async function download(fetcher, url, dest, onProgress) {
  const res = await fetcher(url, { redirect: 'follow' });
  if (!res.ok) throw new Error(tr('HTTP {code} для {url}', { code: res.status, url }));
  const total = Number(res.headers.get('content-length')) || 0;
  let got = 0, last = 0;
  const body = Readable.fromWeb(res.body);
  body.on('data', (c) => {
    got += c.length;
    const now = Date.now();
    if (now - last > 300) { last = now; onProgress && onProgress(got, total); }
  });
  fs.mkdirSync(path.dirname(dest), { recursive: true });
  await pipeline(body, fs.createWriteStream(dest + '.part'));
  fs.renameSync(dest + '.part', dest);
  onProgress && onProgress(got, total || got);
}

async function unzip(zip, dir) {
  fs.mkdirSync(dir, { recursive: true });
  if (!isWin) { const r = await run('unzip', ['-o', '-q', zip, '-d', dir]).done; if (r.code) throw new Error('unzip ' + r.code); return; }
  // tar.exe є у Windows 10 1803+ і вміє zip; запасний шлях - PowerShell Expand-Archive
  const sysTar = path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'tar.exe');
  if (fs.existsSync(sysTar)) { const r = await run(sysTar, ['-xf', zip, '-C', dir]).done; if (r.code === 0) return; }
  const ps = `Expand-Archive -LiteralPath '${zip.replace(/'/g, "''")}' -DestinationPath '${dir.replace(/'/g, "''")}' -Force`;
  const r = await run('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', ps]).done;
  if (r.code) throw new Error(tr('не вдалося розпакувати {f}: {e}', { f: path.basename(zip), e: r.lines.slice(-3).join(' ') }));
}

function findFiles(dir, names, out = {}) {
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    const f = path.join(dir, e.name);
    if (e.isDirectory()) findFiles(f, names, out);
    else if (names.includes(e.name.toLowerCase()) && !out[e.name.toLowerCase()]) out[e.name.toLowerCase()] = f;
  }
  return out;
}

// onEvent({step, label, got, total, warn})
async function setup(home, fetcher, onEvent) {
  const t = toolPaths(home);
  if (t.sys) return { ok: true, warnings: [] };
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'cvsetup-'));
  const warnings = [];
  try {
    for (const s of STEPS) {
      if (!s.need(t)) continue;
      const ev = (extra) => onEvent && onEvent({ step: s.id, label: tr(s.label), size: s.size, ...extra });
      ev({ got: 0, total: 0 });
      try {
        if (s.file) { await download(fetcher, s.url, s.file(t), (got, total) => ev({ got, total })); continue; }
        const dl = path.join(tmp, s.id + (s.firefox ? '.exe' : '.zip'));
        await download(fetcher, s.url, dl, (got, total) => ev({ got, total }));
        ev({ unpacking: true });
        if (s.firefox) await installFirefox(dl, path.dirname(t.firefox));
        else if (s.unzipTo) await unzip(dl, s.unzipTo(t));
        else {
          const x = path.join(tmp, s.id + '-x');
          await unzip(dl, x);
          const found = findFiles(x, s.pick);
          for (const n of s.pick) {
            if (!found[n]) throw new Error(tr('{f} не знайдено в архіві', { f: n }));
            fs.copyFileSync(found[n], path.join(t.bin, n));
          }
        }
      } catch (e) {
        if (!s.optional) throw e;
        warnings.push(tr(s.label) + ': ' + e.message);
        ev({ warn: e.message });
      }
    }
    return { ok: true, warnings };
  } finally {
    fs.rm(tmp, { recursive: true, force: true }, () => {});
  }
}

// Повний інсталятор Firefox уміє просто розпакуватись: /ExtractDir=<папка>. Нічого не ставить у систему.
async function installFirefox(setupExe, dest) {
  const base = process.env.ProgramData && fs.existsSync(process.env.ProgramData) ? process.env.ProgramData : os.tmpdir();
  const x = path.join(base, 'CleanVideoFF_' + Math.random().toString(36).slice(2, 10));   // ASCII, без пробілів
  try {
    const r = await run(setupExe, ['/ExtractDir=' + x]).done;
    const found = fs.existsSync(x) ? findFiles(x, ['firefox.exe']) : {};
    if (!found['firefox.exe']) throw new Error(tr('firefox.exe не знайдено після розпакування (код {code})', { code: r.code }));
    fs.mkdirSync(dest, { recursive: true });
    fs.cpSync(path.dirname(found['firefox.exe']), dest, { recursive: true, force: true });
  } finally {
    fs.rm(x, { recursive: true, force: true }, () => {});
  }
}

module.exports = { toolPaths, status, setup, STEPS };
