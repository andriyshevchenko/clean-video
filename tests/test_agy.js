'use strict';
// Antigravity як виконавець: імітація agy 1.6.7 (формат відповідей і помилок звірено зі справжньою програмою)
const assert = require('assert'), fs = require('fs'), os = require('os'), path = require('path');
process.env.CV_AI_BACKOFF = '0.02';
if (process.platform === 'win32') { console.log('agy skipped on Windows (mock is a node script)'); process.exit(0); }
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'cv-agy-')), BIN = path.join(TMP, 'agy'), LOG = path.join(TMP, 'log'), MODE = path.join(TMP, 'mode'), W = path.join(TMP, 'w');
fs.writeFileSync(BIN, `#!${process.execPath}
const fs = require('fs'), a = process.argv.slice(2), mode = fs.readFileSync(${JSON.stringify(MODE)}, 'utf8'), log = (x) => fs.appendFileSync(${JSON.stringify(LOG)}, JSON.stringify(x) + '\\n');
if (a[0] === '--version') { console.log(mode === 'old' ? '1.5.30' : '1.6.7'); process.exit(0); }
if (a[0] === 'login') { if (mode === 'out') { console.error("Error: not signed in; run 'agy login' to sign in"); process.exit(1); } process.exit(0); }
if (a[0] === 'models') { console.log('Fetching available models...\\ngemini-4-carbon-high          Gemini Carbon (High)\\ngemini-helium-low             Gemini Helium (Low)\\nclaude-opus-5-5-high   Claude'); process.exit(0); }
if (a[0] === 'conversations') { log({ clean: a.slice(1) }); process.exit(0); }
let s = ''; process.stdin.on('data', (d) => (s += d)); process.stdin.on('end', () => {
  const p = JSON.parse(s).message.content, clip = fs.existsSync('clip.mp4') && fs.readFileSync('clip.mp4', 'utf8'), n = fs.existsSync(${JSON.stringify(LOG)}) ? fs.readFileSync(${JSON.stringify(LOG)}, 'utf8').split('"p"').length : 1;
  log({ a, p, clip, key: process.env.GEMINI_API_KEY || null });
  const out = (x) => console.log(JSON.stringify(x)), end = (r) => out({ event: 'result', result: { conversation_id: 'c3b66b04-872b-4fbe', status: 'SUCCESS', usage: { input_tokens: 5, output_tokens: 7, thinking_tokens: 1 }, ...r } }), bad = (error) => { end({ status: 'ERROR', response: '', error }); process.exit(3); };
  if (mode === 'hang') return setTimeout(() => {}, 60000);
  if (mode === 'out') { console.error("Error: authentication required. Run 'agy login'"); return bad('authentication failed or timed out'); }
  if (mode === 'limit') return bad('RESOURCE_EXHAUSTED (code 429): Individual quota reached. Resets in 3h');
  if (mode === 'busy' && n < 3) return bad('RESOURCE_EXHAUSTED (code 429): Resource has been exhausted (e.g. check quota).');
  if (mode === 'crash') { console.error('Error: --settings: unknown setting "x"'); process.exit(1); }
  out({ event: 'init', conversation_id: 'c3b66b04-872b-4fbe', init: {} });
  if (clip && mode === 'list') out({ event: 'step_update', step_update: { step_type: 'tool', tool_name: 'list_dir', tool_info: { path: 'clip.mp4' }, state: 'DONE' } });
  if (clip && mode === 'fail') out({ event: 'step_update', step_update: { step_type: 'tool', tool_name: 'read_file', state: 'ERROR' } });
  if (clip && !['blind', 'list', 'fail'].includes(mode)) out({ event: 'step_update', step_update: { step_type: 'tool', tool_name: 'read_file', state: 'DONE' } });
  end({ response: mode === 'empty' ? '' : '{"ok":"так ' + p.length + '"}' }); if (mode === 'linger') setTimeout(() => {}, 60000);
});
`, { mode: 0o755 });
process.env.CV_AGY = BIN; process.env.GEMINI_API_KEY = 'AIza-secret';
const agy = require('../app/lib/agy.js'), ai = require('../app/lib/ai.js');
const mode = (m) => { fs.writeFileSync(MODE, m); fs.rmSync(LOG, { force: true }); }, calls = () => fs.readFileSync(LOG, 'utf8').trim().split('\n').map((l) => JSON.parse(l)), asks = () => calls().filter((c) => c.p);
(async () => {
  mode('ok'); assert.deepStrictEqual(await agy.status(), { installed: true, version: '1.6.7', loggedIn: true, models: ['gemini-4-carbon-high', 'gemini-helium-low'] });
  mode('out'); assert.strictEqual((await agy.status()).loggedIn, false); mode('old'); assert.strictEqual((await agy.status()).old, true);
  const M = ['gemini-4-carbon-low', 'gemini-4-carbon-medium', 'gemini-helium-high', 'gemini-pro-orchestrator-neon'];
  assert.deepStrictEqual([agy.pick(M, 'google/gemini-4-carbon'), agy.pick(M, 'google/gemini-4-neon'), agy.pick(M, 'xiaomi/mimo'), agy.families(M), agy.nice('google/gemini-4-carbon')], ['gemini-4-carbon-medium', null, null, ['gemini-4-carbon', 'gemini-helium'], 'Gemini 4 Carbon']);
  assert.deepStrictEqual([agy.pick(['gemini-3-flash-preview'], 'google/gemini-3-flash-preview'), agy.families(['gemini-9-flash-high']), agy.nice(null)], ['gemini-3-flash-preview', ['gemini-9-flash'], 'Gemini']);

  const usage = [], o = { agy: { model: 'gemini-4-carbon-high', work: W }, url: 'agy:', onUsage: (u) => usage.push(u) }, clip = path.join(TMP, 'x.mp4'); fs.writeFileSync(clip, 'ВІДЕО');
  const T = [{ role: 'system', content: 'ПРАВИЛА' }, { role: 'user', content: 'ї'.repeat(200000) }], V = [{ role: 'system', content: 'ПРАВИЛА' }, { role: 'user', content: [{ type: 'text', text: 'хвилина' }, ai.videoPart(clip)] }];
  mode('ok'); assert(/^так \d+$/.test((await ai.askJson(o, T)).ok)); let c = asks()[0];
  assert(c.p.length > 200000 && !c.a.some((x) => /ПРАВИЛА/.test(x)) && c.key === null && !c.clip, 'довгий текст - через stdin; ключ API не передається');
  const st = JSON.parse(c.a[c.a.indexOf('--settings') + 1]); assert(['command(*)', 'write_file(*)', 'mcp(*)', 'read_url(*)'].every((x) => st.permissions.deny.includes(x)) && !c.a.includes('--dangerously-skip-permissions'), 'нічого, крім читання');
  assert.deepStrictEqual(usage, [{ prompt: 5, completion: 8, cost: 0 }]);
  mode('ok'); await ai.askJson(o, V, { hasVideo: true }); c = asks()[0]; assert(c.clip === 'ВІДЕО' && /clip\.mp4/.test(c.p) && /хвилина/.test(c.p) && !/base64/.test(c.p), 'відео - файлом поруч'); assert(!/"file"/.test(JSON.stringify(V)));
  await new Promise((r) => setTimeout(r, 500)); assert(calls().some((x) => x.clean && x.clean.includes('c3b66b04-872b-4fbe')) && !fs.readdirSync(W).length, 'ні файлів, ні розмов не лишається');
  // відповідь без перегляду файлу - вигадка: не беремо
  mode('blind'); await assert.rejects(ai.askJson(o, V, { hasVideo: true }), /тричі/); assert.strictEqual(asks().length, 3);
  for (const m of ['list', 'fail']) { mode(m); await assert.rejects(ai.askJson(o, V, { hasVideo: true }), /тричі/, m); }
  mode('blind'); assert.deepStrictEqual(await agy.test(o.agy, 'ffmpeg'), { video: false, sound: false });
  mode('linger'); const t0 = Date.now(); await ai.askJson(o, T); assert(Date.now() - t0 < 9000, 'не чекаємо, поки програма сама закриється');
  mode('out'); await assert.rejects(ai.askJson(o, T), (e) => e.kind === 'auth'); mode('limit'); await assert.rejects(ai.askJson(o, T), (e) => e.kind === 'limit' && /3h/.test(e.message)); assert.strictEqual(asks().length, 1);
  mode('busy'); assert((await ai.askJson(o, T)).ok); assert.strictEqual(asks().length, 3); mode('crash'); await assert.rejects(ai.askJson(o, T), /unknown setting/);
  mode('hang'); const ac = new AbortController(); setTimeout(() => ac.abort(), 500); await assert.rejects(ai.askJson({ ...o, signal: ac.signal }, T), (e) => e instanceof ai.Stop);
  // режим Antigravity без самої програми ніколи не йде в платний сервіс
  await assert.rejects(ai.askJson({ ...o, agy: undefined }, T), /адреса/);
  fs.rmSync(TMP, { recursive: true, force: true }); console.log('agy ok');
})().catch((e) => { console.error(e); process.exit(1); });
