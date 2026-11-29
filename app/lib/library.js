'use strict';
// Бібліотека: що лежить у папці з відео, розміри папок, мініатюри, перенесення старих інструментів.
const fs = require('fs');
const fsp = fs.promises;
const path = require('path');
const crypto = require('crypto');
const { run, isWin } = require('./proc');

const MEDIA = new Set(['.mkv', '.mp4', '.webm', '.mov', '.avi', '.m4a', '.mp3', '.opus', '.wav', '.flac', '.ogg']);
const CLEAN_RE = / \[clean\](\.part)?\.\w+$/i;
// проміжні файли yt-dlp і наші недороблені: .part, .ytdl, .f400.mp4, .temp.mkv, .part.mp4
const TEMP_RE = /\.(part|ytdl)$|\.part-Frag\d+|\.f\d+(-\d+)?\.\w+$|\.temp\.\w+$|\.part\.\w+$/i;

const norm = (p) => (isWin ? path.resolve(p).toLowerCase() : path.resolve(p));
const cleanName = (base, ext) => base + ' [clean]' + ext;

// Плаский список медіафайлів у папці з парою «очищений файл», якщо він є.
async function scan(dir) {
  let names;
  try { names = await fsp.readdir(dir); } catch { return null; }   // null: папка недоступна (диск відключено)
  const set = new Set(names.map((n) => (isWin ? n.toLowerCase() : n)));
  const out = [];
  for (const n of names) {
    const ext = path.extname(n).toLowerCase();
    if (!MEDIA.has(ext) || TEMP_RE.test(n) || CLEAN_RE.test(n)) continue;
    const full = path.join(dir, n);
    let st;
    try { st = await fsp.stat(full); } catch { continue; }
    if (!st.isFile()) continue;
    const base = n.slice(0, n.length - ext.length);
    let clean = null, cleanSize = 0;
    const twin = hasTwin(names, n);
    for (const ce of ['.mp4', '.mkv', '.m4a']) {
      const cn = twin ? cleanName(base + ' (' + ext.slice(1) + ')', ce) : cleanName(base, ce);
      if (set.has(isWin ? cn.toLowerCase() : cn)) {
        clean = path.join(dir, cn);
        try { cleanSize = (await fsp.stat(clean)).size; } catch { clean = null; }
        if (clean) break;
      }
    }
    out.push({ path: full, title: base.replace(/ \[[\w-]{11}\]$/, ''), vid: (/ \[([\w-]{11})\]$/.exec(base) || [])[1] || null,
      size: st.size, mtime: st.mtimeMs, clean, cleanSize });
  }
  return out;
}

// Є інший медіафайл з такою самою назвою, але іншим розширенням (та сама пісня в .mkv і .mp4)?
function hasTwin(names, name) {
  const ext = path.extname(name), base = name.slice(0, name.length - ext.length);
  const lb = isWin ? base.toLowerCase() : base;
  return names.some((o) => {
    if (o === name) return false;
    const oe = path.extname(o).toLowerCase();
    if (!MEDIA.has(oe) || TEMP_RE.test(o) || CLEAN_RE.test(o)) return false;
    const ob = o.slice(0, o.length - oe.length);
    return (isWin ? ob.toLowerCase() : ob) === lb;
  });
}

// Куди писати очищену версію. Для «близнюків» додаємо розширення джерела, щоб не перезаписати чужу.
function cleanTarget(file, outExt) {
  const dir = path.dirname(file), name = path.basename(file), ext = path.extname(name);
  const base = name.slice(0, name.length - ext.length).replace(/ \[clean\]$/, '');
  let names = [];
  try { names = fs.readdirSync(dir); } catch { }
  return path.join(dir, hasTwin(names, name) ? cleanName(base + ' (' + ext.slice(1) + ')', outExt) : cleanName(base, outExt));
}

