'use strict';
// Перегляд на телефоні.
// 1) Плеєр YouTube: публічна сторінка + таймкоди приглушення в #фрагменті адреси (на сервер не потрапляють).
// 2) Через ноутбук (Wi-Fi): маленький HTTP-сервер у програмі віддає сторінку і файл, доступ за токеном.
const http = require('http');
const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const { pipeline } = require('stream');

const PUBLIC_PAGE = process.env.CV_PHONE_PAGE || 'https://clean-video-watch.vercel.app/';

// [[a,b],...] у секундах -> "1" + base64url(varint [пауза, довжина] у сотих секунди)
function encodeIntervals(iv) {
  const bytes = [];
  const varint = (n) => { n = Math.max(0, Math.round(n)); do { let b = n & 0x7f; n = Math.floor(n / 128); if (n) b |= 0x80; bytes.push(b); } while (n); };
  let t = 0;
  for (const [a, b] of iv) {
    const A = Math.max(t, Math.round(a * 100)), B = Math.max(A + 1, Math.round(b * 100));
    varint(A - t); varint(B - A); t = B;
  }
  return '1' + Buffer.from(bytes).toString('base64url');
}

function youtubeUrl({ vid, title, duration, intervals, lang }) {
  const t = Buffer.from(String(title || '').slice(0, 60), 'utf8').toString('base64url');
  const parts = ['v=' + encodeURIComponent(vid), 'm=' + encodeIntervals(intervals)];
  if (duration) parts.push('d=' + Math.round(duration));
  if (t) parts.push('t=' + t);
  if (lang) parts.push('l=' + lang);   // мова сторінки на телефоні - як у програмі
  return PUBLIC_PAGE + '#' + parts.join('&');
}

// IPv4-адреси в локальній мережі; віртуальні адаптери (WSL, Hyper-V, VPN-и) - в кінець
function lanAddresses() {
  if (process.env.CV_LAN_IP) return [process.env.CV_LAN_IP];   // для тестів
  const out = [];
  for (const [name, list] of Object.entries(os.networkInterfaces())) {
    for (const a of list || []) {
      if (a.family !== 'IPv4' || a.internal) continue;
      const ip = a.address;
      const priv = /^(10\.|192\.168\.|172\.(1[6-9]|2\d|3[01])\.)/.test(ip);
      if (!priv) continue;
      const virtual = /vEthernet|WSL|VirtualBox|VMware|Hyper-V|Docker|Loopback|TAP|Tailscale|ZeroTier|vpn/i.test(name);
      out.push({ ip, name, score: (virtual ? 10 : 0) + (ip.startsWith('192.168.') ? 0 : 1) });
    }
  }
  return out.sort((x, y) => x.score - y.score).map((x) => x.ip);
}

const TYPES = { '.mp4': 'video/mp4', '.m4a': 'audio/mp4', '.webm': 'video/webm', '.mkv': 'video/x-matroska', '.mov': 'video/quicktime', '.mp3': 'audio/mpeg', '.opus': 'audio/ogg' };

// pipeline закриває файл, коли телефон обриває запит (а плеєри роблять це постійно при перемотуванні),
// інакше на Windows файл лишався б заблокованим до перезапуску програми
function stream(res, file, opts) {
  pipeline(fs.createReadStream(file, opts), res, () => {});
}

function sendFile(req, res, file, forceType) {
  let st;
  try { st = fs.statSync(file); } catch { res.writeHead(404); return res.end(); }
  if (!st.isFile()) { res.writeHead(404); return res.end(); }
  const type = forceType || TYPES[path.extname(file).toLowerCase()] || 'application/octet-stream';
  const range = /^bytes=(\d*)-(\d*)$/.exec(req.headers.range || '');
  // "bytes=-" і кілька діапазонів ігноруємо: віддаємо файл цілком (RFC 9110)
  if (range && (range[1] !== '' || range[2] !== '')) {
    let start, end;
    if (range[1] === '') { const n = Number(range[2]); start = Math.max(0, st.size - n); end = st.size - 1; if (n === 0) start = st.size; }
    else { start = Number(range[1]); end = range[2] !== '' ? Number(range[2]) : st.size - 1; }
    if (!(start >= 0 && start < st.size) || end < start) { res.writeHead(416, { 'Content-Range': `bytes */${st.size}` }); return res.end(); }
    end = Math.min(end, st.size - 1);
    res.writeHead(206, { 'Content-Type': type, 'Content-Length': end - start + 1, 'Content-Range': `bytes ${start}-${end}/${st.size}`, 'Accept-Ranges': 'bytes', 'Cache-Control': 'no-store' });
    if (req.method === 'HEAD') return res.end();
    return stream(res, file, { start, end });
  }
  res.writeHead(200, { 'Content-Type': type, 'Content-Length': st.size, 'Accept-Ranges': 'bytes', 'Cache-Control': 'no-store' });
  if (req.method === 'HEAD') return res.end();
  stream(res, file);
}

