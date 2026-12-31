'use strict';
// Antigravity CLI (agy) на компʼютері користувача: дивиться відео й пише текст за його підпискою Google.
// Запускаємо офіційну, незмінену програму в її командному режимі; вхід - лише в ній самій, облікових даних не бачимо.
// Їй заборонено все, крім читання: працює в порожній теці, де лежить тільки шматок відео.
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawn } = require('child_process');
const { killTree, isWin } = require('./proc');
const { AgentError, flatten } = require('./agent');

const MIN = [1, 6, 2];   // з цієї версії модель отримує mp4 до ~45 МБ
// без права на команди, запис, мережу й MCP; вибір моделі та решта налаштувань користувача лишаються його
const SETTINGS = JSON.stringify({ agentMode: '', toolPermission: 'request-review', permissions: { allow: [], deny: ['command(*)', 'write_file(*)', 'read_url(*)', 'execute_url(*)', 'mcp(*)', 'search_web(*)'] } });
const RULES = 'You are a text engine inside a desktop app. Follow the instructions below exactly. Put the whole answer into your reply message and output only what is asked for (JSON means raw JSON, no code fences, no comments). Do not create files, plans or artifacts, do not run commands, do not search, do not ask questions.';
const WATCH = 'The clip is the file clip.mp4 in the current directory. First open the whole file with your file reading tool, with its sound, at 2 frames per second, and watch it. Describe only what you really see and hear in it. If the file cannot be opened or you get no video, answer exactly {"error":"no video"}.';

