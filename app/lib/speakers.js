'use strict';
// Хто говорить (діаризація) прямо на комп'ютері: sherpa-onnx + моделі pyannote segmentation 3.0 і WeSpeaker ResNet34
// (та сама пара, що в pyannote 3.0). Усе скачується один раз (~42 МБ) лише тоді, коли користувач увімкнув «Спікери».
// Кожен файл перевіряється за SHA-256: підмінений файл не запуститься.
const fs = require('fs');
const path = require('path');
const zlib = require('zlib');
const crypto = require('crypto');
const os = require('os');
const { fork } = require('child_process');
const { Readable } = require('stream');
const { pipeline } = require('stream/promises');

const VER = '2.0.4';
const ADDON = {
  'win32-x64': { url: `https://registry.npmjs.org/sherpa-onnx-win-x64/-/sherpa-onnx-win-x64-${VER}.tgz`, sha256: 'c06fd841b2b3c62b2c4f31b47a5262c4924d30872c2f4b6ba415f8cc40e44cee' },
  'linux-x64': { url: `https://registry.npmjs.org/sherpa-onnx-linux-x64/-/sherpa-onnx-linux-x64-${VER}.tgz`, sha256: '12ea991d3532b9f0780071e52d706ff744b3badacd54600652ea667e9a98c7ab' },
};
const MODELS = [
  { file: 'segmentation.onnx', url: 'https://huggingface.co/csukuangfj/sherpa-onnx-pyannote-segmentation-3-0/resolve/main/model.onnx', sha256: '220ad67ca923bef2fa91f2390c786097bf305bceb5e261d4af67b38e938e1079' },
  { file: 'embedding.onnx', url: 'https://github.com/k2-fsa/sherpa-onnx/releases/download/speaker-recongition-models/wespeaker_en_voxceleb_resnet34_LM.onnx', sha256: 'ce2c5db3fb2c438f1d58de35577c951bc27ea0d41ef74968de4a480a1a59e39b' },
];
// поріг об'єднання голосів: на перевірочному записі з 4 людьми 0.5 давав 7 «спікерів», 0.7 - рівно 4
const THRESHOLD = 0.7;
// sherpa-onnx тримає в пам'яті таблицю відстаней між усіма шматками голосу: на 4 год і двох людях це ~3 ГБ,
// а ще довше - переповнення. Тому спікерів визначаємо для записів до 3 годин
const MAX_SEC = 3 * 3600;
const tooLong = () => 'Запис довший за 3 години: спікерів не визначено (забагато пам\'яті).';

const dirOf = (home) => path.join(home, 'bin', 'speakers-' + VER);
const addonPath = (dir) => process.env.CV_SHERPA_ADDON || path.join(dir, 'addon', 'sherpa-onnx.node');
const platformKey = () => `${process.platform}-${process.arch}`;
const supported = () => !!(process.env.CV_SHERPA_ADDON || ADDON[platformKey()]);

function ready(home) {
  const dir = dirOf(home);
  return fs.existsSync(addonPath(dir)) && MODELS.every((m) => fs.existsSync(path.join(dir, m.file)));
}

const sha256 = (f) => new Promise((res, rej) => {
  const h = crypto.createHash('sha256');
  fs.createReadStream(f).on('data', (d) => h.update(d)).on('end', () => res(h.digest('hex'))).on('error', rej);
});

async function fetchChecked(fetcher, url, sha, dest, signal, onBytes) {
  const res = await fetcher(url, { redirect: 'follow', signal });
  if (!res.ok) throw new Error(`HTTP ${res.status}: ${url}`);
  const body = Readable.fromWeb(res.body);
  body.on('data', (c) => onBytes && onBytes(c.length));
  await pipeline(body, fs.createWriteStream(dest + '.part'));
  const got = await sha256(dest + '.part');
  if (got !== sha) { fs.rmSync(dest + '.part', { force: true }); throw new Error(`SHA-256 не збігається: ${path.basename(dest)}`); }
  fs.renameSync(dest + '.part', dest);
}

// npm-пакет - це .tgz (gzip + tar). Розбираємо простий ustar сам: потрібні лише звичайні файли з package/
function untar(tgz, outDir) {
  const buf = zlib.gunzipSync(fs.readFileSync(tgz));
  fs.mkdirSync(outDir, { recursive: true });
  for (let off = 0; off + 512 <= buf.length;) {
    const h = buf.subarray(off, off + 512);
    if (h.every((b) => b === 0)) break;
    const str = (a, b) => h.subarray(a, b).toString('utf8').replace(/\0.*$/s, '');
    const name = (str(345, 500) ? str(345, 500) + '/' : '') + str(0, 100);
    const size = parseInt(str(124, 136).trim() || '0', 8);
    const type = String.fromCharCode(h[156] || 48);
    off += 512;
    if ((type === '0' || type === '\0') && /^package\/[\w.-]+$/.test(name)) {
      fs.writeFileSync(path.join(outDir, name.slice(8)), buf.subarray(off, off + size));
    }
    off += Math.ceil(size / 512) * 512;
  }
}

