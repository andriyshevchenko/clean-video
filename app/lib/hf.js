'use strict';
// Hugging Face: приватний датасет для кадрів журналу подій. Завантаження з докачкою: перед кожним запуском
// беремо список файлів, які вже є в датасеті, і шлемо лише решту - пачками, кожна пачка - окремий коміт.
// manifest.json іде останнім: якщо він у датасеті, папка відео завантажена повністю.
const fs = require('fs');
const path = require('path');

let HUB = null;
const hub = () => HUB || (HUB = require('@huggingface/hub'));
const BATCH = Number(process.env.CV_HF_BATCH || 200);   // файлів на коміт: Hugging Face не любить тисячі дрібних комітів

class Stop extends Error {}
const sleep = (ms, signal) => new Promise((res, rej) => {
  if (signal && signal.aborted) return rej(new Stop('stopped'));
  const t = setTimeout(() => { signal && signal.removeEventListener('abort', on); res(); }, ms);
  const on = () => { clearTimeout(t); rej(new Stop('stopped')); };
  signal && signal.addEventListener('abort', on, { once: true });
});

const repoOf = (name) => ({ type: 'dataset', name });
const HUB_ENV = process.env.CV_HF_HUB || undefined;   // для перевірок: мок-сервер замість huggingface.co
const validRepo = (name) => /^[\w.-]+\/[\w.-]+$/.test(String(name || ''));

async function whoami(token, opts = {}) {
  const r = await hub().whoAmI({ accessToken: token, hubUrl: opts.hubUrl || HUB_ENV, fetch: opts.fetch });
  return r && r.name;
}

async function ensureRepo(token, name, opts = {}) {
  const repo = repoOf(name);
  const has = await hub().repoExists({ repo, accessToken: token, hubUrl: opts.hubUrl || HUB_ENV, fetch: opts.fetch });
  if (!has) await hub().createRepo({ repo, accessToken: token, visibility: 'private', hubUrl: opts.hubUrl || HUB_ENV, fetch: opts.fetch });
  return !has;
}

// усі файли папки відео для датасету: manifest.json, audio.opus, frames/*.jpg (службові «.»-папки - ні)
function localFiles(dir) {
  const out = [];
  const walk = (d, rel) => {
    for (const e of fs.readdirSync(d, { withFileTypes: true })) {
      if (e.name.startsWith('.')) continue;
      const p = path.join(d, e.name), r = rel ? rel + '/' + e.name : e.name;
      if (e.isDirectory()) walk(p, r);
      else out.push({ rel: r, abs: p, size: fs.statSync(p).size });
    }
  };
  walk(dir, '');
  return out;
}

async function remoteFiles(token, name, videoId, opts = {}) {
  const map = new Map();
  try {
    for await (const f of hub().listFiles({ repo: repoOf(name), path: videoId, recursive: true, accessToken: token, hubUrl: opts.hubUrl || HUB_ENV, fetch: opts.fetch })) {
      if (f.type === 'file') map.set(f.path, f.size);
    }
  } catch (e) {
    if (!/404|not found|does not exist/i.test(String(e.message || e))) throw e;   // папки ще немає
  }
  return map;
}

// що вже є і скільки лишилось - для «перед завантаженням показати розмір»
async function plan(token, name, dir, videoId, opts = {}) {
  const local = localFiles(dir);
  const remote = await remoteFiles(token, name, videoId, opts);
  const todo = local.filter((f) => remote.get(`${videoId}/${f.rel}`) !== f.size);
  return { total: local.reduce((a, f) => a + f.size, 0), todo, todoBytes: todo.reduce((a, f) => a + f.size, 0), files: local.length };
}

