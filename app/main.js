'use strict';
const { app, BrowserWindow, clipboard, ipcMain, dialog, shell, net, session, nativeTheme, Notification, protocol, safeStorage } = require('electron');
const fs = require('fs');
const path = require('path');
const { pathToFileURL } = require('url');
const { run, killTree, warmUp, isWin } = require('./lib/proc');
const tools = require('./lib/tools');
const yt = require('./lib/ytdlp');
const groq = require('./lib/groq');
const clean = require('./lib/clean');
const I18N = require('./ui/i18n');
const tr = I18N.t;
const updater = require('./lib/updater');
const restream = require('./lib/restream');
const { zipAsync } = require('./lib/zip');
const channel = require('./lib/channel');
const prep = require('./lib/prep');
const hf = require('./lib/hf');
const ai = require('./lib/ai');
const story = require('./lib/story');
const clips = require('./lib/clips');
const evlogs = require('./lib/evlogs');
const sagaLib = require('./lib/sagas');
const ytmusic = require('./lib/ytmusic');
const tech = require('./lib/tech');
const agent = require('./lib/agent');
const agy = require('./lib/agy');
const speakers = require('./lib/speakers');

// ---------------------------------------------------------------- папки: спільна папка даних для всіх копій програми
const os = require('os');
const library = require('./lib/library');
const moments = require('./lib/moments');
const shorts = require('./lib/shorts');
const HOME = process.env.CV_HOME || path.join(os.homedir(), '.cleanvideo');
const P = {
  settings: path.join(HOME, 'settings.json'),
  jobs: path.join(HOME, 'work', 'jobs.json'),
  chans: path.join(HOME, 'work', 'channels.json'),   // «Транскрипти каналу»
  evlog: path.join(HOME, 'work', 'evlog.json'),   // відео всіх саг
  sagas: path.join(HOME, 'work', 'sagas.json'),
  hfToken: path.join(HOME, 'hf-token.bin'),
  aiKey: path.join(HOME, 'ai-key.bin'),   // ключ сервісу розпізнавання подій (OpenRouter тощо), зашифрований   // токен Hugging Face, зашифрований засобами Windows
  work: path.join(HOME, 'work'),
  thumbs: path.join(HOME, 'work', 'thumbs'),
  log: path.join(HOME, 'log.txt'),
  usage: path.join(HOME, 'usage.jsonl'),   // витрати на Groq і Gemini
  profile: path.join(HOME, 'firefox-profile'),
  ytmTmp: path.join(HOME, 'work', '.ytm-tmp'),   // вхід для YouTube Music - на кілька секунд
};
fs.mkdirSync(P.work, { recursive: true });
try { fs.rmSync(P.ytmTmp, { recursive: true, force: true }); } catch { }
if (app.isPackaged) for (const k of ['CV_YTM_UP', 'CV_BUFFER_API', 'CV_BUFFER_UP']) delete process.env[k];   // адреси для тестів
app.setPath('userData', path.join(HOME, 'app-data'));

// Портативна 0.1 тримала все поруч із exe: переносимо один раз у спільну папку.
// Беремо лише те, що точно наше (за ознаками), щоб не зачепити чужі папки bin/work поруч із exe.
const migrated = [];
if (app.isPackaged && !process.env.CV_HOME) {
  const exeDir = process.env.PORTABLE_EXECUTABLE_DIR || path.dirname(process.execPath);
  const ours = {
    bin: fs.existsSync(path.join(exeDir, 'bin', 'yt-dlp.exe')) && fs.existsSync(path.join(exeDir, 'bin', 'ffmpeg.exe')),
    profile: fs.existsSync(path.join(exeDir, 'firefox-profile', 'user.js')),
    settings: (() => { try { const j = JSON.parse(fs.readFileSync(path.join(exeDir, 'settings.json'), 'utf8')); return 'groqKey' in j && 'replaceWith' in j; } catch { return false; } })(),
    jobs: fs.existsSync(path.join(exeDir, 'work', 'jobs.json')),
  };
  const moveIfMissing = (from, to) => {
    if (!fs.existsSync(from) || fs.existsSync(to)) return;
    try { fs.renameSync(from, to); migrated.push(path.relative(exeDir, from)); }
    catch { try { fs.cpSync(from, to, { recursive: true }); migrated.push(path.relative(exeDir, from) + ' (копія)'); } catch { } }
  };
  if (ours.bin) moveIfMissing(path.join(exeDir, 'bin'), path.join(HOME, 'bin'));
  if (ours.profile) moveIfMissing(path.join(exeDir, 'firefox-profile'), P.profile);
  if (ours.settings) moveIfMissing(path.join(exeDir, 'settings.json'), P.settings);
  if (ours.jobs) {
    moveIfMissing(path.join(exeDir, 'work', 'jobs.json'), P.jobs);
    for (const d of fs.readdirSync(path.join(exeDir, 'work'))) {
      if (/^[a-z0-9]{10,14}$/.test(d) && fs.existsSync(path.join(exeDir, 'work', d, 'transcript.json'))) moveIfMissing(path.join(exeDir, 'work', d), path.join(P.work, d));
    }
  }
}

const DEFAULTS = {
  groqKey: '', model: 'whisper-large-v3-turbo', language: 'auto', prompt: '',
  asrUrl: 'https://api.groq.com/openai/v1',   // сервіс розпізнавання (протокол OpenAI); ключ - у groqKey, модель - у model
  asrKeys: {},   // ключі інших сервісів: при перемиканні сервісу ключ підставляється свій
  geminiKey: '', geminiTier: 'pro', geminiChecks: 12,   // пошук моментів для шортсів
  account: 'firefox', cookiesFile: '', quality: 'max', outDir: path.join(app.getPath('videos'), 'YouTube'),
  careful: true, pot: true, proxy: '', autoClean: true,
  mild: false, customWords: '', padBefore: 60, padAfter: 60, replaceWith: 'silence', cleanFormat: 'mp4', phoneCompat: false,
  restreamDelay: 30, uncheckedAudio: 'mute', channels: [],
  chanLang: 'auto', chanSpeakers: false, chanDir: '', chanKeepAudio: false,
  // «Журнал подій»: кадри для моделі
  // розпізнавання подій: OpenRouter (хмара, оплата за кадри) або свій сервер (vLLM на RunPod: оплата погодинна)
  evAiMode: 'openrouter', evAiModel: 'google/gemini-4-carbon', evAiServerUrl: '', evAiServerModel: '', evModelMigrated: true, evMimoReset: true,
  // «Проходження»: мова хроніки й підписів ('' - мова програми)
  stLang: '', stShortLayout: 'mid',
  ytmPlaylists: {},   // акаунт YouTube Music -> плейлист «Clean Video»
  ytmAuto: false,   // пісні з посилань YouTube Music після очищення - одразу в бібліотеку
  way: '', agyTests: {},   // чим обробляти нові саги: agy | claude | openrouter | server; чи бачить Antigravity відео на цьому компʼютері
  stTextBy: 'service', stClaudeModel: '',   // stTextBy - до 0.7.38: хто пише текст; тепер це частина режиму саги
  evInterval: 2000, evPrefix: 'da', evUpload: true, evRepo: '',   // датасет: «користувач/назва», вводить користувач
  evGame: '', evLanguage: 'ru',   // «Транскрипти каналу»: останній вибір у формі
  uiLang: '',   // порожньо: за мовою Windows
};
let settings = { ...DEFAULTS };
function fixWay() {
  if (!['agy', 'claude', 'openrouter', 'server'].includes(settings.way)) settings.way = settings.evAiMode === 'server' ? 'server' : settings.stTextBy === 'claude' ? 'claude' : 'openrouter';
  settings.evAiMode = settings.way === 'server' ? 'server' : 'openrouter';
}
try {
  const saved = JSON.parse(fs.readFileSync(P.settings, 'utf8'));
  // перенесення з тестової версії на PowerShell (settings.json там має інші поля)
  if (typeof saved.account === 'number') delete saved.account;
  if (typeof saved.quality === 'number') delete saved.quality;
  if (saved.out && !saved.outDir) saved.outDir = saved.out;
  for (const k of Object.keys(DEFAULTS)) if (k in saved) settings[k] = saved[k];
  // до 0.5 програма була лише українською - для тих, хто вже користується, так і лишаємо
  if (!('uiLang' in saved)) settings.uiLang = 'uk';
  // до 0.7.27 модель за замовчуванням дивилась лише картинки; нова дивиться відео зі звуком
  // старі моделі за замовчуванням: 0.7.25 - лише картинки, 0.7.27 - Qwen Omni (часто недоступна через Zero Data Retention)
  // (один раз: потім будь-яку модель, яку вписав користувач, не чіпаємо)
  if (!saved.evMimoReset && settings.evAiModel === 'xiaomi/mimo-v2.6-pro') settings.evAiModel = DEFAULTS.evAiModel;   // лишалась звичайною після пробної саги
  if (!saved.evModelMigrated && ['qwen/qwen3-vl-30b-a3b-instruct', 'qwen/qwen3.8-omni-flash'].includes(saved.evAiModel)) settings.evAiModel = DEFAULTS.evAiModel;
  // свій сервер з порожнім полем «Модель» працював з Qwen3-VL - лишаємо її явно, щоб нічого не зламати
  if (!saved.evModelMigrated && saved.evAiMode === 'server' && !String(saved.evAiServerModel || '').trim()) settings.evAiServerModel = 'Qwen/Qwen3-VL-30B-A3B-Instruct';
  // 0.7.25: одна адреса evAiUrl; якщо там був свій сервер - переносимо в режим «свій сервер»
  if (saved.evAiUrl && !('evAiMode' in saved)) {
    let o = ''; try { o = new URL(saved.evAiUrl).origin; } catch { }
    if (o && o !== 'https://openrouter.ai') { settings.evAiMode = 'server'; settings.evAiServerUrl = saved.evAiUrl; }
  }
} catch { }
// адреса сервісу розпізнавання: https; http - лише для свого сервера в локальній мережі (ключ не йде відкритим в інтернет)
function okAsrUrl(u) {
  let x;
  try { x = new URL(String(u || '').trim()); } catch { return false; }
  if (x.protocol === 'https:') return true;
  return x.protocol === 'http:' && /^(localhost|127\.|10\.|192\.168\.|172\.(1[6-9]|2\d|3[01])\.|\[::1\]$)|\.local$/.test(x.hostname);
}
if (!okAsrUrl(settings.asrUrl)) settings.asrUrl = DEFAULTS.asrUrl;
fixWay();   // після всіх перенесень: режим залежить від них
if (settings.evAiServerUrl && !okAsrUrl(settings.evAiServerUrl)) settings.evAiServerUrl = '';
groq.setBase(settings.asrUrl);
// мова потрібна вже тут (повідомлення при завантаженні списку); мову Windows уточнимо, коли програма буде готова
I18N.setLang(settings.uiLang || 'uk');
// запис через тимчасовий файл: збій посеред запису не зітре ключ чи список
// антивірус чи індексація Windows на мить тримають файл - пробуємо ще кілька разів
function writeAtomic(f, data) {
  const tmp = f + '.tmp'; fs.writeFileSync(tmp, data);
  for (let i = 0; ; i++) try { return fs.renameSync(tmp, f); } catch (e) { if (i > 7 || !['EPERM', 'EBUSY', 'EACCES'].includes(e.code)) throw e; Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 25 * (i + 1)); }
}
const saveSettings = () => writeAtomic(P.settings, JSON.stringify(settings, null, 2));

function log(...a) {
  const line = new Date().toISOString().replace('T', ' ').slice(0, 19) + '  ' + a.join(' ');
  try { fs.appendFileSync(P.log, line.replace(new RegExp(escapeRe(settings.groqKey || '\u0000'), 'g'), '***').replace(new RegExp(escapeRe(settings.geminiKey || '\u0000'), 'g'), '***').replace(/\bhf_[A-Za-z0-9]{20,}/g, 'hf_***') + '\n'); } catch { }
}
const escapeRe = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

// ---------------------------------------------------------------- завдання
let jobs = [];
try { jobs = JSON.parse(fs.readFileSync(P.jobs, 'utf8')); } catch { }
for (const j of jobs) if (['downloading', 'analyzing', 'rendering', 'queued', 'waiting'].includes(j.status)) { j.status = j.source ? 'stopped' : 'error'; j.stage = tr('Перервано закриттям програми'); if (j.status === 'error') j.error = j.stage; }
// до 0.7 відео можна було дивитися на телефоні: ці позначки більше нічого не значать
const PHONE_KEYS = ['phone', 'phoneChecked', 'watchNow', 'hlsGen', 'streamBroken', 'streamFailed', 'analyzedUntil', 'embeddable', 'availability', 'liveStatus', 'streaming'];
for (const j of jobs) {
  if (j.live) j.live = false;
  if (j.restream) { j.watch = true; delete j.restream; }   // жива трансляція 0.6 - тепер її показує сама програма
  for (const k of PHONE_KEYS) delete j[k];
}
// шматки HLS і сирий звук потрібні лише під час потокового перегляду: прибираємо після перезапуску
for (const j of jobs) {
  const wd = path.join(P.work, j.id);
  try { fs.rmSync(path.join(wd, 'hls'), { recursive: true, force: true }); fs.rmSync(path.join(wd, 'audio.pcm'), { force: true }); fs.rmSync(path.join(wd, 'restream'), { recursive: true, force: true }); } catch { }
  if (j.hlsDir) delete j.hlsDir;
  if (j.ytm && ['queued', 'uploading'].includes(j.ytm.state)) j.ytm = { state: 'cut' };   // програму закрили посеред завантаження в YouTube Music
  if (j.ytm && j.ytm.state === 'checking') j.ytm = { ...j.ytm, state: 'done', seen: null };
  if (j.partFile) { try { fs.rmSync(j.partFile, { force: true }); } catch { } delete j.partFile; }   // недописаний файл після закриття програми
}
const running = new Map();   // id -> { children:Set, abort:AbortController, stopped }
const restreams = new Map();   // id -> жива трансляція (restream.start): плейлисти й шматки для плеєра
let win;
let upd = { get: () => ({ state: 'idle' }), install: () => false, check: () => {} };

const saveJobs = () => { try { writeAtomic(P.jobs, JSON.stringify(jobs, null, 1)); } catch { } };
let saveTimer = null;
function update(job, patch) {
  if (patch.status && patch.status !== job.status) mark(`job ${job.id} ${job.status} -> ${patch.status}`);
  Object.assign(job, patch);
  send('job', pub(job));
  clearTimeout(saveTimer); saveTimer = setTimeout(saveJobs, 400);
}
// готовий файл зібрано не з тих позначок, що зараз (збирання зупинили чи не вийшло): його не видаємо за свіжий
const isStale = (j) => !!j.needsRerender || (j.cleanRev != null && j.cleanRev !== (j.hitsRev || 0));
function pub(j) {
  return { ...j, stale: isStale(j), sourceUrl: j.source && fs.existsSync(j.source) ? pathToFileURL(j.source).href : null,
    cleanUrl: j.clean && fs.existsSync(j.clean) ? pathToFileURL(j.clean).href : null,
    cost: usageLog.forJob(j.id),   // скільки звуку пішло в Groq і скільки це коштувало б ($)
    // нова трансляція (повтор) - нова адреса, плеєр почне з «живого» краю
    liveUrl: restreams.has(j.id) ? `cvlive://s/${encodeURIComponent(j.id)}/${j.rsGen || 0}/master.m3u8` : null };
}
const send = (ch, data) => { if (win && !win.isDestroyed()) win.webContents.send(ch, data); };
const toast = (text, kind = 'info') => send('toast', { text, kind });
const newId = () => Date.now().toString(36) + Math.random().toString(36).slice(2, 6);

function tp() {
  const t = tools.toolPaths(HOME);
  t.potReady = tools.status(HOME).pot;
  return t;
}

async function proxyFor() {
  const m = String(settings.proxy || '').trim();
  if (m === 'none') return null;
  if (m) return m;
  try {
    const r = await session.defaultSession.resolveProxy('https://rr1---sn-test.googlevideo.com/');
    const p = /PROXY\s+([^;\s]+)/i.exec(r);
    return p ? 'http://' + p[1] : null;
  } catch { return null; }
}
const fetcher = (url, init) => net.fetch(url, init);   // мережа Chromium: системний проксі, як у браузері
// той самий fetch, але кожен запит до Groq/Gemini записується на рахунок відео (скільки звуку, токенів, $)
const usageLog = require('./lib/usage').create(P.usage);
const jobFetcher = (job) => usageLog.wrap(fetcher, job.id);

function track(id) {
  const r = { children: new Set(), abort: new AbortController(), stopped: false };
  running.set(id, r);
  return r;
}
// знімаємо лише свій трекер: автоочищення стартує ще до того, як скачування повністю завершилось
const untrack = (id, r) => { if (running.get(id) === r) running.delete(id); };

// Черги: одне скачування й одне очищення одночасно
const queues = { dl: [], clean: [] };
const busy = { dl: false, clean: false };
function enqueue(q, id, opts = {}) {
  if (!queues[q].some((x) => x.id === id)) queues[q].push({ id, opts });
  pump(q);
}
const unqueue = (id) => { queues.dl = queues.dl.filter((x) => x.id !== id); queues.clean = queues.clean.filter((x) => x.id !== id); };
async function pump(q) {
  if (busy[q]) return;
  const item = queues[q].shift();
  if (!item) return;
  const job = jobs.find((j) => j.id === item.id);
  if (!job) return pump(q);
  busy[q] = true;
  try { await (q === 'dl' ? doDownload(job) : doClean(job, item.opts)); }
  catch (e) { log('job', job.id, 'crash', e.stack || e); update(job, { status: 'error', error: String(e.message || e) }); }
  finally { busy[q] = false; pump(q); }
}

// ---------------------------------------------------------------- скачування
const fmtT = (sec) => { sec = Math.max(0, Math.floor(sec || 0)); const h = Math.floor(sec / 3600), m = Math.floor((sec % 3600) / 60), x = sec % 60; return (h ? h + ':' + String(m).padStart(2, '0') : String(m)) + ':' + String(x).padStart(2, '0'); };
const GB = 1024 ** 3;
const fmtGB = (b) => (b / GB < 10 ? (b / GB).toFixed(1) : Math.round(b / GB)) + ' ' + tr('ГБ');
function freeBytes(dir) {
  try { const st = fs.statfsSync(dir); return Number(st.bavail) * Number(st.bsize); } catch { return null; }
}
// уже скачані шматки цього відео (.part, .fNNN.ext) - їх не треба качати вдруге
function partsOf(vid) {
  if (!vid) return [];
  try {
    return fs.readdirSync(settings.outDir).filter((f) => f.includes(`[${vid}]`) && /\.f[\w-]+\.\w+(\.part)?$|\.part$/.test(f))
      .map((f) => path.join(settings.outDir, f));
  } catch { return []; }
}
const sizeOf = (f) => { try { return fs.statSync(f).size; } catch { return 0; } };

// yt-dlp не зміг склеїти: якщо місця досить - склеюємо самі (без перекодування), і показуємо справжню причину
async function rescueMerge(job, files, target, r) {
  const t = tp();
  // недописаний файл, що лишив yt-dlp після збою склеювання, займає місце - прибираємо
  if (target) { const tmpYt = target.replace(/(\.\w+)$/, '.temp$1'); try { fs.rmSync(tmpYt, { force: true }); } catch { } }
  const parts = files.filter((f) => fs.existsSync(f));
  const total = parts.reduce((a, f) => a + sizeOf(f), 0);
  const free = freeBytes(path.dirname(target));
  log('job', job.id, 'merge failed; parts', parts.map((f) => path.basename(f) + ' ' + sizeOf(f)).join(', '), 'free', free);
  if (parts.length < 2 || !target) return null;
  if (free !== null && free < total * 1.03) {
    return { error: tr('Не вистачає місця, щоб склеїти відео і звук: потрібно ще {need} (вільно {free}). Звільніть місце і натисніть «Повторити» - скачане не пропаде.', { need: fmtGB(total * 1.03 - free), free: fmtGB(free) }) };
  }
  const info = await Promise.all(parts.map((f) => clean.probe(t, f).catch(() => ({}))));
  const v = parts[info.findIndex((x) => x.hasVideo)], a = parts[info.findIndex((x) => x.hasAudio && !x.hasVideo)];
  if (!v || !a) return null;
  update(job, { stage: tr('Склеюю відео і звук…') });
  const tmp = target.replace(/(\.\w+)$/, '.merge$1');
  const args = ['-y', '-v', 'error', '-i', v, '-i', a, '-map', '0:v:0', '-map', '1:a:0', '-c', 'copy'];
  if (!/\.mkv$/i.test(target)) args.push('-movflags', '+faststart');
  const p = run(t.ffmpeg, [...args, tmp]);
  r.children.add(p.child);
  const res = await p.done;
  if (res.code) {
    log('job', job.id, 'own merge failed:', res.lines.slice(-6).join(' | '));
    try { fs.rmSync(tmp, { force: true }); } catch { }
    if (r.stopped) return null;
    return { error: tr('Не вдалося склеїти відео і звук: {e}. Подробиці в журналі (log.txt).', { e: res.lines.slice(-1)[0] || tr('код {c}', { c: res.code }) }) };
  }
  for (let i = 0; ; i++) {   // Windows: антивірус може ще тримати щойно записаний файл
    try { fs.renameSync(tmp, target); break; }
    catch (e) { if (i >= 8) throw e; await new Promise((ok) => setTimeout(ok, 500 * (i + 1))); }
  }
  for (const f of parts) try { fs.rmSync(f, { force: true }); } catch { }
  log('job', job.id, 'merged by own ffmpeg ->', target);
  return { file: target };
}

// ---------------------------------------------------------------- жива трансляція
// Програма записує трансляцію, шукає мати і показує вже очищений потік із затримкою (restream.js)
// закінчена трансляція: шматки (сотні МБ) лежать ще 15 хв - можна додивитися кінець; потім прибираємо
function forgetLive(id) {
  const rs = restreams.get(id);
  if (!rs) return;
  restreams.delete(id);
  clearTimeout(rs.forget);
  try { fs.rmSync(rs.dir, { recursive: true, force: true }); } catch { }   // одразу: нова спроба пише в ту саму папку
  const job = jobs.find((x) => x.id === id);
  if (job) update(job, {});   // плеєр бачить, що адреси більше немає
}
async function runRestream(job, t, proxy, vod = false) {
  const r = track(job.id);
  try { await restreamBody(job, r, t, proxy, vod); }
  catch (e) { log('job', job.id, 'restream crash', e.stack || e); update(job, { status: 'error', live: false, error: String(e.message || e), stage: '' }); }
  finally { untrack(job.id, r); }
}
// vod: звичайне відео («Дивитися одразу») - той самий плеєр, але з початку й без затримки за годинником
async function restreamBody(job, r, t, proxy, vod) {
  const wd = workDir(job);
  fs.mkdirSync(wd, { recursive: true });
  const q = job.quality || settings.quality;
  const height = q === '480' ? 480 : q === '720' ? 720 : 1080;   // «Дивитися одразу» бере якість з перемикача
  const ytArgs = restream.args(yt.baseArgs(t, settings, { proxy, profile: P.profile }), { height });
  log('job', job.id, 'restream >', ytArgs.join(' ').replace(t.bin, '<bin>'), job.url);
  const rs = restream.start({ t, ytArgs, url: job.url, workDir: wd, delay: settings.restreamDelay, settings: jobSettings(job), fetcher: jobFetcher(job), key: groq.cred(settings.groqKey),
    signal: r.abort.signal, register: (c) => r.children.add(c), onLine: (l) => log('job', job.id, l), vod });
  restreams.set(job.id, rs);
  update(job, { status: 'downloading', live: true, vod: !!vod, liveEnding: false, error: null, pct: 0, rsGen: Date.now(), rsDelay: rs.plan.delay, mutedWords: 0, marks: [],
    stage: vod ? tr('Готую відео…') : tr('Підключаюсь до трансляції…') });
  const show = () => {
    const s = rs.state();
    if (!s.ingest) return;
    if (vod) {
      // звичайне відео: скільки вже перевірено (стільки й можна дивитися)
      const ok = s.until === -1 ? s.ingest : Math.max(0, s.until);
      const parts = [job.duration ? tr('Перевірено {a} з {b}', { a: fmtT(ok), b: fmtT(job.duration) }) : tr('Перевірено {a}', { a: fmtT(ok) })];
      if (s.waiting && Date.now() - s.waiting.at < ((s.waiting.s || 0) + 15) * 1000) parts.push(s.waiting.code === 429 ? tr('ліміт сервісу розпізнавання, чекаю') : tr('сервіс розпізнавання не відповідає, чекаю'));
      else if (s.analysisError) parts.push(tr('пошук матів перезапускається'));
      parts.push(tr('приглушено слів: {n}', { n: s.muted }));
      update(job, { stage: parts.join(', '), mutedWords: s.muted, pct: job.duration ? Math.min(100, ok / job.duration * 100) : 0, liveEnding: false });
      return;
    }
    const parts = [tr('Трансляція: затримка {d} с, записано {a}', { d: rs.plan.delay, a: fmtT(s.ingest) })];
    if (s.waiting && Date.now() - s.waiting.at < ((s.waiting.s || 0) + 15) * 1000) {
      const asIs = settings.uncheckedAudio === 'play';
      parts.push(s.waiting.code === 429 ? (asIs ? tr('ліміт сервісу розпізнавання, неперевірене звучить як є') : tr('ліміт сервісу розпізнавання, неперевірене йде без звуку'))
        : (asIs ? tr('сервіс розпізнавання не відповідає, неперевірене звучить як є') : tr('сервіс розпізнавання не відповідає, неперевірене йде без звуку')));
    }
    else if (s.analysisError) parts.push(tr('пошук матів перезапускається'));
    parts.push(tr('приглушено слів: {n}', { n: s.muted }));
    // liveEnding: запис скінчився, програма випускає останні секунди - плеєр не має їх перестрибувати
    update(job, { stage: parts.join(', '), mutedWords: s.muted, liveEnding: !!s.finishing });
  };
  const timer = setInterval(show, 1000);
  let res;
  try { res = await rs.done; } finally {
    clearInterval(timer);
    // забуваємо через 15 хв; звичайне відео - через 15 хв після того, як плеєр востаннє щось просив (його могли поставити на паузу)
    const later = () => {
      if (restreams.get(job.id) !== rs) return;
      const idle = Date.now() - (rs.lastServed || 0);
      if (vod && idle < 15 * 60000) { rs.forget = setTimeout(later, 15 * 60000 - idle + 1000); return; }
      forgetLive(job.id);
    };
    rs.forget = setTimeout(later, 15 * 60000);
  }
  log('job', job.id, 'restream end', JSON.stringify({ ok: res.ok, stopped: res.stopped, seconds: res.seconds, analysisError: res.analysisError }));
  if (r.stopped) return update(job, { status: 'stopped', live: false, stage: tr('Зупинено.') });
  if (res.error) return update(job, { status: 'error', live: false, error: res.error, stage: '' });   // ключ Groq, денний ліміт, кодер
  if (res.seconds < 1) {
    const lines = res.ytLines.concat(res.ffLines);
    return update(job, { status: 'error', live: false, error: yt.explain(lines, 1), stage: '' });
  }
  if (vod) {
    const whole = res.ok && !res.truncated && !res.analysisError && (!job.duration || res.seconds >= job.duration - 5);
    if (!whole) {
      const lines = res.ytLines.concat(res.ffLines);
      return update(job, { status: 'error', live: false, stage: '', error: res.analysisError ? tr('Groq не зміг перевірити кінець відео: {e}', { e: res.analysisError }) : tr('Відео обірвалося на {a}: {e}', { a: fmtT(res.seconds), e: yt.explain(lines, 1) }) });
    }
    return update(job, { status: 'stopped', live: false, stage: tr('Відео перевірено до кінця. Подивитися його ще раз можна протягом 15 хв; щоб зберегти - «Скачати».') });
  }
  update(job, { status: 'stopped', live: false, stage: tr('Трансляція закінчилась (записано {a}).', { a: fmtT(res.seconds) }) });
}

