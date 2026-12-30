'use strict';
// Claude Code на комп'ютері користувача: один промпт -> одна відповідь, за його власною підпискою.
// Запускаємо офіційну, незмінену програму (claude -p); вхід - лише в ній самій, облікових даних ми не бачимо й не зберігаємо.
// Інструменти, хуки, MCP і налаштування вимкнені: вона тільки пише текст і нічого не чіпає на диску.
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawn } = require('child_process');
const { killTree, isWin } = require('./proc');

const MODELS = ['', 'opus', 'sonnet', 'haiku'];
class AgentError extends Error { constructor(msg, kind) { super(msg); this.kind = kind; } }

// де шукати: спершу звичні місця встановлення (PATH у запущеній програмі після встановлення ще старий), потім PATH
function find(env = process.env, win = isWin) {
  if (env.CV_CLAUDE) return fs.existsSync(env.CV_CLAUDE) ? env.CV_CLAUDE : null;
  const exe = win ? 'claude.exe' : 'claude', npm = ['node_modules', '@anthropic-ai', 'claude-code', 'bin', 'claude.exe'], list = [path.join(env.USERPROFILE || env.HOME || os.homedir(), '.local', 'bin', exe)];
  if (win) {
    const W = env.LOCALAPPDATA && path.join(env.LOCALAPPDATA, 'Microsoft', 'WinGet');
    if (W) {
      list.push(path.join(W, 'Links', exe));
      // без прав адміністратора WinGet не робить посилання, а лише кладе програму в теку пакета
      try { for (const d of fs.readdirSync(path.join(W, 'Packages'))) if (/^Anthropic\.ClaudeCode_/i.test(d)) list.push(path.join(W, 'Packages', d, exe)); } catch { }
    }
    if (env.ProgramFiles) list.push(path.join(env.ProgramFiles, 'WinGet', 'Links', exe));
    if (env.APPDATA) list.push(path.join(env.APPDATA, 'npm', ...npm));
  }
  for (const d of String(env.PATH || env.Path || '').split(path.delimiter).filter(Boolean)) {
    if (/[\\/]Microsoft[\\/]WindowsApps[\\/]?$/i.test(d)) continue;   // там claude.exe - це вікно Claude Desktop, а не Claude Code
    list.push(path.join(d, exe));
    if (win) list.push(path.join(d, ...npm));   // npm кладе в PATH лише claude.cmd
  }
  return list.find((f) => { try { return fs.statSync(f).isFile(); } catch { return false; } }) || null;
}
// ключ API у змінних середовища має перевагу над підпискою, і тоді платили б за кожен запит - прибираємо
function cleanEnv() {
  const e = { ...process.env };
  for (const k of Object.keys(e)) if (/^(ANTHROPIC_|CLAUDE_CODE_|CLAUDECODE$|ELECTRON_RUN_AS_NODE$)/i.test(k) && !/^CLAUDE_CODE_(GIT_BASH_PATH|OAUTH_TOKEN)$/i.test(k)) delete e[k];
  return e;
}
function exec(exe, args, { input, signal, timeoutMs = 60000, cwd } = {}) {
  return new Promise((resolve, reject) => {
    const p = spawn(exe, args, { cwd: cwd || os.tmpdir(), env: cleanEnv(), windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'] });
    const out = [], err = [];
    let why = null;
    const stop = (w) => { why = w; killTree(p); };
    const onAbort = () => stop('stop');
    const timer = setTimeout(() => stop('timeout'), timeoutMs);
    if (signal) { if (signal.aborted) onAbort(); else signal.addEventListener('abort', onAbort, { once: true }); }
    const end = () => { clearTimeout(timer); signal && signal.removeEventListener('abort', onAbort); };
    p.stdout.on('data', (d) => out.push(d)); p.stderr.on('data', (d) => err.push(d));
    p.stdin.on('error', () => {});   // програма могла завершитись, не дочитавши
    p.on('error', (e) => { end(); reject(new AgentError('Не вдалося запустити Claude Code: ' + e.message, 'fatal')); });
    p.on('close', (code) => { end(); resolve({ code, why, out: Buffer.concat(out).toString('utf8'), err: Buffer.concat(err).toString('utf8') }); });
    p.stdin.end(input || '');
  });
}
const lastJson = (s) => {
  // з «verbose» у налаштуваннях Claude Code друкує масив усіх повідомлень - потрібне останнє, з результатом
  try { const j = JSON.parse(s); return Array.isArray(j) ? j.filter((x) => x && x.type === 'result').pop() || null : j; } catch { }
  for (const l of s.split(/\r?\n/).reverse()) if (l.trim().startsWith('{')) try { return JSON.parse(l); } catch { }
  return null;
};

// { installed, version, loggedIn, plan, apiKey }
async function status() {
  const exe = find();
  if (!exe) return { installed: false };
  try {
    const v = await exec(exe, ['--version']), a = await exec(exe, ['auth', 'status']);
    const version = (/(\d+\.\d+\.\d+)/.exec(v.out) || [])[1] || null, j = lastJson(a.out);
    if (!version) return { installed: false, error: (v.err || v.out).trim().slice(0, 200) };
    return { installed: true, version, loggedIn: !!(j && j.loggedIn), plan: j && j.subscriptionType ? String(j.subscriptionType).slice(0, 40) : null, apiKey: !!(j && j.loggedIn && /api.?key|console/i.test(String(j.authMethod))) };
  } catch (e) { return { installed: false, error: String(e.message || e).slice(0, 200) }; }
}

// повідомлення (system/user/assistant) одним текстом: розмова в claude -p - це один промпт
function flatten(messages) {
  const text = (m) => (typeof m.content === 'string' ? m.content : m.content.map((c) => c.text || '').join('\n'));
  const sys = messages.filter((m) => m.role === 'system').map(text).join('\n\n'), rest = messages.filter((m) => m.role !== 'system');
  if (rest.length < 2) return `${sys}\n\n---\n\n${rest.map(text).join('')}`;
  return `${sys}\n\n--- CONVERSATION SO FAR ---\n${rest.slice(0, -1).map((m) => (m.role === 'user' ? 'PLAYER: ' : 'YOU: ') + text(m)).join('\n\n')}\n\n--- ANSWER THIS MESSAGE ---\n${text(rest[rest.length - 1])}`;
}
const SYSTEM = 'You are a text engine inside a desktop app. Follow the instructions in the message exactly and output only what they ask for (JSON means raw JSON, no code fences, no comments). You have no tools and cannot ask questions.';

// o: { exe, model } -> { text, usage }; той самий вигляд, що й відповідь сервісу
async function ask(o, messages, { signal, timeoutMs } = {}) {
  const exe = o.exe || find();
  if (!exe) throw new AgentError('Claude Code не знайдено. Встановіть його або виберіть інший спосіб.', 'fatal');
  const args = ['-p', '--output-format', 'json', '--tools', '', '--strict-mcp-config', '--setting-sources', '', '--no-session-persistence', '--disable-slash-commands', '--system-prompt', SYSTEM];
  if (o.model && MODELS.includes(o.model)) args.push('--model', o.model);
  const r = await exec(exe, args, { input: flatten(messages), signal, timeoutMs });
  if (r.why === 'stop') throw new AgentError('stopped', 'stop');
  if (r.why === 'timeout') throw new AgentError('Claude не відповів вчасно.', 'timeout');
  const j = lastJson(r.out);
  if (!j || j.type !== 'result') throw new AgentError('Claude Code: ' + ((r.err || r.out).trim().slice(-300) || 'код ' + r.code), 'fatal');
  const u = j.usage || {}, say = String(j.result || '').slice(0, 300);
  if (j.is_error) {
    const what = `${j.api_error || ''} ${j.api_error_status || ''} ${say}`;
    if (/no_credential|authentication|not logged in|\/login|oauth/i.test(what)) throw new AgentError('У Claude Code не виконано вхід. Натисніть «Увійти» і спробуйте ще раз. ' + say, 'auth');
    if (/temporarily limiting|not your usage limit/i.test(what)) throw new AgentError('Claude тимчасово перевантажений: ' + say, 'retry');
    if (/context window|long context|prompt is too long/i.test(what)) throw new AgentError('Журнали не вміщаються в одну відповідь Claude: ' + say, 'fatal');
    if (/limit|billing|credit/i.test(what) && !/max_output/i.test(what)) throw new AgentError('Ліміт підписки Claude вичерпано: ' + say + ' Готове збережено: натисніть ще раз, коли ліміт оновиться, або перемкніть на OpenRouter.', 'limit');
    if (/overloaded|server_error|\b5\d\d\b|connection|network|timed? ?out/i.test(what)) throw new AgentError('Claude тимчасово не відповідає: ' + say, 'retry');
    throw new AgentError('Claude Code: ' + say, 'fatal');
  }
  return { finish: j.stop_reason === 'max_tokens' ? 'length' : 'stop', text: String(j.result || ''),
    // підписка: окремих грошей за запит немає (total_cost_usd - лише умовна оцінка)
    usage: { prompt: (u.input_tokens || 0) + (u.cache_read_input_tokens || 0) + (u.cache_creation_input_tokens || 0), completion: u.output_tokens || 0, cost: 0 } };
}

module.exports = { find, status, ask, flatten, cleanEnv, MODELS, AgentError };
