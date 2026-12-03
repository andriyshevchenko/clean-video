'use strict';
// Облік витрат: тривалість звуку з FLAC, ціни Groq/Gemini, підсумки за годину/добу й по відео, збереження між запусками
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFileSync } = require('child_process');
const U = require('../app/lib/usage');

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cv-usage-'));
const flac = path.join(dir, 'a.flac');
execFileSync('ffmpeg', ['-v', 'error', '-y', '-f', 'lavfi', '-i', 'sine=d=12.5:r=16000', '-ac', '1', '-c:a', 'flac', flac]);
const body = (model) => Buffer.concat([Buffer.from(`--b\r\nContent-Disposition: form-data; name="model"\r\n\r\n${model}\r\n--b\r\nContent-Disposition: form-data; name="file"; filename="a.flac"\r\n\r\n`), fs.readFileSync(flac), Buffer.from('\r\n--b--\r\n')]);

assert(Math.abs(U.flacSeconds(fs.readFileSync(flac)) - 12.5) < 0.01, 'FLAC duration');
assert(Math.abs(U.groqCost('whisper-large-v3', 3600) - 0.111) < 1e-9 && Math.abs(U.groqCost('whisper-large-v3-turbo', 3600) - 0.04) < 1e-9, 'Groq price per hour');
assert(Math.abs(U.groqCost('whisper-large-v3', 2) - U.groqCost('whisper-large-v3', 10)) < 1e-12, 'Groq bills at least 10 s');
assert(Math.abs(U.geminiCost('gemini-3.1-pro-preview', { tin: 1e6, tout: 1e6 }) - 14) < 1e-9, 'Gemini Pro price');
assert(Math.abs(U.geminiCost('gemini-2.5-flash', { tin: 2e6, taudio: 1e6, tout: 0 }) - 1.3) < 1e-9, 'Gemini audio tokens priced separately');
assert.strictEqual(U.geminiCost('some-new-model', { tin: 1 }), null, 'unknown model: no price');
assert(U.geminiPaid('gemini-3.1-pro-preview') && !U.geminiPaid('gemini-2.5-pro'), 'Pro preview has no free tier');
// «fLaC» у підказці перед файлом не плутає підрахунок
{
  const tricky = Buffer.concat([Buffer.from('--b\r\nContent-Disposition: form-data; name="prompt"\r\n\r\nfLaC fLaC fLaC fLaC fLaC fLaC\r\n'), body('whisper-large-v3')]);
  assert(Math.abs(U.flacSeconds(tricky) - 12.5) < 0.01, 'FLAC found after the file header');
}

(async () => {
  const file = path.join(dir, 'usage.jsonl');
  const u = U.create(file);
  const ok = (json) => async () => new Response(JSON.stringify(json), { status: 200 });
  const bad = async () => new Response('{}', { status: 429 });
  await u.wrap(ok({ text: '' }), 'j1')('https://api.groq.com/openai/v1/audio/transcriptions', { method: 'POST', body: body('whisper-large-v3') });
  await u.wrap(ok({ text: '' }), 'j1')('https://api.groq.com/openai/v1/audio/transcriptions', { method: 'POST', body: body('whisper-large-v3-turbo') });
  await u.wrap(bad, 'j1')('https://api.groq.com/openai/v1/audio/transcriptions', { method: 'POST', body: body('whisper-large-v3') });   // невдалий - не рахуємо
  await u.wrap(ok({ usageMetadata: { promptTokenCount: 1000, candidatesTokenCount: 200, thoughtsTokenCount: 300 } }), 'j2')('https://generativelanguage.googleapis.com/v1beta/models/gemini-3.1-pro-preview:generateContent', { method: 'POST', body: '{}' });
  await u.wrap(ok({ data: [] }), 'j1')('https://api.groq.com/openai/v1/models', {});   // не платний запит
  const r = await u.wrap(ok({ text: 'hi' }), 'j1')('https://api.groq.com/openai/v1/audio/transcriptions', { method: 'POST', body: body('whisper-large-v3') });
  assert.strictEqual((await r.json()).text, 'hi', 'response still readable after counting');

  const s = u.summary();
  const j1 = u.forJob('j1'), j2 = u.forJob('j2');
  console.log(JSON.stringify(s), JSON.stringify(j1), JSON.stringify(j2));
  assert(Math.abs(j1.groqSec - 37.5) < 0.05 && !j1.gemini, 'per video: Groq seconds');
  assert(Math.abs(j1.groq - (2 * 12.5 / 3600 * 0.111 + 12.5 / 3600 * 0.04)) < 1e-9, 'per video: Groq $');
  assert(Math.abs(j2.gemini - (1000 * 2 + 500 * 12) / 1e6) < 1e-12 && !j2.groqSec, 'per video: Gemini $ (thinking billed as output)');
  assert(s.groqModels['whisper-large-v3'].dayReq === 2 && Math.abs(s.groqModels['whisper-large-v3'].hourSec - 25) < 0.05 && s.groqModels['whisper-large-v3-turbo'].dayReq === 1, 'free limit usage per model');
  assert(s.geminiToday === 1 && s.groqFree.asd === 28800, 'Gemini today, Groq free limits');
  assert(Math.abs(s.total.geminiPaid - j2.gemini) < 1e-12 && j2.geminiPaid === j2.gemini, 'Gemini Pro preview counted as really paid');
  await u.wrap(ok({ usageMetadata: { promptTokenCount: 5 } }), 'j3')('https://x/v1beta/models/gemini-9-ultra:generateContent', { body: '{}' });
  assert(u.summary().total.unpriced === 1, 'unknown model counted as unpriced');

  // після перезапуску - ті самі підсумки
  const u2 = U.create(file);
  assert.deepStrictEqual(u2.forJob('j1'), j1, 'kept across restarts');
  assert(Math.abs(u2.summary().total.groq - s.total.groq) < 1e-12, 'totals kept across restarts');
  fs.rmSync(dir, { recursive: true, force: true });
  console.log('usage ok');
})().catch((e) => { console.error(e); process.exit(1); });