// скачує те, чого ще немає. onProgress(gotBytes, totalBytes). Два канали одночасно чекають одне скачування
let pending = null;
function ensure(fetcher, home, opts = {}) {
  if (!pending) pending = doEnsure(fetcher, home, opts).finally(() => { pending = null; });
  return pending;
}
async function doEnsure(fetcher, home, { signal, onProgress } = {}) {
  if (ready(home)) return;
  const a = ADDON[platformKey()];
  if (!a && !process.env.CV_SHERPA_ADDON) throw new Error('Визначення спікерів працює лише на 64-бітній Windows.');
  const dir = dirOf(home);
  fs.mkdirSync(dir, { recursive: true });
  const total = 9.4e6 + 6e6 + 26.6e6;
  let got = 0;
  const tick = (n) => { got += n; onProgress && onProgress(got, total); };
  if (!fs.existsSync(addonPath(dir))) {
    const tgz = path.join(dir, 'addon.tgz');
    await fetchChecked(fetcher, a.url, a.sha256, tgz, signal, tick);
    const tmp = path.join(dir, 'addon.tmp');
    fs.rmSync(tmp, { recursive: true, force: true });
    untar(tgz, tmp);
    fs.rmSync(path.join(dir, 'addon'), { recursive: true, force: true });
    fs.renameSync(tmp, path.join(dir, 'addon'));
    fs.rmSync(tgz, { force: true });
  }
  for (const m of MODELS) {
    const f = path.join(dir, m.file);
    if (!fs.existsSync(f)) await fetchChecked(fetcher, m.url, m.sha256, f, signal, tick);
  }
}

// Окремий процес: розбір займає хвилини й блокує потік, а збій рідної бібліотеки не має покласти програму.
// Повертає [{start, end, speaker}] (speaker - номер 0, 1, …)
function diarize({ home, ffmpeg, audio, duration, signal, register }) {
  return new Promise((resolve, reject) => {
    const dir = dirOf(home);
    const child = fork(path.join(__dirname, 'speakers-worker.js'), [], {
      env: { ...process.env, ELECTRON_RUN_AS_NODE: '1' },
      stdio: ['ignore', 'ignore', 'pipe', 'ipc'],
      serialization: 'advanced',
    });
    register && register(child);
    let err = '', done = false;
    child.stderr.on('data', (d) => { err = (err + d).slice(-2000); });
    const onAbort = () => { try { child.kill(); } catch { } };
    signal && signal.addEventListener('abort', onAbort, { once: true });
    const finish = (fn, v) => { if (done) return; done = true; signal && signal.removeEventListener('abort', onAbort); fn(v); };
    child.on('message', (m) => {
      if (m && m.ok) finish(resolve, m.turns);
      else finish(reject, new Error((m && m.error) || 'diarization failed'));
    });
    child.on('exit', (code) => finish(reject, new Error(signal && signal.aborted ? 'aborted' : `diarization exited ${code}: ${err.trim().slice(-300)}`)));
    child.send({
      addon: addonPath(dir), segmentation: path.join(dir, 'segmentation.onnx'), embedding: path.join(dir, 'embedding.onnx'),
      ffmpeg, audio, duration, threshold: THRESHOLD, threads: Math.max(1, Math.min(4, os.cpus().length - 1)),
    });
  });
}

// Мітка спікера для сегмента: той, хто говорить довше за всіх у межах сегмента; null - якщо ніхто (музика, тиша)
function assign(segments, turns) {
  const names = new Map();   // номер кластера -> «SPEAKER_00» у порядку появи
  const label = (k) => { if (!names.has(k)) names.set(k, 'SPEAKER_' + String(names.size).padStart(2, '0')); return names.get(k); };
  const sorted = [...turns].sort((a, b) => a.start - b.start);
  for (const s of segments) {
    const by = new Map();
    for (const t of sorted) {
      if (t.start >= s.end) break;
      const ov = Math.min(s.end, t.end) - Math.max(s.start, t.start);
      if (ov > 0) by.set(t.speaker, (by.get(t.speaker) || 0) + ov);
    }
    let best = null, bestOv = 0;
    for (const [k, ov] of by) if (ov > bestOv) { best = k; bestOv = ov; }
    s.speaker = best === null ? null : label(best);
  }
  return names.size;
}

module.exports = { ensure, ready, supported, diarize, assign, untar, THRESHOLD, VER, MAX_SEC, tooLong };
