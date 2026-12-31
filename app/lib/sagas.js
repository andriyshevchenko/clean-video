'use strict';
// Сага - одне проходження: імʼя + папка з відео. Усередині: відео з журналами, хроніка, ролик, Shorts, розмова.
// id саги - префікс назв її записів (da -> da_2026-12-14_01), тож запис завжди знає свою сагу (story.groupOf).
const fs = require('fs');
const path = require('path');
const story = require('./story');
const { VIDEO_EXT } = require('./prep');

const TR = { а: 'a', б: 'b', в: 'v', г: 'h', ґ: 'g', д: 'd', е: 'e', є: 'ie', ж: 'zh', з: 'z', и: 'y', і: 'i', ї: 'i', й: 'i', к: 'k', л: 'l', м: 'm', н: 'n', о: 'o', п: 'p', р: 'r', с: 's', т: 't', у: 'u', ф: 'f', х: 'kh', ц: 'ts', ч: 'ch', ш: 'sh', щ: 'shch', ю: 'iu', я: 'ia', ы: 'y', э: 'e', ё: 'e' };
const RESERVED = /^(con|prn|aux|nul|com\d|lpt\d|video|vid)$/;
function newId(name, taken) {
  let base = [...String(name || '').toLowerCase()].map((c) => (c in TR ? TR[c] : c)).join('').replace(/[^a-z0-9]+/g, '').slice(0, 9);
  if (base.length < 2 || RESERVED.test(base)) base = 'saga';
  for (let i = 1; ; i++) { const id = base + (i > 1 ? i : ''); if (!taken.has(id)) return id; }
}

const norm = (p) => { const s = path.resolve(String(p || '')); return process.platform === 'win32' ? s.toLowerCase() : s; };
// відео папки (без підпапок), за назвою: тоді номери за день ідуть по порядку. null - папки немає
function videosIn(folder) {
  let list; try { list = fs.readdirSync(folder); } catch { return null; }
  return list.filter((f) => VIDEO_EXT.test(f) && !f.startsWith('.')).sort((a, b) => a.localeCompare(b, undefined, { numeric: true })).map((f) => path.join(folder, f));
}
// нові відео папки: ще не в списку (known - шляхи) і вже дописані (OBS може писати саме зараз)
function fresh(folder, known, now = Date.now()) {
  const have = new Set([...known].map(norm));
  return (videosIn(folder) || []).filter((f) => { if (have.has(norm(f))) return false; try { const st = fs.statSync(f); return st.size > 0 && now - st.mtimeMs > 60e3; } catch { return false; } });
}

// файл саг: якщо не читається - беремо попередню копію, а зіпсований лишаємо поруч, а не затираємо
function load(file, log = () => {}) {
  const read = (f) => { const j = JSON.parse(fs.readFileSync(f, 'utf8')); if (!Array.isArray(j)) throw new Error('not a list'); return j; };
  for (let i = 0; i < 4; i++) {
    try { return read(file); } catch (e) {
      if (e.code === 'ENOENT') break;
      log('cannot read', e.message);
      if (e.code && i < 3) { Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 150); continue; }
      try { fs.copyFileSync(file, file + '.bad-' + Date.now()); } catch { }
      break;
    }
  }
  try { return read(file + '.bak'); } catch { return []; }
}

// записи зі старих версій, де саг не було: кожна група стає сагою. Папка - та, звідки більшість відео
function sync(sagas, evs) {
  let changed = false;
  for (const g of new Set(evs.map((e) => story.groupOf(e.id)))) {
    if (sagas.some((s) => s.id === g)) continue;
    const mine = evs.filter((e) => story.groupOf(e.id) === g), n = new Map();
    for (const e of mine) { const d = path.dirname(e.source); n.set(d, (n.get(d) || 0) + 1); }
    sagas.push({ id: g, name: '', folder: [...n].sort((a, b) => b[1] - a[1])[0][0], createdAt: Math.min(...mine.map((e) => e.createdAt || Date.now())) });
    changed = true;
  }
  return changed;
}

// те саме відео в іншій сазі: кадри, звук і manifest - звідти (рахувати їх удруге марно); з журналів - лише журнал своєї моделі, якщо він є
const hasModel = (dir, logId) => { try { return fs.existsSync(path.join(dir, 'logs', logId + '.json')) || fs.readdirSync(path.join(dir, '.state')).some((d) => d.startsWith('ai-' + logId + '-v')) ? 1 : 0; } catch { return 0; } };
async function copyTwin(from, to, logId) {
  if (!fs.existsSync(path.join(from, 'manifest.json')) || ['manifest.json', 'events.json', 'logs'].some((f) => fs.existsSync(path.join(to, f)))) return false;
  const ok = (rel) => {
    const p = rel.split(/[\\/]/);
    if (!rel) return true;
    if (p[0] === 'logs') return p.length === 1 || p[1] === logId + '.json';
    if (p[0] === '.state') return p.length === 1 || p[1] === 'config.json' || /^seg\d+\.json$/.test(p[1]) || p[1].startsWith('ai-' + logId + '-v') || p[1] === 'tech-' + logId;
    return ['frames', 'audio.opus', 'manifest.json', 'tech.json'].includes(p[0]) && !/\.(tmp|part)$/.test(rel);
  };
  // спершу в сусідню теку, потім одним перейменуванням: перервали посередині - почнемо знову, половини журналу не буде
  const tmp = to + '.part';
  await fs.promises.rm(tmp, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  const walk = async (rel) => {
    const src = path.join(from, rel), dst = path.join(tmp, rel);
    await fs.promises.mkdir(dst, { recursive: true });
    for (const d of await fs.promises.readdir(src, { withFileTypes: true })) {
      const r = rel ? rel + '/' + d.name : d.name;
      if (!ok(r)) continue;
      if (d.isDirectory()) { await walk(r); continue; }
      const f = path.join(tmp, r);
      // кадри й звук програма ніколи не змінює на місці, тож друга копія на диску не потрібна
      if (/\.(jpg|opus)$/.test(r)) { try { await fs.promises.link(path.join(from, r), f); continue; } catch { } }
      await fs.promises.copyFile(path.join(from, r), f);
    }
  };
  await walk('');
  await fs.promises.rm(to, { recursive: true, force: true });   // тут ще немає manifest.json - отже, й нічого готового
  for (let i = 0; ; i++) try { await fs.promises.rename(tmp, to); break; } catch (e) { if (i > 7) throw e; await new Promise((r) => setTimeout(r, 150 * (i + 1))); }
  return true;
}

module.exports = { load, hasModel, copyTwin, newId, videosIn, fresh, sync, norm };
