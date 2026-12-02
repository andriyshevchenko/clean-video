'use strict';
// Моменти для шортсів: work/<id>/moments.json.
// Знаходить їх окремий крок; тут лише читання, перевірка й збереження рішень.
// Файл належить тому, хто його створив: при збереженні міняємо в ньому лише verdict, s, e (і s0/e0),
// усе інше - зайві поля, моменти, яких вікно не показує, порядок - лишається як було.
const fs = require('fs');
const path = require('path');

const CATS = ['funny', 'rage', 'scare', 'epic', 'custom'];
const FILE = 'moments.json';
const MIN_LEN = 3;      // коротший момент не показуємо
const MAX_SHOWN = 500;  // більше у вікні не показуємо (у файлі лишаються всі)
const num = (x) => (x === null || x === '' || typeof x === 'boolean' || x === undefined ? null : Number.isFinite(+x) ? +x : null);
const str = (x, max) => String(x ?? '').slice(0, max);
const listOf = (raw) => (Array.isArray(raw) ? raw : raw && Array.isArray(raw.moments) ? raw.moments : []);

// Стабільні id для всіх елементів файлу (у порядку файлу): за ними зберігаємо рішення назад
function idsFor(list) {
  const seen = new Set();
  return list.map((m) => {
    const o = m && typeof m === 'object' ? m : {};
    let id = str(o.id, 40) || (num(o.s) !== null ? String(Math.round(num(o.s))) : 'm');
    while (seen.has(id)) id += '_';
    seen.add(id);
    return id;
  });
}

// Те, що бачить вікно: лише придатні моменти, у межах відео, за часом
function normalize(list, duration) {
  list = Array.isArray(list) ? list : [];
  const ids = idsFor(list);
  const out = [];
  list.forEach((m, i) => {
    if (!m || typeof m !== 'object') return;
    let s = num(m.s), e = num(m.e);
    if (s === null || e === null) return;
    s = Math.max(0, s);
    if (duration) e = Math.min(duration, e);
    if (e - s < MIN_LEN) return;
    const s0 = num(m.s0), e0 = num(m.e0);
    out.push({
      id: ids[i], cat: CATS.includes(m.cat) ? m.cat : 'funny', s: +s.toFixed(2), e: +e.toFixed(2),
      s0: s0 ?? +s.toFixed(2), e0: e0 ?? +e.toFixed(2),
      title: str(m.title, 200), why: str(m.why, 400),
      checked: m.checked === 'frames' ? 'frames' : 'text',
      verdict: m.verdict === 'ok' || m.verdict === 'no' ? m.verdict : null,
    });
  });
  return out.sort((a, b) => a.s - b.s).slice(0, MAX_SHOWN);
}

function readRaw(dir) {
  try {
    const txt = fs.readFileSync(path.join(dir, FILE), 'utf8').replace(/^﻿/, '');   // BOM від PowerShell
    return { ok: true, raw: JSON.parse(txt) };
  } catch { return { ok: false, raw: null }; }
}

function load(dir, duration) {
  const r = readRaw(dir);
  if (!r.ok) return { found: false, source: '', moments: [] };
  return { found: true, source: str(r.raw && r.raw.source, 60), moments: normalize(listOf(r.raw), duration) };
}

// Перенести рішення з вікна у файл. Файл перечитуємо щоразу: якщо його тим часом переписав
// пошук моментів, рішення лягають на свіжий список, а не затирають його старим
function save(dir, updates, duration) {
  const r = readRaw(dir);
  if (!r.ok) return load(dir, duration).moments;
  const list = listOf(r.raw), ids = idsFor(list);
  const byId = new Map((Array.isArray(updates) ? updates : []).filter((u) => u && typeof u === 'object').map((u) => [str(u.id, 40), u]));
  list.forEach((m, i) => {
    const u = byId.get(ids[i]);
    if (!u || !m || typeof m !== 'object') return;
    if (u.verdict === 'ok' || u.verdict === 'no') m.verdict = u.verdict; else delete m.verdict;
    let s = num(u.s), e = num(u.e);
    if (s === null || e === null) return;
    s = Math.max(0, s);
    if (duration) e = Math.min(duration, e);
    if (e - s < MIN_LEN) return;
    if (num(m.s0) === null && num(m.s) !== null) m.s0 = num(m.s);
    if (num(m.e0) === null && num(m.e) !== null) m.e0 = num(m.e);
    m.s = +s.toFixed(2); m.e = +e.toFixed(2);
  });
  if (!Array.isArray(r.raw)) r.raw.saved = new Date().toISOString();
  const tmp = path.join(dir, FILE + '.tmp');
  fs.writeFileSync(tmp, JSON.stringify(r.raw, null, 1));
  fs.renameSync(tmp, path.join(dir, FILE));
  return normalize(list, duration);
}

module.exports = { CATS, MIN_LEN, normalize, load, save, FILE };
