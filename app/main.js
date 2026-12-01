'use strict';
const { app, BrowserWindow, ipcMain, dialog, shell, net, session, nativeTheme } = require('electron');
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
const phone = require('./lib/phone');
const stream = require('./lib/stream');
const restream = require('./lib/restream');

// ---------------------------------------------------------------- папки: спільна папка даних для всіх копій програми
const os = require('os');
const library = require('./lib/library');
const HOME = process.env.CV_HOME || path.join(os.homedir(), '.cleanvideo');
const P = {
  settings: path.join(HOME, 'settings.json'),
  jobs: path.join(HOME, 'work', 'jobs.json'),
  work: path.join(HOME, 'work'),
  thumbs: path.join(HOME, 'work', 'thumbs'),
  log: path.join(HOME, 'log.txt'),
  profile: path.join(HOME, 'firefox-profile'),
};
fs.mkdirSync(P.work, { recursive: true });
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
  account: 'firefox', cookiesFile: '', quality: 'max', outDir: path.join(app.getPath('videos'), 'YouTube'),
  careful: true, pot: true, proxy: '', autoClean: true,
  mild: false, customWords: '', padBefore: 60, padAfter: 60, replaceWith: 'silence', cleanFormat: 'mp4', phoneCompat: false,
  lan: true, ytPad: 120, restreamDelay: 30, channels: [], phoneToken: '', lanPort: 0, phoneHeight: 720,
  uiLang: '',   // порожньо: за мовою Windows
};
let settings = { ...DEFAULTS };
try {
  const saved = JSON.parse(fs.readFileSync(P.settings, 'utf8'));
  // перенесення з тестової версії на PowerShell (settings.json там має інші поля)
  if (typeof saved.account === 'number') delete saved.account;
  if (typeof saved.quality === 'number') delete saved.quality;
  if (saved.out && !saved.outDir) saved.outDir = saved.out;
  for (const k of Object.keys(DEFAULTS)) if (k in saved) settings[k] = saved[k];
  // до 0.5 програма була лише українською - для тих, хто вже користується, так і лишаємо
  if (!('uiLang' in saved)) settings.uiLang = 'uk';
} catch { }
// мова потрібна вже тут (повідомлення при завантаженні списку); мову Windows уточнимо, коли програма буде готова
I18N.setLang(settings.uiLang || 'uk');
// запис через тимчасовий файл: збій посеред запису не зітре ключ чи список
function writeAtomic(f, data) { const tmp = f + '.tmp'; fs.writeFileSync(tmp, data); fs.renameSync(tmp, f); }
const saveSettings = () => writeAtomic(P.settings, JSON.stringify(settings, null, 2));

function log(...a) {
  const line = new Date().toISOString().replace('T', ' ').slice(0, 19) + '  ' + a.join(' ');
  try { fs.appendFileSync(P.log, line.replace(new RegExp(escapeRe(settings.groqKey || '\u0000'), 'g'), '***') + '\n'); } catch { }
}
const escapeRe = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

