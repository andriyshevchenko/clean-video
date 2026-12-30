'use strict';
// Claude Code як автор тексту: імітація програми claude (той самий вигляд відповіді, що й у справжньої 2.1.358).
const assert = require('assert');
const fs = require('fs'), os = require('os'), path = require('path');
process.env.CV_AI_BACKOFF = '0.02';
if (process.platform === 'win32') { console.log('agent skipped on Windows (mock is a node script)'); process.exit(0); }
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'cv-agent-')), BIN = path.join(TMP, 'claude'), LOG = path.join(TMP, 'log'), MODE = path.join(TMP, 'mode');
fs.writeFileSync(BIN, `#!${process.execPath}
const fs = require('fs'), a = process.argv.slice(2), mode = fs.readFileSync(${JSON.stringify(MODE)}, 'utf8');
if (a[0] === '--version') { console.log('2.1.358 (Claude Code)'); process.exit(0); }
if (a[0] === 'auth') { console.log(JSON.stringify(mode === 'out' ? { loggedIn: false, authMethod: 'none' } : { loggedIn: true, authMethod: mode === 'key' ? 'api_key' : 'claude.ai', subscriptionType: 'max' }, null, 2)); process.exit(mode === 'out' ? 1 : 0); }
let s = ''; process.stdin.on('data', (d) => (s += d)); process.stdin.on('end', () => {
  fs.appendFileSync(${JSON.stringify(LOG)}, JSON.stringify({ a, s, key: process.env.ANTHROPIC_API_KEY || null }) + '\\n');
  const n = fs.readFileSync(${JSON.stringify(LOG)}, 'utf8').trim().split('\\n').length;
  const out = (x) => { console.log(JSON.stringify({ type: 'result', subtype: 'success', is_error: false, usage: { input_tokens: 5, cache_read_input_tokens: 10, output_tokens: 7 }, total_cost_usd: 1.5, ...x })); process.exit(x.is_error ? 1 : 0); };
  if (mode === 'hang') return setTimeout(() => {}, 60000);
  if (mode === 'out') return out({ is_error: true, api_error: 'no_credential', result: 'Not logged in · Please run /login' });
  if (mode === 'limit') return out({ is_error: true, api_error: 'rate_limit', api_error_status: 429, result: "You've hit your session limit · resets 3:45pm" });
  if (mode === 'busy' && n < 3) return out({ is_error: true, api_error: 'overloaded', api_error_status: 529, result: 'Overloaded' });
  if (mode === 'verbose') { console.log(JSON.stringify([{ type: 'system' }, { type: 'result', is_error: false, result: '{"ok":"так"}', usage: {} }])); process.exit(0); }
  if (mode === 'soft' && n < 2) return out({ is_error: true, api_error: 'rate_limit', result: 'Server is temporarily limiting requests (not your usage limit)' });
  if (mode === 'long') return out({ is_error: true, api_error: 'invalid_request', result: 'The model has reached its context window limit.' });
  if (mode === 'crash') { console.error('unknown option --tools'); process.exit(1); }
  out({ result: mode === 'fence' ? '\`\`\`json\\n{"ok":"так"}\\n\`\`\`' : '{"ok":"так"}' });
});
`, { mode: 0o755 });
process.env.CV_CLAUDE = BIN; process.env.ANTHROPIC_API_KEY = 'sk-ant-secret';
const agent = require('../app/lib/agent.js'), ai = require('../app/lib/ai.js');
const mode = (m) => { fs.writeFileSync(MODE, m); fs.rmSync(LOG, { force: true }); };
const calls = () => fs.readFileSync(LOG, 'utf8').trim().split('\n').map((l) => JSON.parse(l));
const M = [{ role: 'system', content: 'ПРАВИЛА' }, { role: 'user', content: 'перше' }, { role: 'assistant', content: 'відповідь' }, { role: 'user', content: "друге \"лапки\" %PATH% & | \n" + 'ї'.repeat(200000) }];
(async () => {
  mode('ok'); assert.deepStrictEqual(await agent.status(), { installed: true, version: '2.1.358', loggedIn: true, plan: 'max', apiKey: false });
  mode('out'); assert.strictEqual((await agent.status()).loggedIn, false);
  mode('key'); assert.strictEqual((await agent.status()).apiKey, true);

  const usage = [], o = { agent: { model: 'sonnet' }, onUsage: (u) => usage.push(u), url: 'http://127.0.0.1:1', model: 'x' };
  mode('fence'); assert.deepStrictEqual(await ai.askJson(o, M), { ok: 'так' });
  const [c] = calls();
  assert(c.a.includes('-p') && c.a[c.a.indexOf('--tools') + 1] === '' && c.a[c.a.indexOf('--setting-sources') + 1] === '' && c.a.includes('--strict-mcp-config') && c.a.includes('--no-session-persistence'), 'no tools, hooks, MCP or saved sessions');
  assert.strictEqual(c.a[c.a.indexOf('--model') + 1], 'sonnet');
  assert(!c.a.some((x) => /перше|ПРАВИЛА/.test(x)) && /^ПРАВИЛА[\s\S]*PLAYER: перше[\s\S]*YOU: відповідь[\s\S]*ANSWER THIS MESSAGE[\s\S]*%PATH% & \|/.test(c.s) && c.s.length > 200000, 'long prompt goes through stdin, not the command line');
  assert.strictEqual(c.key, null, 'API key from the environment is not passed: the plan pays, not the key');
  assert.deepStrictEqual(usage, [{ prompt: 15, completion: 7, cost: 0 }], 'no money counted for a subscription');

  mode('out'); await assert.rejects(ai.askJson(o, M), (e) => e.kind === 'auth' && /вхід/.test(e.message)); assert.strictEqual(calls().length, 1);
  mode('limit'); await assert.rejects(ai.askJson(o, M), (e) => e.kind === 'limit' && /3:45pm/.test(e.message)); assert.strictEqual(calls().length, 1, 'limit reached: no useless repeats');
  mode('busy'); assert.deepStrictEqual(await ai.askJson(o, M), { ok: 'так' }); assert.strictEqual(calls().length, 3, 'overloaded: waits and repeats');
  mode('verbose'); assert.deepStrictEqual(await ai.askJson(o, M), { ok: 'так' }, 'verbose setting: array of messages understood');
  mode('soft'); assert.deepStrictEqual(await ai.askJson(o, M), { ok: 'так' }, 'temporary server limit is not the plan limit');
  mode('long'); await assert.rejects(ai.askJson(o, M), (e) => e.kind === 'fatal' && /не вміщаються/.test(e.message));
  // пошук програми: тека пакета WinGet без посилання; Claude Desktop у WindowsApps - не те
  const L = path.join(TMP, 'local'), pk = path.join(L, 'Microsoft/WinGet/Packages/Anthropic.ClaudeCode_x'), wa = path.join(L, 'Microsoft/WindowsApps'), env = { LOCALAPPDATA: L, USERPROFILE: TMP, PATH: wa };
  fs.mkdirSync(wa, { recursive: true }); fs.writeFileSync(path.join(wa, 'claude.exe'), ''); assert.strictEqual(agent.find(env, true), null);
  fs.mkdirSync(pk, { recursive: true }); fs.writeFileSync(path.join(pk, 'claude.exe'), ''); assert.strictEqual(agent.find(env, true), path.join(pk, 'claude.exe'));
  mode('crash'); await assert.rejects(ai.askJson(o, M), /unknown option/);
  mode('hang'); const ac = new AbortController(); setTimeout(() => ac.abort(), 700); const t = Date.now();
  await assert.rejects(ai.askJson({ ...o, signal: ac.signal }, M), (e) => e instanceof ai.Stop); assert(Date.now() - t < 4000, 'stop works at once');
  await assert.rejects(ai.askJson(o, M, { timeoutMs: 400 }), (e) => e.kind === 'timeout');
  process.env.CV_CLAUDE = path.join(TMP, 'nope'); await assert.rejects(ai.askJson(o, M), /не знайдено/); assert.strictEqual((await agent.status()).installed, false);

  // дайджести, прочитані іншою моделлю (0.7.30), не читаються вдруге
  process.env.CV_CLAUDE = BIN; const S = require('../app/lib/story.js'), crypto = require('crypto');
  const E = [{ t_start_ms: 0, t_end_ms: 5000, summary: 'a', importance: 1 }], sha = (x) => crypto.createHash('sha1').update(JSON.stringify(x)).digest('hex').slice(0, 16), id = 'a_2026-01-01_01', dir = path.join(TMP, 's');
  fs.mkdirSync(path.join(dir, '.state/digests'), { recursive: true });
  const d = { ...S.cleanDigest({ summary: 'досить довгий текст', chapters: [{ from: 1, to: 1, title: 'x' }], highlights: [{ from: 1, title: 'h' }] }, id, E), duration_ms: 5000 };
  fs.writeFileSync(path.join(dir, '.state/digests', `${id}-${sha([1, 'google/gemini-4-carbon', 'uk', '', S.eventsHash(E)])}.json`), JSON.stringify(d));
  mode('ok'); await assert.rejects(S.build({ ...o, dir, model: 'claude-code', lang: 'uk', videos: [{ id, events: E, duration_ms: 5000 }] }));
  assert(calls().every((x) => !/ONE recording/.test(x.s)), 'only the whole story is asked, not the digest');

  fs.rmSync(TMP, { recursive: true, force: true });
  console.log('agent ok');
})().catch((e) => { console.error(e); process.exit(1); });
