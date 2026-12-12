'use strict';
// Окремий процес для визначення спікерів (див. speakers.js): звук -> 16 кГц моно float -> sherpa-onnx
const path = require('path');
const { spawn } = require('child_process');

process.on('message', async (job) => {
  try {
    // залежні бібліотеки (onnxruntime) лежать поруч із .node: на Windows додаємо цю папку в PATH про всяк випадок
    process.env.PATH = path.dirname(job.addon) + path.delimiter + (process.env.PATH || '');
    const addon = require(job.addon);
    const samples = await decode(job.ffmpeg, job.audio, job.duration);
    const handle = addon.createOfflineSpeakerDiarization({
      segmentation: { pyannote: { model: job.segmentation }, numThreads: job.threads, debug: 0 },
      embedding: { model: job.embedding, numThreads: job.threads, debug: 0 },
      clustering: { numClusters: -1, threshold: job.threshold },
      minDurationOn: 0.2, minDurationOff: 0.5,
    });
    const segs = addon.offlineSpeakerDiarizationProcess(handle, samples);
    const turns = segs.map((s) => ({ start: +s.start.toFixed(3), end: +s.end.toFixed(3), speaker: s.speaker }));
    process.send({ ok: true, turns }, () => process.exit(0));
  } catch (e) {
    process.send({ ok: false, error: String((e && e.message) || e) }, () => process.exit(1));
  }
});

// Розмір відомий наперед (тривалість), тож пишемо одразу в готовий масив: година звуку - 230 МБ, без копій
function decode(ffmpeg, file, duration) {
  return new Promise((resolve, reject) => {
    let arr = new Float32Array(Math.ceil(((duration || 60) + 5) * 16000));
    let n = 0, rest = Buffer.alloc(0);
    const p = spawn(ffmpeg, ['-v', 'error', '-nostdin', '-i', file, '-map', '0:a:0', '-ac', '1', '-ar', '16000', '-f', 'f32le', '-'], { windowsHide: true });
    let err = '';
    p.stderr.on('data', (d) => { err = (err + d).slice(-1000); });
    p.stdout.on('data', (d) => {
      const b = rest.length ? Buffer.concat([rest, d]) : d;
      const cnt = Math.floor(b.length / 4);
      if (n + cnt > arr.length) { const bigger = new Float32Array(Math.ceil((n + cnt) * 1.25)); bigger.set(arr.subarray(0, n)); arr = bigger; }
      for (let i = 0; i < cnt; i++) arr[n + i] = b.readFloatLE(i * 4);
      n += cnt;
      rest = b.subarray(cnt * 4);
    });
    p.on('error', reject);
    p.on('close', (code) => {
      if (code !== 0 && !n) return reject(new Error('ffmpeg ' + code + ': ' + err.trim()));
      resolve(arr.subarray(0, n));
    });
  });
}