async function doDownload(job) {
  const r = track(job.id);
  try { return await downloadBody(job, r); } finally { untrack(job.id, r); }
}
async function downloadBody(job, r) {
  const t = tp();
  if (!tools.status(HOME).core) throw new Error(tr('Інструменти ще не завантажені.'));
  fs.mkdirSync(settings.outDir, { recursive: true });
  const proxy = await proxyFor();
  if (r.stopped) return update(job, { status: 'stopped', stage: tr('Зупинено.') });
  if (job.watch) {
    // «Дивитися одразу»: трансляція - із затримкою наживо; звичайне відео - з початку, поки Groq перевіряє наперед
    update(job, { status: 'downloading', stage: tr('Перевіряю відео…'), pct: 0, error: null });
    const pr = run(t.ytdlp, yt.probeArgs(t, settings, { proxy, profile: P.profile }, job.url), { cwd: HOME });
    r.children.add(pr.child);
    const res0 = await pr.done;
    if (r.stopped) return update(job, { status: 'stopped', stage: tr('Зупинено.') });
    const line = res0.lines.find((x) => x.startsWith('CVPROBE\t'));
    if (res0.code || !line) return update(job, { status: 'error', error: yt.explain(res0.lines, res0.code), stage: '' });
    const [, vid, title, thumb, dur, , , liveSt] = line.split('\t');
    update(job, { vid, title, thumb: thumb !== 'NA' ? thumb : null, duration: liveSt === 'is_live' ? 0 : Number(dur) || 0 });
    log('job', job.id, 'watch probe', liveSt);
    if (liveSt === 'is_upcoming') return update(job, { status: 'error', error: tr('Трансляція ще не почалася. Натисніть «Повторити», коли вона почнеться.'), stage: '' });
    if (!settings.groqKey) return update(job, { status: 'error', error: tr('Спершу додайте ключ розпізнавання мовлення в налаштуваннях.'), stage: '' });
    // окремо від черги, щоб інші скачування не чекали (трансляція може йти годинами)
    runRestream(job, t, proxy, liveSt !== 'is_live');
    return;
  }
  const args = yt.downloadArgs(t, settings, { proxy, profile: P.profile }, job.url, job);
  log('job', job.id, 'download >', 'yt-dlp', args.join(' ').replace(t.bin, '<bin>'));
  update(job, { status: 'downloading', stage: tr('Підключаюсь до YouTube…'), pct: 0, error: null });
  let phase = 0, noSpace = null, mergeTarget = null, sizeInfo = null, spaceChecked = false;
  const files = [];
  const p = run(t.ytdlp, args, {
    cwd: HOME,
    onLine: (l) => {
      if (/^\[debug\]/.test(l)) return;
      const pr = yt.parseProgress(l);
      if (pr) {
        const what = job.quality === 'audio' ? tr('Звук') : (phase <= 1 ? tr('Відео') : tr('Звук'));
        const parts = [`${what}: ${pr.pct.toFixed(1)}%${pr.size ? ' ' + tr('з {size}', { size: pr.size }) : ''}`];
        if (pr.speed) parts.push(pr.speed);
        if (pr.eta) parts.push(tr('ще {eta}', { eta: pr.eta }));
        return update(job, { pct: pr.pct, stage: parts.join(', ') });
      }
      log('job', job.id, l);
      if (l.startsWith('CVINFO\t')) {
        const [, vid, title, thumb, dur, res, vcodec, , , fsize, artist, track, album, channel] = l.split('\t'), na = (x) => (x && x !== 'NA' ? x.slice(0, 200) : null);
        job.tags = { artist: na(artist), track: na(track), album: na(album), channel: na(channel) };   // для YouTube Music
        // місце перевіряємо, лише коли yt-dlp справді почне качати (файл може вже бути скачаним)
        if (Number(fsize) > 0) sizeInfo = { size: Number(fsize), vid };
        update(job, { vid, title, thumb: thumb !== 'NA' ? thumb : job.thumb, duration: Number(dur) || job.duration, resolution: res, vcodec });
      } else if (l.startsWith('CVFILE\t')) {
        const src = l.slice(7).trim();
        // бібліотека могла встигнути додати цей файл окремо - лишаємо одне завдання
        const dup = jobs.filter((x) => x !== job && x.source && library.norm(x.source) === library.norm(src) && !ACTIVE_ST.includes(x.status));
        if (dup.length) { jobs = jobs.filter((x) => !dup.includes(x)); dup.forEach((x) => send('removed', x.id)); }
        update(job, { source: src, inLib: inDir(src, settings.outDir) });
      }
      else if (/^\[download\] Destination:/.test(l)) {
        phase++; files.push(l.replace(/^\[download\] Destination:\s*/, '').trim());
        if (sizeInfo && !spaceChecked) {
          spaceChecked = true;
          const free = freeBytes(settings.outDir);
          // поки йде склеювання чи виправлення файлу, на диску одночасно лежать шматки і готовий файл - ~2 розміри
          const need = sizeInfo.size * 2.05 - partsOf(sizeInfo.vid).reduce((a, f) => a + sizeOf(f), 0);
          log('job', job.id, 'size ~', sizeInfo.size, 'need', Math.round(need), 'free', free);
          if (free !== null && need > free) {
            noSpace = tr('Мало місця на диску: для цього відео треба приблизно {need}, а вільно {free}. Звільніть місце або виберіть іншу папку в налаштуваннях.', { need: fmtGB(need), free: fmtGB(free) });
            killTree(p.child);
          }
        }
      }
      else if (/^\[download\] (.+) has already been downloaded/.test(l)) files.push(/^\[download\] (.+) has already been downloaded/.exec(l)[1].trim());
      else if (/^\[Merger\] Merging formats into "(.+)"/.test(l)) { mergeTarget = /^\[Merger\] Merging formats into "(.+)"/.exec(l)[1]; update(job, { stage: tr('Склеюю відео і звук…'), pct: 100 }); }
      else if (/^\[Merger\]|^\[ExtractAudio\]/.test(l)) update(job, { stage: tr('Склеюю відео і звук…'), pct: 100 });
      else if (/Sleeping|Waiting for/.test(l)) update(job, { stage: l.replace(/^\[\w+\]\s*/, '') });
      else if (/Resuming download at byte/.test(l)) update(job, { stage: tr('Продовжую недокачане…') });
    },
  });
  r.children.add(p.child);
  const res = await p.done;
  if (noSpace) return update(job, { status: 'error', error: noSpace, stage: '' });
  if (r.stopped) return update(job, { status: 'stopped', stage: tr('Зупинено. Недокачане продовжиться при наступному запуску.') });
  if (res.code !== 0 && mergeTarget && /Conversion failed|Postprocessing/i.test(res.lines.slice(-30).join('\n'))) {
    const m = await rescueMerge(job, files, mergeTarget, r).catch((e) => { log('job', job.id, 'rescue error', e.message); return null; });
    if (r.stopped) return update(job, { status: 'stopped', stage: tr('Зупинено.') });
    if (m && m.error) return update(job, { status: 'error', error: m.error, stage: '' });
    if (m && m.file) { update(job, { source: m.file, inLib: inDir(m.file, settings.outDir) }); res.code = 0; }
  }
  if (res.code !== 0 || !job.source) {
    let msg = yt.explain(res.lines, res.code);
    if (/googlevideo\.com.*timed out/i.test(res.lines.join('\n'))) {
      const d = await yt.netDiag(res.lines);
      log('job', job.id, 'netdiag', JSON.stringify(d));
      if (d.cdn === 'OK') msg = tr('Відеосервер YouTube тимчасово не відповідав, зараз доступний. Натисніть «Повторити» - докачування продовжиться.');
      else if (d.cdn) msg = tr('Мережа не пускає до відеосерверів YouTube (googlevideo.com), хоча YouTube відкривається. Так буває в корпоративних мережах і з VPN.');
    }
    return update(job, { status: 'error', error: msg, stage: '' });
  }
  update(job, { status: 'downloaded', stage: tr('Скачано'), pct: 100 });
  syncLibrary();
  if (job.autoClean) {
    if (settings.groqKey) { update(job, { status: 'waiting', stage: tr('Чекає на очищення') }); setImmediate(() => enqueue('clean', job.id)); }
    else update(job, { stage: tr('Скачано. Щоб очистити, додайте ключ Groq у налаштуваннях.') });
  }
}

// ---------------------------------------------------------------- очищення
const workDir = (job) => path.join(P.work, job.id);
function marksFor(job, hits) {
  const dur = job.duration || 1;
  return clean.intervals(hits, settings).slice(0, 800).map(([a, b]) => [+(a / dur).toFixed(5), +(b / dur).toFixed(5)]);
}

async function doClean(job, opts = {}) {
  const r = track(job.id);
  try { return await cleanBody(job, opts, r); } finally { untrack(job.id, r); }
}
async function cleanBody(job, { renderOnly = false } = {}, r) {
  const t = tp();
  if (!job.source || !fs.existsSync(job.source)) throw new Error(tr('Файл не знайдено: {f}', { f: job.source || '—' }));
  const register = (c) => r.children.add(c);
  let hits;
  if (!renderOnly) {
    const own = readHits(job);
    update(job, { status: 'analyzing', stage: tr('Готую звук…'), pct: 0, error: null });
    const wdir = workDir(job);
    if (fs.existsSync(path.join(wdir, 'live_0.json'))) {
      update(job, { analyzed: false });   // продовжуємо з частин, розпізнаних ще до 0.7
      try {
        const dur0 = job.duration || 0;
        const a = await clean.analyzeFileLive({ t, fetcher: jobFetcher(job), key: groq.cred(settings.groqKey), settings: jobSettings(job), file: job.source, workDir: wdir, signal: r.abort.signal, register,
          onWait: (s, code) => update(job, { stage: code === 429 ? tr('Ліміт безкоштовного Groq: чекаю {s} с…', { s }) : tr('Groq зайнятий, повтор через {s} с…', { s }) }),
          onUpdate: ({ hits: h, until }) => update(job, { hitCount: h.length, mutedWords: h.filter((x) => x.on).length, marks: marksFor(job, h),
            pct: dur0 && until !== Infinity ? Math.min(99, until / dur0 * 100) : job.pct, stage: until === Infinity ? '' : tr('мати перевірено до {t}', { t: fmtT(until) }) }) });
        hits = a.hits;
        update(job, { duration: job.duration || a.duration, hitCount: hits.length, analyzed: true, hitsRev: (job.hitsRev || 0) + 1 });
        log('job', job.id, 'analyzed (continued from live chunks)', a.words.length, 'words', hits.length, 'hits');
      } catch (e) {
        if (r.stopped) return update(job, { status: 'stopped', stage: tr('Зупинено. Розпізнані частини збережено - повтор продовжить з місця зупинки.') });
        throw e;
      }
    } else try {
      const a = await clean.analyze({
        t, fetcher: jobFetcher(job), key: groq.cred(settings.groqKey), settings: jobSettings(job), file: job.source, workDir: workDir(job), signal: r.abort.signal, register,
        onProgress: (d, n) => update(job, { pct: (d / n) * 100, stage: tr('Розпізнаю мовлення: {d} з {n} частин', { d, n }) }),
        onWait: (s, code) => update(job, { stage: code === 429 ? tr('Ліміт безкоштовного Groq: чекаю {s} с…', { s }) : tr('Groq зайнятий, повтор через {s} с…', { s }) }),
      });
      hits = a.hits;
      log('job', job.id, 'audio start', a.transcript.audioStart, 'gaps', a.transcript.gaps, 'total', a.transcript.gapTotal, 's; language', a.transcript.detected || a.transcript.lang);
      update(job, { duration: job.duration || a.info.duration, hitCount: hits.length, analyzed: true, hitsRev: (job.hitsRev || 0) + 1 });
      log('job', job.id, 'analyzed', a.transcript.words.length, 'words', hits.length, 'hits');
    } catch (e) {
      if (r.stopped) return update(job, { status: 'stopped', stage: tr('Зупинено. Розпізнані частини збережено - повтор продовжить з місця зупинки.') });
      throw e;
    }
    try {
      const words = JSON.parse(fs.readFileSync(path.join(workDir(job), 'transcript.json'), 'utf8')).words, kept = clean.keepOwn(own, words, hits);
      if (kept !== hits) { hits = kept; writeAtomic(path.join(workDir(job), 'hits.json'), JSON.stringify(hits)); update(job, { hitCount: hits.length }); }
    } catch (e) { log('job', job.id, 'keep own marks', e.message); }
  } else {
    await retime(job, register, r.abort.signal);
    if (r.stopped) return update(job, { status: job.clean ? 'done' : 'downloaded', stage: tr('Зупинено.') });
    hits = readHits(job);
  }
  const nOn = hits.filter((h) => h.on).length;
  const rev = job.hitsRev || 0;
  update(job, { status: 'rendering', hitCount: hits.length, mutedWords: nOn, stage: nOn ? tr('Знайдено матів: {n}. Збираю файл…', { n: nOn }) : tr('Матів не знайдено, копіюю…'), pct: 0 });
  try {
    const out = await clean.render({ t, settings, file: job.source, hits, signal: r.abort.signal, register,
      onProgress: (p) => update(job, { pct: p * 100, stage: (nOn ? tr('Знайдено матів: {n}.', { n: nOn }) + ' ' : '') + tr('Збираю очищений файл: {p}%', { p: (p * 100).toFixed(0) }) }) });
    const dur = job.duration || (await clean.probe(t, job.source)).duration || 1;
    const marks = out.intervals.slice(0, 800).map(([a, b]) => [+(a / dur).toFixed(5), +(b / dur).toFixed(5)]);
    update(job, { status: 'done', clean: out.out, needsRerender: false, cleanRev: rev, pct: 100, cutCount: out.intervals.length, mutedWords: hits.filter((h) => h.on).length, marks,
      stage: hits.filter((h) => h.on).length ? tr('Приглушено: {n}', { n: hits.filter((h) => h.on).length }) : tr('Матів не знайдено') });
    log('job', job.id, 'rendered', out.out, out.intervals.length, 'intervals');
    try { update(job, { cleanSize: fs.statSync(out.out).size }); } catch { }
    if (job.music && settings.ytmAuto && !(job.ytm && job.ytm.state === 'done')) ytmAdd(job, null);
    refreshStorage();
  } catch (e) {
    if (r.stopped) return update(job, { status: 'stopped', stage: tr('Зупинено.') });
    throw e;
  }
}

// Розпізнане до 0.4.1 могло «з'їхати» відносно плеєра, якщо у звуку файлу є пропуски (записи трансляцій).
// Переводимо час без нового звернення до Groq.
async function retime(job, register, signal) {
  try {
    const m = await clean.migrateTimeline({ t: tp(), file: job.source, workDir: workDir(job), register, signal });
    if (m) log('job', job.id, 'timeline', JSON.stringify(m));
    // старий очищений файл глушить не там - пам'ятаємо це до наступного збирання
    if (m && m.changed && job.clean) update(job, { needsRerender: true });
    return m;
  } catch (e) { log('job', job.id, 'timeline failed', e.message); return null; }
}

function readHits(job) {
  try { return JSON.parse(fs.readFileSync(path.join(workDir(job), 'hits.json'), 'utf8')); } catch { return []; }
}


// ---------------------------------------------------------------- бібліотека: папка з відео
const ACTIVE_ST = ['downloading', 'analyzing', 'rendering', 'queued', 'waiting'];
const inDir = (f, dir) => { const a = library.norm(f), b = library.norm(dir); return a.startsWith(b.endsWith(path.sep) ? b : b + path.sep); };
let syncing = null;
function syncLibrary() {
  if (syncing) return syncing;
  syncing = (async () => {
    const scanned = await library.scan(settings.outDir);
    const reachable = scanned !== null;
    const items = scanned || [];
    const byPath = new Map();
    for (const j of jobs) if (j.source) byPath.set(library.norm(j.source), j);
    let changed = false;
    for (const it of items) {
      const j = byPath.get(library.norm(it.path));
      if (j) {
        const patch = {};
        if (j.size !== it.size) patch.size = it.size;
        if ((j.clean || null) !== it.clean && !ACTIVE_ST.includes(j.status)) {
          patch.clean = it.clean;
          if (it.clean && ['downloaded', 'stopped', 'error'].includes(j.status)) Object.assign(patch, { status: 'done', stage: '', error: null });
          if (!it.clean && j.status === 'done') Object.assign(patch, { status: 'downloaded', stage: '' });
        }
        if (j.cleanSize !== it.cleanSize) patch.cleanSize = it.cleanSize;
        if (!j.inLib) patch.inLib = true;
        if (Object.keys(patch).length) { Object.assign(j, patch); changed = true; }
        continue;
      }
      jobs.push({ id: newId(), kind: 'file', source: it.path, title: it.title, vid: it.vid, inLib: true,
        thumb: it.vid ? `https://i.ytimg.com/vi/${it.vid}/mqdefault.jpg` : null,
        status: it.clean ? 'done' : 'downloaded', stage: '', pct: 0, createdAt: it.mtime, size: it.size, clean: it.clean, cleanSize: it.cleanSize });
      changed = true;
    }
    // файли, яких уже немає: прибираємо зі списку (активні й невдалі скачування лишаємо)
    const before = jobs.length;
    // прибираємо лише те, що точно зникло: якщо недоступна вся папка (флешка, мережевий диск), нічого не чіпаємо
    const gone = (j) => {
      if (ACTIVE_ST.includes(j.status) || !j.source || fs.existsSync(j.source)) return false;
      if (j.inLib) return reachable;
      return fs.existsSync(path.dirname(j.source));
    };
    const removedIds = jobs.filter(gone).map((j) => j.id);
    jobs = jobs.filter((j) => !removedIds.includes(j.id));
    for (const id of removedIds) fs.rm(path.join(P.work, id), { recursive: true, force: true }, () => {});
    if (reachable) for (const j of jobs) if (j.inLib && j.source && !inDir(j.source, settings.outDir)) { j.inLib = false; changed = true; }
    if (changed || jobs.length !== before) { saveJobs(); send('jobs', jobs.map(pub)); }
    thumbQueue();
    refreshStorage();
  })().finally(() => { syncing = null; });
  return syncing;
}

let thumbBusy = false;
async function thumbQueue() {
  if (thumbBusy || !tools.status(HOME).core) return;
  thumbBusy = true;
  try {
    for (const j of jobs) {
      if (j.thumb || j.noThumb || !j.source || ACTIVE_ST.includes(j.status)) continue;
      if (!fs.existsSync(j.source)) continue;
      let dur = j.duration;
      if (!dur) { try { dur = (await clean.probe(tp(), j.source)).duration; } catch { } }
      const f = await library.thumbnail(tp(), j.source, P.thumbs, dur);
      if (!jobs.includes(j)) continue;   // завдання прибрали, поки робили мініатюру
      update(j, f ? { thumb: pathToFileURL(f).href, duration: j.duration || dur } : { noThumb: true, duration: j.duration || dur });
    }
  } finally { thumbBusy = false; }
}

let storage = { dataDir: HOME, dataSize: null, videoDir: null, videoSize: null };
let storageTimer = null;
function refreshStorage() {
  clearTimeout(storageTimer);
  storageTimer = setTimeout(async () => {
    const [d, v] = await Promise.all([library.dirSize(HOME), library.dirSize(settings.outDir)]);
    storage = { dataDir: HOME, dataSize: d, videoDir: settings.outDir, videoSize: v };
    send('storage', storage);
  }, 500);
}

// ---------------------------------------------------------------- вхід у YouTube
let account = { state: 'unknown', text: '' };
const setAccount = (state, text) => { account = { state, text }; send('account', account); };

function ensureProfile() {
  fs.mkdirSync(P.profile, { recursive: true });
  const uj = path.join(P.profile, 'user.js');
  if (!fs.existsSync(uj)) fs.writeFileSync(uj, [
    'user_pref("browser.shell.checkDefaultBrowser", false);',
    'user_pref("browser.aboutwelcome.enabled", false);',
    'user_pref("browser.startup.homepage_override.mstone", "ignore");',
    'user_pref("datareporting.policy.dataSubmissionPolicyBypassNotification", true);',
    'user_pref("toolkit.telemetry.reportingpolicy.firstRun", false);',
  ].join('\n'));
}

async function checkLogin() {
  const t = tp();
  if (settings.account === 'none') return setAccount('none', tr('Без акаунта'));
  if (!tools.status(HOME).core) return setAccount('unknown', tr('Інструменти ще завантажуються'));
  setAccount('checking', tr('Перевіряю вхід…'));
  const args = yt.loginArgs(t, settings, { proxy: await proxyFor(), profile: P.profile });
  const res = await run(t.ytdlp, args, { cwd: HOME }).done;
  log('login check code', res.code, res.lines.slice(-4).join(' | '));
  if (res.code === 0 && res.lines.some((l) => /^[\w-]{11}$/.test(l.trim()))) setAccount('ok', tr('Вхід підтверджено'));
  else setAccount('bad', yt.explain(res.lines, res.code));
}

let ffChild = null;
function openLogin() {
  const t = tp();
  const url = 'https://accounts.google.com/ServiceLogin?service=youtube&continue=https%3A%2F%2Fwww.youtube.com%2F';
  if (settings.account !== 'firefox') { shell.openExternal(url); return { ok: true }; }
  if (!tools.status(HOME).firefox) return { ok: false, message: tr('Вбудований Firefox ще не завантажено.') };
  if (ffChild && ffChild.exitCode === null) return ffChild.library ? { ok: false, message: tr('Спершу закрийте вікно Firefox з бібліотекою YouTube Music.') } : { ok: true, message: tr('Вікно Firefox уже відкрите.') };
  ensureProfile();
  const { spawn } = require('child_process');
  // -wait-for-browser: на Windows firefox.exe інакше одразу завершується, передавши роботу іншому процесу
  ffChild = spawn(t.firefox, ['-no-remote', '-wait-for-browser', '-profile', P.profile, url], { windowsHide: false });
  const started = Date.now();
  setAccount('login', tr('Увійдіть у вікні Firefox і закрийте його'));
  ffChild.on('exit', () => {
    ffChild = null;
    // вхід записується на диск при закритті вікна; якщо процес вийшов одразу, чекаємо ручної перевірки
    if (Date.now() - started > 8000) setTimeout(checkLogin, 1500);
    else setAccount('login', tr('Увійдіть у вікні Firefox, закрийте його і натисніть «Перевірити вхід»'));
  });
  ffChild.on('error', (e) => setAccount('bad', tr('Не вдалося відкрити Firefox: {e}', { e: e.message })));
  return { ok: true };
}

// ---------------------------------------------------------------- перший запуск
let setupState = { running: false, done: false };
async function runSetup() {
  if (setupState.running) return;
  setupState = { running: true, done: false };
  send('setup', { running: true });
  try {
    const r = await tools.setup(HOME, fetcher, (ev) => send('setup', { running: true, ...ev }));
    log('setup ok', r.warnings.join(' | '));
    setupState = { running: false, done: true, warnings: r.warnings };
    send('setup', { running: false, done: true, warnings: r.warnings, status: tools.status(HOME) });
    checkLogin();
    warmTools();
    syncLibrary();
  } catch (e) {
    log('setup error', e.stack || e);
    setupState = { running: false, done: false, error: e.message };
    send('setup', { running: false, error: e.message, status: tools.status(HOME) });
  }
}

// ---------------------------------------------------------------- IPC
// Сторож: якщо головний потік програми завис довше ніж на 0.5 с - пишемо в журнал, що відбувалося перед тим
const recent = [];
const mark = (s) => { recent.push(new Date().toISOString().slice(11, 23) + ' ' + s); if (recent.length > 10) recent.shift(); };
{
  let last = Date.now();
  setInterval(() => {
    const now = Date.now(), lag = now - last - 250;
    last = now;
    if (lag > 500) log('lag main', lag, 'ms; before:', recent.join(' | '));
  }, 250).unref();
}
run.onSlowSpawn = (exe, ms) => { log('slow start', path.basename(exe), ms, 'ms'); mark(`spawn ${path.basename(exe)} ${ms} ms`); };
function warmTools() {
  if (!tools.status(HOME).core) return;
  const t = tp();
  warmUp([t.ffmpeg, t.ffprobe].filter(Boolean), (r) => {
    const slow = r.filter(([, ms]) => ms > 1500);
    log('warm-up', r.map(([e, ms, st]) => `${path.basename(String(e))} ${ms} ms (${st})`).join(', '), slow.length ? '- антивірус перевіряв інструменти' : '');
  });
}
const H = (ch, fn) => ipcMain.handle(ch, async (_e, ...a) => {
  mark('ipc ' + ch);
  try { return await fn(...a); } catch (e) { log('ipc', ch, 'error', e.stack || e); return { ok: false, message: String(e.message || e) }; }
});