// getJob(id) -> { title, duration, file, clean:boolean, intervals } | null
function startServer({ token, getJob, log, port = 8765 }) {
  const page = fs.readFileSync(path.join(__dirname, '..', 'phone', 'index.html'));
  const tok = Buffer.from(token);
  const okToken = (k) => { if (typeof k !== 'string') return false; const b = Buffer.from(k); return b.length === tok.length && crypto.timingSafeEqual(b, tok); };
  const server = http.createServer((req, res) => {
    try { handle(req, res); }
    catch (e) { log && log('phone request error', e.message); if (!res.headersSent) res.writeHead(400); res.end(); }
  });
  function handle(req, res) {
    let u;
    try { u = new URL(req.url, 'http://x'); } catch { res.writeHead(400); return res.end(); }
    const parts = u.pathname.split('/');
    // бібліотека для HLS (публічний код, без токена)
    if (u.pathname === '/static/hls.min.js') {
      let f; try { f = require.resolve('hls.js/dist/hls.min.js'); } catch { res.writeHead(404); return res.end(); }
      res.writeHead(200, { 'Content-Type': 'text/javascript; charset=utf-8', 'Cache-Control': 'public, max-age=86400' });
      return res.end(fs.readFileSync(f));
    }
    // HLS: токен у шляху, щоб відносні адреси шматків у плейлисті його зберігали
    if (parts[1] === 'h') {
      const [, , k, hid, name] = parts;
      if (!okToken(k)) { res.writeHead(403); return res.end(); }
      if (!/^(index\.m3u8|s\d{5}\.ts)$/.test(name || '')) { res.writeHead(404); return res.end(); }
      let jid = ''; try { jid = decodeURIComponent(hid || ''); } catch { res.writeHead(400); return res.end(); }
      const job = getJob(jid);
      const dir = job && job.hlsDir;
      if (!dir) { res.writeHead(404); return res.end(); }
      const f = path.join(dir, name);
      if (name.endsWith('.m3u8')) {
        let txt; try { txt = fs.readFileSync(f); } catch { res.writeHead(404); return res.end(); }
        // EXT-X-START: вбудований плеєр HLS (iPhone) інакше почав би з кінця вже скачаного
        const body = String(txt).replace(/^#EXTM3U\r?\n/, (m) => (/#EXT-X-START/.test(txt) ? m : m + '#EXT-X-START:TIME-OFFSET=0\n'));
        res.writeHead(200, { 'Content-Type': 'application/vnd.apple.mpegurl', 'Cache-Control': 'no-store' });
        return res.end(body);
      }
      return sendFile(req, res, f, 'video/mp2t');
    }
    // жива трансляція: плейлисти складає програма (restream.playlist), шматки - файли в папці трансляції
    if (parts[1] === 'r') {
      const [, , k, rid, name] = parts;
      if (!okToken(k)) { res.writeHead(403); return res.end(); }
      if (!/^((master|video|audio)\.m3u8|[av]_\d{6}\.ts)$/.test(name || '')) { res.writeHead(404); return res.end(); }
      let jid = ''; try { jid = decodeURIComponent(rid || ''); } catch { res.writeHead(400); return res.end(); }
      const job = getJob(jid);
      const rs = job && job.rs;
      if (!rs) { res.writeHead(404); return res.end(); }
      if (name.endsWith('.m3u8')) {
        res.writeHead(200, { 'Content-Type': 'application/vnd.apple.mpegurl', 'Cache-Control': 'no-store' });
        return res.end(rs.playlist(name));
      }
      return sendFile(req, res, path.join(rs.dir, name), 'video/mp2t');
    }
    const [, kind, rawId] = parts;
    let id = '';
    try { id = decodeURIComponent(rawId || ''); } catch { res.writeHead(400); return res.end(); }
    if (!['w', 'api', 'v'].includes(kind) || !id) { res.writeHead(404); return res.end('Clean Video'); }
    if (!okToken(u.searchParams.get('k'))) { res.writeHead(403); return res.end('forbidden'); }
    const job = getJob(id);
    if (!job) { res.writeHead(404); return res.end('not found'); }
    // плеєр YouTube вимагає Referer; для іншого сайту браузер передає лише адресу ноутбука, без токена
    if (kind === 'w') { res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store', 'Referrer-Policy': 'strict-origin-when-cross-origin' }); return res.end(page); }
    if (kind === 'api') {
      res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
      const e = encodeURIComponent(id), k = encodeURIComponent(token);
      return res.end(JSON.stringify({
        title: job.title, duration: job.duration, clean: job.clean, intervals: job.clean ? [] : job.intervals,
        status: job.status, stage: job.stage, pct: job.pct, live: job.live, active: !!job.active, broken: !!job.broken, gen: job.gen || null, analyzedUntil: job.analyzedUntil,
        yt: job.yt || null,
        hls: job.rs ? `/r/${k}/${e}/master.m3u8` : job.hlsDir ? `/h/${k}/${e}/index.m3u8` : null,
        restream: job.restream || null,
        video: job.file ? `/v/${e}?k=${k}` : null,
      }));
    }
    if (!job.file) { res.writeHead(404); return res.end(); }
    log && log('phone: stream', id, req.headers.range || 'full');
    return sendFile(req, res, job.file);
  }
  let current = port;
  return new Promise((resolve) => {
    server.on('error', (e) => {
      // EACCES: на Windows частину портів резервують Hyper-V/WSL/Docker
      if (['EADDRINUSE', 'EACCES'].includes(e.code) && current < port + 20 && !server.listening) { current++; server.listen(current, '0.0.0.0'); }
      else { log && log('phone server error', e.message); resolve({ server: null, port: 0, error: e.message }); }
    });
    server.listen(current, '0.0.0.0', () => resolve({ server, port: current }));
  });
}

module.exports = { encodeIntervals, youtubeUrl, lanAddresses, startServer, PUBLIC_PAGE };
