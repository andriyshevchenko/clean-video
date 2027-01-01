'use strict';
// Кілька журналів подій на один запис: кожна модель пише свій (logs/<модель>.json), журнали з файлу чи Hugging Face - поруч.
// events.json у папці запису - копія основного журналу: з нього складаються хроніка, ролик і Shorts.
const fs = require('fs');
const path = require('path');
const ai = require('./ai');

const readJson = (f) => { try { return JSON.parse(fs.readFileSync(f, 'utf8')); } catch { return null; } };
const writeAtomic = (f, data) => { fs.mkdirSync(path.dirname(f), { recursive: true }); const t = f + '.tmp'; fs.writeFileSync(t, data); fs.renameSync(t, f); };
const okId = (id) => typeof id === 'string' && /^[\w.-]{1,100}$/.test(id) && !/^\.+$/.test(id);
const file = (dir, id) => path.join(dir, 'logs', id + '.json');
const main = (dir) => path.join(dir, 'events.json');
const complete = (x) => x.total == null || x.done + x.failed >= x.total;   // пройдено всі хвилини, хай якась і не вдалась

// найкращий кандидат в основні: повний журнал моделі, інакше - будь-який повний, інакше - перший
const best = (l) => l.filter((x) => x.total != null && complete(x)).pop() || l.filter(complete).pop() || l[0] || null;

const cache = new Map();
function info(dir, id) {
  const f = file(dir, id);
  let st; try { st = fs.statSync(f); } catch { return null; }
  const key = st.mtimeMs + ':' + st.size, c = cache.get(f);
  if (c && c.key === key) return c.v;
  const j = readJson(f);
  if (!j || !Array.isArray(j.events)) return null;
  const v = { id, model: j.model ? String(j.model).slice(0, 100) : null, events: j.events.length, done: j.minutes_done != null ? j.minutes_done - (j.minutes_failed || 0) : null, total: j.minutes_total != null ? j.minutes_total : null,
    failed: j.minutes_failed || 0, usage: j.usage || null,
    // 0.7.37-0.7.38 питали модель про події й технічне разом, і події виходили менш точні
    mixed: j.minutes_total > 0 && Array.isArray(j.technical_unknown) && j.technical_unknown.length < j.minutes_total * 0.8, at: Date.parse(j.created_at) || Math.round(st.mtimeMs) };
  cache.set(f, { key, v });
  return v;
}
function list(dir) {
  let ids = []; try { ids = fs.readdirSync(path.join(dir, 'logs')).filter((f) => f.endsWith('.json')).map((f) => f.slice(0, -5)).filter(okId); } catch { }
  return ids.map((id) => info(dir, id)).filter(Boolean).sort((a, b) => a.at - b.at);
}
const read = (dir, id) => (okId(id) ? readJson(file(dir, id)) : null);
function activate(dir, id) { const j = read(dir, id); if (!j) return false; writeAtomic(main(dir), JSON.stringify(j, null, 1)); return true; }
// новий журнал з файлу чи Hugging Face; повертає його назву
function add(dir, j, base) {
  const same = list(dir).find((x) => x.id.startsWith(base) && x.events === j.events.length && JSON.stringify(read(dir, x.id).events) === JSON.stringify(j.events));
  if (same) return same.id;   // такий самий уже є
  let id = base; for (let i = 2; fs.existsSync(file(dir, id)); i++) id = base + '-' + i;
  writeAtomic(file(dir, id), JSON.stringify(j, null, 1));
  return id;
}
// журнал моделі перейменовуємо (<модель>-old), її відповіді теж відкладаємо: модель дивитиметься запис з нуля. -> назва відкладеного або null
function setAside(dir, id) {
  const j = read(dir, id); let old = null;
  if (j && Array.isArray(j.events)) { old = id + '-old'; for (let i = 2; fs.existsSync(file(dir, old)); i++) old = id + '-old-' + i; writeAtomic(file(dir, old), JSON.stringify(j, null, 1)); }
  ai.setAside(dir, id);
  remove(dir, id);
  return old;
}
function remove(dir, id) { if (okId(id)) fs.rmSync(file(dir, id), { force: true }); }

// Записи з версій до 0.7.32: там журнал був один, а відповіді інших моделей лежать у .state - збираємо їх назад без нових витрат.
// Повертає назву основного журналу
function migrate(dir) {
  const cur = readJson(main(dir));
  let active = null;
  if (cur && Array.isArray(cur.events)) {
    active = cur.minutes_total != null && cur.model ? ai.logId(cur.model) : 'imported';
    if (!fs.existsSync(file(dir, active))) writeAtomic(file(dir, active), JSON.stringify(cur, null, 1));
  }
  let names = []; try { names = fs.readdirSync(dir); } catch { }
  for (const f of names.filter((x) => /^events\..*\.bak\.json$/.test(x))) { const id = 'imported-' + f.replace(/\D+/g, ''), j = readJson(path.join(dir, f)); if (j && Array.isArray(j.events) && !fs.existsSync(file(dir, id))) writeAtomic(file(dir, id), JSON.stringify(j, null, 1)); }
  for (const { id, model } of ai.savedModels(dir)) {
    if (fs.existsSync(file(dir, id))) continue;
    const j = ai.rebuild(dir, id, model);
    if (j && j.events.length) writeAtomic(file(dir, id), JSON.stringify(j, null, 1));
  }
  const all = list(dir), a = all.find((x) => x.id === active);
  // нова модель почала й не закінчила, а старий журнал був повний - основним лишається повний
  if (!a || !complete(a)) { const b = best(all); if (b && b.id !== active) { active = b.id; activate(dir, active); } }
  return active;
}

module.exports = { list, read, file, main, activate, add, remove, migrate, complete, best, setAside };