H('state', () => ({ uiLang: I18N.lang(), settings, jobs: jobs.map(pub), tools: tools.status(HOME), setup: setupState, account, home: HOME, storage, update: upd.get(), packaged: app.isPackaged, platform: process.platform, version: app.getVersion() }));
H('settings:set', (patch) => {
  const before = { ...settings };
  for (const k of Object.keys(patch || {})) if (k in DEFAULTS) settings[k] = patch[k];
  if (!okAsrUrl(settings.asrUrl)) { settings.asrUrl = DEFAULTS.asrUrl; settings.model = DEFAULTS.model; }
  if (!['openrouter', 'server'].includes(settings.evAiMode)) settings.evAiMode = DEFAULTS.evAiMode;
  if (settings.evAiServerUrl && !okAsrUrl(settings.evAiServerUrl)) settings.evAiServerUrl = '';
  if (!String(settings.evAiModel || '').trim()) settings.evAiModel = DEFAULTS.evAiModel;
  if (!['service', 'claude'].includes(settings.stTextBy)) settings.stTextBy = 'service';
  fixWay();
  if (!agent.MODELS.includes(settings.stClaudeModel)) settings.stClaudeModel = '';
  if (!clips.LAYOUTS.includes(settings.stShortLayout)) settings.stShortLayout = DEFAULTS.stShortLayout;
  // свій ключ для кожного сервісу: ключ Groq не має піти в DeepInfra, коли перемкнули сервіс
  if (before.asrUrl !== settings.asrUrl && !('groqKey' in (patch || {}))) {
    settings.asrKeys = { ...(settings.asrKeys || {}), [before.asrUrl]: before.groqKey };
    settings.groqKey = settings.asrKeys[settings.asrUrl] || '';
  } else settings.asrKeys = { ...(settings.asrKeys || {}), [settings.asrUrl]: settings.groqKey };
  if (!String(settings.model || '').trim()) settings.model = ((groq.preset(settings.asrUrl) || {}).models || [DEFAULTS.model])[0];
  groq.setBase(settings.asrUrl);
  saveSettings();
  if (before.uiLang !== settings.uiLang) { applyLang(); if (win) win.webContents.reload(); }   // reload з самої сторінки блокує will-navigate
  if (['account', 'cookiesFile'].some((k) => before[k] !== settings[k])) checkLogin();
  if (before.outDir !== settings.outDir) { fs.mkdirSync(settings.outDir, { recursive: true }); syncLibrary(); }
  return settings;
});
H('setup:run', () => { runSetup(); return { ok: true }; });
H('usage:summary', () => usageLog.summary());
// трансляцію перевіряємо й запускаємо одразу, не чекаючи черги скачувань; попередня спроба забувається
// налаштування для цього відео: мова - та, що вибрали при «Очистити» (решта - спільні й живі)
const LANG_OK = ['auto', 'uk', 'ru', 'en'];
const okLang = (l) => (LANG_OK.includes(l) ? l : null);
// Мова закріплюється за відео: у старих відео - та, з якою його вже розпізнали (інакше зміна мови для нового відео
// змусила б Groq розпізнавати старе заново), у решти - поточна з налаштувань на момент першого розбору
function usedLang(job) {   // з якою мовою відео вже розпізнали (null - ще ні)
  if (okLang(job.lang)) return job.lang;
  try { return okLang(JSON.parse(fs.readFileSync(path.join(workDir(job), 'transcript.json'), 'utf8')).lang); } catch { return null; }
}
function jobLang(job) {
  if (okLang(job.lang)) return job.lang;
  job.lang = usedLang(job) || okLang(settings.language) || 'auto';
  return job.lang;
}
// для вікна «Якою мовою говорять у відео?»: що запропонувати
H('job:lang', (id) => { const job = jobs.find((j) => j.id === id); return { lang: job ? usedLang(job) : null }; });
function jobSettings(job) {
  if (!job) return settings;
  const s = Object.create(settings);   // читання решти ключів іде в settings, тож зміни налаштувань діють і тут
  s.language = jobLang(job);
  s.model = settings.model;   // модель - як і сервіс (groq.cred) - фіксуємо на старті: зміна сервісу не ламає завдання, що вже йде
  return s;
}
function startWatch(job) {
  forgetLive(job.id);
  update(job, { status: 'queued', stage: tr('У черзі'), error: null, live: false });
  doDownload(job).catch((e) => { log('job', job.id, 'crash', e.stack || e); update(job, { status: 'error', error: String(e.message || e) }); });
}
H('job:add-url', ({ url, quality, autoClean, liveFromStart, waitLive, watch, lang }) => {
  url = String(url || '').trim();
  if (!/^https?:\/\//i.test(url)) return { ok: false, message: tr('Вставте посилання на відео (починається з https://).') };
  // пісня з YouTube Music: те саме відео на YouTube, потрібен лише звук
  const mus = ytmusic.parse(url);
  if (mus && !mus.vid) return { ok: false, message: tr('Відкрийте в YouTube Music пісню, альбом чи плейлист і скопіюйте посилання на них.') };
  if (mus) { url = mus.url; if (!watch) quality = 'audio'; }
  const vidOf = (u) => (/(?:[?&]v=|youtu\.be\/|\/(?:live|shorts|embed)\/)([\w-]{11})/.exec(u || '') || [])[1];
  const vid = vidOf(url);
  const same = jobs.filter((j) => j.url === url || (vid && (j.vid === vid || vidOf(j.url) === vid)));
  const busyOne = same.find((j) => ACTIVE_ST.includes(j.status) && !!j.watch === !!watch);
  // ця трансляція вже йде - просто відкриваємо її
  if (busyOne && watch) return { ok: true, id: busyOne.id, existing: true };
  // ця трансляція вже була в списку (зупинена, закінчилась, помилка) - запускаємо її ж знову
  const oldWatch = watch && same.find((j) => j.watch && !running.has(j.id));
  if (oldWatch) {
    if (!settings.groqKey) return { ok: false, message: tr('Спершу додайте ключ розпізнавання мовлення в налаштуваннях.') };
    // звичайне відео, перевірене до кінця щойно: просто відкриваємо його знову (без повторного скачування й Groq)
    if (oldWatch.vod && restreams.has(oldWatch.id) && oldWatch.status === 'stopped' && (!okLang(lang) || lang === oldWatch.lang)) return { ok: true, id: oldWatch.id, existing: true };
    if (okLang(lang)) oldWatch.lang = lang;
    startWatch(oldWatch);
    return { ok: true, id: oldWatch.id };
  }
  if (busyOne) return { ok: false, message: tr('Це відео вже в черзі.') };
  if (watch && !settings.groqKey) return { ok: false, message: tr('Спершу додайте ключ розпізнавання мовлення в налаштуваннях.') };
  const job = watch
    ? { id: newId(), kind: 'yt', url, title: url, watch: true, lang: okLang(lang) || undefined, status: 'queued', stage: tr('У черзі'), pct: 0, createdAt: Date.now() }
    : { id: newId(), kind: 'yt', url, title: url, quality: quality || settings.quality, autoClean: !!autoClean, lang: okLang(lang) || undefined,
      music: !!mus, liveFromStart: !!liveFromStart, waitLive: !!waitLive, status: 'queued', stage: tr('У черзі'), pct: 0, createdAt: Date.now() };
  jobs.unshift(job); update(job, {});
  if (watch) startWatch(job);
  else enqueue('dl', job.id);
  return { ok: true, id: job.id };
});
// ---- плейлист: список відео, з якого користувач вибирає, що скачати
// list=RD… - «мікс» YouTube: нескінченний і щоразу інший, тож це не плейлист
const jobVid = (j) => (/(?:[?&]v=|youtu\.be\/|\/(?:live|shorts|embed)\/)([\w-]{11})/.exec(j.url || '') || [])[1] || null;
const playlistId = (u) => { const m = /[?&]list=([\w-]+)/.exec(String(u || '')); return m && !/^RD(?!CLAK)/.test(m[1]) ? m[1] : null; };
let plListing = null;   // yt-dlp, що зараз читає плейлист (вікно закрили - зупиняємо)
H('yt:playlist-cancel', () => { if (plListing) { plListing.killedByUser = true; killTree(plListing); plListing = null; } return { ok: true }; });
H('yt:playlist', async (url) => {
  const mus = ytmusic.parse(url), id = mus ? mus.list : playlistId(url);
  if (!id) return { ok: false, message: tr('У посиланні немає плейлиста.') };
  if (!tools.status(HOME).core) return { ok: false, message: tr('Інструменти ще завантажуються.') };
  const t = tp();
  // рядки збираємо самі: run() пам'ятає лише останні 4000, а плейлист буває на тисячі відео
  const rows = [];
  if (plListing) killTree(plListing);
  const r = run(t.ytdlp, yt.playlistArgs(t, settings, { proxy: await proxyFor(), profile: P.profile }, mus && !mus.vid ? mus.url : 'https://www.youtube.com/playlist?list=' + id),
    { cwd: HOME, onLine: (l) => { if (l.startsWith('CVPL\t')) rows.push(l); } });   // cwd - не папка відео: її може ще не бути
  plListing = r.child;
  const res = await r.done;
  if (plListing === r.child) plListing = null;
  if (r.child.killedByUser) return { ok: false, cancelled: true };
  let title = null, unavailable = 0, live = 0;
  const items = [], seen = new Set();
  for (const l of rows) {
    const [, vid, dur, ls, avail, ...rest] = l.split('\t');
    const pt = rest.length > 1 ? rest.pop() : null, vt = rest.join(' ');
    if (!/^[\w-]{11}$/.test(vid) || seen.has(vid)) continue;
    seen.add(vid);
    if (pt && pt !== 'NA') title = pt;
    // приватні й видалені відео в плейлисті лишаються «дірками» з такою назвою
    if (/^\[(Private|Deleted) video\]$/.test(vt) || ['private', 'needs_auth', 'premium_only', 'subscriber_only'].includes(avail)) { unavailable++; continue; }
    // прем'єра чи трансляція, що йде зараз: запис зайняв би чергу на години - беремо, коли буде готовий запис
    if (ls === 'is_upcoming' || ls === 'is_live') { live++; continue; }
    items.push({ vid, title: vt && vt !== 'NA' ? vt : vid, duration: Number(dur) || 0 });
  }
  log('playlist', id, 'code', res.code, 'items', items.length, 'unavailable', unavailable, 'upcoming', live, res.lines.filter((l) => !l.startsWith('CVPL')).slice(-2).join(' | '));
  if (!items.length) return { ok: false, message: res.code !== 0 ? yt.explain(res.lines, res.code) : tr('У плейлисті немає відео, які можна скачати.') };
  return { ok: true, id, title: title || id, items, unavailable, upcoming: live };
});
// кілька відео одразу (з плейлиста). Те, що вже є в списку (скачане чи в черзі), не дублюємо
H('job:add-many', ({ items, quality, autoClean, music } = {}) => {
  if (music) quality = 'audio';
  let skipped = 0;
  const list = Array.isArray(items) ? items.slice(0, 5000) : [];
  const fresh = [], seen = new Set();
  for (const it of list) {
    const vid = String(it && it.vid || '');
    if (!/^[\w-]{11}$/.test(vid) || seen.has(vid)) continue;
    seen.add(vid);
    if (jobs.some((j) => (j.vid === vid || jobVid(j) === vid) && !['error', 'stopped'].includes(j.status) && !j.watch)) { skipped++; continue; }
    const url = 'https://www.youtube.com/watch?v=' + vid;
    fresh.push({ id: newId(), kind: 'yt', url, vid, title: String(it.title || url).slice(0, 300), quality: quality || settings.quality, autoClean: !!autoClean, music: !!music,
      status: 'queued', stage: tr('У черзі'), pct: 0, createdAt: Date.now() });
  }
  // у списку перше відео плейлиста - вгорі, і качається воно теж першим
  for (const job of fresh.slice().reverse()) jobs.unshift(job);
  for (const job of fresh) { update(job, {}); enqueue('dl', job.id); }
  return { ok: true, added: fresh.length, skipped };
});
H('job:add-files', async (files, lang) => {
  if (!files || !files.length) {
    const r = await dialog.showOpenDialog(win, { title: tr('Виберіть відео'), properties: ['openFile', 'multiSelections'],
      filters: [{ name: tr('Відео й аудіо'), extensions: ['mkv', 'mp4', 'webm', 'mov', 'm4a', 'mp3', 'opus', 'wav', 'avi'] }] });
    if (r.canceled) return { ok: false };
    files = r.filePaths;
  }
  const ids = [];
  for (const f of files) {
    if (typeof f !== 'string' || / \[clean\]\.\w+$/.test(f) || !library.MEDIA.has(path.extname(f).toLowerCase())) continue;
    let isFile = false; try { isFile = fs.statSync(f).isFile(); } catch { }
    if (!isFile) continue;
    const known = jobs.find((x) => x.source && library.norm(x.source) === library.norm(f));
    if (known) {
      // уже очищене чи в роботі - мову не міняємо (її питають при «Очистити заново»)
      if (okLang(lang) && lang !== known.lang && !known.clean && !ACTIVE_ST.includes(known.status)) update(known, { lang });
      ids.push(known.id); continue;
    }
    const job = { id: newId(), kind: 'file', title: path.basename(f, path.extname(f)), source: f, inLib: inDir(f, settings.outDir), lang: okLang(lang) || undefined, status: 'downloaded', stage: '',
      pct: 0, createdAt: Date.now(), autoClean: false };
    jobs.unshift(job); update(job, {}); ids.push(job.id);
    clean.probe(tp(), f).then((i) => update(job, { duration: i.duration })).catch(() => {});
  }
  return { ok: true, ids };
});
// «Очистити»: lang - мова, яку вибрали в цей момент (закріплюється за відео)
H('job:clean', (id, lang) => {
  const job = jobs.find((j) => j.id === id);
  if (!job) return { ok: false };
  if (!settings.groqKey) return { ok: false, message: tr('Спершу додайте ключ розпізнавання мовлення в налаштуваннях.') };
  // поки питали мову, відео могло вже піти в роботу (автоочищення після скачування)
  if (running.has(id) || ['downloading', 'analyzing', 'rendering'].includes(job.status)) return { ok: false, message: tr('Зачекайте завершення поточної обробки.') };
  update(job, { status: 'waiting', stage: tr('Чекає на очищення'), error: null, ...(okLang(lang) ? { lang } : {}) });
  enqueue('clean', id);
  return { ok: true };
});
H('job:retry', (id) => {
  const job = jobs.find((j) => j.id === id);
  if (!job) return { ok: false };
  if (running.has(id)) return { ok: false, message: tr('Зачекайте завершення поточної обробки.') };
  if (job.watch) startWatch(job);
  else if (job.kind === 'yt' && !(job.source && fs.existsSync(job.source))) { update(job, { status: 'queued', stage: tr('У черзі'), error: null }); enqueue('dl', id); }
  else {
    if (!settings.groqKey) return { ok: false, message: tr('Спершу додайте ключ розпізнавання мовлення в налаштуваннях.') };
    update(job, { status: 'waiting', stage: tr('Чекає на очищення'), error: null }); enqueue('clean', id);
  }
  return { ok: true };
});
// зібрати очищений файл з уже знайдених слів
H('job:render', (id) => {
  const job = jobs.find((j) => j.id === id);
  if (!job) return { ok: false };
  if (running.has(id) || ACTIVE_ST.includes(job.status)) return { ok: false, message: tr('Зачекайте завершення поточної обробки.') };
  if (!job.source || !fs.existsSync(job.source)) return { ok: false, message: tr('Файл відео не знайдено.') };
  if (!fs.existsSync(path.join(workDir(job), 'hits.json'))) return { ok: false, message: tr('Спершу очистіть відео: знайдених слів ще немає.') };
  update(job, { status: 'waiting', stage: tr('Чекає на збирання файлу'), error: null });
  enqueue('clean', id, { renderOnly: true });
  return { ok: true };
});
H('job:stop', (id) => {
  const r = running.get(id);
  unqueue(id);
  const job = jobs.find((j) => j.id === id);
  if (r) { r.stopped = true; r.abort.abort(); for (const c of r.children) killTree(c); }
  else if (job && ['queued', 'waiting'].includes(job.status)) update(job, { status: job.source ? 'downloaded' : 'stopped', stage: tr('Скасовано') });
  return { ok: true };
});
H('job:remove', (id) => {
  if (running.has(id)) return { ok: false, message: tr('Спершу зупиніть завдання.') };
  unqueue(id); ytmCancel(id);
  jobs = jobs.filter((j) => j.id !== id); saveJobs();
  const rsOld = restreams.get(id); if (rsOld) { clearTimeout(rsOld.forget); restreams.delete(id); }
  fs.rm(path.join(P.work, id), { recursive: true, force: true }, () => {});
  send('removed', id);
  return { ok: true };
});
H('job:detail', async (id) => {
  const job = jobs.find((j) => j.id === id);
  if (!job) return { ok: false };
  // не чіпаємо файли завдання, яке зараз обробляється або стоїть у черзі
  if (!running.has(id) && !ACTIVE_ST.includes(job.status) && job.source && fs.existsSync(job.source)) await retime(job);
  let words = [];
  try { words = JSON.parse(fs.readFileSync(path.join(workDir(job), 'transcript.json'), 'utf8')).words; } catch { }
  return { ok: true, job: pub(job), hits: readHits(job), words, retimed: !!(job.needsRerender && job.clean && fs.existsSync(job.clean)) };
});
// ---------------- очищена пісня -> бібліотека YouTube Music (ytmusic.js), по одній
// вхід беремо той самий, що й для скачування: yt-dlp читає його з Firefox програми; тимчасовий файл одразу видаляємо
async function ytmCookies(r) {
  if (settings.account === 'cookies' && settings.cookiesFile) return ytmusic.cookies(fs.readFileSync(settings.cookiesFile, 'utf8'));
  if (settings.account !== 'firefox') throw new ytmusic.MusicError(tr('Щоб додавати пісні в YouTube Music, увійдіть в акаунт YouTube (кнопка вгорі).'), 'auth');
  // власна папка: завантаження й перевірка можуть брати вхід одночасно
  const d = path.join(P.ytmTmp, newId()), f = path.join(d, 'c.txt');
  fs.mkdirSync(d, { recursive: true });
  try {
    // адреса навмисно порожня: потрібен лише вхід, а не відео
    const p = run(tp().ytdlp, ['--ignore-config', '--color', 'never', '--cookies-from-browser', 'firefox:' + P.profile, '--cookies', f, '--simulate', '--retries', '0', '--socket-timeout', '3', '--proxy', '', '--', 'http://127.0.0.1:9/'], { cwd: HOME });
    const res = await ytmStep(r, p, 60e3);
    if (!fs.existsSync(f)) { log('ytm cookies', res.code, res.lines.slice(-3).join(' | ')); throw new ytmusic.MusicError(yt.explain(res.lines, res.code), 'auth'); }
    return ytmusic.cookies(fs.readFileSync(f, 'utf8'));
  } finally { wipe(d); try { fs.rmdirSync(P.ytmTmp); } catch { } }
}
// у тимчасовому файлі - вхід користувача: видаляємо наполегливо (антивірус може тримати файл), а залишки - при запуску
const wipe = (d) => { try { fs.rmSync(d, { recursive: true, force: true, maxRetries: 8, retryDelay: 60 }); } catch (e) { log('wipe', e.message); } };
async function ytmStep(r, p, ms) {   // кожен крок має межу часу: завислий не має тримати всю чергу
  r.children.add(p.child);
  const t = setTimeout(() => killTree(p.child), ms);
  try { return await p.done; } finally { clearTimeout(t); r.children.delete(p.child); if (r.stopped) throw new ytmusic.MusicError('stopped', 'stop'); }
}
const ytmSet = (job, patch) => { if (jobs.includes(job)) update(job, patch); };   // запис уже прибрали зі списку - не повертаємо його
function ytmCancel(id) { ytmPend.delete(id); for (const r of [running.get('ytm:' + id), running.get('ytmc:' + id)]) if (r) { r.stopped = true; r.abort.abort(); for (const c of r.children) killTree(c); } }
let ytmQ = Promise.resolve();
const ytmBusy = new Set();
function ytmAdd(job, tags) {
  if (ytmBusy.has(job.id)) return;
  ytmBusy.add(job.id); ytmPend.delete(job.id);
  if (tags) job.ytmTags = tags;
  update(job, { ytm: { state: 'queued' } });
  ytmQ = ytmQ.then(() => ytmSend(job)).catch((e) => log('ytm crash', e.stack || e)).finally(() => ytmBusy.delete(job.id));
}
// окремі cookies, лише в памʼяті; після роботи прибираємо
// name: кожен, хто працює одночасно, має свою сесію - прибирання однієї не чіпає іншої
async function ytmSession(name, r, fn) {
  const ses = session.fromPartition(name);
  try {
    const list = await ytmCookies(r); ytmusic.authHeader(list);   // немає входу - кажемо одразу
    const test = process.env.CV_YTM_UP, px = String(settings.proxy || '').trim();
    await ses.setProxy(px === 'none' ? { mode: 'direct' } : px ? { proxyRules: px } : { mode: 'system' });
    for (const c of list) await ses.cookies.set(test ? { url: test, name: c.name.replace(/^__Secure-/, ''), value: c.value } : { url: 'https://www.youtube.com/', domain: c.domain, path: c.path, secure: c.secure, name: c.name, value: c.value, sameSite: c.secure ? 'no_restriction' : 'unspecified' }).catch(() => {});
    ses.setUserAgent(ses.getUserAgent().replace(/\s(Electron|clean-?video)\/\S+/gi, ''));
    // Origin додаємо тут: переданий у fetch, він змусив би Chromium спершу питати дозволу окремим запитом
    ses.webRequest.onBeforeSendHeaders((d, cb) => cb({ requestHeaders: { ...d.requestHeaders, Origin: ytmusic.ORIGIN } }));
    return await fn({ auth: () => ytmusic.authHeader(list), signal: r.abort.signal, fetch: (u, i) => ses.fetch(u, { ...i, credentials: 'include' }) });
  } finally { await ses.clearStorageData().catch(() => {}); }
}
const ytmAccount = (o) => ytmusic.account(o).catch((e) => { log('ytm account', e.message); return null; });
const ytmWho = (a) => (a ? [a.name, a.handle].filter(Boolean).join(' ') : '');
// Сервер прийняв файл; тепер чекаємо, поки пісня справді зʼявиться в бібліотеці. Один сторож на всі пісні, завантажень не затримує.
const YTM_TICK = process.env.CV_YTM_UP ? 200 : 5e3, YTM_LIMIT = process.env.CV_YTM_UP ? 1500 : 150e3;
const ytmPend = new Map();   // id -> { job, until, polled }
let ytmWatching = false;
const ytmToast = (t, pl) => toast(pl ? tr('«{t}» у YouTube Music, у плейлисті Clean Video', { t }) : tr('«{t}» у YouTube Music: Бібліотека → Пісні → Завантаження', { t }), 'ok');
async function ytmDone(job, seen, o, vid) {
  ytmPend.delete(job.id);
  log('ytm', job.id, 'seen in library:', seen);
  if (!jobs.includes(job) || !job.ytm || job.ytm.state !== 'checking') return;
  ytmSet(job, { ytm: { ...job.ytm, state: 'done', seen } });
  const t = job.ytm.title;
  if (seen) ytmToast(t, vid && await ytmPlaylist(o, job, vid));
  else toast(tr('YouTube Music прийняв «{t}», але в бібліотеці її ще не видно.', { t }), 'bad');
}
// пісню - у плейлист «Clean Video»; у кожного акаунта свій. По одній: інакше дві пісні створили б два плейлисти
let ytmPlQ = Promise.resolve();
function ytmPlaylist(o, job, videoId) {
  const p = ytmPlQ.then(async () => {
    if (!jobs.includes(job) || !job.ytm || job.ytm.pl) return !!(job.ytm && job.ytm.pl);
    const y = job.ytm, who = y.who || '', all = settings.ytmPlaylists || {};
    try {
      const id = await ytmusic.toPlaylist(o, videoId, all[who]);
      if (id !== all[who]) { settings.ytmPlaylists = { ...all, [who]: id }; saveSettings(); }
      if (job.ytm === y) ytmSet(job, { ytm: { ...y, vid: videoId, pl: id, gone: false } });
      log('ytm', job.id, 'in playlist');
      return true;
    } catch (e) { log('ytm playlist', job.id, e.message); return false; }
  });
  ytmPlQ = p.catch(() => {});
  return p;
}
async function ytmWatch() {
  if (ytmWatching) return;
  ytmWatching = true;
  const r = track('ytm-watch');
  try {
    await ytmSession('ytm-watch', r, async (o) => {
      while (ytmPend.size) {
        await new Promise((ok) => setTimeout(ok, [...ytmPend.values()].some((x) => x.until - Date.now() > YTM_LIMIT * 0.8) ? YTM_TICK : YTM_TICK * 3));
        const asked = [...ytmPend.values()]; let l = null;
        try { l = await ytmusic.uploads(o); } catch (e) { log('ytm list', e.message); }
        for (const x of asked) {
          if (ytmPend.get(x.job.id) !== x) continue;   // прибрали або завантажують знову
          if (l) {
            x.polled = true;
            // не знаємо, що було до завантаження, - однакова назва нічого не доводить
            const vid = ytmusic.findSong(l.rows, x.job.ytm.title, x.job.ytm.old);
            if (vid) { await ytmDone(x.job, x.job.ytm.old ? true : null, o, vid); continue; }
          }
          if (Date.now() > x.until) ytmDone(x.job, x.polled ? false : null);
        }
      }
    });
  } catch (e) { log('ytm watch', e.message); for (const x of [...ytmPend.values()]) ytmDone(x.job, null); }
  finally { untrack('ytm-watch', r); ytmWatching = false; if (ytmPend.size) ytmWatch(); }
}
async function ytmSend(job) {
  if (!jobs.includes(job)) return;
  const dir = path.join(workDir(job), 'ytm'), r = track('ytm:' + job.id);
  try {
    // поки чекали в черзі, пісню могли змінити: стару версію не шлемо
    if (ACTIVE_ST.includes(job.status) || isStale(job)) throw new ytmusic.MusicError(tr('Спершу створіть очищений файл.'), 'file');
    if (!job.clean || !fs.existsSync(job.clean)) throw new ytmusic.MusicError(tr('Файл не знайдено: {f}', { f: job.clean || '—' }), 'file');
    const rev = job.cleanRev || 0;
    ytmSet(job, { ytm: { state: 'uploading' } });
    const t = job.ytmTags || ytmDefaults(job), name = ytmFile(t);
    fs.mkdirSync(dir, { recursive: true });
    await ytmSession('ytm-upload', r, async (o) => {
      let cover = null;
      try {
        if (/^https:/.test(job.thumb || '')) { const x = await fetcher(job.thumb, { signal: AbortSignal.timeout(20e3) }); if (x.ok) { cover = path.join(dir, 'cover'); fs.writeFileSync(cover, Buffer.from(await x.arrayBuffer())); } }
        else if (/^file:/.test(job.thumb || '')) cover = require('url').fileURLToPath(job.thumb);
      } catch (e) { cover = null; log('ytm cover', e.message); }
      const file = await ytmusic.prepare({ ffmpeg: tp().ffmpeg, step: (p) => ytmStep(r, p, 5 * 60e3) }, job.clean, path.join(dir, 'song.m4a'), t, cover);
      const who = ytmWho(await ytmAccount(o));
      let old = null; try { old = ytmusic.sameTitle((await ytmusic.uploads(o)).rows, t.title); } catch (e) { log('ytm list', e.message); }
      if (r.stopped) throw new ytmusic.MusicError('stopped', 'stop');
      let dup = false;
      try { await ytmusic.upload({ ...o, auth: o.auth() }, file, name); } catch (e) { if (e.kind !== 'dup') throw e; dup = true; }
      const base = { at: Date.now(), rev, who, title: t.title, old };
      log('ytm', job.id, dup ? 'duplicate' : 'accepted', name, 'account:', who ? 'known' : 'unknown', 'same title before:', old ? old.length : 'unknown');
      // такий самий файл там уже є - це сказав сам YouTube Music
      if (dup) { ytmSet(job, { ytm: { state: 'done', ...base, old: [], dup, seen: true } });
        let vid = null; try { const x = ytmusic.sameTitle((await ytmusic.uploads(o)).rows, t.title); if (x.length === 1) vid = x[0]; } catch (e) { log('ytm list', e.message); }
        ytmToast(t.title, vid && await ytmPlaylist(o, job, vid)); return;
      }
      ytmSet(job, { ytm: { state: 'checking', ...base } });
      if (jobs.includes(job)) { ytmPend.set(job.id, { job, until: Date.now() + YTM_LIMIT, polled: false }); ytmWatch(); }
    });
  } catch (e) {
    if (r.stopped) return ytmSet(job, { ytm: { state: 'cut' } });
    log('ytm', job.id, 'error', e.stack || e);
    ytmSet(job, { ytm: { state: 'error', error: String(e.message || e) } });
    toast(tr('Не додано в YouTube Music: {e}', { e: String(e.message || e) }), 'bad');
  } finally {
    untrack('ytm:' + job.id, r);
    wipe(dir);
  }
}
// чи пісня справді в бібліотеці -> { ok, who, seen: true | false | null (не знаємо) }
const ytmChecks = new Map(); let ytmCheckQ = Promise.resolve();
// пісні, завантажені до появи плейлиста, складаємо туди самі: один вхід і один список на всі. Лише того акаунта, в який увійшли
async function ytmSweep() {
  const todo = () => jobs.filter((j) => j.ytm && j.ytm.state === 'done' && !j.ytm.pl && !j.ytm.gone && (j.ytm.tries || 0) < 5);
  if (!todo().length || settings.account === 'none' || !tools.status(HOME).core) return;
  const r = track('ytm-sweep');
  try {
    await ytmSession('ytm-check', r, async (o) => {
      const who = ytmWho(await ytmAccount(o)); if (!who) return;
      const l = await ytmusic.uploads(o);
      for (const job of todo()) {
        const y = job.ytm; if (y.who && y.who !== who) continue;
        const ids = ytmusic.sameTitle(l.rows, y.title || (job.ytmTags || ytmDefaults(job)).title).filter((id) => !(y.old || []).includes(id));
        // пісні давно немає - видалили; однакових кілька - не вгадуємо
        if (ids.length !== 1) { ytmSet(job, { ytm: { ...y, tries: (y.tries || 0) + 1, ...(!ids.length && !l.more && Date.now() - (y.at || 0) > 864e5 ? { gone: true } : {}) } }); continue; }
        ytmSet(job, { ytm: { ...y, who, seen: true, tries: (y.tries || 0) + 1 } });
        await ytmPlaylist(o, job, ids[0]);
      }
    });
  } catch (e) { log('ytm sweep', e.message); } finally { untrack('ytm-sweep', r); }
}
setTimeout(() => { ytmCheckQ = ytmCheckQ.then(ytmSweep).catch(() => {}); }, process.env.CV_YTM_UP ? 1500 : 20e3);
H('ytm:check', (id) => ytmCheck(id));
function ytmCheck(id) {
  const job = jobs.find((j) => j.id === id), y = job && job.ytm;
  if (!y || y.state !== 'done') return { ok: false };
  if (ytmChecks.has(id)) return ytmChecks.get(id);
  const go = async () => {
    const r = track('ytmc:' + id);
    try {
      return await ytmSession('ytm-check', r, async (o) => {
        const who = ytmWho(await ytmAccount(o));
        // у програмі вже інший акаунт: про пісню з попереднього нічого не стверджуємо
        if (y.who && who && who !== y.who) return { ok: true, who: y.who, other: who, seen: y.seen, pl: y.pl };
        const l = await ytmusic.uploads(o), hit = ytmusic.findSong(l.rows, y.title || (job.ytmTags || ytmDefaults(job)).title, y.old);
        // не знайшли на першій сторінці, а є ще - нічого не стверджуємо; відоме «невідомим» не замінюємо
        let seen = hit ? (y.old === null ? null : true) : l.more || y.dup ? null : false;
        if (seen === null && y.seen != null) seen = y.seen;
        log('ytm check', id, 'rows', l.rows.length, 'more', l.more, 'seen', seen);
        if (jobs.includes(job) && job.ytm === y) {   // за цей час могли почати нове завантаження
          ytmSet(job, { ytm: { ...y, who, seen } });
          if (seen && hit) await ytmPlaylist(o, job, hit);
        }
        return { ok: true, who, seen, pl: job.ytm && job.ytm.pl };
      });
    } catch (e) { if (!r.stopped) log('ytm check', id, e.message); return { ok: false, message: r.stopped ? '' : String(e.message || e) }; } finally { untrack('ytmc:' + id, r); ytmChecks.delete(id); }
  };
  const p = ytmCheckQ.then(go); ytmCheckQ = p.catch(() => {}); ytmChecks.set(id, p);
  return p;
}
// бібліотека - у Firefox програми: там той самий акаунт, у який пішла пісня
H('ytm:open', () => {
  const url = ytmusic.ORIGIN + '/library', t = tp();
  if (settings.account !== 'firefox') { shell.openExternal(url); return { ok: true }; }
  if (!tools.status(HOME).firefox) return { ok: false, message: tr('Вбудований Firefox ще не завантажено.') };
  if (ffChild && ffChild.exitCode === null) return { ok: false, message: tr('Вікно Firefox уже відкрите.') };
  ensureProfile();
  const c = ffChild = require('child_process').spawn(t.firefox, ['-no-remote', '-wait-for-browser', '-profile', P.profile, url], { windowsHide: false });
  c.library = true;
  // у цьому вікні могли й увійти або вийти
  c.on('exit', () => { if (ffChild === c) ffChild = null; setTimeout(checkLogin, 1500); });
  c.on('error', (e) => { if (ffChild === c) ffChild = null; toast(tr('Не вдалося відкрити Firefox: {e}', { e: e.message }), 'bad'); });
  return { ok: true };
});
const ytmFile = (t) => ([t.artist, t.title].filter(Boolean).join(' - ').replace(/[\\/:*?"<>|\x00-\x1f&=]/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 150) || 'song') + '.m4a';
const ytmDefaults = (job) => { const t = ytmusic.guessTags({ title: job.title, tags: job.tags, channel: job.tags && job.tags.channel }); return { ...t, title: t.title + (job.mutedWords ? ' (Clean)' : '') }; };
H('ytm:info', (id) => { const job = jobs.find((j) => j.id === id); return job ? { ok: true, tags: job.ytmTags || ytmDefaults(job), ytm: job.ytm || null, auto: !!settings.ytmAuto, signed: settings.account === 'firefox' || !!(settings.account === 'cookies' && settings.cookiesFile) } : { ok: false }; });
H('ytm:auto', (on) => { settings.ytmAuto = !!on; saveSettings(); return { ok: true }; });
H('ytm:add', (id, tags) => {
  const job = jobs.find((j) => j.id === id);
  if (!job) return { ok: false };
  if (running.has(id) || ACTIVE_ST.includes(job.status)) return { ok: false, message: tr('Зачекайте завершення поточної обробки.') };
  if (!job.clean || !fs.existsSync(job.clean) || isStale(job)) return { ok: false, message: tr('Спершу створіть очищений файл.') };
  if (ytmBusy.has(id)) return { ok: false, message: tr('Ця пісня вже завантажується.') };
  const s = (x) => String(x || '').replace(/\s+/g, ' ').trim().slice(0, 200);
  if (!s(tags && tags.title)) return { ok: false, message: tr('Вкажіть назву пісні.') };
  ytmAdd(job, { artist: s(tags.artist), title: s(tags.title), album: s(tags.album) });
  return { ok: true };
});
H('job:save-hits', (id, hits) => {
  const job = jobs.find((j) => j.id === id);
  if (!job) return { ok: false };
  if (running.has(id)) return { ok: false, message: tr('Зачекайте завершення поточної обробки.') };
  fs.mkdirSync(workDir(job), { recursive: true });
  fs.writeFileSync(path.join(workDir(job), 'hits.json'), JSON.stringify(hits));
  update(job, { hitsRev: (job.hitsRev || 0) + 1 });   // очищений файл з попередньої версії списку - застарілий
  // перезбираємо очищений файл, щоб він не розходився зі списком
  update(job, { hitCount: hits.length, status: 'waiting', stage: tr('Чекає на збирання файлу') });
  enqueue('clean', id, { renderOnly: true });
  return { ok: true };
});
// моменти для шортсів: читаємо й зберігаємо рішення (беру / ні, змінені межі)
// пошук моментів: Gemini читає текст, потім дивиться й слухає кожного кандидата
const shortsRuns = new Map();   // id завдання -> AbortController
// смак людини: що вона брала й пропускала в попередніх списках (найсвіжіші файли першими)
function shortsTaste() {
  const files = jobs.map((j) => path.join(workDir(j), moments.FILE)).filter((f) => fs.existsSync(f))
    .map((f) => ({ f, t: fs.statSync(f).mtimeMs })).sort((a, b) => b.t - a.t);
  const liked = [], skipped = [];
  for (const { f } of files) {
    let raw; try { raw = JSON.parse(fs.readFileSync(f, 'utf8').replace(/^\uFEFF/, '')); } catch { continue; }
    for (const m of Array.isArray(raw) ? raw : raw.moments || []) {
      if (!m || !m.title) continue;
      const it = { cat: String(m.cat || ''), title: String(m.title).slice(0, 120), why: String(m.why || '').slice(0, 200) };
      if (m.verdict === 'ok' && liked.length < 15) liked.push(it);
      if (m.verdict === 'no' && skipped.length < 15) skipped.push(it);
    }
    if (liked.length >= 15 && skipped.length >= 15) break;
  }
  return { liked, skipped };
}
H('gemini:verify', (key, tier) => shorts.verifyKey(fetcher, key || settings.geminiKey, tier || settings.geminiTier));
H('moments:find', (id, extra) => {
  const job = jobs.find((j) => j.id === id);
  if (!job) return { ok: false };
  if (!settings.geminiKey) return { ok: false, message: tr('Спершу додайте ключ Gemini у налаштуваннях.') };
  if (!job.source || !fs.existsSync(job.source)) return { ok: false, message: tr('Файл відео не знайдено.') };
  if (shortsRuns.has(id)) return { ok: true, running: true };
  const ac = new AbortController();
  shortsRuns.set(id, ac);
  const t = tp();
  const cutClip = async (from, dur, out) => {
    const p = run(t.ffmpeg, ['-hide_banner', '-v', 'error', '-y', '-ss', from.toFixed(2), '-t', dur.toFixed(2), '-i', job.source,
      '-map', '0:v:0?', '-map', '0:a:0?', '-vf', 'scale=-2:360,fps=5', '-c:v', 'libx264', '-preset', 'veryfast', '-crf', '32', '-pix_fmt', 'yuv420p',
      '-c:a', 'aac', '-b:a', '64k', '-ac', '1', '-movflags', '+faststart', out]);
    const onAbort = () => killTree(p.child);
    ac.signal.addEventListener('abort', onAbort, { once: true });
    const r = await p.done;
    ac.signal.removeEventListener('abort', onAbort);
    if (r.code !== 0 || !fs.existsSync(out)) throw new Error('ffmpeg: ' + r.lines.slice(-2).join(' '));
  };
  shorts.findMoments({ fetcher: jobFetcher(job), key: settings.geminiKey, tier: settings.geminiTier, checks: settings.geminiChecks, taste: shortsTaste(), extra, lang: I18N.lang(), job, workDir: workDir(job), cutClip,
    signal: ac.signal, log, onProgress: (p) => send('moments:progress', { id, ...p }) })
    .then((r) => send('moments:done', { id, ok: true, ...r }))
    .catch((e) => { log('shorts', id, 'error', e.stack || e); send('moments:done', { id, ok: false, stopped: e.kind === 'abort', message: e.message }); })
    .finally(() => { shortsRuns.delete(id); send('job', pub(job)); });   // у списку й у вікні відео - нова сума за Gemini
  return { ok: true };
});
H('moments:stop', (id) => { const ac = shortsRuns.get(id); if (ac) ac.abort(); return { ok: true }; });
H('moments:running', (id) => ({ ok: true, running: shortsRuns.has(id) }));
H('moments:get', (id) => {
  const job = jobs.find((j) => j.id === id);
  if (!job) return { ok: false };
  const r = moments.load(workDir(job), job.duration);
  return { ok: true, found: r.found, moments: r.moments };
});
H('moments:save', (id, list) => {
  const job = jobs.find((j) => j.id === id);
  if (!job) return { ok: false };
  return { ok: true, moments: moments.save(workDir(job), list, job.duration) };
});
// рендерер передає лише id завдання; шляхи беремо зі свого списку
H('reveal', (id) => {
  const j = jobs.find((x) => x.id === id);
  const f = j && [j.clean, j.source].find((x) => x && fs.existsSync(x));
  if (f) shell.showItemInFolder(f);
  return { ok: !!f };
});
H('open-external', (u) => { if (/^https:\/\//.test(u)) shell.openExternal(u); return { ok: true }; });
H('yt:login', () => openLogin());
H('yt:check-login', () => checkLogin());
H('yt:check-url', async (url, quality) => {
  const t = tp();
  if (!/^https?:\/\//i.test(String(url || ''))) return { ok: false, message: tr('Вставте посилання.') };
  const mus = ytmusic.parse(url);
  if (mus && !mus.vid) return { ok: false, message: mus.list ? tr('Це альбом чи плейлист. Натисніть «Скачати» і виберіть пісні.') : tr('Відкрийте в YouTube Music пісню, альбом чи плейлист і скопіюйте посилання на них.') };
  const args = yt.checkArgs(t, settings, { proxy: await proxyFor(), profile: P.profile }, mus ? mus.url : url.trim(), mus ? 'audio' : quality);
  const res = await run(t.ytdlp, args, { cwd: HOME }).done;
  log('check', url, 'code', res.code);
  for (const l of res.lines) if (!/^\[debug\]/.test(l) || /PO Token|bgutil/.test(l)) log('  ', l);
  const c = res.lines.find((l) => l.startsWith('CVCHECK\t'));
  if (res.code === 0 && c) {
    const [, title, avail, resl, fps, vcodec, thumb, dur] = c.split('\t');
    const potLine = res.lines.find((l) => /PO Token Providers/.test(l)) || '';
    return { ok: true, title, availability: avail, resolution: resl, fps, vcodec, thumb, duration: Number(dur) || 0, pot: /bgutil/.test(potLine) };
  }
  return { ok: false, message: yt.explain(res.lines, res.code) };
});
H('yt:update', async () => {
  const t = tp();
  const res = await run(t.ytdlp, ['-U'], { cwd: HOME }).done;
  log('update', res.lines.join(' | '));
  return { ok: res.code === 0, message: res.code === 0 ? (res.lines.find((l) => /up to date|Updated/i.test(l)) || tr('yt-dlp оновлено.')) : yt.explain(res.lines, res.code) };
});
// «Перевірити»: ключ + чи повертає сервіс час кожного слова (на короткій фразі англійською, ~3 с)
H('groq:verify', (key) => groq.verifyKey(fetcher, key || settings.groqKey, { model: settings.model, sample: path.join(__dirname, 'assets', 'asr-check.flac') }));
H('asr:presets', () => ({ presets: groq.PRESETS, current: Object.keys(groq.PRESETS).find((k) => groq.PRESETS[k] === groq.preset(settings.asrUrl)) || 'custom' }));
H('pick-folder', async () => {
  const r = await dialog.showOpenDialog(win, { properties: ['openDirectory', 'createDirectory'], defaultPath: settings.outDir });
  return r.canceled ? null : r.filePaths[0];
});
H('pick-cookies', async () => {
  const r = await dialog.showOpenDialog(win, { properties: ['openFile'], filters: [{ name: 'cookies.txt', extensions: ['txt'] }] });
  return r.canceled ? null : r.filePaths[0];
});
H('ui:lag', (ms, what) => { log('lag ui', ms, 'ms; before:', String(what || '').slice(0, 600)); });
H('open-log', () => { if (!fs.existsSync(P.log)) fs.writeFileSync(P.log, ''); return shell.openPath(P.log); });
H('update:state', () => upd.get());
H('update:check', () => { upd.check(); return upd.get(); });
H('update:install', (force) => {
  if (force) { queues.dl = []; queues.clean = []; stopAll(); saveJobs(); }
  const r = upd.install(!!force);
  return { ok: r === true, busy: r === 'busy' };
});
// змінити затримку трансляції просто під час перегляду; запам'ятовуємо і для наступних
H('live:delay', (id, d) => {
  const rs = restreams.get(id), job = jobs.find((x) => x.id === id);
  if (!rs || !job || !job.live || job.vod) return { ok: false };
  const p = rs.setDelay(d);
  settings.restreamDelay = p.delay; saveSettings();
  update(job, { rsDelay: p.delay });
  return { ok: true, delay: p.delay };
});
// «Мат проскочив»: архів із усім, що треба, щоб розібратися з цим місцем трансляції.
// Архівом можуть поділитися, тож нічого особистого: без ключа, проксі, cookies, імені користувача в шляхах
function redact(text, dirs = []) {
  let s = String(text);
  for (const d of [...dirs].sort((a, b) => b.length - a.length)) {
    for (const v of new Set([d, d.replace(/\\/g, '/'), d.replace(/\\/g, '\\\\')])) s = s.split(v).join('<папка з відео>');
  }
  const cut = (v) => { if (v && String(v).length > 3) s = s.split(String(v)).join('***'); };
  cut(settings.groqKey); cut(settings.geminiKey); cut(settings.proxy); cut(settings.cookiesFile);
  for (const d of [HOME, os.homedir()].filter(Boolean).sort((a, b) => b.length - a.length)) {
    s = s.split(d).join('~');
    if (isWin) s = s.split(d.replace(/\\/g, '/')).join('~').split(d.replace(/\\/g, '\\\\')).join('~');
  }
  return s
    .replace(/\bhf_[A-Za-z0-9]{20,}/g, 'hf_***')
    .replace(/\b([a-z][a-z0-9+.-]*:\/\/)[^\s/@:]+(?::[^\s/@]*)?@/gi, '$1***@')   // логін і пароль в адресах
    .replace(/\borg_[A-Za-z0-9]+/g, 'org_***')
    .replace(/\bgsk_[A-Za-z0-9]+/g, 'gsk_***')
    .replace(/\bAIza[0-9A-Za-z_-]{20,}/g, 'AIza***');   // ключ Gemini
}
const ytId = (u) => { const m = /(?:v=|youtu\.be\/|\/live\/|\/shorts\/)([\w-]{11})/.exec(String(u || '')); return m ? m[1] : null; };
function readTail(file, bytes) {
  let fd;
  try {
    fd = fs.openSync(file, 'r');
    const size = fs.fstatSync(fd).size, n = Math.min(size, bytes), b = Buffer.alloc(n);
    fs.readSync(fd, b, 0, n, size - n);
    return b.toString('utf8');
  } catch { return ''; } finally { if (fd != null) try { fs.closeSync(fd); } catch { } }
}
let diagSeq = 0;
const mtimeIso = (f) => { try { return f ? fs.statSync(f).mtime.toISOString() : null; } catch { return null; } };
// спільне для трансляцій і відео: дописати app.json, журнал і README, прибрати особисте, стиснути й зберегти
async function saveDiag(job, files, logRe, readme) {
  // папки з відео можуть бути поза профілем (D:\Ivan\..., \\PC-NAME\...) - їх назви теж не потрібні
  const dirs = [settings.outDir, job.source && path.dirname(job.source), job.clean && path.dirname(job.clean)].filter((d) => d && d.length > 3);
  const keys = ['model', 'language', 'prompt', 'mild', 'customWords', 'padBefore', 'padAfter', 'replaceWith', 'restreamDelay', 'uncheckedAudio'];
  const js = jobSettings(job), safe = {}; for (const k of keys) safe[k] = js[k];
  // з журналу - лише відомі рядки про це відео (без команд із аргументами)
  const logLines = readTail(P.log, 2e6).split('\n').filter((l) => logRe.test(l)).slice(-300);
  const vid = ytId(job.url);
  files.push({ name: 'app.json', data: JSON.stringify({ version: app.getVersion(), platform: process.platform, title: job.title, url: vid ? `https://www.youtube.com/watch?v=${vid}` : null, settings: safe }, null, 1) });
  files.push({ name: 'log.txt', data: logLines.join('\n') });
  files.push({ name: 'README.txt', data: readme.join('\r\n') });
  for (const f of files) if (!Buffer.isBuffer(f.data)) f.data = redact(f.data, dirs);
  const d = new Date(), p2 = (n) => String(n).padStart(2, '0');
  const stamp = `${d.getFullYear()}-${p2(d.getMonth() + 1)}-${p2(d.getDate())} ${p2(d.getHours())}-${p2(d.getMinutes())}-${p2(d.getSeconds())}`;
  const clean1 = String(job.title || '').replace(/[\\/:*?"<>|\u0000-\u001f‪-‮⁦-⁩]/g, '_').replace(/\s+/g, ' ').trim();
  const title = Array.from(clean1).slice(0, 60).join('').trim() || 'video';
  const name = `${title} ${stamp}${++diagSeq > 1 ? ' ' + diagSeq : ''}.zip`;
  const data = await zipAsync(files, d);
  // папка з відео недоступна (диск відключено, немає прав) - кладемо в папку програми
  let file = null;
  for (const dirOut of [path.join(settings.outDir || '', 'Діагностика'), path.join(HOME, 'diagnostics')]) {
    try { fs.mkdirSync(dirOut, { recursive: true }); await fs.promises.writeFile(path.join(dirOut, name), data); file = path.join(dirOut, name); break; } catch (e) { log('job', job.id, 'diagnostics: cannot write here:', e.code || e.message); }
  }
  if (!file) return { ok: false, error: tr('Не вдалося зберегти діагностику') };
  log('job', job.id, 'diagnostics saved', name);
  shell.showItemInFolder(file);
  return { ok: true, name, file };
}
H('live:diag', async (id, gen, from, to) => {
  const rs = restreams.get(id), job = jobs.find((x) => x.id === id);
  if (!rs || !job) return { ok: false, error: tr('Трансляція вже закінчилась - діагностику записати не вийде.') };
  if (gen != null && String(job.rsGen || 0) !== String(gen)) return { ok: false, error: tr('Трансляція перезапустилась - те місце вже не збереглося.') };
  return saveDiag(job, rs.diag(from, to), new RegExp(`job ${escapeRe(id)} (restream (analysis|delay|encoder died|end)|diagnostics)`), [
    'Діагностика Clean Video: місце трансляції, де проскочив мат.',
    'info.json - що розпізнав Groq (words), що програма вирішила глушити (hits, mutedIntervals) і як ішла перевірка (timeline). Час - секунди від початку запису трансляції.',
    'original_16k.wav - звук, який слухав Groq (секунда 0 = range.from).',
    'heard_clean_audio.ts - звук, який ви почули (можна відкрити у VLC).',
    'groq/ - відповіді Groq для шматків цього місця.',
  ]);
});
// те саме для звичайного відео: from..to - секунди у плеєрі; view - що грало (оригінал, перегляд зі змінами, готовий файл);
// uiHits - позначки, як вони зараз у вікні (могли змінити й ще не зберегти)
H('job:diag', async (id, from, to, view, uiHits, extra) => {
  const job = jobs.find((x) => x.id === id);
  if (!job) return { ok: false, error: tr('Не вдалося зберегти діагностику') };
  // тривалість з YouTube буває неточна - не обрізаємо по ній (ffmpeg сам зупиниться в кінці файлу)
  from = Math.max(0, Number(from) || 0);
  to = Number(to); if (!isFinite(to) || to <= from) to = from + 15;
  to = Math.min(to, from + 200);
  const files = [], wd = workDir(job), t = tp();
  // звук місця: оригінал (так його слухав Groq - 16 кГц моно) і готовий файл, якщо він є
  // та сама доріжка й той самий відлік часу, що й під час розбору (ALIGN заповнює пропуски у звуці тишею)
  const cut = async (src, name, missing) => {
    if (!src || !fs.existsSync(src)) return missing;
    if (!t.ffmpeg) return 'немає ffmpeg';
    const out = path.join(os.tmpdir(), `cv-diag-${process.pid}-${++diagSeq}.wav`);
    try {
      const p = run(t.ffmpeg, ['-hide_banner', '-v', 'error', '-y', '-ss', from.toFixed(2), '-t', (to - from).toFixed(2), '-i', src,
        '-map', '0:a:0', '-vn', '-af', clean.ALIGN, '-ac', '1', '-ar', '16000', '-c:a', 'pcm_s16le', out]);
      const kill = setTimeout(() => killTree(p.child), 120000);   // повільний мережевий диск - не чекаємо вічно
      const r = await p.done; clearTimeout(kill);
      if (r.code !== 0 || !fs.existsSync(out)) { log('job', id, 'diagnostics: ffmpeg failed for', name); return 'ffmpeg не зміг вирізати звук'; }
      files.push({ name, data: await fs.promises.readFile(out) });
      return null;
    } finally { fs.rmSync(out, { force: true }); }
  };
  const origErr = await cut(job.source, 'original_16k.wav', 'файл відео не знайдено');
  const cleanErr = await cut(job.clean, 'clean_file_16k.wav', 'очищений файл ще не створено');
  // відповіді Groq для шматків, що зачіпають це місце
  let names = [];
  // asr_* - звичайний розбір (шматки по 27 с, до 0.7.19 - по 10 хв), live*_* - розбір ще під час завантаження
  try { names = fs.readdirSync(wd).filter((n) => /^(asr|live\d*)_\d+(_\d+)?(\.[\w-]+)?\.json$/.test(n)).sort(); } catch { }
  for (const n of names) {
    try {
      const c = JSON.parse(await fs.promises.readFile(path.join(wd, n), 'utf8'));
      const a = Number(c.from) || 0, b = c.to != null ? Number(c.to) : a + (Number(c.chunk) || 600);
      if (b >= from - 5 && a <= to + 5) files.push({ name: 'groq/' + n, data: JSON.stringify(c, null, 1) });
    } catch { }
  }
  const near = (s, e) => e >= from - 5 && s <= to + 5;
  let words = [], hits = [];
  let tmeta = {};
  try { const tj = JSON.parse(fs.readFileSync(path.join(wd, 'transcript.json'), 'utf8')); words = tj.words || []; tmeta = { model: tj.model, lang: tj.lang, detected: tj.detected, audioStart: tj.audioStart, gaps: tj.gaps, gapTotal: tj.gapTotal, timeBase: tj.tl, partial: tj.partial }; } catch { }
  try { hits = JSON.parse(fs.readFileSync(path.join(wd, 'hits.json'), 'utf8')); } catch { }
  const info = {
    range: { from: +from.toFixed(2), to: +to.toFixed(2) },
    view: view || null, viewAtStart: (extra && extra.viewAtStart) || null,
    viewMeaning: { preview: 'грав оригінал, програма глушила на льоту', clean: 'грав готовий очищений файл', orig: 'грав оригінал без змін' }[view] || null,
    originalAudio: origErr ? `немає (${origErr})` : 'original_16k.wav (секунда 0 = range.from)',
    cleanFileAudio: cleanErr ? `немає (${cleanErr})` : 'clean_file_16k.wav',
    // чи готовий файл зібрано з тих самих позначок, що в hits.json (інакше він глушить по-старому)
    job: { status: job.status, hitsRev: job.hitsRev || 0, cleanRev: job.cleanRev == null ? null : job.cleanRev, needsRerender: !!job.needsRerender, unsavedEditsInWindow: !!(extra && extra.dirty),
      hitsSaved: mtimeIso(path.join(wd, 'hits.json')), cleanFileMade: mtimeIso(job.clean) },
    duration: job.duration, transcript: tmeta,
    words: words.filter((w) => near(w.s, w.e)),
    hits: hits.filter((h) => near(h.s, h.e)),
    hitsInWindow: Array.isArray(uiHits) ? uiHits.filter((h) => h && near(h.s, h.e)) : null,
    mutedIntervals: clean.intervals(hits, settings).filter(([a, b]) => near(a, b)).map(([a, b]) => [+a.toFixed(2), +b.toFixed(2)]),
  };
  files.unshift({ name: 'info.json', data: JSON.stringify(info, null, 1) });
  return saveDiag(job, files, new RegExp(`job ${escapeRe(id)} (audio start|analyzed|rendered|timeline|diagnostics)`), [
    'Діагностика Clean Video: місце у відео, де проскочив мат.',
    'info.json - що розпізнав Groq (words), що програма вирішила глушити (hits; hitsInWindow - як було у вікні, з незбереженими змінами) і що саме грало (view). Час - секунди відео.',
    'original_16k.wav - звук оригіналу, який слухав Groq (секунда 0 = range.from).',
    'clean_file_16k.wav - той самий шматок з готового очищеного файлу.',
    'groq/ - відповіді Groq для шматків цього місця.',
  ]);
});
// ---- жива трансляція у вікні програми: cvlive://s/<id>/<спроба>/master.m3u8 (плейлисти складає restream.playlist).
// Номер спроби в шляху: плеєр, що ще грає попередню спробу, не отримає шматків нової
function serveLive(req) {
  let u; try { u = new URL(req.url); } catch { return new Response(null, { status: 400 }); }
  const [, rawId, gen, name] = u.pathname.split('/');
  let id = ''; try { id = decodeURIComponent(rawId || ''); } catch { return new Response(null, { status: 400 }); }
  const job = jobs.find((x) => x.id === id);
  const rs = u.hostname === 's' && job && String(job.rsGen || 0) === gen ? restreams.get(id) : null;
  if (!rs || !/^((master|video|audio)\.m3u8|[av]_\d{6}\.ts)$/.test(name || '')) return new Response(null, { status: 404 });
  rs.lastServed = Date.now();
  if (name.endsWith('.m3u8')) return new Response(rs.playlist(name), { headers: { 'content-type': 'application/vnd.apple.mpegurl', 'cache-control': 'no-store' } });
  return fs.promises.readFile(path.join(rs.dir, name))
    .then((b) => new Response(b, { headers: { 'content-type': 'video/mp2t' } }))
    .catch(() => new Response(null, { status: 404 }));
}
// ---- стрічка підписок і відео каналу
const feedCache = new Map();   // ключ -> { at, items }
function parseFeed(lines) {
  const out = [];
  for (const l of lines) {
    if (!l.startsWith('CVFEED\t')) continue;
    const [, id, title, channel, channelUrl, dur, avail, live, ts, views] = l.split('\t');
    if (!/^[\w-]{11}$/.test(id)) continue;
    const na = (x) => (x === 'NA' || x === undefined ? null : x);
    out.push({ vid: id, title: na(title) || id, channel: na(channel), channelUrl: na(channelUrl), duration: Number(na(dur)) || 0,
      availability: na(avail), live: na(live), ts: Number(na(ts)) || 0, views: Number(na(views)) || 0 });
  }
  return out;
}
H('yt:feed', async ({ channelUrl, force } = {}) => {
  if (!tools.status(HOME).core) return { ok: false, message: tr('Інструменти ще завантажуються.') };
  if (!channelUrl && settings.account === 'none') return { ok: false, message: tr('Для стрічки підписок потрібен вхід в акаунт YouTube. Увійдіть у налаштуваннях (вкладка YouTube).') };
  const key = channelUrl || ':ytsubs';
  const c = feedCache.get(key);
  if (c && !force && Date.now() - c.at < 10 * 60 * 1000) return { ok: true, items: c.items, cached: true, at: c.at };
  const t = tp();
  const ctx = { proxy: await proxyFor(), profile: P.profile };
  let base = null;
  if (channelUrl) {
    let u;
    try { u = new URL(String(channelUrl)); } catch { return { ok: false, message: tr('Неправильне посилання на канал.') }; }
    if (u.protocol !== 'https:' || !/^(www\.|m\.)?youtube\.com$/.test(u.hostname) || !/^\/(@[\w.-]+|channel\/[\w-]+|c\/[^/]+|user\/[^/]+)/.test(u.pathname)) return { ok: false, message: tr('Це не посилання на канал YouTube.') };
    base = 'https://www.youtube.com' + u.pathname.replace(/\/+(videos|streams|featured|shorts|live)?\/?$/, '');
  }
  const urls = base ? [base + '/videos', base + '/streams'] : [':ytsubs'];
  let items = [], lastErr = null;
  for (const u of urls) {
    const res = await run(t.ytdlp, yt.feedArgs(t, settings, ctx, u, base ? 25 : 60), { cwd: HOME }).done;
    log('feed', u, 'code', res.code, res.lines.filter((l) => !l.startsWith('CVFEED')).slice(-3).join(' | '));
    const got = parseFeed(res.lines);
    if (!got.length && res.code) lastErr = yt.explain(res.lines, res.code);
    items = items.concat(got);
  }
  if (!items.length && lastErr) return { ok: false, message: lastErr };
  const seen = new Set();
  items = items.filter((x) => (seen.has(x.vid) ? false : seen.add(x.vid)));
  if (base) items.sort((a, b) => (b.ts || 0) - (a.ts || 0));
  const lib = new Set(jobs.filter((j) => j.vid).map((j) => j.vid));
  for (const x of items) x.inLib = lib.has(x.vid);
  feedCache.set(key, { at: Date.now(), items });
  return { ok: true, items, at: Date.now() };
});
// ---------------------------------------------------------------- журнал подій (кадри для моделі)
// Відео -> кадри + звук + manifest.json (prep.js) -> приватний датасет Hugging Face (hf.js) -> events.json від моделі ->
// перегляд у програмі. Одне відео за раз, з низьким пріоритетом: ноутбуком можна користуватись.
const secret = (file) => ({
  get() {
    try {
      const b = fs.readFileSync(file);
      if (b.subarray(0, 6).toString() === 'plain:') return b.subarray(6).toString();   // де шифрування немає (Linux без сховища ключів)
      return safeStorage.decryptString(b);
    } catch { return ''; }
  },
  set(t) {
    if (!t) { fs.rmSync(file, { force: true }); return; }
    const enc = safeStorage.isEncryptionAvailable() ? safeStorage.encryptString(t) : Buffer.concat([Buffer.from('plain:'), Buffer.from(t)]);
    writeAtomic(file, enc);
  },
});
const hfToken = secret(P.hfToken);
// ключ розпізнавання привʼязаний до сервісу: перемкнули адресу (напр. на свій сервер) - ключ OpenRouter туди не піде
const aiStore = secret(P.aiKey);
const originOf = (u) => { try { return new URL(u).origin; } catch { return ''; } };
// куди й якою моделлю розпізнавати - залежно від режиму
const aiTarget = (mode = settings.evAiMode) => mode === 'server'
  ? { mode, url: settings.evAiServerUrl || '', model: String(settings.evAiServerModel || '').trim() || 'Qwen/Qwen3-Omni-30B-A3B-Instruct' }
  : { mode: 'openrouter', url: ai.DEFAULT_URL, model: settings.evAiModel || ai.DEFAULT_MODEL };
// ключі зберігаються окремо для кожного сервісу (за адресою)
const aiKey = {
  all() { try { const j = JSON.parse(aiStore.get()); return j && typeof j === 'object' ? (j.keys || (j.origin ? { [j.origin]: j.key } : {})) : {}; } catch { return {}; } },
  get(mode) { const o = originOf(aiTarget(mode).url); return (o && String(aiKey.all()[o] || '')) || ''; },
  set(k, mode) { const o = originOf(aiTarget(mode).url); if (!o) return; const keys = aiKey.all(); if (k) keys[o] = k; else delete keys[o]; aiStore.set(Object.keys(keys).length ? JSON.stringify({ keys }) : ''); },
};
// чи можна розпізнавати: OpenRouter - потрібен ключ; свій сервер - потрібна адреса (ключ - якщо сервер його просить)
const aiReady = (mode = settings.evAiMode) => mode === 'server' ? !!aiTarget('server').url : !!aiKey.get('openrouter');
const aiNotReady = (mode = settings.evAiMode) => mode === 'server' ? tr('Вкажіть адресу свого сервера (налаштування вгорі).') : tr('Спершу збережіть ключ сервісу розпізнавання (налаштування вгорі).');
let evs = [];
try { evs = JSON.parse(fs.readFileSync(P.evlog, 'utf8')); } catch { }
for (const e of evs) { e.only = null; delete e.flow; if (['extracting', 'uploading', 'recognizing', 'queued'].includes(e.status)) { e.status = 'stopped'; e.wait = null; } }
const evRoot = () => path.join(settings.outDir, tr('Журнал подій'));
// ---- саги (sagas.js): { id, name ('' - з хроніки), folder, game, language, hidden }
let sagas = sagaLib.load(P.sagas, (...a) => log('sagas', ...a));
const saveSagas = () => { try { JSON.parse(fs.readFileSync(P.sagas, 'utf8')); fs.copyFileSync(P.sagas, P.sagas + '.bak'); } catch { }   // зіпсованим файлом добру копію не затираємо
  writeAtomic(P.sagas, JSON.stringify(sagas, null, 1)); };
// гра й мова - властивості саги. Старим записуємо ті, з якими їхні відео вже готували: гра входить у ключ прочитаних журналів,
// і нова сага з іншою грою не має на них впливати
// диск із файлами саги зараз недоступний (зовнішній чи мережевий): нічого про сагу не вирішуємо й нічого платного не запускаємо
const sagaOffline = (g) => { const made = evs.filter((e) => story.groupOf(e.id) === g && (e.prepared || e.frames || e.nEvents || e.aiDone)); return made.length > 0 && !made.some((e) => fs.existsSync(e.dir)); };
const offlineText = () => tr('Файли цієї саги зараз недоступні. Підключіть диск, на якому вони лежать.');
const syncSagas = () => {
  let changed = sagaLib.sync(sagas, evs);
  for (const s of sagas) {
    if ((s.game != null && s.language != null) || sagaOffline(s.id)) continue;
    let m = null; for (const e of evs) if (story.groupOf(e.id) === s.id && (m = readJsonFile(path.join(e.dir, 'manifest.json')))) break;
    if (s.game == null) s.game = (m ? m.game : settings.evGame) || '';
    if (s.language == null) s.language = (m && m.language) || settings.evLanguage || '';
    changed = true;
  }
  if (changed) try { saveSagas(); } catch (e) { log('sagas', e.message); }
};
const sagaBy = (id) => sagas.find((s) => s.id === id && !s.hidden);
const sagaOf = (e) => sagas.find((s) => s.id === story.groupOf(e.id));
// Модель саги вибирають під час створення і потім не міняють. Сагам зі старих версій закріплюємо ту, якою зроблено основні журнали
function sagaTarget(g) {
  const s = sagas.find((x) => x.id === g);
  if (s && !s.model && sagaOffline(g)) return { ...aiTarget(), offline: true };
  if (s && !s.model) {
    const n = new Map();
    for (const e of evs) if (story.groupOf(e.id) === g) { const a = (evSync(e).logs || []).find((x) => x.id === e.log); if (a && a.model && a.id === ai.logId(a.model)) { const x = n.get(a.model) || { k: 0, cost: 0 }; x.k++; x.cost += (a.usage && a.usage.cost) || 0; n.set(a.model, x); } }
    const top = [...n].sort((a, b) => b[1].k - a[1].k)[0];   // лише журнали, які програма зробила сама: у файлі ззовні може бути будь-яка назва
    if (top) { s.model = top[0]; s.mode = !top[1].cost && (settings.evAiMode === 'server' || top[0] === aiTarget('server').model) ? 'server' : 'openrouter'; } else { const t = aiTarget(); s.model = t.model; s.mode = t.mode; }
    try { saveSagas(); } catch (e) { log('sagas', e.message); }
  }
  const way = s ? wayOf(s) : settings.way, mode = way === 'agy' ? 'agy' : way === 'server' ? 'server' : 'openrouter', model = s ? s.model : aiTarget().model;
  return { mode, way, url: mode === 'agy' ? 'agy:' : aiTarget(mode).url, model, textModel: way === 'openrouter' && s && s.textModel ? s.textModel : null };
}
// Режим саги - хто дивиться відео і хто пише текст. Модель, що дивиться відео, від режиму не залежить: журнали ті самі.
// Сага зі своїм сервером іншого режиму не має: її моделі в хмарі немає
const WAYS = ['agy', 'claude', 'openrouter', 'server'];
const wayOf = (s) => (s.mode === 'server' ? 'server' : ['agy', 'claude', 'openrouter'].includes(s.way) ? s.way : settings.stTextBy === 'claude' ? 'claude' : 'openrouter');
const agySt = { at: 0, busy: null, installed: false, loggedIn: false, models: [] };
const agyWork = path.join(HOME, 'work', '.agy');
const agyLog = (...a) => log('agy', ...a);
// для запиту: { exe, model, work }; модель відео - лише та, що закріплена за сагою
const agyFor = (model) => ({ exe: agy.find(), model: agy.pick(agySt.models, model), work: agyWork, log: agyLog });
const agyTextModel = (model) => agy.pick(agySt.models, model) || agy.pick(agySt.models, agy.families(agySt.models)[0]);
const agyTest = (model) => (settings.agyTests || {})[agy.family(model)] || null;
const agyTested = (model) => { const t = agyTest(model); return !!(t && t.video && agy.pick(agySt.models, model)); };
function agyCheck(force) {
  if (agySt.busy) return agySt.busy;
  if (!force && agySt.loggedIn && agySt.models.length && Date.now() - agySt.at < 10 * 60e3) return Promise.resolve(agySt);
  agySt.busy = agy.status().then((x) => { Object.assign(agySt, { version: null, old: false, error: null, loggedIn: false, models: [] }, x, { at: Date.now() }); agyLog('version', x.version || '-', 'signed in', !!x.loggedIn, 'models', (x.models || []).join() || '-'); return agySt; }).finally(() => { agySt.busy = null; });
  return agySt.busy;
}
// чи може режим цієї саги дивитись відео; чому ні
const targetReady = (t) => (t.mode === 'agy' ? agySt.loggedIn && agyTested(t.model) : aiReady(t.mode));
const targetNotReady = (t) => (t.mode !== 'agy' ? aiNotReady(t.mode) : !agySt.loggedIn ? tr('Antigravity ще не підключено: відкрийте сагу, вгорі буде наступний крок.') : !agySt.models.length ? tr('Antigravity не дав списку моделей: {e}', { e: agySt.error || '?' }) : !agy.pick(agySt.models, t.model) ? tr('На вашому плані Google немає {m}, а цю сагу дивиться саме вона. Потрібен платний план або режим OpenRouter.', { m: agy.nice(t.model) }) : tr('Antigravity ще не перевірено на відео: відкрийте сагу, вгорі буде кнопка «Перевірити».'));
const sagaWarm = async (g) => { if (g && sagaTarget(g).mode === 'agy') await agyCheck().catch(() => {}); };
const sagaReady = (g) => targetReady(sagaTarget(g)), sagaNotReady = (g) => targetNotReady(sagaTarget(g));
const modeOf = (e) => sagaTarget(story.groupOf(e.id)).mode;
let evSaveT = null;
const saveEvs = () => { try { writeAtomic(P.evlog, JSON.stringify(evs, null, 1)); } catch { } };
function evUpdate(e, patch) { Object.assign(e, patch); send('ev', e); clearTimeout(evSaveT); evSaveT = setTimeout(saveEvs, 500); }
let evFfmpegVersion = null;
async function ffmpegVersion() {
  if (evFfmpegVersion) return evFfmpegVersion;
  const r = run(tp().ffmpeg, ['-hide_banner', '-version']);
  const res = await r.done;
  evFfmpegVersion = (res.lines[0] || '').replace(/^ffmpeg version\s+/, '').split(' Copyright')[0].trim() || null;
  return evFfmpegVersion;
}
const evQueue = [];
let evBusy = false;
function evEnqueue(id) { if (!evQueue.includes(id)) evQueue.push(id); evPump(); }
async function evPump() {
  if (evBusy) return;
  const id = evQueue.shift();
  if (!id) return;
  const e = evs.find((x) => x.id === id);
  if (!e) return evPump();
  evBusy = true;
  try { await evRun(e); } finally { evBusy = false; evPump(); }
}
async function evRun(e) {
  const r = track('ev:' + e.id);
  const t = tp();
  let lastSend = 0;
  try {
    if (!fs.existsSync(e.source)) throw new Error(tr('Файл відео не знайдено: {f}', { f: path.basename(e.source) }));
    evUpdate(e, { status: 'extracting', error: null, wait: null, progress: null });
    // кадри всього відео потрібні лише копії на Hugging Face (свій сервер RunPod)
    const light = e.only !== 'upload' && !(e.upload && modeOf(e) === 'server');
    if (e.from) {   // не скопіювалось - зупиняємось: інакше довелося б платити за журнал, який уже є
      try { await sagaLib.copyTwin(e.from, e.dir, ai.logId(sagaTarget(story.groupOf(e.id)).model)); } catch (err) { throw new Error(tr('Не вдалося взяти готові кадри й журнал з іншої саги: {e}', { e: err.message })); }
      delete e.from;
    }
    const make = async (light) => prep.prepare({
      ffmpeg: t.ffmpeg, ffprobe: t.ffprobe, input: e.source, dir: e.dir, videoId: e.id, intervalMs: e.intervalMs, light,
      game: (sagaOf(e) || {}).game || null, language: (sagaOf(e) || {}).language || null, appVersion: app.getVersion(), ffmpegVersion: await ffmpegVersion(),
      signal: r.abort.signal, register: (k) => r.children.add(k),
      onProgress: (p) => {
        const now = Date.now();
        if (now - lastSend < 500 && p.stage !== 'done') return;
        lastSend = now;
        evUpdate(e, { progress: { done: p.done, total: p.total, stage: p.stage, eta: p.eta } });
      },
    });
    let res = await make(light);
    log('ev', e.id, 'extracted', res.manifest.frames.length, 'frames', res.bytes, 'bytes', JSON.stringify(res.manifest.source));
    evUpdate(e, { status: 'extracted', bytes: res.bytes, frames: res.manifest.frames.length, prepared: true, duration: res.info.duration, source_info: res.manifest.source, progress: null });
    // спершу розпізнавання (тоді в датасет піде готовий events.json), потім завантаження.
    // only: кнопка «Розпізнати» не чекає на Hugging Face, кнопка «Завантажити» не запускає платне розпізнавання
    if (e.ai && e.only !== 'upload') await evRecognize(e, r);
    const token = hfToken.get();
    if (e.upload && token && hf.validRepo(settings.evRepo) && e.only !== 'ai' && (modeOf(e) === 'server' || e.only === 'upload')) {
      if (res.manifest.light) { evUpdate(e, { status: 'extracting', progress: null }); res = await make(false); evUpdate(e, { bytes: res.bytes, frames: res.manifest.frames.length, progress: null }); }   // «Завантажити» натиснули, поки йшло розпізнавання
      await evUpload(e, r, token);
    }
    else if (evSync(e).aiDone && e.status !== 'recognized') evUpdate(e, { status: 'recognized' });
  } catch (err) {
    if (r.stopped || err instanceof prep.Stop || err instanceof hf.Stop || err instanceof ai.Stop) evUpdate(e, { status: 'stopped', wait: null });
    else { delete e.flow; log('ev', e.id, 'error', err.stack || err); evUpdate(e, { status: 'error', error: String(err.message || err), wait: null }); }
  } finally { e.only = null; untrack('ev:' + e.id, r); if (evs.includes(e)) evUpdate(evSync(e), {}); saveEvs(); }
}
async function evUpload(e, r, token) {
  evUpdate(e, { status: 'uploading', wait: null, upload: { sent: 0, total: null, repo: settings.evRepo } });
  const out = await hf.upload(token, settings.evRepo, e.dir, e.id, {
    signal: r.abort.signal, fetch: fetcher, log: (...a) => log('ev', e.id, ...a),
    onProgress: (p) => evUpdate(e, { wait: null, upload: { ...e.upload, sent: p.sent, total: p.total, files: p.files, filesTotal: p.filesTotal } }),
    onWait: (sec, msg) => { log('ev', e.id, 'upload retry in', sec, 's:', String(msg).slice(0, 200)); evUpdate(e, { wait: { until: Date.now() + sec * 1000 } }); },
  });
  evUpdate(e, { status: e.aiDone ? 'recognized' : 'uploaded', wait: null, upload: { ...e.upload, url: out.url, at: Date.now() } });
}
// журнали запису: у кожної моделі свій (evlogs.js); e.log - основний
// розпізнавали заново: щойно новий журнал повний, він стає основним
function evPromote(e) {
  const x = e.redo && evlogs.list(e.dir).find((y) => y.id === e.redo); if (!x || !evlogs.complete(x) || x.failed) return;
  if (evlogs.activate(e.dir, e.redo)) { e.log = e.redo; delete e.redo; }
}
function evSync(e) {
  if (e.redo && !running.has('ev:' + e.id)) evPromote(e);
  const none = !evlogs.list(e.dir).length;
  if (e.logsV ? none && fs.existsSync(evlogs.main(e.dir)) : fs.existsSync(e.dir)) {
    try { e.log = evlogs.migrate(e.dir); e.logsV = 1; clearTimeout(evSaveT); evSaveT = setTimeout(saveEvs, 500); } catch (err) { log('ev', e.id, 'logs migrate', err.stack || err); }
  }
  e.logs = evlogs.list(e.dir);
  let a = e.logs.find((x) => x.id === e.log);
  if (!a && e.logs.length && !running.has('ev:' + e.id)) { a = evlogs.best(e.logs); e.log = a.id; evlogs.activate(e.dir, a.id); }
  if (a) Object.assign(e, { nEvents: a.events, aiFailed: a.failed, aiModel: a.model }, e.status !== 'recognizing' ? { aiUsage: a.usage } : {});
  e.aiDone = e.logs.some(evlogs.complete);
  return e;
}
let evThumbQ = Promise.resolve(); const evThumbAsked = new Set();
function evThumbsLater(e, j) {
  if (evThumbAsked.has(e.id) || !fs.existsSync(e.source)) return;
  evThumbAsked.add(e.id);
  evThumbQ = evThumbQ.then(async () => { const r = track('evt:' + e.id); try { await prep.thumbs({ ffmpeg: tp().ffmpeg, input: e.source, dir: e.dir, signal: r.abort.signal, register: (k) => r.children.add(k) }, (Array.isArray(j.events) ? j.events : []).map((x) => x && x.frame).filter((x) => typeof x === 'string')); } finally { untrack('evt:' + e.id, r); } }).catch((err) => log('ev', e.id, 'thumbs', err.message));
}
// по картинці на подію. Не вийшло - журнал усе одно готовий
async function evThumbs(e, id, r) {
  try {
    const j = evlogs.read(e.dir, id), bad = await prep.thumbs({ ffmpeg: tp().ffmpeg, input: e.source, dir: e.dir, signal: r.abort.signal, register: (k) => r.children.add(k),
      onProgress: (done, total) => { if (done === total || done % 5 === 0) evUpdate(e, { wait: null, progress: { done, total, stage: 'thumbs' } }); } }, ((j && j.events) || []).map((x) => x.frame).filter(Boolean));
    if (bad) log('ev', e.id, 'thumbs failed', bad);
  } catch (err) { if (r.stopped || err instanceof prep.Stop) throw err; log('ev', e.id, 'thumbs', err.message); }
}
async function evRecognize(e, r) {
  if (sagaOffline(story.groupOf(e.id))) throw new Error(offlineText());
  const g = story.groupOf(e.id), { url, model, mode } = sagaTarget(g);
  if (mode === 'agy') await agyCheck();
  if (!sagaReady(g)) throw new Error(sagaNotReady(g));
  evSync(e);
  if (!e.logsV) throw new Error(tr('Не вдалося зберегти попередній журнал окремо, тому розпізнавання не почато. Перевірте місце на диску й доступ до папки.'));
  const id = ai.logId(model);
  if (!e.logs.some((x) => x.id === e.log)) e.log = id;   // перший журнал запису - одразу основний; наступні основним робить користувач
  evUpdate(e, { status: 'recognizing', wait: null, progress: null, recLog: id, recModel: model });
  const out = await ai.recognize({
    dir: e.dir, url, key: mode === 'agy' ? '' : aiKey.get(mode), model, ...(mode === 'agy' ? { agy: agyFor(model) } : {}), signal: r.abort.signal, fetch: fetcher, log: (...a) => log('ev', e.id, ...a),
    // кожна відповідь моделі - у загальний облік витрат (вкладка «Витрати»)
    onUsage: (u) => usageLog.record({ s: 'events', mode, job: e.id, model, tin: u.prompt, tout: u.completion, usd: u.cost }),
    outs: () => { fs.mkdirSync(path.join(e.dir, 'logs'), { recursive: true }); return [evlogs.file(e.dir, id), ...(e.log === id ? [evlogs.main(e.dir)] : [])]; },
    hint: (sagaOf(e) || {}).hint || '', source: e.source, ffmpeg: tp().ffmpeg,   // модель дивиться шматки самого відео, зі звуком
    onProgress: (p) => evUpdate(e, { wait: null, progress: { done: p.done, total: p.total, stage: 'ai' }, aiUsage: p.usage }),
    onWait: (sec, msg) => { if (sec) log('ev', e.id, 'ai retry in', sec, 's:', String(msg).slice(0, 200)); evUpdate(e, { wait: sec ? { until: Date.now() + sec * 1000 } : null }); },
  });
  evPromote(e);   // новий журнал повний - основний уже він, навіть якщо картинки зупинять
  await evThumbs(e, id, r);
  log('ev', e.id, 'recognized', out.events, 'events', JSON.stringify(out.usage), 'failed minutes', out.failed);
  e.status = 'recognized'; evSync(e);
  evUpdate(e, { ai: false, aiAt: Date.now(), progress: null, wait: null });
  if (e.flow) { if (!out.failed) setTimeout(() => evFlow(e), 0); else { delete e.flow; saveEvs(); } }   // хвилини не розпізнано - далі вирішує користувач
}
H('ev:list', () => ({ ok: true, list: evs.filter((e) => !(sagaOf(e) || {}).hidden).map(evSync), root: evRoot(), tokenSet: !!hfToken.get(), aiKeySet: !!aiKey.get('openrouter'), aiServerKeySet: !!aiKey.get('server'), encrypted: safeStorage.isEncryptionAvailable() }));
// залишок на рахунку OpenRouter - для вкладки «Витрати»
// вкладка «Витрати» оновлюється кожні 5 с - баланс питаємо в OpenRouter не частіше раза на 2 хв
let aiBalCache = null;
H('ai:balance', async () => {
  const key = aiKey.get('openrouter');
  if (!key) return { ok: false };
  if (aiBalCache && aiBalCache.key === key && Date.now() - aiBalCache.at < 120e3) return aiBalCache.res;
  let res;
  try { const b = await ai.balance(key, { fetch: fetcher }); res = { ok: b != null, balance: b }; } catch (err) { res = { ok: false, message: String(err.message || err).slice(0, 200) }; }
  aiBalCache = { key, at: Date.now(), res };
  return res;
});
H('ev:recognize', async (id) => {
  const e = evs.find((x) => x.id === id);
  if (!e) return { ok: false };
  await sagaWarm(story.groupOf(id));
  if (techActive(id)) return { ok: false, message: tr('Зачекайте: у цьому записі саме шукаються технічні моменти.') };
  if (!sagaReady(story.groupOf(e.id))) return { ok: false, message: sagaNotReady(story.groupOf(e.id)) };
  const busy = running.has('ev:' + id) || evQueue.includes(id);
  e.ai = true; if (!busy) e.only = 'ai';   // уже йде - розпізнавання просто додається до поточного запуску
  return ipcResume(id);
});
// Розпізнати ще раз з нуля: попередній журнал лишається поруч («попередній») і основним, поки новий не готовий
H('ev:again', async (id) => {
  const e = evs.find((x) => x.id === id), g = story.groupOf(String(id));
  if (!e || !sagaBy(g)) return { ok: false };
  await sagaWarm(g);
  if (running.has('ev:' + id) || evQueue.includes(id) || techActive(id)) return { ok: false, message: tr('Зачекайте: цей запис саме обробляється.') };
  if (sagaOffline(g)) return { ok: false, message: offlineText() };
  if (!sagaReady(g)) return { ok: false, message: sagaNotReady(g) };
  if (!fs.existsSync(e.source)) return { ok: false, message: tr('Файл відео не знайдено: {f}', { f: path.basename(e.source) }) };
  evSync(e);
  const lid = ai.logId(sagaTarget(g).model), was = e.log === lid;
  try {
    const t = techOf(e), old = evlogs.setAside(e.dir, lid);
    if (old && was) {
      e.log = old; e.redo = lid; evlogs.activate(e.dir, old);
      // технічні моменти, які вже знайдено по всьому запису, не втрачаємо: їх не треба шукати (й оплачувати) знову
      if (t.known && !(readJsonFile(techFile(e)) || {}).scan) techSave(e, { scan: { items: t.found } });
    }
  } catch (err) { log('ev', id, 'set aside', err.stack || err); return { ok: false, message: tr('Не вдалося відкласти попередній журнал: {e}', { e: err.message }) }; }
  e.ai = true; e.only = 'ai';
  return ipcResume(id);
});
H('ai:set-key', async (arg) => {
  const mode = arg && arg.mode === 'server' ? 'server' : 'openrouter';
  const key = String((arg && typeof arg === 'object' ? arg.key : arg) || '').trim();
  const { url } = aiTarget(mode);
  if (!url) return { ok: false, message: tr('Спершу вкажіть адресу сервера.') };
  if (!key) { aiKey.set('', mode); return { ok: true, message: tr('Ключ видалено.') }; }
  if (key.length > 300 || /\s/.test(key)) return { ok: false, message: tr('Це не схоже на ключ.') };
  try {
    const k = await ai.checkKey(url, key, { fetch: fetcher });
    aiKey.set(key, mode); aiBalCache = null;
    const left = k.balance != null ? ' ' + (k.balance > 0.01 ? tr('Залишок: ${s}.', { s: k.balance.toFixed(2) }) : tr('Але баланс порожній: поповніть його, інакше розпізнавання не почнеться.')) : '';
    return { ok: true, message: tr('Ключ працює.') + left + (safeStorage.isEncryptionAvailable() ? ' ' + tr('Збережено зашифрованим.') : '') };
  } catch (err) { return { ok: false, message: String(err.message || err).slice(0, 300) }; }
});
H('ev:pick', async (kind) => {
  const props = kind === 'folder' ? ['openDirectory'] : ['openFile', 'multiSelections'];
  const r = await dialog.showOpenDialog(win, { title: kind === 'folder' ? tr('Папка з відео') : tr('Виберіть відео'), properties: props,
    filters: kind === 'folder' ? undefined : [{ name: tr('Відео'), extensions: ['mp4', 'mkv', 'mov', 'webm', 'avi', 'flv', 'ts', 'm4v'] }] });
  return r.canceled ? null : r.filePaths;
});
function evAdd(paths, { saga, ai: recognize, flow } = {}) {
  if (!tools.status(HOME).core) return { ok: false, message: tr('Інструменти ще завантажуються.') };
  const files = [];
  for (const p of Array.isArray(paths) ? paths : []) {
    try { if (fs.statSync(p).isDirectory()) files.push(...(sagaLib.videosIn(p) || [])); else if (prep.VIDEO_EXT.test(p)) files.push(p); } catch { }
  }
  if (!files.length) return { ok: false, message: tr('Відео не знайдено.') };
  // зайняті й ті назви, папки яких уже є на диску (запис прибрали зі списку, а файли лишились)
  const taken = new Set(evs.map((x) => x.id));
  try { for (const d of fs.readdirSync(evRoot())) taken.add(d); } catch { }
  // те саме відео може бути в кількох сагах: у кожної своя модель
  const have = new Set(evs.filter((x) => !saga || story.groupOf(x.id) === saga.id).map((x) => sagaLib.norm(x.source))), mode = saga ? sagaTarget(saga.id).mode : settings.evAiMode, model = saga ? sagaTarget(saga.id).model : null;
  const wantAi = !!(recognize === true && (saga ? sagaReady(saga.id) : aiReady(mode)));
  let added = 0, skipped = 0;
  for (const f of files) {
    if (have.has(sagaLib.norm(f))) { skipped++; continue; }
    have.add(sagaLib.norm(f));
    const home = sagas.find((s) => (s.gone || []).some((x) => sagaLib.norm(x.source) === sagaLib.norm(f)) && (!saga || s === saga));
    if (home) {
      const old = home.gone.find((x) => sagaLib.norm(x.source) === sagaLib.norm(f));
      home.gone = home.gone.filter((x) => x !== old); saveSagas();
      if (fs.existsSync(old.dir) && !evs.some((x) => x.id === old.id)) { evs.push({ ...old, flow: undefined, ai: wantAi && !old.aiDone, status: 'queued', createdAt: Date.now() }); added++; continue; }
    }
    const id = prep.makeVideoId(f, saga ? saga.id : settings.evPrefix, taken);
    taken.add(id);
    const e = { id, source: f, dir: path.join(evRoot(), id), intervalMs: [500, 1000, 2000].includes(Number(settings.evInterval)) ? Number(settings.evInterval) : 2000,
      // копія на Hugging Face потрібна лише для свого сервера (RunPod забирає кадри звідти)
      upload: mode === 'server' && !!settings.evUpload, ai: wantAi, status: 'queued', createdAt: Date.now(), ...(wantAi && flow === true ? { flow: true } : {}) };
    // це відео вже є в іншій сазі: кадри беремо звідти, а якщо там є журнал нашої моделі - і його, вдруге не платимо
    const twin = saga && [...evs, ...sagas.flatMap((x) => x.gone || [])].filter((x) => sagaLib.norm(x.source) === sagaLib.norm(f)).sort((x, y) => sagaLib.hasModel(y.dir, ai.logId(model)) - sagaLib.hasModel(x.dir, ai.logId(model)))[0];
    if (twin) e.from = twin.dir;
    evs.push(e); added++;
  }
  syncSagas();
  for (const e of evs.slice(evs.length - added)) { send('ev', e); evEnqueue(e.id); }
  saveEvs();
  return { ok: true, added, skipped };
}
H('ev:add', async (paths, g, opts) => { const s = g ? sagaBy(g) : null; if (s) await sagaWarm(g); return g && !s ? { ok: false } : evAdd(paths, { ...(opts || {}), saga: s }); });
// папка для нової саги: скільки там відео, як назвати, чи немає вже такої саги
H('saga:folder', async () => {
  const r = await dialog.showOpenDialog(win, { title: tr('Папка з відео'), properties: ['openDirectory'] });
  return r.canceled || !r.filePaths[0] ? { ok: false } : sagaPreview(r.filePaths[0]);
});
function sagaPreview(folder) {
  const list = sagaLib.videosIn(folder);
  if (!list || !list.length) return { ok: false, message: tr('У цій папці немає відео.') };
  let bytes = 0; for (const f of list) try { bytes += fs.statSync(f).size; } catch { }
  const same = sagas.filter((s) => s.folder && sagaLib.norm(s.folder) === sagaLib.norm(folder)).map((s) => ({ id: s.id, name: sagaTitle(s), hidden: !!s.hidden, model: sagaTarget(s.id).model, mode: s.mode === 'server' ? 'server' : 'cloud' }));
  return { ok: true, folder, count: list.length, bytes, name: path.basename(folder) || folder, game: settings.evGame || '', language: settings.evLanguage || '', ai: false,   // платне - лише якщо поставлять галочку
   
    way: settings.way, models: { agy: aiTarget('openrouter').model, claude: aiTarget('openrouter').model, openrouter: aiTarget('openrouter').model, server: aiTarget('server').model }, same };
}
const sagaTitle = (s) => { const st = readJsonFile(stFile(s.id, 'story.json')); return sagaName(s, st && st.overall && st.overall.title); };
H('saga:preview', (folder) => sagaPreview(String(folder || '')));
const hintOf = (x) => String(x || '').replace(/[ \t]+/g, ' ').trim().slice(0, 1500);
H('saga:create', async ({ folder, name, game, language, hint, way, model, ai: recognize } = {}) => {
  const p = sagaPreview(String(folder || ''));
  if (!p.ok) return p;
  const str = (x, n) => String(x || '').replace(/\s+/g, ' ').trim().slice(0, n);
  way = WAYS.includes(way) ? way : 'openrouter'; model = str(model, 120).replace(/\s/g, '') || p.models[way];
  const mode = way === 'server' ? 'server' : 'openrouter';
  if (way === 'agy') await agyCheck().catch(() => {});
  if (way === 'agy') { model = 'google/' + model.split('/').pop(); if (!/^google\/gemini-/.test(model)) return { ok: false, message: tr('Antigravity має лише моделі Gemini.') }; }
  const twins = p.same.filter((x) => x.model === model && x.mode === (way === 'server' ? 'server' : 'cloud')), same = twins.find((x) => x.hidden) || twins[0];
  if (same) {   // папка й модель ті самі - це та сама сага; прибрану повертаємо з усім, що в ній було
    const s = sagas.find((x) => x.id === same.id); delete s.hidden; if (way !== 'server' && !sagaBusy(s.id)) s.way = settings.way = way; saveSagas(); saveSettings();   // режим - той, що вибрали у вікні
    return { ok: true, id: s.id, existing: true, restored: same.hidden };
  }
  if (!tools.status(HOME).core) return { ok: false, message: tr('Інструменти ще завантажуються.') };
  const taken = new Set([...sagas.map((s) => s.id), ...evs.map((e) => story.groupOf(e.id))]);
  try { for (const d of fs.readdirSync(evRoot())) taken.add(d.replace(/_story$/, '').replace(/_\d{4}-\d{2}-\d{2}_\d+$/, '')); } catch { }
  const s = { id: sagaLib.newId(name || p.name, taken), name: str(name, 120) || p.name, folder, mode, way, model, game: str(game, 200), language: str(language, 8), ...(hintOf(hint) ? { hint: hintOf(hint) } : {}), createdAt: Date.now() };
  sagas.push(s);
  // підставимо їх і наступного разу
  settings.evGame = s.game || settings.evGame; settings.evLanguage = s.language || settings.evLanguage; settings.evAiMode = mode; settings.way = way;
  if (mode === 'server') settings.evAiServerModel = model;   // спроба іншої моделі в OpenRouter не робить її звичайною для наступних саг
  saveSettings(); saveSagas();
  const done = sagaLib.fresh(folder, []);   // запис, що саме пишеться, додамо пізніше кнопкою «нові з папки»: за недописаний платили б двічі
  if (!done.length) return { ok: true, id: s.id, added: 0, writing: true };
  const r = evAdd(done, { saga: s, ai: !!recognize });
  if (!r.ok) { sagas = sagas.filter((x) => x !== s); saveSagas(); return r; }
  return { ok: true, id: s.id, added: r.added };
});
H('saga:edit', (id, { name, game, language, hint } = {}) => {
  const s = sagaBy(id); if (!s) return { ok: false };
  const str = (x, k) => String(x || '').replace(/\s+/g, ' ').trim().slice(0, k);
  // гра й мова - підказки моделі для наступних розпізнавань
  if (typeof game === 'string' && s.game != null && str(game, 200) !== s.game) { if (s.digestGame == null && fs.existsSync(stFile(id, 'story.json'))) s.digestGame = s.game; s.game = str(game, 200); saveSagas(); }
  if (typeof language === 'string' && s.language != null && str(language, 8) !== s.language) { s.language = str(language, 8); saveSagas(); }
  if (typeof hint === 'string' && hintOf(hint) !== (s.hint || '')) { s.hint = hintOf(hint); saveSagas(); }
  const n = String(name || '').replace(/\s+/g, ' ').trim().slice(0, 120);
  if (n && n !== sagaTitle(s)) { s.name = n; saveSagas(); }   // не міняли - назва й далі береться з хроніки
  return { ok: true };
});
H('saga:hide', (id) => {
  const s = sagaBy(id); if (!s) return { ok: false };
  if (sagaBusy(id)) return { ok: false, message: tr('Спершу зупиніть завдання цієї саги.') };
  s.hidden = true; saveSagas();
  return { ok: true };
});
// список папки памʼятаємо кілька секунд: його питають на кожну зміну стану, а папка буває мережева
const sagaScans = new Map();
function sagaScan(folder) {
  const c = sagaScans.get(folder);
  if (c && Date.now() - c.at < c.ttl) return c.list;
  const t = Date.now(), list = sagaLib.fresh(folder, []);
  sagaScans.set(folder, { at: Date.now(), ttl: Math.min(60e3, Math.max(3000, (Date.now() - t) * 20)), list });
  return list;
}
function sagaKnown(s) {
  // відео іншої саги з тією ж моделлю - не нове: OBS пише всі ігри в одну папку
  const t = sagaTarget(s.id), other = new Set(sagas.filter((x) => x !== s && sagaTarget(x.id).model === t.model && (x.mode === 'server') === (s.mode === 'server')).map((x) => x.id));
  return new Set([...evs.filter((e) => { const g = story.groupOf(e.id); return g === s.id || other.has(g); }), ...sagas.flatMap((x) => (x === s || other.has(x.id) ? x.gone || [] : []))].map((e) => sagaLib.norm(e.source)));
}
function sagaFresh(s) {
  if (!s || !s.folder) return [];
  const known = sagaKnown(s);
  return sagaScan(s.folder).filter((f) => !known.has(sagaLib.norm(f)));
}
// ---- сага стежить за своєю папкою, поки програма відкрита: дописане нове відео пропонуємо обробити. Без згоди нічого платного.
// Раз на хвилину дивимось самі: сповіщення системи про зміни на мережевих дисках не приходять
const sagaOffers = new Map();   // сага -> [{ file, sec }]
const sagaProbed = new Map();   // файл -> { key, sec }
const sagaTold = new Set();     // про ці вже показали сповіщення Windows
const offerList = () => sagas.filter((s) => !s.hidden && (sagaOffers.get(s.id) || []).length).map((s) => { const l = sagaOffers.get(s.id), t = sagaTarget(s.id); return { id: s.id, name: sagaTitle(s), n: l.length, files: l.map((x) => x.file), fresh: stFresh(readJsonFile(stFile(s.id, 'story.json')), stVideos(s.id).ready), file: path.basename(l[0].file), sec: l.reduce((a, x) => a + x.sec, 0), model: t.model, mode: t.mode, way: t.way, textModel: t.textModel, story: fs.existsSync(stFile(s.id, 'story.json')), ready: targetReady(t) }; });
async function sagaReadySec(f, st) {
  let slow = false;
  const key = st.size + ':' + st.mtimeMs, c = sagaProbed.get(f);
  if (c && c.key === key) return c.sec;
  // запис на паузі теж «старий»: файл, який хтось тримає або в якому ще немає довжини, не пропонуємо
  // 0x10000000 (UV_FS_O_EXLOCK) у Windows: відкрити лише якщо файл більше ніхто не тримає
  try { const h = await fs.promises.open(f, process.platform === 'win32' ? fs.constants.O_RDONLY | 0x10000000 : 'r'); await h.close(); } catch (e) { if (e.code === 'EBUSY') return 0; }
  const p = run(tp().ffprobe, ['-v', 'error', '-show_entries', 'format=duration', '-of', 'csv=p=0', f]), t = setTimeout(() => { slow = true; killTree(p.child); }, 30e3);
  const res = await p.done; clearTimeout(t);
  const sec = res.code === 0 ? Number(res.lines[0]) || 0 : 0;
  if (res.code >= 0 && !slow) sagaProbed.set(f, { key, sec });   // повільний диск не означає зіпсований файл
  return sec;
}
let sagaWatching = false;
async function sagaWatch() {
  if (sagaWatching || !tools.status(HOME).core) return;
  sagaWatching = true;
  try {
    for (const s of sagas.filter((x) => !x.hidden && x.folder)) {
      let names; try { names = await fs.promises.readdir(s.folder); } catch { sagaOffers.delete(s.id); continue; }
      const found = [], known = sagaKnown(s);
      for (const n of names.filter((x) => prep.VIDEO_EXT.test(x) && !x.startsWith('.')).sort((a, b) => a.localeCompare(b, undefined, { numeric: true }))) {
        const f = path.join(s.folder, n);
        if (known.has(sagaLib.norm(f)) || (s.later || []).includes(sagaLib.norm(f))) continue;
        try { const st = await fs.promises.stat(f); if (!st.size || Date.now() - st.mtimeMs < 60e3) continue; const sec = await sagaReadySec(f, st); if (sec) found.push({ file: f, sec }); } catch { }
      }
      // поки дивились на диск, відео могли додати або відкласти
      sagaOffers.set(s.id, s.hidden ? [] : found.filter(((now) => (x) => !now.has(sagaLib.norm(x.file)) && !(s.later || []).includes(sagaLib.norm(x.file)))(sagaKnown(s))));
      const fresh = sagaOffers.get(s.id).filter((x) => !sagaTold.has(s.id + x.file));
      if (!fresh.length) continue;
      for (const x of fresh) sagaTold.add(s.id + x.file);
      if (win && win.isFocused() || !Notification.isSupported()) continue;
      const min = Math.max(1, Math.round(fresh.reduce((a, x) => a + x.sec, 0) / 60));
      const n = new Notification({ title: tr('Сага «{n}»', { n: sagaTitle(s) }), body: fresh.length === 1 ? tr('Нове відео: {m} хв. Обробити?', { m: min }) : tr('Нових відео: {n}, разом {m} хв. Обробити?', { n: fresh.length, m: min }) });
      n.on('click', () => { if (win) { if (win.isMinimized()) win.restore(); win.show(); win.focus(); } });
      n.show();
    }
  } catch (e) { log('saga watch', e.stack || e); } finally { sagaWatching = false; send('saga-offers', offerList()); }
}
H('saga:offers', () => offerList());
H('saga:offer', async (id, act, files) => {
  if (sagaBy(id)) await sagaWarm(id);
  const s = sagaBy(id), list = (sagaOffers.get(id) || []).map((x) => x.file).filter((f) => !Array.isArray(files) || files.includes(f));   // рівно ті, чию ціну показали
  if (!s) return { ok: false };
  let r = { ok: true };
  if (act === 'later') { s.later = [...new Set([...(s.later || []), ...list.map(sagaLib.norm)])]; saveSagas(); }   // кнопка в самій сазі лишається
  else {
    if (!sagaReady(id)) return { ok: false, message: sagaNotReady(id) };
    stHeld.delete(id); r = evAdd(list, { saga: s, ai: true, flow: true }); if (!r.ok) return r;
  }
  sagaOffers.delete(id); send('saga-offers', offerList());
  return r;
});
setTimeout(sagaWatch, process.env.CV_WATCH_MS ? 500 : 15e3); setInterval(sagaWatch, Number(process.env.CV_WATCH_MS) || 60e3);
H('saga:add-new', async (id, opts) => { const s = sagaBy(id); if (s) await sagaWarm(id); const list = sagaFresh(s); return !s ? { ok: false } : list.length ? evAdd(list, { saga: s, ai: !!(opts && opts.ai) }) : { ok: true, added: 0 }; });
// усі відео саги, яких її модель ще не дивилась
const evTodo = (g) => { const id = ai.logId(sagaTarget(g).model); return evs.filter((e) => story.groupOf(e.id) === g && !techActive(e.id) && !running.has('ev:' + e.id) && !evQueue.includes(e.id)).filter((e) => { const l = (evSync(e).logs || []).find((x) => x.id === id); return !l || l.failed || !evlogs.complete(l); }); };
H('saga:recognize', async (g, ids, flow) => {
  if (!sagaBy(g)) return { ok: false };
  await sagaWarm(g);
  if (sagaOffline(g)) return { ok: false, message: offlineText() };
  if (!sagaReady(g)) return { ok: false, message: sagaNotReady(g) };
  const list = evTodo(g).filter((e) => !Array.isArray(ids) || ids.includes(e.id)).sort(story.byOrder);   // рівно ті, на які погодились
  if (flow) stHeld.delete(g);
  for (const e of list) { e.ai = true; e.only = 'ai'; if (flow) e.flow = true; else delete e.flow; ipcResume(e.id); }
  return { ok: true, n: list.length };
});
H('ev:resume', (id) => {
  const e = evs.find((x) => x.id === id);
  if (!e) return { ok: false };
  if (running.has('ev:' + id) || evQueue.includes(id)) return { ok: true };
  evUpdate(e, { status: 'queued', error: null });
  evEnqueue(id);
  return { ok: true };
});
H('ev:stop', (id) => {
  stHold(story.groupOf(String(id))); const x = evs.find((y) => y.id === id); if (x) delete x.flow;   // зупинили - далі нічого саме не запускається
  const i = evQueue.indexOf(id);
  if (i >= 0) { evQueue.splice(i, 1); const e = evs.find((x) => x.id === id); if (e) evUpdate(e, { status: 'stopped' }); }
  const r = running.get('ev:' + id);
  if (r) { r.stopped = true; r.abort.abort(); for (const k of r.children) killTree(k); }
  return { ok: true };
});
H('ev:remove', (id) => {   // лише зі списку: кадри на диску лишаються
  techStop(id);
  const r = running.get('ev:' + id);
  if (r) { r.stopped = true; r.abort.abort(); for (const k of r.children) killTree(k); }
  const i = evQueue.indexOf(id); if (i >= 0) evQueue.splice(i, 1);
  const e = evs.find((x) => x.id === id), s = e && sagaOf(e);
  // памʼятаємо прибране: у «нових з папки» його не показуємо, а додане знову повертається зі своїм журналом
  if (s) { s.gone = [...(s.gone || []).filter((x) => x.id !== id), { ...e, flow: undefined, only: null, status: 'stopped', progress: null, wait: null }]; saveSagas(); }
  evs = evs.filter((x) => x.id !== id); saveEvs();
  return { ok: true };
});
H('saga:open-folder', (g) => { const s = sagaBy(g); if (s && s.folder && fs.existsSync(s.folder)) shell.openPath(s.folder); return { ok: !!s }; });
H('ev:reveal', (id) => { const e = evs.find((x) => x.id === id), ok = !!e && fs.existsSync(e.source); if (ok) shell.showItemInFolder(e.source); return ok ? { ok } : { ok, message: tr('Файлу зараз немає на місці.') }; });
H('ev:open-root', () => { fs.mkdirSync(evRoot(), { recursive: true }); shell.openPath(evRoot()); return { ok: true }; });
H('ev:open', (id) => { const e = evs.find((x) => x.id === id); if (e) { fs.mkdirSync(e.dir, { recursive: true }); shell.openPath(e.dir); } return { ok: !!e }; });
// «Завантажити»: розмір перед завантаженням, потім саме завантаження в черзі
H('ev:upload-plan', async (id) => {
  const e = evs.find((x) => x.id === id);
  const token = hfToken.get();
  if (!e) return { ok: false };
  if (!token) return { ok: false, message: tr('Спершу збережіть токен Hugging Face.') };
  if (!hf.validRepo(settings.evRepo)) return { ok: false, message: tr('Назва датасету має бути у вигляді «користувач/назва».') };
  try { const p = await hf.plan(token, settings.evRepo, e.dir, e.id, { fetch: fetcher }); return { ok: true, total: p.total, todo: p.todoBytes, files: p.todo.length }; }
  catch (err) { return { ok: false, message: String(err.message || err) }; }
});
H('ev:upload', (id) => {
  const e = evs.find((x) => x.id === id);
  if (!e) return { ok: false };
  const busy = running.has('ev:' + id) || evQueue.includes(id);
  e.upload = true; if (!busy) e.only = 'upload';
  return ipcResume(id);
});
const ipcResume = (id) => { const e = evs.find((x) => x.id === id); if (running.has('ev:' + id) || evQueue.includes(id)) return { ok: true }; evUpdate(e, { status: 'queued', error: null }); evEnqueue(id); return { ok: true }; };
H('hf:set-token', async (token) => {
  token = String(token || '').trim();
  if (!token) { hfToken.set(''); return { ok: true, message: tr('Токен видалено.') }; }
  if (!/^hf_[A-Za-z0-9]{20,}$/.test(token)) return { ok: false, message: tr('Токен Hugging Face починається з «hf_».') };
  try {
    const who = await hf.whoami(token, { fetch: fetcher });
    hfToken.set(token);
    return { ok: true, message: tr('Токен працює: {u}.', { u: who || '?' }) + (safeStorage.isEncryptionAvailable() ? ' ' + tr('Збережено зашифрованим.') : '') };
  } catch (err) { return { ok: false, message: tr('Hugging Face не прийняв токен: {e}', { e: String(err.message || err).slice(0, 160) }) }; }
});
// журнал подій: спершу локальний events.json у папці відео, інакше - з датасету (і зберігаємо його локально)
function evValid(j) {
  if (!j || !Array.isArray(j.events)) return null;
  const s = (x, n = 2000) => (x == null ? null : String(x).slice(0, n));
  const events = j.events.filter((x) => x && Number.isFinite(Number(x.t_start_ms))).map((x) => ({
    t_start_ms: Number(x.t_start_ms), t_end_ms: Number.isFinite(Number(x.t_end_ms)) ? Number(x.t_end_ms) : null, location: s(x.location, 200), summary: s(x.summary),
    tags: Array.isArray(x.tags) ? x.tags.map((t) => s(t, 40)).slice(0, 20) : [], hp: s(x.hp, 20), importance: Number.isFinite(Number(x.importance)) ? Math.max(1, Math.min(5, Math.round(Number(x.importance)))) : null,
    heard: s(x.heard), text_seen: s(x.text_seen), frame: typeof x.frame === 'string' && /^frames\/\d{9}\.jpg$/.test(x.frame) ? x.frame : null,
  })).sort((a, b) => a.t_start_ms - b.t_start_ms);
  return { video_id: s(j.video_id, 100), model: s(j.model, 100), events };
}
// плеєр не відкриває mkv/flv/ts/avi: для перегляду - копія без перекодування в mp4 (оригінал не чіпаємо).
// Одна копія на відео за раз, з низьким пріоритетом; при виході з програми ffmpeg зупиняється (track)
const evPreviews = new Map();
function evPlayable(e) {
  if (/\.(mp4|mov|m4v|webm)$/i.test(e.source)) return Promise.resolve(e.source);
  const out = path.join(e.dir, '.preview.mp4');
  if (fs.existsSync(out)) return Promise.resolve(out);
  if (evPreviews.has(e.id)) return evPreviews.get(e.id);
  const p = (async () => {
    const r = track('evp:' + e.id);
    try {
      fs.mkdirSync(e.dir, { recursive: true });
      const job = run(tp().ffmpeg, ['-hide_banner', '-nostdin', '-y', '-i', e.source, '-map', '0:v:0', '-map', '0:a:0?', '-c', 'copy', '-movflags', '+faststart', out + '.part.mp4']);
      try { os.setPriority(job.child.pid, os.constants.priority.PRIORITY_BELOW_NORMAL); } catch { }
      r.children.add(job.child);
      const res = await job.done;
      if (res.code !== 0) { log('ev preview remux failed', res.lines.slice(-2).join(' | ')); fs.rmSync(out + '.part.mp4', { force: true }); return e.source; }
      fs.renameSync(out + '.part.mp4', out);
      // копія важить як саме відео - тримаємо лише три останні
      const old = evs.map((x) => path.join(x.dir, '.preview.mp4')).filter((f) => f !== out && fs.existsSync(f)).map((f) => [fs.statSync(f).mtimeMs, f]).sort((a, b) => b[0] - a[0]);
      for (const [, f] of old.slice(2)) try { fs.rmSync(f, { force: true }); } catch { }
      return out;
    } finally { untrack('evp:' + e.id, r); evPreviews.delete(e.id); }
  })();
  evPreviews.set(e.id, p);
  return p;
}
const evKeep = (e, j, base) => { const id = evlogs.add(e.dir, j, base); if (!e.log) { e.log = id; evlogs.activate(e.dir, id); } evUpdate(evSync(e), {}); return id; };
H('ev:events', async (id, { refresh, log: want } = {}) => {
  const e = evs.find((x) => x.id === id);
  if (!e) return { ok: false };
  evSync(e);
  let cur = e.logs.some((x) => x.id === want) ? want : e.log, j = refresh || !cur ? null : evlogs.read(e.dir, cur), got = false;
  if (!j) {
    const token = hfToken.get();
    if (token && hf.validRepo(settings.evRepo)) {
      try { j = await hf.fetchEvents(token, settings.evRepo, e.id, { fetch: fetcher }); } catch (err) { log('ev events fetch', e.id, err.message || err); }
      if (evValid(j)) { cur = evKeep(e, j, 'hugging-face'); got = true; }   // новий журнал, а не замість того, що є
    }
    if (!got && cur) j = evlogs.read(e.dir, cur);
  }
  if (j && !running.has('ev:' + id)) evThumbsLater(e, j);   // журнал з файлу чи з іншої машини може посилатись на картинки, яких тут немає
  const v = evValid(j), base = { video: pathToFileURL(await evPlayable(e)).href, frameBase: pathToFileURL(e.dir + path.sep).href, logs: e.logs, main: e.log, log: cur || null, missing: !!refresh && !got };
  return v ? { ok: true, ...v, ...base } : { ok: true, events: null, ...base };
});
// зробити основним: з нього складаються хроніка і Shorts. all - і в інших записах, де цей журнал теж є
H('ev:log-main', (id, logId, all) => {
  const list = evs.filter((e) => (e.id === id || (all && story.groupOf(e.id) === story.groupOf(id))) && evSync(e).logs.some((x) => x.id === logId && (e.id === id || evlogs.complete(x))) && e.log !== logId);
  for (const e of list) if (evlogs.activate(e.dir, logId)) { e.log = logId; delete e.redo; evUpdate(evSync(e), {}); }
  saveEvs();
  const rest = evs.filter((e) => e.id !== id && story.groupOf(e.id) === story.groupOf(id) && e.log !== logId && (e.logs || []).some((x) => x.id === logId && evlogs.complete(x))).length;
  return { ok: true, rest };
});
H('ev:log-del', (id, logId) => {
  const e = evs.find((x) => x.id === id);
  if (!e || e.log === logId) return { ok: false };
  if (running.has('ev:' + id) && e.recLog === logId) return { ok: false, message: tr('Цей журнал саме пишеться. Спершу зупиніть розпізнавання.') };
  evlogs.remove(e.dir, logId); evUpdate(evSync(e), {});
  return { ok: true };
});
H('ev:import-events', async (id) => {
  const e = evs.find((x) => x.id === id);
  if (!e) return { ok: false };
  const r = await dialog.showOpenDialog(win, { title: 'events.json', properties: ['openFile'], filters: [{ name: 'JSON', extensions: ['json'] }] });
  if (r.canceled) return { ok: false, cancelled: true };
  let j;
  try { j = JSON.parse(fs.readFileSync(r.filePaths[0], 'utf8')); } catch (err) { return { ok: false, message: tr('Це не JSON: {e}', { e: err.message }) }; }
  if (!evValid(j)) return { ok: false, message: tr('У файлі немає списку events.') };
  evSync(e);
  return { ok: true, log: evKeep(e, j, 'imported') };
});
// копія журналу у файл: повернути її можна кнопкою «Відкрити events.json…»
H('ev:log-save', async (id, logId) => {
  const e = evs.find((x) => x.id === id), j = e && evlogs.read(e.dir, logId);
  if (!j) return { ok: false };
  const r = await dialog.showSaveDialog(win, { defaultPath: path.join(settings.outDir, `${e.id}-${logId}.json`), filters: [{ name: 'JSON', extensions: ['json'] }] });
  if (r.canceled || !r.filePath) return { ok: false, cancelled: true };
  fs.writeFileSync(r.filePath, JSON.stringify(j, null, 1));
  return { ok: true, path: r.filePath };
});
H('ev:export-md', async (id, md) => {
  const e = evs.find((x) => x.id === id);
  if (!e || typeof md !== 'string') return { ok: false };
  const r = await dialog.showSaveDialog(win, { defaultPath: path.join(e.dir, `${e.id}-events.md`), filters: [{ name: 'Markdown', extensions: ['md'] }] });
  if (r.canceled || !r.filePath) return { ok: false, cancelled: true };
  fs.writeFileSync(r.filePath, md.slice(0, 5e6));
  return { ok: true, path: r.filePath };
});

// ---------------------------------------------------------------- «Проходження»: хроніка, Shorts з її моментів, розмова (story.js, clips.js)
// Проходження - усі розпізнані відео зі спільним префіксом (da_…). Поруч з папками відео - папка <префікс>_story:
// story.json (хроніка), shorts.json, chat.json (розмова); film.json - сценарій зі старих версій, його більше не робимо
// папка - поруч із записами, а не від поточної мови чи теки завантажень: інакше після зміни мови хроніка «зникла» б
const stDirs = new Map();
function stDir(g) {
  if (stDirs.has(g)) return stDirs.get(g);
  const roots = [...new Set(evs.filter((e) => story.groupOf(e.id) === g).map((e) => path.dirname(e.dir))), evRoot()].map((d) => path.join(d, g + '_story'));
  const d = roots.find((x) => fs.existsSync(path.join(x, 'story.json'))) || roots[0];
  stDirs.set(g, d);
  return d;
}
const stFile = (g, f) => path.join(stDir(g), f);
const readJsonFile = (f) => { try { return JSON.parse(fs.readFileSync(f, 'utf8')); } catch { return null; } };
syncSagas();   // до першого запуску будь-чого
const stGroups = () => sagas.filter((s) => !s.hidden).map((s) => s.id);
const okGroup = (g) => typeof g === 'string' && stGroups().includes(g);
// журнали читаємо з диска лише коли вони змінились: записів буває й 50
const stCache = new Map();
function stLog(e) {
  const f = path.join(e.dir, 'events.json');
  let st; try { st = fs.statSync(f); } catch { return null; }
  const key = st.mtimeMs + ':' + st.size, c = stCache.get(f);
  if (c && c.key === key) return c;
  const j = readJsonFile(f), v = evValid(j);
  const out = { key, events: v ? v.events : null, partial: !!(j && j.minutes_total != null && j.minutes_done < j.minutes_total), hash: v ? story.eventsHash(v.events) : null,
    // unknown: номери хвилин, де технічного не шукали; null - ніде (старіша версія, файл ззовні)
    technical: (j && Array.isArray(j.technical) && j.technical) || [], unknown: j && Array.isArray(j.technical_unknown) ? j.technical_unknown : null };
  stCache.set(f, out);
  return out;
}
const stEvents = (id) => { const e = evs.find((x) => x.id === id), c = e && stLog(e); return c ? c.events : null; };
// назва гри - та, з якою записи готувались (у налаштуваннях уже може бути інша гра)
const stGames = new Map();
function stGame(g) {
  const s = sagas.find((x) => x.id === g);
  // назву гри виправили вже після хроніки - прочитані журнали лишаються зі старою, щоб не платити за них удруге
  if (s && s.game != null) return (s.digestGame != null ? s.digestGame : s.game) || null;
  if (!stGames.has(g)) for (const e of evs.filter((x) => story.groupOf(x.id) === g)) { const m = readJsonFile(path.join(e.dir, 'manifest.json')); if (m) { stGames.set(g, m.game || null); break; } }
  return stGames.has(g) ? stGames.get(g) : settings.evGame || null;
}
// готові - розпізнані до кінця; ті, що ще в роботі чи зупинені посередині, до хроніки не беремо
function stVideos(g) {
  const ready = [], waiting = [];
  for (const e of evs.filter((x) => story.groupOf(x.id) === g).sort(story.byOrder)) {
    const c = stLog(e);
    if (c && c.events && c.events.length && !c.partial && !(e.status === 'recognizing' && e.recLog === e.log)) ready.push({ id: e.id, events: c.events, hash: c.hash, duration_ms: Math.round((e.duration || 0) * 1000), source: e.source, dir: e.dir });
    else waiting.push(e.id);
  }
  return { ready, waiting };
}
// ---- технічні моменти запису (tech.js): що вирізати, пошук моделлю в старих журналах, копія без них
// картинка запису: найважливіша подія, до якої є кадр
const coverCache = new Map();
function evCover(e) {
  const c = stLog(e); if (!c || !c.events) return null;
  const k = c.key, was = coverCache.get(e.id); if (was && was.k === k && (was.f ? fs.existsSync(was.f) : Date.now() - was.at < 30e3)) return was.f && pathToFileURL(was.f).href;
  const x = c.events.filter((v) => v.frame).sort((a, b) => (b.importance || 0) - (a.importance || 0)).slice(0, 40).map((v) => path.join(e.dir, String(v.frame))).find((f) => f.startsWith(e.dir) && fs.existsSync(f)) || null;
  coverCache.set(e.id, { k, f: x, at: Date.now() }); return x && pathToFileURL(x).href;
}
const techFile = (e) => path.join(e.dir, 'tech.json');
const durMs = (e) => Math.round((e.duration || 0) * 1000);
// tech.json: { scan: { items } - окремий пошук моделлю, user: { items, base } - правки, out: { file, key, ms, cut_ms } }
// known - модель перевірила весь запис (підозрілі місця, якщо окремим пошуком)
function techOf(e) {
  const u = readJsonFile(techFile(e)) || {}, c = stLog(e), found = tech.merge([...((c && c.technical) || []), ...((u.scan && u.scan.items) || [])]);
  const items = tech.fromUser(tech.combine(found, u.user), durMs(e)), o = u.out && fs.existsSync(u.out.file) ? u.out : null;
  return { items, found, known: !!u.scan || !!(c && c.unknown && !c.unknown.length), partial: !c || !c.events || c.partial, out: o, fresh: !!o && o.key === tech.keyOf(items, sizeOf(e.source)) };
}
const techSave = (e, patch) => writeAtomic(techFile(e), JSON.stringify({ ...(readJsonFile(techFile(e)) || {}), ...patch }, null, 1));
const techSkip = (g) => new Map(evs.filter((e) => story.groupOf(e.id) === g).map((e) => [e.id, tech.ranges(techOf(e).items)]));
const techInfo = (e) => { const t = techOf(e), on = tech.active(t.items); return { id: e.id, known: t.known, n: on.length, ms: on.reduce((a, x) => a + x.e - x.s, 0), sec: e.duration || 0, clean: t.fresh, state: techState.get(e.id) || null }; };
const techState = new Map(), techQueue = []; let techBusy = false;
function techActive(id) { return running.has('tech:' + id) || techQueue.some((x) => x.id === id); }
function techUpdate(id, patch) { const s = { ...(techState.get(id) || { id }), ...patch }; techState.set(id, s); send('tech', s); }
function techStop(id) {
  const i = techQueue.findIndex((x) => x.id === id); if (i >= 0) { techQueue.splice(i, 1); techUpdate(id, { busy: false, stage: null }); const e = evs.find((x) => x.id === id); if (e) techRenameLater(e); }
  const r = running.get('tech:' + id); if (r) { r.stopped = true; r.abort.abort(); for (const k of r.children) killTree(k); }
}
async function techPump() {
  if (techBusy) return;
  techBusy = true;
  try { for (let j; (j = techQueue.shift());) { const e = evs.find((x) => x.id === j.id); if (e) await techRun(e, j); } } finally { techBusy = false; }
}
// назва зібраного відео - та, що у списку: своя, інакше з хроніки, інакше як в оригіналу. YouTube бере назву відео саме з імені файла
const techName = (e) => {
  const d = ((readJsonFile(stFile(story.groupOf(e.id), 'story.json')) || {}).digests || []).find((x) => x.id === e.id);
  return [(readJsonFile(techFile(e)) || {}).name, d && d.title].find((n) => n && clips.fileName(n) !== 'Short') || path.basename(e.source).replace(/\.[^.]+$/, '');
};
function techFileName(e, dir) {
  const u = readJsonFile(techFile(e)) || {}, own = u.out && u.out.file ? path.basename(u.out.file) : null, g = story.groupOf(e.id);
  const taken = new Set(evs.filter((x) => x !== e && story.groupOf(x.id) === g).map((x) => { const o = (readJsonFile(techFile(x)) || {}).out; return o && o.file ? path.basename(o.file) : null; }).filter(Boolean));
  return clips.freeName(dir, techName(e), own, taken);
}
// зібраний файл зветься так, як запис у списку. -> нова назва або null, якщо файл зайнятий
function techRename(e) {
  const o = (readJsonFile(techFile(e)) || {}).out; if (!o || !o.file || !fs.existsSync(o.file)) return '';
  const dir = path.dirname(o.file), to = path.join(dir, techFileName(e, dir));
  if (to !== o.file) { try { fs.renameSync(o.file, to); } catch { return null; } techSave(e, { out: { ...o, file: to } }); }
  return path.basename(to);
}
// назву змінили під час завдання: файл отримує її, щойно воно скінчилось
const techRenameLater = (e) => { try { if ((readJsonFile(techFile(e)) || {}).late) { if (techRename(e) === null) log('tech', e.id, 'rename: the file is busy'); techSave(e, { late: undefined }); } } catch (x) { log('tech', e.id, 'rename', x.message); } };
// відео зібралось раніше, ніж хроніка дала запису назву: файл ще зветься як оригінал. Названого вже не чіпаємо
function techNamed(g) {
  for (const e of evs) { const o = story.groupOf(e.id) === g && !techActive(e.id) && (readJsonFile(techFile(e)) || {}).out;
    if (o && o.file && path.basename(o.file) === clips.fileName(path.basename(e.source).replace(/\.[^.]+$/, '')) + '.mp4') try { techRename(e); } catch (x) { log('tech', e.id, 'rename', x.message); } }
}
// назва запису: її видно у списку, і так само зветься зібране відео. Порожня - як було
H('ev:name', (id, name) => {
  const e = evs.find((x) => x.id === id); if (!e) return { ok: false };
  if (sagaOffline(story.groupOf(id))) return { ok: false, message: offlineText() };
  const u = readJsonFile(techFile(e)) || {}, was = u.name; name = String(name || '').replace(/[\x00-\x1f\s]+/g, ' ').trim().slice(0, 100);
  fs.mkdirSync(e.dir, { recursive: true });   // запис ще в черзі - своєї теки не має
  techSave(e, { name: name || undefined, ...(techActive(id) ? { late: true } : {}) });
  if (!techActive(id) && techRename(e) === null) { techSave(e, { name: was }); return { ok: false, message: tr('Файл зараз зайнятий іншою програмою. Закрийте її і спробуйте ще раз.') }; }
  return { ok: true, name };
});
async function techRun(e, { scan, build }) {
  const g = story.groupOf(e.id), r = track('tech:' + e.id);
  let last = 0; const prog = (stage, done, total) => { if (Date.now() - last < 400 && done < total) return; last = Date.now(); techUpdate(e.id, { stage, done, total, wait: null }); };
  try {
    if (!fs.existsSync(e.source)) throw new Error(tr('Файл відео не знайдено: {f}', { f: path.basename(e.source) }));
    let t = techOf(e);
    if (!t.known && scan) {
      const c = stLog(e), usage = {};
      // стан міг змінитись, поки чекали в черзі: за одні й ті самі хвилини двічі не платимо
      if (t.partial || ['queued', 'extracting', 'recognizing'].includes(e.status)) throw new Error(tr('Спершу розпізнайте запис до кінця.'));
      if (sagaTarget(g).mode === 'agy') await agyCheck();
      if (!sagaReady(g)) throw new Error(sagaNotReady(g));
      techUpdate(e.id, { stage: 'read', done: 0, total: 0 });
      const wait = { onWait: (sec) => techUpdate(e.id, { wait: sec ? Date.now() + sec * 1000 : null }), usage };
      const items = await ai.scanTechnical({ ...stAi(g, r, wait), dir: e.dir, source: e.source, events: (c && c.events) || [], unknown: (c && c.unknown) || null, textAi: (stTextReady(g) ? stTextAi : stAi)(g, r, wait), onProgress: (d, n) => prog('scan', d, n) });
      log('tech', e.id, 'found', items.length);
      techSave(e, { scan: { items, at: Date.now() } });
      t = techOf(e);
    }
    let done = null;
    if (build && !t.known && !t.items.length) throw new Error(tr('Технічні моменти в цьому записі ще не шукали.'));
    if (build && !tech.active(t.items).length) done = 'none';
    else if (build && !t.fresh) {
      const size = sizeOf(e.source), key = tech.keyOf(t.items, size), dir = path.join(stDir(g), 'clean');
      fs.mkdirSync(dir, { recursive: true });
      // шматки відео + готовий файл + звук без стиснення
      const need = size * 2.05 + (e.duration || 0) * 96e3 * (await tech.probe(tp().ffprobe, e.source)).channels, free = freeBytes(dir);
      if (free != null && free < need) throw new Error(tr('Замало місця на диску: потрібно тимчасово {need}, вільно {free}.', { need: fmtGB(need), free: fmtGB(free) }));
      techUpdate(e.id, { stage: 'build', done: 0, total: 100 });
      const out = await tech.build({ ffmpeg: tp().ffmpeg, ffprobe: tp().ffprobe, work: path.join(dir, '.' + e.id + '.tmp'), signal: r.abort.signal, register: (k) => r.children.add(k), onProgress: (x) => prog('build', Math.round(x * 100), 100) }, e.source, t.items, path.join(dir, '.' + e.id + '.done.mp4'));
      // назву обираємо аж тепер: поки збиралось, її могли змінити або зайняти іншим записом
      const was = (readJsonFile(techFile(e)) || {}).out; let file;
      for (let i = 0; ; i++) {
        file = path.join(dir, techFileName(e, dir));
        try { fs.renameSync(out.file, file); break; } catch { if (i > 6) { fs.rmSync(out.file, { force: true }); throw new Error(tr('Файл зараз зайнятий іншою програмою. Закрийте її і спробуйте ще раз.')); } await new Promise((z) => setTimeout(z, 300)); }
      }
      techSave(e, { out: { file, key, ms: out.ms, cut_ms: out.cut_ms, at: Date.now() }, late: undefined });
      if (was && was.file && was.file.toLowerCase() !== file.toLowerCase()) { try { fs.rmSync(was.file, { force: true }); } catch { } }   // попередня збірка під старою назвою; у Windows великі й малі літери - той самий файл
      log('tech', e.id, 'clean copy', out.ms, 'cut', out.cut_ms);
      done = 'built';
    } else if (build) done = 'built';
    techUpdate(e.id, { busy: false, stage: null, error: null, wait: null, result: done || (scan ? 'scanned' : null) });
  } catch (err) {
    const stopped = r.stopped || err instanceof ai.Stop || err instanceof tech.Stop;
    if (!stopped) log('tech', e.id, 'error', err.stack || err);
    techUpdate(e.id, { busy: false, stage: null, wait: null, result: null, error: stopped ? null : String(err.message || err) });
  } finally { untrack('tech:' + e.id, r); techRenameLater(e); }
}
H('tech:get', (id) => {
  const e = evs.find((x) => x.id === id); if (!e) return { ok: false };
  const t = techOf(e), { mode, model } = sagaTarget(story.groupOf(id));
  return { ok: true, id, items: t.items, known: t.known, partial: t.partial, clean: t.out && { url: pathToFileURL(t.out.file).href, name: path.basename(t.out.file), ms: t.out.ms, fresh: t.fresh }, duration: durMs(e), sec: e.duration || 0, mode, model, state: techState.get(id) || null };
});
H('tech:save', (id, items) => { const e = evs.find((x) => x.id === id); if (!e || !fs.existsSync(e.dir)) return { ok: false }; techSave(e, { user: { items: tech.fromUser(items, durMs(e) || null), base: techOf(e).found } }); return { ok: true, fresh: techOf(e).fresh }; });
// ids: [id]; scan - можна платно шукати там, де журнал про це не знає; build - зібрати копію
H('tech:run', (ids, { scan, build } = {}) => {
  let n = 0;
  for (const id of Array.isArray(ids) ? ids : []) {
    const e = evs.find((x) => x.id === id);
    if (!e || techActive(id)) continue;
    if (sagaOffline(story.groupOf(id))) return { ok: false, message: offlineText() };
    if (['queued', 'extracting', 'recognizing'].includes(e.status)) { if (ids.length === 1) return { ok: false, message: tr('Зачекайте завершення поточної обробки.') }; continue; }
    techQueue.push({ id, scan: !!scan, build: !!build }); techUpdate(id, { busy: true, stage: 'queued', done: 0, total: 0, error: null, result: null, wait: null }); n++;
  }
  techPump();
  return { ok: true, n };
});
// програму закрили посеред збірки: тимчасові шматки важать як саме відео
setTimeout(() => { for (const s of sagas) { const d = path.join(stDir(s.id), 'clean'); fs.promises.readdir(d).then((l) => { for (const f of l) if (/^\..+\.(tmp|done\.mp4)$/.test(f) && !techActive(f.slice(1).replace(/\.(tmp|done\.mp4)$/, ''))) fs.promises.rm(path.join(d, f), { recursive: true, force: true }).catch(() => {}); }).catch(() => {}); } }, 5000);
H('tech:stop', (id) => { techStop(id); return { ok: true }; });
H('tech:youtube', async (id) => {
  const e = evs.find((x) => x.id === id), t = e && techOf(e); if (!t || !t.out) return { ok: false, message: tr('Файлу зараз немає на місці.') };
  const st = readJsonFile(stFile(story.groupOf(id), 'story.json')), d = st && (st.digests || []).find((x) => x.id === id);
  await toYouTube(t.out.file, d ? [(readJsonFile(techFile(e)) || {}).name || d.title, d.summary].filter(Boolean).join('\n\n') : ''); return { ok: true, text: !!d };
});
H('tech:show', (id) => { const e = evs.find((x) => x.id === id), t = e && techOf(e); if (t && t.out) shell.showItemInFolder(t.out.file); return { ok: !!(t && t.out) }; });

const stLang = () => settings.stLang || I18N.lang();
const stState = new Map();   // група -> що зараз робиться або чим скінчилось
function stUpdate(g, patch) { const s = { ...(stState.get(g) || { group: g }), ...patch }; stState.set(g, s); send('story', s); }
const stFresh = (st, ready) => { const mine = new Set(evs.map((e) => e.id)); const have = new Map(((st && st.videos) || []).map((v) => [v.id, v.hash])); return ready.filter((v) => have.get(v.id) !== v.hash).length + [...have.keys()].filter((id) => !mine.has(id)).length; };
const stSources = (g) => new Map(evs.filter((e) => story.groupOf(e.id) === g).map((e) => [e.id, e.source]));
const stDurations = (g) => new Map(evs.filter((e) => story.groupOf(e.id) === g && e.duration).map((e) => [e.id, Math.round(e.duration * 1000)]));
function stAi(g, r, extra = {}) {
  const { url, model, mode } = sagaTarget(g);
  return {
    dir: stDir(g), url, model, key: mode === 'agy' ? '' : aiKey.get(mode), ...(mode === 'agy' ? { agy: agyFor(model) } : {}), lang: stLang(), game: stGame(g), hint: (sagaBy(g) || {}).hint || '', fetch: fetcher, signal: r.abort.signal, ffmpeg: tp().ffmpeg, ffprobe: tp().ffprobe,
    log: (...a) => log('story', g, ...a), register: (k) => r.children.add(k),
    onUsage: (u) => usageLog.record({ s: 'events', mode, job: 'story:' + g, model, tin: u.prompt, tout: u.completion, usd: u.cost }),
    onWait: (sec) => stUpdate(g, { wait: sec ? Date.now() + sec * 1000 : null }), ...extra,
  };
}
// Текст (хроніка, Shorts, розмова): у режимі «OpenRouter + Claude» пише Claude Code, в Antigravity - найсильніша модель плану
const stByClaude = (g) => sagaTarget(g).way === 'claude';
function stTextAi(g, r, extra = {}) {
  const t = sagaTarget(g);
  if (t.mode === 'agy') {
    const m = agyTextModel(t.model), model = 'antigravity:' + agy.family(m || '').replace(/-(xhigh|high|medium|low)$/, '');
    return { ...stAi(g, r), model, agy: { ...agyFor(t.model), model: m }, onUsage: (u) => usageLog.record({ s: 'events', mode: 'agy', job: 'story:' + g, model, tin: u.prompt, tout: u.completion, usd: 0 }), ...extra };
  }
  if (!stByClaude(g)) {   // OpenRouter: текст може писати інша модель, відео й далі дивиться та, що закріплена за сагою
    const model = t.textModel; if (!model) return stAi(g, r, extra);
    return { ...stAi(g, r), model, onUsage: (u) => usageLog.record({ s: 'events', mode: t.mode, job: 'story:' + g, model, tin: u.prompt, tout: u.completion, usd: u.cost }), ...extra };
  }
  const m = agent.MODELS.includes(settings.stClaudeModel) ? settings.stClaudeModel : '', model = 'claude-code' + (m ? ':' + m : '');
  return { ...stAi(g, r), model, agent: { exe: agent.find(), model: m },
    onUsage: (u) => usageLog.record({ s: 'events', mode: 'claude', job: 'story:' + g, model, tin: u.prompt, tout: u.completion, usd: 0 }), ...extra };
}
let agentApiKey = false;   // у Claude Code увійшли ключем API - тоді платили б за кожен запит, а не підпискою
const stTextReady = (g) => (sagaTarget(g).mode === 'agy' ? agySt.loggedIn && !!agyTextModel(sagaTarget(g).model) : stByClaude(g) ? !!agent.find() && !agentApiKey : aiReady(sagaTarget(g).mode));
const stTextNotReady = (g) => (sagaTarget(g).mode === 'agy' ? tr('Antigravity ще не підключено: відкрийте сагу, вгорі буде наступний крок.') : stByClaude(g) ? agentApiKey ? tr('У Claude Code вхід виконано з ключем API: запити оплачуватимуться окремо, а не підпискою. Увійдіть з обліковим записом Claude.') : tr('Claude Code не знайдено. Встановіть його або виберіть інший режим.') : aiNotReady(sagaTarget(g).mode));
// вікно терміналу з офіційною командою: і встановлення, і вхід користувач бачить і підтверджує сам
async function agentWindow(name, lines) {
  if (process.platform !== 'win32') return { ok: false, message: tr('Доступно лише у Windows.') };
  const f = path.join(HOME, name + '.cmd');
  fs.writeFileSync(f, ['@echo off', 'chcp 65001 >nul', ...lines, 'echo.', 'pause'].join('\r\n') + '\r\n');
  const err = await shell.openPath(f);
  return err ? { ok: false, message: err } : { ok: true };
}
// ---- стан режиму: один рядок «що працює» і один наступний крок, якщо чогось бракує
const modelNice = (m) => (/gemini/.test(m) ? agy.nice(m) : String(m).split('/').pop());
async function wayStatus(way, model, force, textModel) {
  const v = modelNice(model), step = (text, btn, act) => ({ way, model, ready: false, text: false, step: { text, btn, act } });
  if (way === 'agy') {
    const a = await agyCheck(force);
    if (!a.installed) return step(tr('Крок 1 з 3. Встановіть Antigravity CLI: відкриється вікно з офіційним встановленням від Google.') + (a.error ? ' ' + a.error : ''), tr('Встановити'), 'agy:install');
    if (a.old) return step(tr('Ваш Antigravity ({v}) застарий і не вміє дивитись відео. Оновіть його.', { v: a.version }), tr('Оновити'), 'agy:update');
    if (!a.loggedIn) return step(tr('Крок 2 з 3. Увійдіть в Antigravity: відкриється вікно, а потім браузер зі сторінкою Google. Clean Video вашого пароля не бачить.'), tr('Увійти'), 'agy:login');
    if (!a.models.length) return step(tr('Antigravity не дав списку моделей: {e}', { e: a.error || '?' }), tr('Перевірити'), 'check');
    const m = agy.pick(a.models, model), tm = agyTextModel(model);
    if (!m) return { way, model, ready: false, text: true, again: true, line: tr('Хроніку пише {t} за вашою підпискою Google. Нові відео в цьому режимі не розпізнати: на вашому плані немає {m}. Вона є на платному плані.', { t: agy.nice(tm), m: v }) };
    if (!agyTested(model)) {
      const t = agyTest(model), bad = t && !t.video;
      return { ...step(bad ? tr('{m} через Antigravity не побачив пробного відео. Спробуйте ще раз пізніше або виберіть режим OpenRouter.', { m: v }) : tr('Крок 3 з 3. Перевіримо, чи {m} через Antigravity справді бачить і чує відео: 6 секунд, до хвилини часу.', { m: v }), tr('Перевірити'), 'agy:test'), text: true };
    }
    return { way, model, ready: true, text: true, line: tr('Усе за підпискою Google: відео дивиться й хроніку пише {m}.', { m: v }) + (agyTest(model).sound ? '' : ' ' + tr('Звуку під час перевірки не почув, тож діалоги може пропускати.')) };
  }
  if (way === 'server') return aiReady('server') ? { way, model, ready: true, text: true, line: tr('Відео дивиться й хроніку пише {m} на вашому сервері.', { m: v }) } : step(tr('Вкажіть адресу свого сервера.'), tr('Відкрити налаштування'), 'settings');
  if (!aiReady('openrouter')) return step(way === 'claude' ? tr('Крок 1. Відео дивиться OpenRouter: збережіть його ключ у налаштуваннях.') : tr('Збережіть ключ OpenRouter у налаштуваннях.'), tr('Відкрити налаштування'), 'settings');
  if (way !== 'claude' && textModel) return { way, model, ready: true, text: true, line: tr('Відео дивиться {m}, хроніку пише {t}. Обидві через OpenRouter, платите за кожен запит.', { m: v, t: modelNice(textModel) }) };
  if (way !== 'claude') return { way, model, ready: true, text: true, line: tr('Відео дивиться й хроніку пише {m} через OpenRouter, платите за кожен запит.', { m: v }) };
  const c = await agent.status(); agentApiKey = !!c.apiKey;
  const st = (text, btn, act) => ({ ...step(text, btn, act), ready: true });   // відео розпізнавати вже можна
  if (!c.installed) return st(tr('Крок 1 з 2. Claude Code ще не встановлено. Потрібна підписка Pro або вища. Відкриється вікно з офіційним встановленням від Anthropic.') + (c.error ? ' ' + c.error : ''), tr('Встановити'), 'agent:install');
  if (!c.loggedIn) return st(tr('Крок 2 з 2. Увійдіть у Claude Code: відкриється вікно, а потім браузер зі сторінкою Claude. Clean Video вашого пароля не бачить.'), tr('Увійти'), 'agent:login');
  if (c.apiKey) return st(tr('У Claude Code вхід виконано з ключем API: запити оплачуватимуться окремо, а не підпискою. Увійдіть з обліковим записом Claude.'), tr('Увійти'), 'agent:login');
  return { way, model, ready: true, text: true, line: tr('Відео дивиться {m} через OpenRouter (платно). Хроніку пише Claude за вашою підпискою.', { m: v }) };
}
H('way:status', async (g, force) => { if (!okGroup(g)) return { ok: false }; const t = sagaTarget(g); return { ok: true, ...(await wayStatus(t.way, t.model, !!force, t.textModel)) }; });
// для нової саги й налаштувань: режим за замовчуванням
H('way:default', async (way, force, model) => (WAYS.includes(way) ? { ok: true, ...(await wayStatus(way, String(model || '') || (way === 'server' ? aiTarget('server').model : aiTarget('openrouter').model), !!force)), families: way === 'agy' ? agy.families(agySt.models) : [] } : { ok: false }));
const sagaBusy = (g) => evs.some((e) => story.groupOf(e.id) === g && (running.has('ev:' + e.id) || evQueue.includes(e.id) || techActive(e.id))) || running.has('st:' + g) || running.has('stc:' + g);
H('saga:way', (g, way) => {
  const s = sagaBy(g); if (!s || s.mode === 'server' || !['agy', 'claude', 'openrouter'].includes(way)) return { ok: false };
  if (sagaBusy(g)) return { ok: false, message: tr('Спершу зупиніть завдання цієї саги.') };
  s.way = settings.way = way; saveSagas(); saveSettings();
  return { ok: true };
});
// хто пише хроніку, Shorts і відповіді в режимі OpenRouter; порожньо - та сама модель, що дивиться відео
H('saga:text-model', (g, model) => {
  const s = sagaBy(g), m = String(model || '').trim(); if (!s || s.mode === 'server') return { ok: false };
  if (m && !/^[\w.-]+\/[\w.:-]+$/.test(m)) return { ok: false, message: tr('Назва моделі має бути як на openrouter.ai, напр. anthropic/claude-opus-5.6.') };
  if (running.has('st:' + g) || running.has('stc:' + g)) return { ok: false, message: tr('Спершу зупиніть завдання цієї саги.') };
  if (m && m !== s.model) s.textModel = m; else delete s.textModel;
  saveSagas(); return { ok: true };
});
let agyTesting = null;
H('agy:test', (model) => {
  if (agyTesting) return agyTesting;
  agyTesting = (async () => {
    const r = track('agy-test');
    try {
      await agyCheck(true);
      const t = agyFor(model); if (!t.model) return { ok: false, message: tr('На вашому плані Google немає {m}.', { m: agy.nice(model) }) };
      const x = await agy.test(t, tp().ffmpeg, { signal: r.abort.signal });
      agyLog('test', t.model, JSON.stringify(x));
      settings.agyTests = { ...(settings.agyTests || {}), [agy.family(model)]: { ...x, version: agySt.version, at: Date.now() } }; saveSettings();
      return { ok: true, ...x };
    } catch (e) { agyLog('test error', e.message); return { ok: false, message: String(e.message || e), kind: e.kind }; } finally { untrack('agy-test', r); agyTesting = null; }
  })();
  return agyTesting;
});
H('agy:install', () => agentWindow('install-antigravity', ['title Antigravity CLI', 'powershell -NoProfile -ExecutionPolicy Bypass -Command "irm https://antigravity.google/cli/install.ps1 | iex"']));
for (const [ch, cmd] of [['agy:login', 'login'], ['agy:update', 'update']]) H(ch, () => {
  const exe = agy.find();
  return exe ? agentWindow('antigravity-' + cmd, ['title Antigravity CLI', 'set GEMINI_API_KEY=', `"${exe.replace(/%/g, '%%')}" ${cmd}`]) : { ok: false, message: tr('Antigravity не знайдено.') };
});
setTimeout(() => { if (sagas.some((s) => !s.hidden && wayOf(s) === 'agy')) agyCheck().catch(() => {}); }, 3000);
H('agent:install', () => agentWindow('install-claude-code', ['title Claude Code', 'winget install --id Anthropic.ClaudeCode -e --source winget']));
H('agent:login', () => {
  const exe = agent.find();
  return exe ? agentWindow('login-claude-code', ['title Claude Code', 'set ANTHROPIC_API_KEY=', `"${exe.replace(/%/g, '%%')}" auth login --claudeai`]) : { ok: false, message: tr('Claude Code не знайдено. Встановіть його або виберіть інший режим.') };
});
// одне завдання на проходження за раз: хроніка, сценарій або склейка
async function stTask(g, task, fn) {
  if (sagaOffline(g)) return { ok: false, message: offlineText() };
  if (running.has('st:' + g)) return { ok: false, message: tr('Зачекайте: ще триває попереднє завдання.') };
  const r = track('st:' + g);
  fs.mkdirSync(stDir(g), { recursive: true });
  stUpdate(g, { task, busy: true, error: null, wait: null, stage: null, done: 0, total: 0, usage: null, eta: null });
  try {
    const out = await fn(r);
    stUpdate(g, { busy: false, wait: null });
    return { ok: true, ...(out || {}) };
  } catch (err) {
    const stopped = r.stopped || err instanceof ai.Stop;
    if (!stopped) log('story', g, task, 'error', err.stack || err);
    stUpdate(g, { busy: false, wait: null, error: stopped ? null : String(err.message || err) });
    return stopped ? { ok: false, stopped: true } : { ok: false, message: String(err.message || err), kind: err.kind };
  } finally { untrack('st:' + g, r); }
}
const sagaName = (s, title) => s.name || title || (s.folder && path.basename(s.folder)) || s.id;
H('st:list', () => { if (sagas.some((s) => s.game == null || s.language == null)) syncSagas(); return stList(); });
const stList = () => ({ ok: true, list: sagas.filter((s) => !s.hidden).map((s) => {
  const g = s.id, mine = evs.filter((e) => story.groupOf(e.id) === g), { ready, waiting } = stVideos(g), st = readJsonFile(stFile(g, 'story.json')), title = st && st.overall ? st.overall.title : null;
  return { group: g, way: sagaTarget(g).way, game: s.game || null, todo: evTodo(g).length, best: st && st.overall && Array.isArray(st.overall.top) ? st.overall.top.length : 0, cover: mine.slice().sort((a, b) => b.id.localeCompare(a.id)).reduce((a, e) => a || evCover(e), null), name: sagaName(s, title), folder: s.folder || null, model: sagaTarget(g).model, total: mine.length, ready: ready.length, waiting: waiting.length, minutes: Math.round(mine.reduce((a, e) => a + (e.duration || 0), 0) / 60),
    busy: mine.filter((e) => ['queued', 'extracting', 'recognizing', 'uploading'].includes(e.status)).length, failed: mine.filter((e) => e.status === 'error').length, title, fresh: stFresh(st, ready), newFiles: sagaFresh(s).length, createdAt: s.createdAt || 0, state: stState.get(g) || null };
}).sort((a, b) => b.createdAt - a.createdAt) });
H('st:get', (g) => {
  if (!okGroup(g)) return { ok: false };
  const { ready, waiting } = stVideos(g), st = readJsonFile(stFile(g, 'story.json'));
  const saga = sagaBy(g), todo = evTodo(g);
  return { ok: true, group: g, name: sagaName(saga, st && st.overall && st.overall.title), saga: { name: saga.name, folder: saga.folder || null, folderOk: !!(saga.folder && fs.existsSync(saga.folder)), game: saga.game || '', language: saga.language || '', hint: saga.hint || '' },
    newFiles: sagaFresh(saga).length, way: sagaTarget(g).way, todo: { n: todo.length, ids: todo.map((e) => e.id), unknown: todo.filter((e) => !e.duration).length, sec: todo.reduce((a, e) => a + (e.duration || 0), 0), model: sagaTarget(g).model, mode: sagaTarget(g).mode, textModel: sagaTarget(g).textModel }, covers: Object.fromEntries(evs.filter((e) => story.groupOf(e.id) === g).map((e) => [e.id, evCover(e)]).filter(([, c]) => c)),
    ready: ready.map((v) => v.id), waiting, tech: evs.filter((e) => ready.some((v) => v.id === e.id)).map(techInfo), story: st && st.overall ? stFull(g) : null, fresh: stFresh(st, ready), shorts: stShortsView(g), have: [...stHave(g)], names: Object.fromEntries(evs.filter((e) => story.groupOf(e.id) === g).map((e) => [e.id, (readJsonFile(techFile(e)) || {}).name]).filter(([, n]) => n)), chat: readJsonFile(stFile(g, 'chat.json')) || [],
    frames: Object.fromEntries(evs.filter((e) => story.groupOf(e.id) === g).map((e) => [e.id, pathToFileURL(e.dir + path.sep).href])), dir: stDir(g), lang: stLang(), state: stState.get(g) || null };
});
// again - нічого нового немає, але користувач хоче інший текст: модель перечитує всі журнали
// «Обробити» новий запис: розпізнати -> зібрати відео для YouTube без технічних моментів -> дописати хроніку.
// Хроніку лише дописуємо; першу складає сам користувач
function evFlow(e) {
  delete e.flow; saveEvs();
  const g = story.groupOf(e.id);
  if (!techActive(e.id)) { techQueue.push({ id: e.id, scan: true, build: true }); techUpdate(e.id, { busy: true, stage: 'queued', done: 0, total: 0, error: null, result: null, wait: null }); techPump(); }
  stAppendSoon(g);
}
const stAppendT = new Map(), stHeld = new Set();
// зупинили щось у сазі - хроніка сама не дописується, доки знову не натиснуть «Обробити»
function stHold(g) { clearTimeout(stAppendT.get(g)); stAppendT.delete(g); stHeld.add(g); }
function stAppendSoon(g, tries = 0) {
  clearTimeout(stAppendT.get(g)); stAppendT.delete(g);
  const st = readJsonFile(stFile(g, 'story.json'));
  if (!okGroup(g) || !st || !st.overall || st.lang !== stLang() || stHeld.has(g) || tries > 240) return;
  // ще обробляються інші записи цього ж завдання або пишеться інше - допишемо все разом трохи згодом
  const wait = evs.some((e) => story.groupOf(e.id) === g && e.flow && (running.has('ev:' + e.id) || evQueue.includes(e.id))) || running.has('st:' + g);
  if (wait) return void stAppendT.set(g, setTimeout(() => stAppendSoon(g, tries + 1), process.env.CV_WATCH_MS ? 300 : 15e3));
  if (!stFresh(st, stVideos(g).ready)) return;
  stBuild(g, false).then((r) => { if (r.ok) techNamed(g); send('story-changed', g); if (r.ok) toast(tr('Хроніку саги «{n}» дописано.', { n: sagaTitle(sagaBy(g)) })); else if (r.message) toast(tr('Хроніку не дописано: {e}', { e: r.message }), 'bad'); }).catch((err) => log('story', g, 'append', err.stack || err));
}
H('st:build', (g, again) => stBuild(g, again));
async function stBuild(g, again) {
  if (!okGroup(g)) return { ok: false };
  await sagaWarm(g);
  if (!stTextReady(g)) return { ok: false, message: stTextNotReady(g) };
  return stTask(g, 'build', async (r) => {
    const { ready } = stVideos(g);
    const st = await story.build(stTextAi(g, r, { videos: ready, known: evs.filter((e) => story.groupOf(e.id) === g).map((e) => e.id), again: again === true, onProgress: (p) => stUpdate(g, { stage: p.stage, done: p.done, total: p.total, usage: { ...p.usage } }) }));
    log('story', g, 'chronicle of', st.videos.length, 'videos', JSON.stringify(st.usage));
    stUpdate(g, { usage: st.usage });
  });
}
H('st:chat', async (g, q) => {
  if (okGroup(g)) await sagaWarm(g);
  q = String(q || '').trim().slice(0, 3000);
  if (!okGroup(g) || !q) return { ok: false };
  if (!stTextReady(g)) return { ok: false, message: stTextNotReady(g) };
  const st = readJsonFile(stFile(g, 'story.json'));
  if (!st || !st.overall) return { ok: false, message: tr('Спершу складіть хроніку.') };
  if (running.has('stc:' + g)) return { ok: false, message: tr('Зачекайте на відповідь.') };
  const r = track('stc:' + g);
  try {
    const hist = readJsonFile(stFile(g, 'chat.json')) || [];
    const out = await story.chat({ ...stTextAi(g, r), onWait: null }, st, stEvents, hist, q);
    hist.push({ role: 'user', text: q, at: Date.now() }, { role: 'model', text: out.answer, usd: out.usage.cost, at: Date.now() });
    writeAtomic(stFile(g, 'chat.json'), JSON.stringify(hist.slice(-200), null, 1));
    return { ok: true, chat: hist };
  } catch (err) {
    if (r.stopped || err instanceof ai.Stop) return { ok: false, stopped: true };
    log('story', g, 'chat error', err.stack || err);
    return { ok: false, message: String(err.message || err), kind: err.kind };
  } finally { untrack('stc:' + g, r); }
});
H('st:chat-clear', (g) => { if (okGroup(g)) fs.rmSync(stFile(g, 'chat.json'), { force: true }); return { ok: true }; });
H('st:stop', (g) => {
  stHold(g);
  const r = running.get('st:' + g);
  if (r) { r.stopped = true; r.abort.abort(); for (const k of r.children) killTree(k); }
  return { ok: true };
});
H('st:play', async (id) => {
  const e = evs.find((x) => x.id === id);
  if (!e || !fs.existsSync(e.source)) return { ok: false, message: tr('Файл відео не знайдено: {f}', { f: e ? path.basename(e.source) : id }) };
  return { ok: true, url: pathToFileURL(await evPlayable(e)).href };
});
// ---------------- Shorts: shorts.json поруч з хронікою, готові mp4 - у підпапці Shorts
const stShortsDir = (g) => path.join(stDir(g), 'Shorts');
const stShorts = (g) => { const j = readJsonFile(stFile(g, 'shorts.json')); return j && Array.isArray(j.items) ? j : { v: 1, items: [] }; };
// хроніка разом з моментами, які знайшли за описом користувача (found.json)
const stFound = (g) => { const j = readJsonFile(stFile(g, 'found.json')); return j && Array.isArray(j.items) ? j.items : []; };
const stSaveFound = (g, items) => writeAtomic(stFile(g, 'found.json'), JSON.stringify({ v: 1, items }, null, 1));
const stFull = (g) => clips.withFound(readJsonFile(stFile(g, 'story.json')), stFound(g));
const stSaveShorts = (g, j) => writeAtomic(stFile(g, 'shorts.json'), JSON.stringify(j, null, 1));
const stHave = (g) => new Set([...stSources(g)].filter(([, f]) => fs.existsSync(f)).map(([id]) => id));   // записи, файли яких на місці
const shSrc = (x, src) => (x.type === 'mix' ? src : src.get(x.video));   // нарізці потрібні всі записи
const soundView = (g, s) => { const f = path.join(clips.soundDir(stDir(g)), s.file); return { ...s, url: fs.existsSync(f) ? pathToFileURL(f).href : null }; };
function stShortsView(g) {
  const src = stSources(g), dir = stShortsDir(g);
  return stShorts(g).items.map((x) => {
    const have = !!(x.file && fs.existsSync(path.join(dir, x.file)));
    return { ...x, ...(x.sound ? { sound: soundView(g, x.sound) } : {}), fresh: clips.isFresh(x, shSrc(x, src), dir), url: have ? pathToFileURL(path.join(dir, x.file)).href + '?v=' + x.key : null };
  });
}
function stEditShorts(g, edit) {
  const j = stShorts(g);
  if (Array.isArray(edit) && edit.length) { j.items = clips.applyEdits(j.items, edit, stDurations(g)); stSaveShorts(g, j); }
  return j;
}
// збирає ті, що ще не зібрані або змінені; одна невдача не зупиняє решту
async function stRenderShorts(g, r, uids, quiet) {
  const src = stSources(g), dir = stShortsDir(g), fonts = path.join(__dirname, 'ui', 'fonts');
  const todo = stShorts(g).items.filter((x) => (uids ? uids.includes(x.uid) : !x.off && !clips.isFresh(x, shSrc(x, src), dir)));
  const files = ['Manrope.ttf', 'Unbounded.ttf'].map((f) => [f, fs.readFileSync(path.join(fonts, f))]);
  let last = 0, failed = null;
  for (const [i, x] of todo.entries()) {
    stUpdate(g, { stage: 'short', done: i * 100, total: todo.length * 100, wait: null });
    try {
      const out = await clips.render({ dir: stDir(g), out: dir, ffmpeg: tp().ffmpeg, ffprobe: tp().ffprobe, fonts: files, signal: r.abort.signal, register: (k) => r.children.add(k),
        onProgress: (p) => { if (Date.now() - last < 400) return; last = Date.now(); stUpdate(g, { stage: 'short', done: Math.round((i + p) * 100), total: todo.length * 100 }); } },
      x, shSrc(x, src), stShorts(g).items.filter((y) => y.uid !== x.uid));
      const j = stShorts(g), y = j.items.find((z) => z.uid === x.uid);
      if (y) { Object.assign(y, out); delete y.off; delete y.note; stSaveShorts(g, j); }
    } catch (err) {
      if (r.stopped || err instanceof ai.Stop) throw err;
      log('story', g, 'short failed', x.hid, err.stack || err);
      failed = failed || err;
    }
  }
  if (failed && !quiet) throw failed;
  return failed;
}
// правки назв з усіх саг: модель вчиться на них
const stTitleStyle = (g) => clips.titleStyle(sagas.flatMap((s) => stShorts(s.id).items), (sagaBy(g) || {}).game, stShorts(g).items);
// Short з одного моменту хроніки: тексти, точні межі, вертикальне відео
async function stMakeShort(g, r, st, hid) {
  stUpdate(g, { stage: 'shorts' });
  const skip = techSkip(g), { item, usage } = await clips.one(stTextAi(g, r), st, hid, { layout: settings.stShortLayout, skip, style: stTitleStyle(g) });
  const save = (x) => { const j = stShorts(g), i = j.items.findIndex((y) => y.uid === x.uid); if (i < 0) j.items.unshift(x); else j.items[i] = x; stSaveShorts(g, j); };
  save(item);
  let warn = null;
  if (sagaReady(g)) {   // модель дивиться сам кліп і ставить точні межі
    const src = new Map([...stSources(g)].filter(([, f]) => fs.existsSync(f)));
    stUpdate(g, { stage: 'refine', done: 0, total: 0, usage: { ...usage } });
    try {
      const f = await story.refine({ ...stAi(g, r), skip }, { items: [item], usage }, src, stDurations(g), (done, total, p) => { save(p.items[0]); stUpdate(g, { stage: 'refine', done, total, wait: null, usage: { ...p.usage } }); });
      save(f.items[0]); Object.assign(usage, f.usage);
      if (f.items[0].off && f.items[0].note) warn = tr('Модель радить пропустити: {t}', { t: f.items[0].note });   // вибрав користувач - збираємо все одно, але кажемо
    } catch (err) {   // закінчились гроші чи немає доступу: межі з журналу теж придатні
      if (r.stopped || err instanceof ai.Stop) throw err;
      log('story', g, 'shorts refine error', err.stack || err);
      warn = tr('Точні межі не перевірено: {e}', { e: String(err.message || err) });
    }
  }
  await stRenderShorts(g, r, [item.uid]);
  log('story', g, 'short', JSON.stringify(usage));
  return { warn, uid: item.uid };
}
H('st:short-make', async (g, hid) => {
  if (okGroup(g)) await sagaWarm(g);
  const no = stIdle(g); if (no) return no;
  if (!stTextReady(g)) return { ok: false, message: stTextNotReady(g) };
  const st = stFull(g);
  if (!st || !st.overall) return { ok: false, message: tr('Спершу складіть хроніку.') };
  const m = st.digests.flatMap((d) => d.highlights).find((h) => h.hid === hid);
  if (m && stShorts(g).items.some((x) => x.video === m.video && x.at_ms && x.at_ms[0] === m.start_ms && x.at_ms[1] === m.end_ms)) return { ok: false, message: tr('З цього моменту Short уже є.') };
  return stTask(g, 'shorts', (r) => stMakeShort(g, r, st, String(hid)));
});
// Нарізка: один Short з кількох моментів. o: { theme, video } - про що і з якого запису (порожньо - з усієї саги)
H('st:mix-make', async (g, q) => {
  if (okGroup(g)) await sagaWarm(g);
  const no = stIdle(g); if (no) return no;
  if (!stTextReady(g)) return { ok: false, message: stTextNotReady(g) };
  const st = stFull(g);
  if (!st || !st.overall) return { ok: false, message: tr('Спершу складіть хроніку.') };
  const { theme, video } = q || {};
  return stTask(g, 'shorts', async (r) => {
    stUpdate(g, { stage: 'shorts' });
    const skip = techSkip(g);
    let { item, usage } = await clips.mix(stTextAi(g, r), st, { theme: String(theme || ''), video: String(video || ''), layout: settings.stShortLayout, skip, style: stTitleStyle(g), have: stHave(g) });
    const save = () => { const j = stShorts(g), i = j.items.findIndex((y) => y.uid === item.uid); if (i < 0) j.items.unshift(item); else j.items[i] = item; stSaveShorts(g, j); };
    save();
    let warn = null;
    if (sagaReady(g)) {   // модель дивиться кожен шматок і ставить точні межі
      const src = new Map([...stSources(g)].filter(([, f]) => fs.existsSync(f)));
      stUpdate(g, { stage: 'refine', done: 0, total: 0, usage: { ...usage } });
      const film = { items: clips.mixClips(item), usage };
      try {
        const f = await story.refine({ ...stAi(g, r), skip }, film, src, stDurations(g), (done, total, p) => stUpdate(g, { stage: 'refine', done, total, wait: null, usage: { ...p.usage } }));
        item = clips.mixTake(item, f.items); Object.assign(usage, f.usage); save();
      } catch (err) {
        if (r.stopped || err instanceof ai.Stop) throw err;
        item = clips.mixTake(item, film.items); save();   // що встигла перевірити - не пропадає
        log('story', g, 'mix refine error', err.stack || err);
        warn = tr('Точні межі не перевірено: {e}', { e: String(err.message || err) });
      }
    }
    await stRenderShorts(g, r, [item.uid]);
    log('story', g, 'mix', item.parts.length, JSON.stringify(usage));
    return { warn, uid: item.uid };
  });
});
H('st:found-del', (g, hid) => { const no = stIdle(g); if (no) return no; stSaveFound(g, stFound(g).filter((h) => h.hid !== hid)); return { ok: true }; });
H('st:mix-add', (g, edit, uid, hid) => {
  const no = stIdle(g); if (no) return no;
  const j = stEditShorts(g, edit), i = j.items.findIndex((y) => y.uid === uid && y.type === 'mix'), st = stFull(g);
  let x = null; try { x = i >= 0 && st && clips.addPart(j.items[i], st, String(hid), stDurations(g), techSkip(g), stHave(g)); } catch (e) { return { ok: false, message: e.message }; }
  if (!x) return { ok: false, message: tr('Не вдалося додати цей момент.') };
  j.items[i] = x; stSaveShorts(g, j);
  return { ok: true, part: x.parts[x.parts.length - 1] };
});
// «Знайти момент»: опис своїми словами -> місце у відео -> Short. Знайдене лишається в списку моментів
H('st:find', async (g, q) => {
  if (okGroup(g)) await sagaWarm(g);
  const no = stIdle(g); if (no) return no;
  const query = String((q && q.query) || '').trim().slice(0, 1500), video = String((q && q.video) || '');
  if (!query) return { ok: false, message: tr('Опишіть момент.') };
  if (!stTextReady(g)) return { ok: false, message: stTextNotReady(g) };
  if (!sagaReady(g)) return { ok: false, message: sagaNotReady(g) };
  const st = stFull(g); if (!st || !st.overall) return { ok: false, message: tr('Спершу складіть хроніку.') };
  return stTask(g, 'shorts', async (r) => {
    stUpdate(g, { stage: 'find' });
    const src = new Map([...stSources(g)].filter(([, f]) => fs.existsSync(f)));
    const { hit, looked, usage } = await clips.find(stTextAi(g, r), stAi(g, r), st, { query, video, events: stEvents, src, durations: stDurations(g), onStep: (done, total, u) => stUpdate(g, { stage: 'look', done, total, usage: { ...u } }) });
    log('story', g, 'find', hit ? hit.hid : 'nothing', looked, JSON.stringify(usage));
    if (!hit) return { none: true };
    // це вже шукали: беремо той самий момент, а якщо з нього є Short - його й показуємо
    const old = stFound(g).find((h) => clips.same(h, hit)), h = old || hit, short = stShorts(g).items.find((x) => x.type !== 'mix' && clips.same(hit, x.at_ms ? { video: x.video, start_ms: x.at_ms[0], end_ms: x.at_ms[1] } : x));
    if (short) return { uid: short.uid, had: true };
    if (!old) stSaveFound(g, [...stFound(g), hit]);
    try { return { ...(await stMakeShort(g, r, stFull(g), h.hid)), hid: h.hid }; } catch (err) {   // знайдене не губимо й кажемо про нього
      const stop = r.stopped || err instanceof ai.Stop; if (!stop) log('story', g, 'find short error', err.stack || err);
      return { cut: true, video: h.video, ms: h.start_ms, why: stop ? '' : String(err.message || err) };
    }
  });
});
const stIdle = (g) => (!okGroup(g) ? { ok: false } : running.has('st:' + g) ? { ok: false, message: tr('Зачекайте: ще триває попереднє завдання.') } : null);
// хроніка й Shorts - різні файли: правки зберігаємо і поки хроніка пишеться
H('st:shorts-save', (g, edit) => { const no = (stState.get(g) || {}).task === 'build' && okGroup(g) ? null : stIdle(g); if (no) return no; stEditShorts(g, edit); return { ok: true, shorts: stShortsView(g) }; });
H('st:shorts-render', (g, edit, uid) => {
  const no = stIdle(g); if (no) return no;
  stEditShorts(g, edit);
  return stTask(g, 'shorts', (r) => stRenderShorts(g, r, uid ? [String(uid)] : null));
});
// змінили назву чи хештеги готового Short - файл перейменовуємо одразу. Застарілий не чіпаємо: його ще збирати
H('st:short-rename', async (g, uid) => {
  if (stIdle(g)) return { ok: false };
  const j = stShorts(g), x = j.items.find((y) => y.uid === uid), dir = stShortsDir(g);
  if (!x || !x.file || !clips.isFresh(x, shSrc(x, stSources(g)), dir)) return { ok: false };
  const to = clips.freeName(dir, clips.fullTitle(x), x.file, new Set(j.items.filter((y) => y !== x).map((y) => y.file).filter(Boolean)));
  for (let i = 0; to !== x.file; i++) {   // плеєр відпускає файл не миттєво
    try { fs.renameSync(path.join(dir, x.file), path.join(dir, to)); break; } catch { if (i > 5) return { ok: false, message: tr('Файл зараз зайнятий іншою програмою. Закрийте її і спробуйте ще раз.') }; await new Promise((r) => setTimeout(r, 150)); }
    if (running.has('st:' + g)) return { ok: false };
  }
  const k = stShorts(g), y = k.items.find((z) => z.uid === uid); if (!y) return { ok: false };   // поки чекали, могли зберегти інші правки
  y.file = to; stSaveShorts(g, k);
  return { ok: true, file: to, url: stShortsView(g).find((z) => z.uid === uid).url };
});
H('st:short-del', (g, uid) => {
  const no = stIdle(g); if (no) return no;
  const j = stShorts(g), x = j.items.find((y) => y.uid === uid);
  if (!x) return { ok: false };
  if (x.file) { try { fs.rmSync(path.join(stShortsDir(g), x.file), { force: true }); } catch { } }
  if (x.hid && stFound(g).some((h) => h.hid === x.hid)) stSaveFound(g, stFound(g).filter((h) => h.hid !== x.hid));   // знайшлось не те: разом зі Short зникає і сам момент
  j.items = j.items.filter((y) => y !== x); stSaveShorts(g, j); clips.pruneSounds(stDir(g), j.items);
  return { ok: true };
});
// чужий звук у Short: from - { file } (пісня чи відео з диска), { url } (YouTube чи YouTube Music) або null (прибрати)
H('st:sound-pick', async () => {
  const r = await dialog.showOpenDialog(win, { title: tr('Виберіть пісню або відео'), properties: ['openFile'],
    filters: [{ name: tr('Звук і відео'), extensions: ['mp3', 'm4a', 'wav', 'flac', 'ogg', 'opus', 'aac', 'wma', 'mp4', 'mkv', 'mov', 'webm', 'avi', 'm4v', 'ts'] }] });
  return r.canceled ? null : r.filePaths[0];
});
H('st:short-sound', (g, uid, from) => {
  const no = stIdle(g); if (no) return no;
  uid = String(uid);
  const set = (sound) => { const j = stShorts(g), x = j.items.find((y) => y.uid === uid); if (!x) return false; if (sound) x.sound = sound; else delete x.sound; stSaveShorts(g, j); clips.pruneSounds(stDir(g), j.items); return true; };
  if (!from) return { ok: set(null) };
  let url = null, at = 0;
  if (from.url != null) {
    try { const u = new URL(String(from.url).trim()); if (/^https?:$/.test(u.protocol)) url = u.href; const m = /^(?:(\d+)h)?(?:(\d+)m)?(?:(\d+)s?)?$/.exec(u.searchParams.get('t') || ''); if (m) at = ((Number(m[1]) || 0) * 3600 + (Number(m[2]) || 0) * 60 + (Number(m[3]) || 0)) * 1000; } catch { }
    if (!url) return { ok: false, message: tr('Вставте посилання на відео (починається з https://).') };
    const mus = ytmusic.parse(url), yt1 = /^https?:\/\/([\w-]+\.)*(youtube\.com|youtu\.be)\//i.test(url);
    if (mus ? !mus.vid : yt1 && !/(?:[?&]v=|youtu\.be\/|\/(?:live|shorts|embed)\/)[\w-]{11}/.test(url)) return { ok: false, message: tr('Це посилання не на одну пісню. Відкрийте саму пісню чи відео і скопіюйте посилання звідти.') };   // плейлист чи канал
    if (mus) url = mus.url;
  } else if (typeof from.file !== 'string' || !fs.existsSync(from.file)) return { ok: false, message: tr('Файл не знайдено.') };
  if (!tools.status(HOME).core) return { ok: false, message: tr('Інструменти ще завантажуються.') };
  return stTask(g, 'shorts', async (r) => {
    const o = { dir: stDir(g), ffmpeg: tp().ffmpeg, ffprobe: tp().ffprobe, signal: r.abort.signal, register: (k) => r.children.add(k) };
    let last = 0; const prog = (p) => { if (Date.now() - last < 300) return; last = Date.now(); stUpdate(g, { stage: 'sound', done: Math.round(p * 100), total: 100 }); };
    stUpdate(g, { stage: 'sound', done: 0, total: 100 });
    const work = path.join(stDir(g), '.state', 'sound-get'); fs.rmSync(work, { recursive: true, force: true, maxRetries: 3 });   // лишки після аварійного закриття
    const tmp = url ? work : null; if (tmp) fs.mkdirSync(tmp, { recursive: true });
    try {
      let file = from.file, name = file && path.basename(file).replace(/\.[^.]+$/, '');
      if (url) {
        const t = tp(), proxy = await proxyFor(), ctx = { proxy, profile: P.profile };
        if (r.stopped) throw new ai.Stop('stopped');
        const p = run(t.ytdlp, yt.soundArgs(t, settings, ctx, url, tmp), { cwd: HOME, onLine: (l) => { const x = yt.parseProgress(l); if (x) prog(x.pct / 100 * 0.9); } });
        r.children.add(p.child);
        const res = await p.done, val = (k) => { const l = res.lines.find((z) => z.startsWith(k + '\t')); return l && l.slice(k.length + 1); };
        if (r.stopped) throw new ai.Stop('stopped');
        file = val('CVFILE'); name = val('CVSOUND');
        if (!file && !res.code) throw new Error(tr('Це трансляція або відео, довше за 2 години. Виберіть коротше.'));
        if (!file || !fs.existsSync(file)) { log('story', g, 'sound', res.code, res.lines.slice(-4).join(' | ')); throw new Error(yt.explain(res.lines, res.code)); }
      }
      const s = await clips.addSound({ ...o, onProgress: (p) => prog(url ? 0.9 + p / 10 : p) }, file, name);
      if (at && at < s.dur_ms - 1000) s.from_ms = at;
      if (!set(s)) return { ok: false };
      return { sound: soundView(g, s) };
    } finally { if (tmp) try { await fs.promises.rm(tmp, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 }); } catch { } }
  });
});
H('st:short-show', (g, uid) => {
  const x = okGroup(g) && stShorts(g).items.find((y) => y.uid === uid), f = x && x.file && path.join(stShortsDir(g), x.file);
  if (!f || !fs.existsSync(f)) return { ok: false };
  shell.showItemInFolder(f);
  return { ok: true };
});
// ---------------- на YouTube: відкриваємо сторінку завантаження в браузері користувача, поруч - папка з файлом, опис уже скопійовано.
// Назву YouTube бере з імені файла. (Buffer з 29.12.2026 не публікує на YouTube безплатно, тому посередника більше немає)
fs.rm(path.join(HOME, 'buffer-key.bin'), { force: true }, () => {});
const YT_UPLOAD = 'https://www.youtube.com/upload';
async function toYouTube(file, text) {
  if (text) await clipboard.writeText(String(text).slice(0, 5000));
  if (process.env.CV_YT_UPLOAD) { fs.appendFileSync(process.env.CV_YT_UPLOAD, JSON.stringify({ file, text, clip: await clipboard.readText() }) + '\n'); return; }   // для тестів
  await shell.openExternal(YT_UPLOAD);
  setTimeout(() => shell.showItemInFolder(file), 1500);   // папка - поверх браузера: звідти файл і перетягують
}
H('st:short-youtube', (g, edit, uid) => {
  const no = stIdle(g); if (no) return no;
  stEditShorts(g, edit); uid = String(uid);
  return stTask(g, 'shorts', async (r) => {
    await stRenderShorts(g, r, [uid]);   // змінили краї чи назву - спершу оновлюємо файл
    const j = stShorts(g), x = j.items.find((y) => y.uid === uid); if (!x || !x.file) return { ok: false };
    await toYouTube(path.join(stShortsDir(g), x.file), x.description);
    x.went = Date.now(); stSaveShorts(g, j);
  });
});
H('st:copy', async (s) => { await clipboard.writeText(String(s || '').slice(0, 6000)); return { ok: true }; });
// ---------------------------------------------------------------- транскрипти каналу
// Канал - окреме завдання: йде годинами чи днями (ліміт Groq), тож живе поруч зі списком відео, а не в ньому.
let chans = [];
try { chans = JSON.parse(fs.readFileSync(P.chans, 'utf8')); } catch { }
for (const c of chans) if (['listing', 'running', 'waiting'].includes(c.status)) { c.status = 'stopped'; c.wait = null; c.current = null; }
const saveChans = () => { try { writeAtomic(P.chans, JSON.stringify(chans, null, 1)); } catch { } };
let chanSaveT = null;
function chanUpdate(c, patch) {
  Object.assign(c, patch);
  send('chan', c);
  clearTimeout(chanSaveT); chanSaveT = setTimeout(saveChans, 500);
}
const CHAN_LANGS = ['auto', ...LANG_OK.filter((l) => l !== 'auto')];
H('chan:list', () => ({ ok: true, list: chans, speakersSupported: speakers.supported(), speakersReady: speakers.ready(HOME),
  defaultDir: settings.chanDir || path.join(settings.outDir, tr('Транскрипти')) }));
H('chan:start', ({ url, lang, speakers: spk, dir, keepAudio } = {}) => {
  const ch = channel.parseChannel(url);
  if (!ch) return { ok: false, message: tr('Це не посилання на канал YouTube. Приклад: https://www.youtube.com/@назва') };
  if (!settings.groqKey) return { ok: false, message: tr('Спершу додайте ключ розпізнавання мовлення в налаштуваннях.') };
  if (!tools.status(HOME).core) return { ok: false, message: tr('Інструменти ще завантажуються.') };
  if (spk && !speakers.supported()) return { ok: false, message: tr('Визначення спікерів працює лише на 64-бітній Windows.') };
  const rootDir = String(dir || '').trim() || path.join(settings.outDir, tr('Транскрипти'));
  const root = path.join(rootDir, ch.slug);
  settings.chanLang = CHAN_LANGS.includes(lang) ? lang : 'auto'; settings.chanSpeakers = !!spk; settings.chanDir = rootDir; settings.chanKeepAudio = !!keepAudio; saveSettings();
  const same = (a, b) => library.norm(path.resolve(a)) === library.norm(path.resolve(b));   // на Windows регістр і «/» в кінці не важать
  let c = chans.find((x) => same(x.root, root));
  if (c && running.has(c.id)) return { ok: false, message: tr('Цей канал уже обробляється.') };
  if (!c) { c = { id: 'ch' + newId(), createdAt: Date.now() }; chans.unshift(c); }
  // ті самі налаштування для всього каналу: повторний запуск з іншими - нові застосуються до ще не готових відео
  Object.assign(c, { url: ch.base, slug: ch.slug, root, lang: settings.chanLang, speakers: !!spk, keepAudio: !!keepAudio, status: 'listing', error: null, wait: null, current: null });
  runChan(c);
  return { ok: true, id: c.id };
});
H('chan:resume', (id) => {
  const c = chans.find((x) => x.id === id);
  if (!c) return { ok: false };
  if (running.has(c.id)) return { ok: true };
  if (!settings.groqKey) return { ok: false, message: tr('Спершу додайте ключ розпізнавання мовлення в налаштуваннях.') };
  if (!tools.status(HOME).core) return { ok: false, message: tr('Інструменти ще завантажуються.') };
  if (c.speakers && !speakers.supported()) return { ok: false, message: tr('Визначення спікерів працює лише на 64-бітній Windows.') };
  chanUpdate(c, { status: 'listing', error: null, wait: null, diskLow: null });
  runChan(c);
  return { ok: true };
});
H('chan:stop', (id) => {
  const r = running.get(id);
  if (r) { r.stopped = true; r.abort.abort(); for (const k of r.children) killTree(k); }
  return { ok: true };
});
H('chan:remove', (id) => {   // лише зі списку: файли на диску лишаються
  const r = running.get(id);
  if (r) { r.stopped = true; r.abort.abort(); for (const k of r.children) killTree(k); }
  chans = chans.filter((x) => x.id !== id);
  saveChans();
  return { ok: true };
});
H('chan:open', (id) => {
  const c = chans.find((x) => x.id === id);
  if (!c) return { ok: false };
  fs.mkdirSync(c.root, { recursive: true });
  shell.openPath(c.root);
  return { ok: true };
});
async function runChan(c) {
  const r = track(c.id);
  const t = tp();
  let lastSend = 0;
  const ctx = {
    t, ffmpeg: t.ffmpeg, key: groq.cred(settings.groqKey), fetcher: usageLog.wrap(fetcher, c.id), home: HOME,
    // найточніша модель сервісу (у Groq - large-v3, а не turbo для очищення); для свого сервера - модель з налаштувань
    model: (groq.preset(settings.asrUrl) || {}).best || settings.model, detectModel: (groq.preset(settings.asrUrl) || {}).detect || settings.model,
    root: c.root, url: c.url, base: c.url, lang: c.lang, speakers: c.speakers, keepAudio: !!c.keepAudio,
    signal: r.abort.signal, register: (k) => r.children.add(k), log: (...a) => log('chan', c.id, ...a),
    listArgs: (u) => yt.chanListArgs(t, settings, ctx.yctx, u),
    audioArgs: (u, dir, skip) => yt.chanAudioArgs(t, settings, ctx.yctx, u, dir, skip),
    state: (p) => chanUpdate(c, { ...p, status: 'running', wait: null }),
    stage: (v, kind, extra = {}) => {
      const now = Date.now();
      if (kind === c.current?.stage && now - lastSend < 400) return;   // прогрес не частіше ніж 2-3 рази на секунду
      lastSend = now;
      chanUpdate(c, { status: 'running', wait: null, current: { vid: v.vid, title: v.title || c.current?.title || v.vid, stage: kind, ...extra } });
    },
    onWait: (sec, kind) => chanUpdate(c, { status: 'waiting', wait: { until: Date.now() + sec * 1000, kind } }),
    onDisk: (free) => { if ((free === null) !== (c.diskLow == null) || free !== null) chanUpdate(c, { diskLow: free }); },
  };
  try {
    ctx.yctx = { proxy: await proxyFor(), profile: P.profile };
    if (c.speakers && !speakers.ready(HOME)) {
      chanUpdate(c, { current: { stage: 'speakers-dl', pct: 0 } });
      await speakers.ensure(fetcher, HOME, { signal: r.abort.signal, onProgress: (got, total) => chanUpdate(c, { current: { stage: 'speakers-dl', pct: Math.min(100, Math.round(got / total * 100)) } }) });
    }
    const st = await channel.runChannel(ctx);
    log('chan', c.id, 'finished', JSON.stringify({ total: st.total, done: st.done, skipped: st.skipped, failed: st.failed.length }));
    chanUpdate(c, { status: 'done', current: null, wait: null, finishedAt: Date.now() });
  } catch (e) {
    if (r.stopped || e instanceof channel.Stop) chanUpdate(c, { status: 'stopped', current: null, wait: null, diskLow: null });
    else { log('chan', c.id, 'error', e.stack || e); chanUpdate(c, { status: 'error', error: String(e.message || e), current: null, wait: null }); }
  } finally {
    // звук наступного відео міг ще качатись (буфер наперед): зупиняємо все, що лишилось
    if (!r.abort.signal.aborted) r.abort.abort();
    for (const k of r.children) killTree(k);
    untrack(c.id, r); saveChans();
  }
}

H('library:sync', () => syncLibrary().then(() => ({ ok: true })));
H('storage', () => { refreshStorage(); return storage; });
H('open-folder', (which) => shell.openPath(which === 'data' ? HOME : settings.outDir));
H('open-player', (id, which) => {
  const j = jobs.find((x) => x.id === id);
  if (!j) return '';
  const f = which === 'orig' ? j.source : (j.clean && fs.existsSync(j.clean) ? j.clean : j.source);
  return f && library.MEDIA.has(path.extname(f).toLowerCase()) ? shell.openPath(f) : '';
});
H('job:delete-files', async (id) => {
  const j = jobs.find((x) => x.id === id);
  if (!j) return { ok: false };
  if (running.has(id) || ACTIVE_ST.includes(j.status)) return { ok: false, message: tr('Спершу зупиніть обробку.') };
  if (!j.inLib) return { ok: false, message: tr('Видаляти можна лише файли з папки з відео.') };
  ytmCancel(id);
  try { for (const f of [j.clean, j.source]) if (f && fs.existsSync(f)) await shell.trashItem(f); }
  catch (e) { return { ok: false, message: tr('Не вдалося перемістити в кошик: {e}. Можливо, файл відкритий у плеєрі.', { e: e.message }) }; }
  unqueue(id);
  jobs = jobs.filter((x) => x.id !== id); saveJobs();
  fs.rm(path.join(P.work, id), { recursive: true, force: true }, () => {});
  send('removed', id);
  refreshStorage();
  return { ok: true };
});
H('tools:import', async () => {
  const r = await dialog.showOpenDialog(win, { title: tr('Папка старої версії Clean Video (там, де лежить bin)'), properties: ['openDirectory'] });
  if (r.canceled) return { ok: false };
  const found = library.findOld(r.filePaths[0]);
  if (!found.bin && !found.profile) return { ok: false, message: tr('У цій папці немає ні bin, ні firefox-profile. Виберіть папку, де лежить Start.bat або Clean Video.exe старої версії.') };
  const done = await library.importOld(found, HOME);
  log('import from', r.filePaths[0], done.join(', '));
  send('setup', { ...setupState, status: tools.status(HOME) });
  if (tools.status(HOME).core) { checkLogin(); syncLibrary(); }
  return { ok: true, message: done.length ? tr('Перенесено: {list}', { list: done.join(', ') }) : tr('Усе потрібне вже було на місці.'), status: tools.status(HOME) };
});

// ---------------------------------------------------------------- вікно
function createWindow() {
  nativeTheme.themeSource = 'dark';
  win = new BrowserWindow({
    width: 1280, height: 820, minWidth: 980, minHeight: 640,
    backgroundColor: '#16172a', show: false, title: 'Clean Video',
    icon: path.join(__dirname, 'ui', 'icon.png'),
    titleBarStyle: isWin ? 'hidden' : 'default',
    titleBarOverlay: isWin ? { color: '#16172a', symbolColor: '#b9b8d3', height: 44 } : undefined,
    autoHideMenuBar: true,
    webPreferences: { preload: path.join(__dirname, 'preload.js'), contextIsolation: true, nodeIntegration: false, sandbox: true },
  });
  win.setMenuBarVisibility(false);
  win.loadFile(path.join(__dirname, 'ui', 'index.html'));
  win.once('ready-to-show', () => win.show());
  let lastFocus = 0;
  win.on('focus', () => { if (Date.now() - lastFocus > 3000) { lastFocus = Date.now(); syncLibrary(); } });
  win.webContents.setWindowOpenHandler(({ url }) => { if (/^https:\/\//.test(url)) shell.openExternal(url); return { action: 'deny' }; });
  win.webContents.on('will-navigate', (e) => e.preventDefault());
  win.webContents.on('render-process-gone', (_e, d) => log('renderer gone', JSON.stringify(d)));
}

// одна копія програми на спільну папку даних: друга лише показує вікно першої
const gotLock = app.requestSingleInstanceLock();
if (!gotLock) app.quit();
if (process.platform === 'win32') app.setAppUserModelId('io.github.andriyshevchenko.cleanvideo');   // інакше Windows не показує сповіщень
app.on('second-instance', () => { if (win) { if (win.isMinimized()) win.restore(); win.show(); win.focus(); } });

// мова програми: вибрана в налаштуваннях або мова Windows
function applyLang() { I18N.setLang(settings.uiLang || I18N.pick(app.getLocale())); }
// плеєру (hls.js) потрібні fetch і CORS для адрес трансляції
protocol.registerSchemesAsPrivileged([{ scheme: 'cvlive', privileges: { standard: true, secure: true, supportFetchAPI: true, corsEnabled: true, stream: true } }]);
if (gotLock) try { fs.rmSync(agyWork, { recursive: true, force: true }); } catch { }   // лише перший екземпляр: другий не чіпає файлів, з якими працює перший
if (gotLock) app.whenReady().then(() => {
  protocol.handle('cvlive', serveLive);
  applyLang();
  log('start', app.getVersion(), process.platform, 'data', HOME);
  if (migrated.length) log('migrated from exe folder:', migrated.join(', '));
  createWindow();
  upd = updater.start({ app, log, send, isBusy: () => running.size > 0 });
  win.webContents.once('did-finish-load', () => {
    if (!tools.status(HOME).core) runSetup();
    else { checkLogin(); warmTools(); }
    syncLibrary();
    setInterval(syncLibrary, 60000);
  });
});
function stopAll() { for (const r of running.values()) { r.stopped = true; r.abort.abort(); for (const c of r.children) killTree(c); } }
app.on('window-all-closed', () => app.quit());
// і при закритті вікна, і при встановленні оновлення (quitAndInstall не викликає window-all-closed)
app.on('before-quit', () => { for (const e of evs) if (['extracting', 'uploading', 'recognizing', 'queued'].includes(e.status)) { e.status = 'stopped'; e.wait = null; } saveEvs(); stopAll(); clearTimeout(saveTimer); saveJobs(); for (const c of chans) if (['listing', 'running', 'waiting'].includes(c.status)) { c.status = 'stopped'; c.wait = null; c.current = null; } saveChans(); });
process.on('uncaughtException', (e) => { log('uncaught', e.stack || e); });
