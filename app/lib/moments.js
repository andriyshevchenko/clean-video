'use strict';
// Моменти для шортсів: work/<id>/moments.json.
// Знаходить їх окремий крок (поки що - вручну або моделлю поза програмою), тут лише читання, перевірка й збереження рішень.
const fs = require('fs');
const path = require('path');

const CATS = ['funny', 'rage', 'scare', 'epic'];
const FILE = 'moments.json';
const num = (x) => (Number.isFinite(+x) ? +x : null);
const str = (x, max) => String(x ?? '').slice(0, max);

// Привести список до відомого вигляду: зайве відкидаємо, межі - в межах відео, порядок - за часом
function normalize(list, duration) {
  const out = [];
  const seen = new Set();
  for (const m of Array.isArray(list) ? list : []) {
    if (!m || typeof m !== 'object') continue;
    let s = num(m.s), e = num(m.e);
    if (s === null || e === null) continue;
    s = Math.max(0, s);
    if (duration) e = Math.min(duration, e);
    if (e - s < 3) continue;
    let id = str(m.id, 40) || `${Math.round(s)}`;
    while (seen.has(id)) id += '_';
    seen.add(id);
    const o0 = num(m.s0), e0 = num(m.e0);
    out.push({
      id, cat: CATS.includes(m.cat) ? m.cat : 'funny', s: +s.toFixed(2), e: +e.toFixed(2),
      s0: o0 ?? +s.toFixed(2), e0: e0 ?? +e.toFixed(2),
      title: str(m.title, 200), why: str(m.why, 400),
      checked: m.checked === 'frames' ? 'frames' : 'text',
      verdict: m.verdict === 'ok' || m.verdict === 'no' ? m.verdict : null,
    });
    if (out.length >= 500) break;
  }
  return out.sort((a, b) => a.s - b.s);
}

function load(dir, duration) {
  try {
    const raw = JSON.parse(fs.readFileSync(path.join(dir, FILE), 'utf8'));
    return { found: true, source: str(raw.source, 60), moments: normalize(raw.moments, duration) };
  } catch { return { found: false, source: '', moments: [] }; }
}

// Записуємо через тимчасовий файл: обірваний запис не зіпсує список
function save(dir, moments, duration, source) {
  const prev = load(dir, duration);
  const data = { version: 1, source: source || prev.source || 'manual', saved: new Date().toISOString(), moments: normalize(moments, duration) };
  fs.mkdirSync(dir, { recursive: true });
  const tmp = path.join(dir, FILE + '.tmp');
  fs.writeFileSync(tmp, JSON.stringify(data, null, 1));
  fs.renameSync(tmp, path.join(dir, FILE));
  return data.moments;
}

module.exports = { CATS, normalize, load, save, FILE };