async function dirSize(dir, limit = 200000) {
  let total = 0, count = 0;
  const walk = async (d) => {
    let ents;
    try { ents = await fsp.readdir(d, { withFileTypes: true }); } catch { return; }
    for (const e of ents) {
      if (++count > limit) return;
      const f = path.join(d, e.name);
      if (e.isDirectory()) await walk(f);
      else if (e.isFile()) { try { total += (await fsp.stat(f)).size; } catch { } }
    }
  };
  await walk(dir);
  return total;
}

// Кадр із відео для мініатюри; кешується за шляхом і часом зміни файлу.
async function thumbnail(t, file, thumbsDir, duration) {
  let st;
  try { st = fs.statSync(file); } catch { return null; }
  const key = crypto.createHash('sha1').update(norm(file) + '|' + st.mtimeMs).digest('hex').slice(0, 16);
  const out = path.join(thumbsDir, key + '.jpg');
  if (fs.existsSync(out)) return out;
  fs.mkdirSync(thumbsDir, { recursive: true });
  const at = duration ? Math.min(60, duration * 0.1) : 5;
  const r = await run(t.ffmpeg, ['-y', '-v', 'error', '-ss', String(at), '-i', file, '-frames:v', '1', '-vf', 'scale=336:-2', '-q:v', '5', out]).done;
  if (r.code || !fs.existsSync(out)) {
    // дуже короткі відео: беремо перший кадр
    const r2 = await run(t.ffmpeg, ['-y', '-v', 'error', '-i', file, '-frames:v', '1', '-vf', 'scale=336:-2', '-q:v', '5', out]).done;
    if (r2.code || !fs.existsSync(out)) return null;
  }
  return out;
}

// Шукає у вказаній папці інструменти і вхід зі старих версій (CleanVideo-test чи портативної 0.1).
function findOld(folder) {
  const cands = [folder, path.join(folder, 'bin'), path.dirname(folder)];
  let bin = null;
  for (const c of cands) {
    const b = path.basename(c).toLowerCase() === 'bin' ? c : path.join(c, 'bin');
    if (fs.existsSync(path.join(b, isWin ? 'yt-dlp.exe' : 'yt-dlp')) || fs.existsSync(path.join(b, isWin ? 'ffmpeg.exe' : 'ffmpeg'))) { bin = b; break; }
  }
  const root = bin ? path.dirname(bin) : folder;
  const profile = [path.join(root, 'firefox-profile'), path.join(folder, 'firefox-profile')].find((p) => fs.existsSync(path.join(p, 'prefs.js')) || fs.existsSync(path.join(p, 'cookies.sqlite'))) || null;
  return { bin, profile };
}

// Копіює (або переносить) те, чого ще немає у спільній папці. Нічого наявного не перезаписує.
async function importOld(found, dataDir, { move = false } = {}) {
  const done = [];
  const put = async (src, dst) => {
    if (!src || fs.existsSync(dst) && fs.readdirSync(dst).length) return false;
    fs.mkdirSync(path.dirname(dst), { recursive: true });
    if (move) { try { fs.renameSync(src, dst); return true; } catch { /* інший диск - копіюємо */ } }
    await fsp.cp(src, dst, { recursive: true, force: false, errorOnExist: false });
    return true;
  };
  if (found.bin) {
    const dst = path.join(dataDir, 'bin');
    fs.mkdirSync(dst, { recursive: true });
    for (const n of fs.readdirSync(found.bin)) {
      const s = path.join(found.bin, n), d = path.join(dst, n);
      if (fs.existsSync(d)) continue;
      if (move) { try { fs.renameSync(s, d); done.push(n); continue; } catch { } }
      await fsp.cp(s, d, { recursive: true });
      done.push(n);
    }
  }
  if (await put(found.profile, path.join(dataDir, 'firefox-profile'))) done.push('firefox-profile');
  return done;
}

module.exports = { scan, dirSize, thumbnail, findOld, importOld, norm, cleanTarget, hasTwin, MEDIA };