// ---------------------------------------------------------------- завдання
let jobs = [];
try { jobs = JSON.parse(fs.readFileSync(P.jobs, 'utf8')); } catch { }
for (const j of jobs) if (['downloading', 'analyzing', 'rendering', 'queued', 'waiting'].includes(j.status)) { j.status = j.source ? 'stopped' : 'error'; j.stage = tr('Перервано закриттям програми'); if (j.status === 'error') j.error = j.stage; }
for (const j of jobs) {
  if (j.live) j.live = false;
  if (j.analyzed) j.analyzedUntil = -1;
}
// шматки HLS і сирий звук потрібні лише під час потокового перегляду: прибираємо після перезапуску
for (const j of jobs) {
  const wd = path.join(P.work, j.id);
  try { fs.rmSync(path.join(wd, 'hls'), { recursive: true, force: true }); fs.rmSync(path.join(wd, 'audio.pcm'), { force: true }); fs.rmSync(path.join(wd, 'restream'), { recursive: true, force: true }); } catch { }
  if (j.hlsDir) delete j.hlsDir;
  if (j.partFile) { try { fs.rmSync(j.partFile, { force: true }); } catch { } delete j.partFile; }   // недописаний файл після закриття програми
  j.streaming = false;
}
const running = new Map();   // id -> { children:Set, abort:AbortController, stopped }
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
function pub(j) {
  return { ...j, sourceUrl: j.source && fs.existsSync(j.source) ? pathToFileURL(j.source).href : null,
    cleanUrl: j.clean && fs.existsSync(j.clean) ? pathToFileURL(j.clean).href : null };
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

// чи покаже відео плеєр YouTube на чужій сторінці: дозволене вбудовування і доступне без входу
// NA (невідомо) вважаємо дозволеним: вистачить звуку, а якщо YouTube не покаже - сторінка підкаже режим Wi-Fi
const isEmbeddable = (embed, avail) => embed !== 'False' && !['subscriber_only', 'premium_only', 'needs_auth', 'private'].includes(avail);

// ---------------------------------------------------------------- скачування
// «Дивитися відразу»: скачування потоком + пошук матів по ходу. Телефон грає вже скачане,
// неперевірені місця йдуть без звуку. Якщо потік не піде з самого початку - звичайне скачування.
const safeName = (s) => String(s || 'video').replace(/[<>:"/\\|?*\u0000-\u001f]+/g, ' ').replace(/\s+/g, ' ').trim().replace(/[. ]+$/, '').slice(0, 150) || 'video';
const fmtT = (sec) => { sec = Math.max(0, Math.floor(sec || 0)); const h = Math.floor(sec / 3600), m = Math.floor((sec % 3600) / 60), x = sec % 60; return (h ? h + ':' + String(m).padStart(2, '0') : String(m)) + ':' + String(x).padStart(2, '0'); };
async function streamBody(job, r, t, proxy) {
  const audioOnly = job.embeddable !== false;
  const height = Number(settings.phoneHeight) || 720;
  let outFile = path.join(settings.outDir, `${safeName(job.title)}${job.vid ? ` [${job.vid}]` : ''}.${audioOnly ? 'm4a' : 'mp4'}`);
  for (let n = 2; fs.existsSync(outFile) && n < 100; n++) outFile = outFile.replace(/( \(\d+\))?(\.\w+)$/, ` (${n})$2`);   // не перезаписуємо наявний файл
  const wd = workDir(job);
  fs.mkdirSync(wd, { recursive: true });
  // кеш розпізнаних шматків (live_N.json) лишаємо: повтор не платить Groq удруге
  for (const f of ['hits.json', 'transcript.json']) fs.rmSync(path.join(wd, f), { force: true });
  update(job, { status: 'downloading', live: true, streaming: !audioOnly, streamBroken: false, analyzedUntil: 0, analyzed: false, quality: audioOnly ? 'audio' : String(height),
    stage: tr('Починаю скачування…'), pct: 0, error: null, mutedWords: 0, marks: [], partFile: outFile.replace(/(\.\w+)$/, '.part$1') });
  const ytArgs = stream.streamArgs(yt.baseArgs(t, settings, { proxy, profile: P.profile }), { audioOnly, height });
  log('job', job.id, 'stream >', ytArgs.join(' ').replace(t.bin, '<bin>'), job.url);
  let seconds = 0, until = 0, finished = false, lastUi = 0;
  const show = () => {
    const now = Date.now();
    if (now - lastUi < 700) return;
    lastUi = now;
    const dur = job.duration || 0;
    const parts = [(dur ? tr(audioOnly ? 'Звук: скачано {a} з {b}' : 'Відео: скачано {a} з {b}', { a: fmtT(seconds), b: fmtT(dur) }) : tr(audioOnly ? 'Звук: скачано {a}' : 'Відео: скачано {a}', { a: fmtT(seconds) }))];   // i18n-keys
    parts.push(until === -1 ? tr('мати перевірено') : tr('мати перевірено до {t}', { t: fmtT(until) }));
    update(job, { pct: dur ? Math.min(100, seconds / dur * 100) : 0, stage: parts.join(', ') });
  };
  // окрема «стоп-кнопка» аналізу: зупиняється і разом із завданням, і коли скачування не вдалося
  const anAbort = new AbortController();
  const anSignal = AbortSignal.any([r.abort.signal, anAbort.signal]);
  const st = stream.start({ t, ytArgs, url: job.url, workDir: wd, outFile, audioOnly, register: (c) => r.children.add(c),
    onProgress: ({ seconds: s2 }) => { seconds = s2; show(); }, onLine: (l) => log('job', job.id, l) });
  update(job, { hlsDir: audioOnly ? null : st.hlsDir, hlsGen: Date.now() });
  let anErr = null;
  const an = clean.analyzeLive({ t, fetcher, key: settings.groqKey, settings, pcm: st.pcm, bps: stream.PCM_BPS, workDir: wd,
    isDone: () => finished, signal: anSignal, register: (c) => r.children.add(c),
    onWait: (sec, code) => update(job, { stage: code === 429 ? tr('Ліміт безкоштовного Groq: чекаю {s} с (неперевірене йде без звуку)', { s: sec }) : tr('Groq зайнятий, повтор через {s} с', { s: sec }) }),
    onUpdate: ({ hits, until: u }) => {
      until = u === Infinity ? -1 : u;
      update(job, { analyzedUntil: until, hitCount: hits.length, mutedWords: hits.filter((h) => h.on).length, marks: marksFor(job, hits) });
      lastUi = 0; show();
    } }).catch((e) => { anErr = e; });
  const cleanupPcm = () => { try { fs.rmSync(st.pcm, { force: true }); } catch { } };
  let res;
  try { res = await st.done; } finally { finished = true; }
  if (r.stopped) { anAbort.abort(); await an; cleanupPcm(); return update(job, { status: 'stopped', live: false, stage: tr('Зупинено.') }); }
  const dur = job.duration || 0;
  const short = res.ok && dur > 30 && seconds < dur - 5;
  if (!res.ok || res.truncated || short) {
    anAbort.abort(); await an; cleanupPcm();
    if (res.outFile) { try { fs.rmSync(res.outFile, { force: true }); } catch { } }
    log('job', job.id, 'stream failed after', seconds.toFixed(1), 's', res.error || '', res.truncated ? 'truncated' : '', short ? 'short' : '');
    const lines = res.ytLines.concat(res.ffLines);
    // диск заповнено: звичайне скачування теж не вдасться - кажемо прямо
    if (/No space left on device|Errno 28|not enough space on the disk|ENOSPC/i.test(lines.join('\n'))) {
      return update(job, { status: 'error', live: false, error: yt.explain(lines, 1), stage: '' });
    }
    if (seconds < 5 && !res.error) {   // потік навіть не почався - пробуємо звичайне скачування
      update(job, { live: false, hlsDir: null, streamFailed: true, stage: tr('Потокове скачування не вдалося, качаю звичайним способом…') });
      return 'fallback';
    }
    if (!res.error) {
      // зв'язок обірвався посеред відео: телефон дивиться вже скачане (HLS лишаємо), решту докачуємо звичайним
      // способом (його можна продовжити після обриву), а перевірені шматки не перевіряємо вдруге
      update(job, { live: false, streamFailed: true, streamBroken: true,
        stage: tr('Зв\'язок обірвався на {a}, докачую звичайним способом…', { a: fmtT(seconds) }) });
      return 'fallback';
    }
    return update(job, { status: 'error', live: false, error: res.error, stage: '' });
  }
  // файл уже в бібліотеці: прив'язуємо його до завдання одразу, ще до кінця аналізу, щоб синхронізація не створила дубль
  const dup = jobs.filter((x) => x !== job && x.source && library.norm(x.source) === library.norm(res.outFile) && !ACTIVE_ST.includes(x.status));
  if (dup.length) { jobs = jobs.filter((x) => !dup.includes(x)); dup.forEach((x) => send('removed', x.id)); }
  update(job, { source: res.outFile, inLib: inDir(res.outFile, settings.outDir), partFile: null });
  await an;
  cleanupPcm();
  const ok = !anErr;
  update(job, { live: false, status: 'downloaded', pct: 100, analyzed: ok, analyzedUntil: ok ? -1 : until, hitsRev: (job.hitsRev || 0) + 1,
    stage: ok ? '' : tr('Скачано, але пошук матів не завершився: {e}', { e: anErr.message || anErr }) });
  log('job', job.id, 'stream done', res.outFile, ok ? 'analyzed' : 'analysis failed: ' + (anErr && anErr.message));
  syncLibrary();
  if (!job.watchNow) send('phone-ready', job.id);
  // пошук матів не вдався (наприклад, ліміт Groq) - повторюємо звичайним способом по готовому файлу
  if (!ok && !(anErr && anErr.kind === 'auth')) setImmediate(() => { update(job, { status: 'waiting', stage: tr('Чекає на пошук матів') }); enqueue('clean', job.id, { analyzeOnly: true }); });
}

// ---------------------------------------------------------------- місце на диску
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

// ---------------------------------------------------------------- жива трансляція на телефон
// Ноутбук записує трансляцію, шукає мати і віддає телефону вже очищений потік із затримкою (restream.js)
const restreams = new Map();   // id -> { dir, playlist, plan }
async function runRestream(job, t, proxy) {
  const r = track(job.id);
  try { await restreamBody(job, r, t, proxy); }
  catch (e) { log('job', job.id, 'restream crash', e.stack || e); update(job, { status: 'error', live: false, error: String(e.message || e), stage: '' }); }
  finally { untrack(job.id, r); }
}
async function restreamBody(job, r, t, proxy) {
  const wd = workDir(job);
  fs.mkdirSync(wd, { recursive: true });
  const height = Number(settings.phoneHeight) || 720;
  const ytArgs = restream.args(yt.baseArgs(t, settings, { proxy, profile: P.profile }), { height });
  log('job', job.id, 'restream >', ytArgs.join(' ').replace(t.bin, '<bin>'), job.url);
  const rs = restream.start({ t, ytArgs, url: job.url, workDir: wd, delay: settings.restreamDelay, settings, fetcher, key: settings.groqKey,
    signal: r.abort.signal, register: (c) => r.children.add(c), onLine: (l) => log('job', job.id, l) });
  restreams.set(job.id, rs);
  update(job, { status: 'downloading', live: true, error: null, pct: 0, rsGen: Date.now(), rsDelay: rs.plan.delay, mutedWords: 0, marks: [],
    stage: tr('Підключаюсь до трансляції…') });
  const show = () => {
    const s = rs.state();
    if (!s.ingest) return;
    const parts = [tr('Трансляція: затримка {d} с, записано {a}', { d: rs.plan.delay, a: fmtT(s.ingest) })];
    if (s.waiting && Date.now() - s.waiting.at < 15000) parts.push(s.waiting.code === 429 ? tr('ліміт Groq, неперевірене йде без звуку') : tr('Groq не відповідає, неперевірене йде без звуку'));
    else if (s.analysisError) parts.push(tr('пошук матів перезапускається'));
    parts.push(tr('приглушено слів: {n}', { n: s.muted }));
    update(job, { stage: parts.join(', '), mutedWords: s.muted });
  };
  const timer = setInterval(show, 1000);
  let res;
  try { res = await rs.done; } finally { clearInterval(timer); }
  log('job', job.id, 'restream end', JSON.stringify({ ok: res.ok, stopped: res.stopped, seconds: res.seconds, analysisError: res.analysisError }));
  try { fs.rmSync(path.join(rs.dir, 'audio.pcm'), { force: true }); } catch { }
  if (r.stopped) return update(job, { status: 'stopped', live: false, stage: tr('Зупинено.') });
  if (res.error) return update(job, { status: 'error', live: false, error: res.error, stage: '' });   // ключ Groq, денний ліміт, кодер
  if (res.seconds < 1) {
    const lines = res.ytLines.concat(res.ffLines);
    return update(job, { status: 'error', live: false, error: yt.explain(lines, 1), stage: '' });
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
  if (job.phone && (!job.phoneChecked || job.restream)) {
    // для плеєра YouTube досить звуку; якщо YouTube не дає вбудовувати (спонсори, приватне) - потрібне відео для Wi-Fi
    update(job, { status: 'downloading', stage: tr('Перевіряю, чи покаже його плеєр YouTube…'), pct: 0 });
    const pr = run(t.ytdlp, yt.probeArgs(t, settings, { proxy, profile: P.profile }, job.url), { cwd: HOME });
    r.children.add(pr.child);
    const res0 = await pr.done;
    if (r.stopped) return update(job, { status: 'stopped', stage: tr('Зупинено.') });
    const line = res0.lines.find((x) => x.startsWith('CVPROBE\t'));
    if (res0.code || !line) return update(job, { status: 'error', error: yt.explain(res0.lines, res0.code), stage: '' });
    const [, vid, title, thumb, dur, embed, avail, liveSt] = line.split('\t');
    const embeddable = isEmbeddable(embed, avail);
    update(job, { vid, title, thumb: thumb !== 'NA' ? thumb : null, duration: Number(dur) || 0, embeddable, availability: avail,
      quality: embeddable ? 'audio' : 'phone', phoneChecked: true, restream: liveSt === 'is_live', liveStatus: liveSt });
    log('job', job.id, 'phone probe', embed, avail, liveSt, '->', job.restream ? 'restream' : job.quality);
    if (liveSt === 'is_upcoming') return update(job, { status: 'error', error: tr('Трансляція ще не почалася. Натисніть «Повторити», коли вона почнеться.'), stage: '' });
  }
  if (job.phone && job.restream) {
    if (!settings.lan) return update(job, { status: 'error', error: tr('Для живої трансляції потрібен перегляд через Wi-Fi: увімкніть його в налаштуваннях (вкладка «Телефон»).'), stage: '' });
    if (!settings.groqKey) return update(job, { status: 'error', error: tr('Щоб глушити мати на телефоні, спершу додайте ключ Groq.'), stage: '' });
    // трансляція може йти годинами: окремо від черги, щоб інші скачування не чекали
    runRestream(job, t, proxy);
    return;
  }
  if (job.phone && settings.lan && !job.streamFailed && settings.groqKey) {
    const res = await streamBody(job, r, t, proxy);
    if (res !== 'fallback') return;
    if (r.stopped) return update(job, { status: 'stopped', live: false, stage: tr('Зупинено.') });
  }
  const args = yt.downloadArgs(t, settings, { proxy, profile: P.profile }, job.url, job);
  log('job', job.id, 'download >', 'yt-dlp', args.join(' ').replace(t.bin, '<bin>'));
  update(job, { status: 'downloading', stage: job.streamBroken ? job.stage : tr('Підключаюсь до YouTube…'), pct: 0, error: null });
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
        const [, vid, title, thumb, dur, res, vcodec, embed, avail, fsize] = l.split('\t');
        // місце перевіряємо, лише коли yt-dlp справді почне качати (файл може вже бути скачаним)
        if (Number(fsize) > 0) sizeInfo = { size: Number(fsize), vid };
        update(job, { vid, title, thumb: thumb !== 'NA' ? thumb : job.thumb, duration: Number(dur) || job.duration, resolution: res, vcodec,
          embeddable: embed === 'True' || embed === 'False' ? isEmbeddable(embed, avail) : job.embeddable, availability: avail && avail !== 'NA' ? avail : job.availability });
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
  if (job.streamBroken || job.hlsDir) {
    try { if (job.hlsDir) fs.rmSync(job.hlsDir, { recursive: true, force: true }); } catch { }
    update(job, { hlsDir: null, streamBroken: false });
  }
  syncLibrary();
  if (job.autoClean) {
    if (settings.groqKey) { update(job, { status: 'waiting', stage: tr('Чекає на очищення') }); setImmediate(() => enqueue('clean', job.id, { analyzeOnly: !!job.phone })); }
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
async function cleanBody(job, { renderOnly = false, analyzeOnly = false } = {}, r) {
  const t = tp();
  if (!job.source || !fs.existsSync(job.source)) throw new Error(tr('Файл не знайдено: {f}', { f: job.source || '—' }));
  const register = (c) => r.children.add(c);
  let hits;
  if (!renderOnly) {
    update(job, { status: 'analyzing', stage: tr('Готую звук…'), pct: 0, error: null });
    const wdir = workDir(job);
    if (fs.existsSync(path.join(wdir, 'live_0.json'))) {
      update(job, { analyzed: false, analyzedUntil: 0 });   // hits.json тепер оновлюється частинами
      try {
        const dur0 = job.duration || 0;
        const a = await clean.analyzeFileLive({ t, fetcher, key: settings.groqKey, settings, file: job.source, workDir: wdir, signal: r.abort.signal, register,
          onWait: (s, code) => update(job, { stage: code === 429 ? tr('Ліміт безкоштовного Groq: чекаю {s} с…', { s }) : tr('Groq зайнятий, повтор через {s} с…', { s }) }),
          onUpdate: ({ hits: h, until }) => update(job, { analyzedUntil: until === Infinity ? -1 : until, hitCount: h.length, mutedWords: h.filter((x) => x.on).length, marks: marksFor(job, h),
            pct: dur0 && until !== Infinity ? Math.min(99, until / dur0 * 100) : job.pct, stage: until === Infinity ? '' : tr('мати перевірено до {t}', { t: fmtT(until) }) }) });
        hits = a.hits;
        update(job, { duration: job.duration || a.duration, hitCount: hits.length, analyzed: true, analyzedUntil: -1, hitsRev: (job.hitsRev || 0) + 1 });
        log('job', job.id, 'analyzed (continued from live chunks)', a.words.length, 'words', hits.length, 'hits');
      } catch (e) {
        if (r.stopped) return update(job, { status: 'stopped', stage: tr('Зупинено. Розпізнані частини збережено - повтор продовжить з місця зупинки.') });
        throw e;
      }
    } else try {
      if (job.phone) update(job, { analyzed: false, analyzedUntil: 0 });
      const a = await clean.analyze({
        t, fetcher, key: settings.groqKey, settings, file: job.source, workDir: workDir(job), signal: r.abort.signal, register,
        onProgress: (d, n) => update(job, { pct: (d / n) * 100, stage: tr('Розпізнаю мовлення: {d} з {n} частин', { d, n }) }),
        onWait: (s, code) => update(job, { stage: code === 429 ? tr('Ліміт безкоштовного Groq: чекаю {s} с…', { s }) : tr('Groq зайнятий, повтор через {s} с…', { s }) }),
      });
      hits = a.hits;
      log('job', job.id, 'audio start', a.transcript.audioStart, 'gaps', a.transcript.gaps, 'total', a.transcript.gapTotal, 's; language', a.transcript.detected || a.transcript.lang);
      update(job, { duration: job.duration || a.info.duration, hitCount: hits.length, analyzed: true, analyzedUntil: -1, hitsRev: (job.hitsRev || 0) + 1 });
      log('job', job.id, 'analyzed', a.transcript.words.length, 'words', hits.length, 'hits');
    } catch (e) {
      if (r.stopped) return update(job, { status: 'stopped', stage: tr('Зупинено. Розпізнані частини збережено - повтор продовжить з місця зупинки.') });
      throw e;
    }
  } else {
    await retime(job, register, r.abort.signal);
    if (r.stopped) return update(job, { status: job.clean ? 'done' : 'downloaded', stage: tr('Зупинено.') });
    hits = readHits(job);
  }
  if (analyzeOnly) {
    // для телефона окремий файл не потрібен: приглушує плеєр
    update(job, { status: 'downloaded', stage: '', pct: 100, mutedWords: hits.filter((h) => h.on).length, marks: marksFor(job, hits) });
    send('phone-ready', job.id);
    return;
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
  if (ffChild && ffChild.exitCode === null) return { ok: true, message: tr('Вікно Firefox уже відкрите.') };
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
  saveSettings();
  if (before.uiLang !== settings.uiLang) { applyLang(); if (win) win.webContents.reload(); }   // reload з самої сторінки блокує will-navigate
  if (['account', 'cookiesFile'].some((k) => before[k] !== settings[k])) checkLogin();
  if (before.lan !== settings.lan && !settings.lan) stopLan();
  if (before.outDir !== settings.outDir) { fs.mkdirSync(settings.outDir, { recursive: true }); syncLibrary(); }
  return settings;
});
H('setup:run', () => { runSetup(); return { ok: true }; });
H('job:add-url', ({ url, quality, autoClean, liveFromStart, waitLive, phone: forPhone }) => {
  url = String(url || '').trim();
  if (!/^https?:\/\//i.test(url)) return { ok: false, message: tr('Вставте посилання на відео (починається з https://).') };
  const vidOf = (u) => (/(?:[?&]v=|youtu\.be\/|\/(?:live|shorts|embed)\/)([\w-]{11})/.exec(u || '') || [])[1];
  const vid = vidOf(url);
  const same = jobs.filter((j) => j.url === url || (vid && (j.vid === vid || vidOf(j.url) === vid)));
  if (same.some((j) => ACTIVE_ST.includes(j.status) && !!j.phone === !!forPhone)) return { ok: false, message: forPhone ? tr('Це відео вже готується для телефона.') : tr('Це відео вже в черзі.') };
  if (forPhone) {
    const ready = same.find((j) => j.analyzed && j.source && fs.existsSync(j.source));
    if (ready) return { ok: true, id: ready.id, existing: true };
    // відео вже скачане, але ще не перевірене: не качаємо вдруге, лише шукаємо мати
    const have = same.find((j) => j.source && fs.existsSync(j.source) && !ACTIVE_ST.includes(j.status));
    if (have && settings.groqKey) {
      update(have, { phone: true, status: 'waiting', stage: tr('Чекає на пошук матів'), error: null });
      enqueue('clean', have.id, { analyzeOnly: true });
      return { ok: true, id: have.id, watchNow: !!settings.lan && phone.lanAddresses().length > 0 };
    }
  }
  if (forPhone && !settings.groqKey) return { ok: false, message: tr('Щоб глушити мати на телефоні, спершу додайте ключ Groq.') };
  const job = { id: newId(), kind: 'yt', url, title: url, quality: quality || settings.quality, autoClean: forPhone ? true : !!autoClean, phone: !!forPhone,
    liveFromStart: !!liveFromStart, waitLive: !!waitLive, status: 'queued', stage: tr('У черзі'), pct: 0, createdAt: Date.now() };
  job.watchNow = !!forPhone && !!settings.lan && phone.lanAddresses().length > 0;
  jobs.unshift(job); update(job, {}); enqueue('dl', job.id);
  return { ok: true, id: job.id, watchNow: job.watchNow };
});
H('job:add-files', async (files) => {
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
    if (known) { ids.push(known.id); continue; }
    const job = { id: newId(), kind: 'file', title: path.basename(f, path.extname(f)), source: f, inLib: inDir(f, settings.outDir), status: 'downloaded', stage: '',
      pct: 0, createdAt: Date.now(), autoClean: false };
    jobs.unshift(job); update(job, {}); ids.push(job.id);
    clean.probe(tp(), f).then((i) => update(job, { duration: i.duration })).catch(() => {});
  }
  return { ok: true, ids };
});
H('job:clean', (id) => {
  const job = jobs.find((j) => j.id === id);
  if (!job) return { ok: false };
  if (!settings.groqKey) return { ok: false, message: tr('Спершу додайте ключ Groq у налаштуваннях.') };
  update(job, { status: 'waiting', stage: tr('Чекає на очищення'), error: null });
  enqueue('clean', id, { analyzeOnly: !!job.phone });
  return { ok: true };
});
H('job:retry', (id) => {
  const job = jobs.find((j) => j.id === id);
  if (!job) return { ok: false };
  if (job.kind === 'yt' && !(job.source && fs.existsSync(job.source))) { update(job, { status: 'queued', stage: job.streamBroken ? tr('Продовжую недокачане…') : tr('У черзі'), error: null, streamFailed: !!job.streamBroken }); enqueue('dl', id); }
  else {
    if (!settings.groqKey) return { ok: false, message: tr('Спершу додайте ключ Groq у налаштуваннях.') };
    update(job, { status: 'waiting', stage: tr('Чекає на очищення'), error: null }); enqueue('clean', id, { analyzeOnly: !!job.phone });
  }
  return { ok: true };
});
// зібрати очищений файл з уже знайдених слів (і для завдань «на телефон»)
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
  unqueue(id);
  jobs = jobs.filter((j) => j.id !== id); saveJobs();
  restreams.delete(id);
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
H('job:save-hits', (id, hits) => {
  const job = jobs.find((j) => j.id === id);
  if (!job) return { ok: false };
  if (running.has(id)) return { ok: false, message: tr('Зачекайте завершення поточної обробки.') };
  fs.mkdirSync(workDir(job), { recursive: true });
  fs.writeFileSync(path.join(workDir(job), 'hits.json'), JSON.stringify(hits));
  update(job, { hitsRev: (job.hitsRev || 0) + 1 });   // очищений файл з попередньої версії списку - застарілий
  if (job.phone && !(job.clean && fs.existsSync(job.clean))) {
    // для телефона файл не збираємо: плеєр бере таймкоди з hits.json
    update(job, { hitCount: hits.length, mutedWords: hits.filter((h) => h.on).length, marks: marksFor(job, hits) });
    return { ok: true, phone: true };
  }
  // очищений файл уже є (і для телефона) - перезбираємо, щоб він не розходився зі списком
  update(job, { hitCount: hits.length, status: 'waiting', stage: tr('Чекає на збирання файлу') });
  enqueue('clean', id, { renderOnly: true });
  return { ok: true };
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
  const args = yt.checkArgs(t, settings, { proxy: await proxyFor(), profile: P.profile }, url.trim(), quality);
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
H('groq:verify', (key) => groq.verifyKey(fetcher, key || settings.groqKey));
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
// ---- телефон
let lan = { server: null, port: 0 };
const APK_URL = 'https://github.com/andriyshevchenko/clean-video/releases/latest/download/CleanVideoPlayer.apk';
function phoneJob(id) {
  const j = jobs.find((x) => x.id === id);
  if (!j) return null;
  if (j.restream) {
    // жива трансляція: телефон грає вже очищений потік, таймкоди не потрібні
    const rs = restreams.get(j.id) || null;
    return { title: j.title, duration: 0, status: j.status, stage: j.status === 'error' ? j.error : j.stage, pct: 0, live: !!j.live, active: ACTIVE_ST.includes(j.status),
      broken: false, analyzedUntil: -1, yt: null, hlsDir: null, file: null, clean: true, intervals: [], rs,
      // трансляція навіть тоді, коли потоку ще немає (черга, перевірка посилання): телефон чекає, а не йде в браузер
      restream: { delay: j.rsDelay || restream.plan(settings.restreamDelay).delay },
      gen: rs ? 'rs:' + (j.rsGen || 0) : 'none' };
  }
  const hasSource = !!(j.source && fs.existsSync(j.source));
  if (!hasSource && !j.phone) return null;
  const mt = (f) => { try { return fs.statSync(f).mtimeMs; } catch { return 0; } };
  const cleanM = j.clean ? mt(j.clean) : 0;
  // очищений файл годиться, лише якщо він новіший за список слів і його ніхто зараз не перезбирає
  const hasClean = !!cleanM && !j.needsRerender && !['waiting', 'analyzing', 'rendering'].includes(j.status) && (j.cleanRev || 0) === (j.hitsRev || 0);
  // відео, яке YouTube дає вбудовувати, телефон бере з YouTube; з ноутбука - лише звук (m4a чи webm)
  const audioFile = hasSource && (/\.(m4a|mp3|opus|wav|flac|ogg)$/i.test(j.source) || (/\.webm$/i.test(j.source) && j.quality === 'audio'));
  const audioOnly = hasSource ? audioFile : j.embeddable !== false;
  const hlsDir = j.hlsDir && fs.existsSync(path.join(j.hlsDir, 'index.m3u8')) ? j.hlsDir : null;
  // поки йде аналіз, телефон бере ще й таймкоди з запасом для плеєра YouTube
  const extra = audioOnly && j.vid ? Number(settings.ytPad) || 0 : 0;
  const iv = clean.intervals(readHits(j), { ...settings, padBefore: (Number(settings.padBefore) || 0) + extra, padAfter: (Number(settings.padAfter) || 0) + extra / 2 });
  const playsClean = hasClean && hasSource && !(audioOnly && j.vid) && !(!audioOnly && hlsDir && ACTIVE_ST.includes(j.status));
  return {
    title: j.title, duration: j.duration || 0, status: j.status, stage: j.status === 'error' ? j.error : j.stage, pct: j.pct || 0,
    // неперевірене глушимо лише поки програма справді перевіряє це відео; не перевірене взагалі - звук як є
    live: !!j.live, active: ACTIVE_ST.includes(j.status), broken: !!j.streamBroken,
    // перевірено частково (телефон, обрив, зупинка, ліміт Groq) - неперевірене глушимо; не перевірялось зовсім і не для телефона - звук як є
    analyzedUntil: j.analyzed ? -1 : (j.live || j.phone || j.analyzedUntil > 0) ? Math.max(0, j.analyzedUntil || 0) : -1,
    yt: audioOnly && j.vid ? j.vid : null,
    // HLS віддаємо, доки він є: телефон, що почав дивитися під час скачування, дограє той самий потік.
    // Але якщо вже є очищений файл - лише його: HLS - це оригінал, а таймкодів тоді не передаємо
    hlsDir: !audioOnly && !playsClean ? hlsDir : null,
    file: hasSource && !(audioOnly && j.vid) ? (hasClean ? j.clean : j.source) : null,
    // таймкоди не потрібні лише тоді, коли телефон справді грає очищений файл
    clean: playsClean, intervals: playsClean ? [] : iv,
    // що саме грає телефон: зміниться - сторінка перезавантажиться з того самого місця
    gen: !audioOnly && hlsDir && !playsClean ? 'hls:' + (j.hlsGen || 0) : audioOnly && j.vid ? 'yt:' + j.vid : hasSource ? 'file:' + (playsClean ? j.clean + ':' + cleanM : j.source) : 'none',
  };
}
// сервер стартує лише при першому QR «Через ноутбук»: інакше Windows питала б про брандмауер усіх, навіть хто телефоном не користується
let lanStarting = null;
function startLan() {
  if (!settings.lan) return Promise.resolve(lan);
  if (lan.server) return Promise.resolve(lan);
  if (lanStarting) return lanStarting;
  if (!settings.phoneToken) { settings.phoneToken = require('crypto').randomBytes(16).toString('hex'); saveSettings(); }
  lanStarting = phone.startServer({ token: settings.phoneToken, getJob: phoneJob, log, port: Number(settings.lanPort) || 8765 }).then((r) => {
    lan = r; lanStarting = null;
    log('phone server', r.port ? 'listening on ' + r.port : 'failed ' + r.error);
    if (r.port && r.port !== settings.lanPort) { settings.lanPort = r.port; saveSettings(); }   // той самий порт наступного разу: старі QR працюють
    if (!settings.lan) stopLan();
    return lan;
  });
  return lanStarting;
}
function stopLan() {
  if (lan.server) { try { lan.server.closeAllConnections(); } catch { } lan.server.close(); }
  lan = { server: null, port: 0 };
}
H('phone:lan-info', () => ({ enabled: !!settings.lan, running: !!lan.server, port: lan.port || Number(settings.lanPort) || 8765, addresses: phone.lanAddresses(), error: lan.error }));
H('phone:qr', async (id, mode) => {
  const j = jobs.find((x) => x.id === id);
  if (!j) return { ok: false, message: tr('Відео не знайдено.') };
  const hits = readHits(j);
  const analyzed = !!j.analyzed;
  const ips = phone.lanAddresses();
  const canYt = !!j.vid && !j.restream;
  const hasVideoFile = !!(j.source && fs.existsSync(j.source) && !/\.(m4a|mp3|opus|wav|flac|ogg)$/i.test(j.source) && !(/\.webm$/i.test(j.source) && j.quality === 'audio'));
  const canLan = !!settings.lan && ips.length > 0 && ((!!j.source && fs.existsSync(j.source)) || !!j.phone);
  if (mode === 'lan' || (!mode && !(canYt && j.embeddable !== false) && canLan)) await startLan();
  // перевірено не все (обробка йде, зупинена, ліміт Groq): публічне посилання глушило б лише перевірене - тільки Wi-Fi
  const busyNow = !!j.live || ACTIVE_ST.includes(j.status) || (!!j.phone && !j.analyzed);
  // поки відео ще качається й перевіряється, працює лише Wi-Fi: публічне посилання містить тільки готові таймкоди
  if (!mode) mode = busyNow && canLan ? 'lan' : canYt && j.embeddable !== false ? 'yt' : canLan ? 'lan' : canYt ? 'yt' : 'lan';
  let url = null, message = '';
  if (mode === 'yt') {
    if (!canYt) message = tr('Це не відео з YouTube, тож його можна дивитися лише з ноутбука через Wi-Fi.');
    else if (busyNow) message = tr('Посилання для будь-якої мережі з\'явиться, коли програма перевірить усе відео. Поки що дивіться через Wi-Fi.');
    else {
      const extra = (Number(settings.ytPad) || 0);
      const iv = clean.intervals(hits, { ...settings, padBefore: (Number(settings.padBefore) || 0) + extra, padAfter: (Number(settings.padAfter) || 0) + extra / 2 });
      url = phone.youtubeUrl({ vid: j.vid, title: j.title, duration: j.duration, intervals: iv, lang: I18N.lang() });
    }
  } else {
    if (!settings.lan) message = tr('Перегляд через Wi-Fi вимкнено в налаштуваннях (вкладка «Телефон»).');
    else if (!lan.server) message = tr('Не вдалося запустити сервер для телефона: {e}.', { e: lan.error || tr('невідома помилка') });
    else if (!ips.length) message = tr('Ноутбук не підключений до мережі Wi-Fi чи Ethernet.');
    else if (!j.phone && (!j.source || !fs.existsSync(j.source))) message = tr('Файл відео не знайдено на ноутбуці.');
    else url = `http://${ips[0]}:${lan.port}/w/${encodeURIComponent(j.id)}?k=${settings.phoneToken}&l=${I18N.lang()}`;
  }
  let qr = null;
  if (url) {
    try { qr = await require('qrcode').toDataURL(url, { errorCorrectionLevel: 'L', margin: 2, width: 440, color: { dark: '#16172aff', light: '#ffffffff' } }); }
    catch (e) { message = tr('Забагато місць для приглушення, щоб вмістити їх у QR-код. Скористайтеся режимом «Через ноутбук».'); url = null; }
  }
  return { ok: !!url, mode, url, qr, message, canYt, canLan: !!settings.lan, analyzed, hits: hits.filter((h) => h.on).length, live: !!j.live || ACTIVE_ST.includes(j.status),
    restream: j.restream ? { delay: j.rsDelay || restream.plan(settings.restreamDelay).delay, on: restreams.has(j.id) && !!j.live } : null, apk: APK_URL,
    audioOnly: !hasVideoFile, embeddable: j.embeddable, availability: j.availability, ips };
});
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
    backgroundColor: '#0d0f13', show: false, title: 'Clean Video',
    icon: path.join(__dirname, 'ui', 'icon.png'),
    titleBarStyle: isWin ? 'hidden' : 'default',
    titleBarOverlay: isWin ? { color: '#0d0f13', symbolColor: '#c9ced8', height: 44 } : undefined,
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
app.on('second-instance', () => { if (win) { if (win.isMinimized()) win.restore(); win.show(); win.focus(); } });

// мова програми: вибрана в налаштуваннях або мова Windows
function applyLang() { I18N.setLang(settings.uiLang || I18N.pick(app.getLocale())); }
if (gotLock) app.whenReady().then(() => {
  applyLang();
  log('start', app.getVersion(), process.platform, 'data', HOME);
  if (migrated.length) log('migrated from exe folder:', migrated.join(', '));
  createWindow();
  upd = updater.start({ app, log, send, isBusy: () => running.size > 0 });
  win.webContents.once('did-finish-load', () => {
    if (!tools.status(HOME).core) runSetup();
    else { checkLogin(); warmTools(); }
    // телефоном уже користувались: сервер одразу, щоб відкриті на телефоні сторінки й старі QR працювали після перезапуску
    if (settings.lan && settings.phoneToken) startLan();
    syncLibrary();
    setInterval(syncLibrary, 60000);
  });
});
function stopAll() { for (const r of running.values()) { r.stopped = true; r.abort.abort(); for (const c of r.children) killTree(c); } }
app.on('window-all-closed', () => app.quit());
// і при закритті вікна, і при встановленні оновлення (quitAndInstall не викликає window-all-closed)
app.on('before-quit', () => { stopAll(); clearTimeout(saveTimer); saveJobs(); stopLan(); });
process.on('uncaughtException', (e) => { log('uncaught', e.stack || e); });