// Чи варто повторювати: обрив мережі, 5xx, 408/429 - так; 401/403 - токен; інші 4xx (немає датасету, завеликий файл) - ні.
// Код беремо з e.statusCode: текст помилки бібліотека підмінює відповіддю сервера («Invalid username or password.»)
function classify(e) {
  const code = e && (e.statusCode || e.status);
  if (code === 401 || code === 403) return { kind: 'auth', msg: 'Hugging Face не прийняв токен (' + code + '): ' + String(e.message || '').slice(0, 160) };
  if (code && code >= 400 && code < 500 && code !== 408 && code !== 429) return { kind: 'fatal', msg: 'Hugging Face: ' + code + ' ' + String(e.message || '').slice(0, 200) };
  return { kind: 'retry', msg: String((e && e.message) || e).slice(0, 200) };
}
async function retrying(fn, opts) {
  for (let attempt = 1; ; attempt++) {
    if (opts.signal && opts.signal.aborted) throw new Stop('stopped');
    try { return await fn(attempt); } catch (e) {
      if (opts.signal && opts.signal.aborted) throw new Stop('stopped');
      const c = classify(e);
      if (c.kind !== 'retry') throw new Error(c.msg);
      const wait = Math.min(300, 10 * 2 ** Math.min(attempt - 1, 5));
      opts.onWait && opts.onWait(wait, c.msg);
      await sleep(wait * 1000, opts.signal);
    }
  }
}

// opts: { signal, onProgress({ sent, total, files, filesTotal }), onWait(sec, error), hubUrl, fetch }
async function upload(token, name, dir, videoId, opts = {}) {
  // і створення датасету, і список уже наявних файлів - з повторами: мережа могла зникнути саме тут
  await retrying(() => ensureRepo(token, name, opts), opts);
  const p = await retrying(() => plan(token, name, dir, videoId, opts), opts);
  // manifest - останнім: його наявність у датасеті означає «завантажено все»
  const todo = p.todo.filter((f) => f.rel !== 'manifest.json').concat(p.todo.filter((f) => f.rel === 'manifest.json'));
  let sent = 0, files = 0, fails = 0, useXet = opts.useXet !== false;
  const report = () => opts.onProgress && opts.onProgress({ sent, total: p.todoBytes, files, filesTotal: todo.length });
  report();
  for (let i = 0; i < todo.length; i += BATCH) {
    const batch = todo.slice(i, i + BATCH);
    await retrying(async () => {
      try {
        await hub().uploadFiles({
          repo: repoOf(name), accessToken: token, hubUrl: opts.hubUrl || HUB_ENV, fetch: opts.fetch, abortSignal: opts.signal, useXet,
          commitTitle: `${videoId}: ${batch.length} files`,
          files: batch.map((f) => ({ path: `${videoId}/${f.rel}`, content: new Blob([fs.readFileSync(f.abs)]) })),
        });
        fails = 0;
      } catch (e) {
        // новий спосіб передачі (Xet) двічі поспіль не вдався - далі старим (LFS): датасети приймають обидва
        if (classify(e).kind === 'retry' && ++fails >= 2 && useXet) { useXet = false; opts.log && opts.log('hf: xet failed twice, switching to LFS: ' + String(e.message || e).slice(0, 200)); }
        throw e;
      }
    }, opts);
    sent += batch.reduce((a, f) => a + f.size, 0);
    files += batch.length;
    report();
  }
  return { uploaded: files, bytes: sent, url: `https://huggingface.co/datasets/${name}/tree/main/${encodeURIComponent(videoId)}` };
}

// events.json з датасету (після обробки на RunPod). null - ще немає
async function fetchEvents(token, name, videoId, opts = {}) {
  const base = opts.hubUrl || HUB_ENV || 'https://huggingface.co';
  const url = `${base}/datasets/${name}/resolve/main/${encodeURIComponent(videoId)}/events.json`;
  const r = await (opts.fetch || fetch)(url, { headers: { Authorization: 'Bearer ' + token }, redirect: 'follow', signal: opts.signal });
  if (r.status === 404) return null;
  if (r.status === 401 || r.status === 403) throw new Error('Hugging Face не прийняв токен (' + r.status + ').');
  if (!r.ok) throw new Error('Hugging Face: ' + r.status);
  return JSON.parse(await r.text());
}

module.exports = { whoami, ensureRepo, plan, upload, fetchEvents, localFiles, validRepo, Stop };