function find(env = process.env, win = isWin) {
  if (env.CV_AGY) return fs.existsSync(env.CV_AGY) ? env.CV_AGY : null;
  const exe = win ? 'agy.exe' : 'agy', home = env.USERPROFILE || env.HOME || os.homedir(), list = [];
  if (win && env.LOCALAPPDATA) {
    list.push(path.join(env.LOCALAPPDATA, 'agy', 'bin', exe));
    const W = path.join(env.LOCALAPPDATA, 'Microsoft', 'WinGet');
    list.push(path.join(W, 'Links', exe));
    try { for (const d of fs.readdirSync(path.join(W, 'Packages'))) if (/^Google\.AntigravityCLI_/i.test(d)) list.push(path.join(W, 'Packages', d, exe)); } catch { }
  }
  list.push(path.join(home, '.local', 'bin', exe));
  for (const d of String(env.PATH || env.Path || '').split(path.delimiter).filter(Boolean)) list.push(path.join(d, exe));
  return list.find((f) => { try { return fs.statSync(f).isFile(); } catch { return false; } }) || null;
}
// з ключем API у змінних середовища платили б за кожен запит, а не підпискою
function cleanEnv() { const e = { ...process.env }; for (const k of Object.keys(e)) if (/^(GEMINI_API_KEY|GOOGLE_API_KEY|GOOGLE_GENAI_.*|GOOGLE_APPLICATION_CREDENTIALS|GOOGLE_CLOUD_.*|AGY_ADC_AUTH|ELECTRON_RUN_AS_NODE)$/i.test(k)) delete e[k]; return e; }
// onLine повернув true - відповідь уже є: сама програма може завершуватись ще хвилинами
function exec(exe, args, { input, signal, timeoutMs = 60000, cwd, onLine } = {}) {
  return new Promise((resolve, reject) => {
    const p = spawn(exe, args, { cwd: cwd || os.tmpdir(), env: cleanEnv(), windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'] });
    const out = [], err = []; let why = null, rest = '', grace = null;
    const stop = (w) => { why = why || w; killTree(p); };
    const onAbort = () => stop('stop'), timer = setTimeout(() => stop('timeout'), timeoutMs);
    if (signal) { if (signal.aborted) onAbort(); else signal.addEventListener('abort', onAbort, { once: true }); }
    const end = () => { clearTimeout(timer); clearTimeout(grace); signal && signal.removeEventListener('abort', onAbort); };
    const dec = new (require('string_decoder').StringDecoder)('utf8');
    p.stdout.on('data', (d) => {
      out.push(d); if (!onLine) return;
      rest += dec.write(d); const l = rest.split(/\r?\n/); rest = l.pop();
      for (const x of l) if (onLine(x) && !grace) grace = setTimeout(() => stop('done'), 5000);
    });
    p.stderr.on('data', (d) => err.push(d)); p.stdin.on('error', () => {});
    p.on('error', (e) => { end(); reject(new AgentError('Не вдалося запустити Antigravity: ' + e.message, 'fatal')); });
    const fin = (code) => { end(); clearTimeout(late); if (onLine && rest) { const l = rest; rest = ''; onLine(l); } resolve({ code, why, out: Buffer.concat(out).toString('utf8'), err: Buffer.concat(err).toString('utf8') }); };
    // програма вийшла, а її фоновий процес ще тримає вихід - «close» тоді не приходить
    let late = null; p.on('exit', (code) => { late = setTimeout(() => fin(code), 2000); }); p.on('close', fin);
    p.stdin.end(input || '');
  });
}
const older = (v) => { const a = String(v).split('.').map(Number); for (let i = 0; i < 3; i++) if (a[i] !== MIN[i]) return a[i] < MIN[i]; return false; };
const parseModels = (s) => [...new Set(String(s).split(/\r?\n/).map((l) => (/^\s*(gemini-[\w.-]+)(\s|$)/.exec(l) || [])[1]).filter(Boolean))];

// { installed, version, old, loggedIn, models: [slug], error }
async function status() {
  const exe = find();
  if (!exe) return { installed: false };
  try {
    const v = await exec(exe, ['--version']), version = (/(\d+\.\d+\.\d+)/.exec(v.out) || [])[1] || null;
    if (!version) return { installed: false, error: (v.err || v.out).trim().slice(0, 200) };
    if (older(version)) return { installed: true, version, old: true, loggedIn: false, models: [] };
    if ((await exec(exe, ['login', '--status'])).code !== 0) return { installed: true, version, loggedIn: false, models: [] };
    const m = await exec(exe, ['models'], { timeoutMs: 90000 }), models = parseModels(m.out);
    return { installed: true, version, loggedIn: true, models, ...(models.length ? {} : { error: (m.err || m.out).trim().slice(-200) }) };
  } catch (e) { return { installed: false, error: String(e.message || e).slice(0, 200) }; }
}
// «google/gemini-4-carbon» -> «gemini-4-carbon-high» зі списку плану; null - на цьому плані моделі немає
const LEVELS = ['high', 'xhigh', 'medium', 'low'];
const family = (model) => String(model || '').split('/').pop().replace(/(:.*|-(preview|latest|\d{2}-\d{4}))$/, '');
function pick(models, model) {
  const full = String(model || '').split('/').pop().replace(/:.*$/, ''); if (!/^gemini-/.test(full)) return null;
  for (const f of new Set([full, family(model)])) { for (const l of LEVELS) if (models.includes(f + '-' + l)) return f + '-' + l; if (models.includes(f)) return f; }
  return null;
}
// сімейства, доступні на плані, від найсильнішого
const ORDER = ['carbon', 'neon', 'helium', 'hydrogen'];
function families(models) {
  const f = [...new Set(models.map((m) => m.replace(/-(xhigh|high|medium|low|max|none)$/, '')))].filter((x) => !/orchestrator/.test(x));
  const at = (x) => { const i = ORDER.findIndex((o) => x.endsWith('-' + o)); return i < 0 ? ORDER.length : i; };   // невідомі - після знайомих
  return f.sort((a, b) => at(a) - at(b));
}
const nice = (m) => !m ? 'Gemini' : 'Gemini ' + family(m).replace(/^gemini-/, '').replace(/-(xhigh|high|medium|low)$/, '').split('-').filter(Boolean).map((x) => x[0].toUpperCase() + x.slice(1)).join(' ');

function explain(msg) {
  const s = String(msg || '').replace(/\s+/g, ' ').trim().slice(0, 300);
  if (/authentication (required|failed)|not signed in|agy login|sign in/i.test(s)) return new AgentError('В Antigravity не виконано вхід. Натисніть «Увійти» і спробуйте ще раз.', 'auth');
  if (/quota reached|upgrade your (subscription|plan)|usage limit|out of credits/i.test(s)) return new AgentError('Ліміт підписки Google вичерпано. Готове збережено: продовжте, коли ліміт оновиться, або виберіть інший режим. ' + s, 'limit');
  if (/RESOURCE_EXHAUSTED|\b429\b|overloaded|UNAVAILABLE|\b50\d\b|INTERNAL|DEADLINE|connection|network|timed? ?out/i.test(s)) return new AgentError('Antigravity тимчасово не відповідає: ' + s, 'retry');
  return new AgentError('Antigravity: ' + (s || 'невідома помилка'), 'fatal');
}
// o: { exe, model: slug, work: тека для тимчасових файлів, log } -> { text, usage, finish }
async function ask(o, messages, { signal, timeoutMs = 10 * 60e3 } = {}) {
  const exe = o.exe || find();
  if (!exe) throw new AgentError('Antigravity не знайдено. Встановіть його або виберіть інший режим.', 'fatal');
  if (!o.model) throw new AgentError('На вашому плані Google немає потрібної моделі.', 'fatal');
  const clip = messages.flatMap((m) => (Array.isArray(m.content) ? m.content : [])).map((c) => c.file).find(Boolean);
  fs.mkdirSync(o.work, { recursive: true });
  const dir = fs.mkdtempSync(path.join(o.work, 'a-'));
  let res = null, read = false, conv = null; const seen = new Set();
  try {
    if (clip) fs.copyFileSync(clip, path.join(dir, 'clip.mp4'));
    const prompt = [RULES, clip && WATCH, flatten(messages)].filter(Boolean).join('\n\n');
    const r = await exec(exe, ['--no-server', '--model', o.model, '--input-format', 'stream-json', '--output-format', 'stream-json', '--disable-slash-commands', '--settings', SETTINGS],
      { cwd: dir, signal, timeoutMs, input: JSON.stringify({ event: 'user', message: { content: prompt } }) + '\n', onLine: (l) => {
        let j; try { j = JSON.parse(l); } catch { return false; }
        if (j.conversation_id) conv = j.conversation_id;
        const s = j.step_update; if (s && s.step_type !== 'user_input' && (s.tool_name || s.tool_info)) {
          seen.add(`${s.tool_name || s.step_type}:${s.state}`);
          // лише вдале читання самого файлу: перелік теки чи помилка читання не рахуються
          if (/^(read|view)(_|$)/i.test(s.tool_name || '') && s.state === 'DONE' && (!s.tool_info || /clip\.mp4/.test(JSON.stringify(s.tool_info))) && !/omitted|unavailable|"(error|is_error)":(?!\s*(null|false|""))/i.test(l)) read = true;
        }
        if (j.event === 'result' && j.result) { res = j.result; conv = res.conversation_id || conv; return true; }
        return false;
      } });
    if (r.why === 'stop') throw new AgentError('stopped', 'stop');
    if (!res) { if (r.why === 'timeout') throw new AgentError('Antigravity не відповів вчасно.', 'timeout'); throw explain(r.err || r.out.slice(-300) || 'код ' + r.code); }
    if (res.status !== 'SUCCESS') throw explain(res.error || r.err || res.status);
    const text = String(res.response || '');
    if (!text.trim()) throw new AgentError('Antigravity повернув порожню відповідь.', 'bad');
    // відповідь без перегляду файлу - вигадка
    if (clip && !read) o.log && o.log('agy: video not opened, tools used:', [...seen].join() || 'none', '| answer:', text.slice(0, 120));
    if (clip && (!read || /"error"\s*:\s*"no video"/.test(text))) throw new AgentError('Antigravity не зміг відкрити відео.', 'bad');
    const u = res.usage || {};
    return { finish: 'stop', text, usage: { prompt: u.input_tokens || 0, completion: (u.output_tokens || 0) + (u.thinking_tokens || 0), cost: 0 } };
  } finally {
    try { fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }); } catch { }
    // історія Antigravity користувача - не місце для сотень наших хвилин
    if (/^[\w-]{8,64}$/.test(conv || '')) exec(exe, ['conversations', 'clean', '--yes', conv], { timeoutMs: 30000 }).catch(() => {});
  }
}
// чи справді модель бачить і чує відео на цьому компʼютері: синє, потім червоне, з гудком наприкінці
async function test(o, ffmpeg, { signal } = {}) {
  fs.mkdirSync(o.work, { recursive: true });
  const f = path.join(o.work, 'test-' + Date.now() + '.mp4');
  const r = await exec(ffmpeg, ['-v', 'error', '-y', '-f', 'lavfi', '-i', 'color=blue:s=320x240:r=10:d=3[a];color=red:s=320x240:r=10:d=3[b];[a][b]concat', '-f', 'lavfi', '-i', "aevalsrc='if(gt(t,3),0.5*sin(2*PI*600*t),0)':s=16000:d=6", '-pix_fmt', 'yuv420p', '-c:v', 'libx264', '-c:a', 'aac', '-shortest', f]);
  if (r.code !== 0) throw new AgentError('ffmpeg: ' + r.err.slice(-200), 'fatal');
  try {
    const a = await ask(o, [{ role: 'user', content: [{ type: 'text', text: 'Which plain colors fill the screen, in order, and is there a tone in the sound? JSON only: {"colors":["..."],"tone":true,"tone_during":"color name or null"}' }, { file: f }] }], { signal, timeoutMs: 180000 });
    const j = JSON.parse(a.text.slice(a.text.indexOf('{'), a.text.lastIndexOf('}') + 1)), c = (j.colors || []).join(' ').toLowerCase();
    return { video: /blue.*red/.test(c), sound: j.tone === true && /red/i.test(String(j.tone_during)) };
  } catch (e) { if (e instanceof SyntaxError || e.kind === 'bad') return { video: false, sound: false }; throw e; } finally { fs.rmSync(f, { force: true }); }
}

module.exports = { find, status, ask, test, pick, families, family, nice, parseModels, explain, older };
