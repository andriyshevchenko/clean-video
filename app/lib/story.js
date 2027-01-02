'use strict';
// «Проходження»: журнали подій усіх відео одного проходження -> одна хроніка -> сценарій ролика -> чорновий mp4,
// і розмова про проходження. Усі часи беруться з журналів: модель посилається на номери подій і моментів, а не пише
// таймкоди сама, - тому вигаданого моменту в хроніці чи в ролику бути не може.
const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const { run } = require('./proc');
const ai = require('./ai');
const tech = require('./tech');

const PROMPT_V = 1;
const LANG = { ru: 'Russian', uk: 'Ukrainian', en: 'English', pl: 'Polish', de: 'German' };
const KINDS = ['fight', 'escape', 'close_call', 'discovery', 'funny', 'story', 'trade', 'atmosphere', 'crash'];
const sha = (x) => crypto.createHash('sha1').update(typeof x === 'string' ? x : JSON.stringify(x)).digest('hex').slice(0, 16);
const readJson = (f) => { try { return JSON.parse(fs.readFileSync(f, 'utf8')); } catch { return null; } };
const writeAtomic = (f, data) => { const t = f + '.tmp'; fs.writeFileSync(t, data); fs.renameSync(t, f); };
const str = (x, n) => (x == null ? '' : String(x).replace(/\s+/g, ' ').trim().slice(0, n));
const text = (x, n) => (x == null ? '' : String(x).trim().slice(0, n));
const clamp = (x, a, b) => Math.max(a, Math.min(b, x));
const langName = (l) => LANG[l] || l || 'Ukrainian';
function tc(ms) {
  const s = Math.max(0, Math.floor(ms / 1000)), h = Math.floor(s / 3600), m = Math.floor(s / 60) % 60;
  return (h ? h + ':' + String(m).padStart(2, '0') : m) + ':' + String(s % 60).padStart(2, '0');
}

// Відео одного проходження - ті, що мають спільний префікс: da_2026-12-14_01 -> da
const groupOf = (id) => { const m = /^(.+)_\d{4}-\d{2}-\d{2}_\d+$/.exec(String(id)); return m ? m[1] : 'video'; };
const byOrder = (a, b) => String(a.id).localeCompare(String(b.id), 'en', { numeric: true });

// ---------------------------------------------------------------- журнал текстом для моделі
function journal(events) {
  return events.map((e, i) => [
    `#${i + 1} ${tc(e.t_start_ms)}-${tc(e.t_end_ms != null ? e.t_end_ms : e.t_start_ms)}`,
    e.location ? str(e.location, 80) : null,
    'imp ' + (e.importance || 1) + (e.hp ? ', hp ' + e.hp : ''),
    (e.tags || []).join(',') || null,
    str(e.summary, 700),
    e.heard ? 'heard: ' + str(e.heard, 220) : null,
    e.text_seen ? 'screen: ' + str(e.text_seen, 260) : null,
  ].filter(Boolean).join(' | ')).join('\n');
}
const eventsHash = (events) => sha(journal(events || []));

// довгий запис - більше моментів і розділів: інакше за 73 хвилини виходило стільки ж, як за 30. До 40 хв усе як було
const longK = (ms) => Math.min(2.5, Math.max(1, (Number(ms) || 0) / 2400000));
function digestPrompt(lang, game, k = 1) {
  const r = (n) => Math.round(n * k);
  return [
    `You are the chronicler of one long gameplay playthrough${game ? ' of ' + game : ''}. The player tries to finish the game without dying. You get the event log of ONE recording and the state in which the previous recording ended.`,
    'Turn the log into a digest: what really happened, as a connected story with causes and consequences, not a list of actions.',
    'The log was written minute by minute by another model and has small mistakes: a location can "jump back" for a few events, the same fact can repeat, names can be misspelled. Use common sense: the location changes only through a transition or a loading screen.',
    'Use only what is in the log. Never invent events, numbers or names.',
    `Write all texts in ${langName(lang)}. Keep names of places, items, characters and quests as in the game.`,
    'Answer with JSON only:',
    '{"title":"","summary":"","chapters":[{"from":1,"to":9,"location":"","title":"","summary":""}],"state":{"location":"","health":"","money":"","gear":[],"quests_active":[],"quests_done":[],"note":""},"close_calls":[{"event":1,"text":""}],"highlights":[{"from":1,"to":2,"title":"","why":"","kind":"fight","score":7}]}',
    '- from, to, event: event numbers (#) from the log.',
    '- title: short name of this recording. summary: 4-8 sentences.',
    `- chapters: ${r(3)}-${r(8)}, they cover the whole log in order. summary: 2-4 sentences each.`,
    '- state: what the player has at the END of this recording; carry over what is still true from the previous state.',
    '- close_calls: moments when the player was really close to death (heavy damage, critical health, narrow escape). Can be empty.',
    `- highlights: ${r(8)}-${r(20)} moments worth showing in a YouTube video: fights, escapes, close calls, discoveries, funny lines or bugs, story turns, a few atmospheric ones. Prefer short ranges of 1-2 events. Skip walking, menus and inventory.`,
    `- kind: one of ${JSON.stringify(KINDS)}. score: 1-10, how strong the moment is for a viewer; 9-10 is rare.`,
  ].join('\n');
}

const num = (x) => (x == null || x === '' ? NaN : Math.round(Number(String(x).replace(/^#/, ''))));
const range = (a, b, n) => { let x = num(a), y = num(b); if (!Number.isFinite(x)) return null; if (!Number.isFinite(y)) y = x; x = clamp(x, 1, n); y = clamp(y, x, n); return [x - 1, y - 1]; };
const endOf = (e) => (e.t_end_ms != null ? Math.max(e.t_end_ms, e.t_start_ms) : e.t_start_ms);
// найкращий кадр події (мініатюра) - це і є момент, який модель назвала найпоказовішим
const frameMs = (f) => { const m = /(\d{9})\.jpg$/.exec(f || ''); return m ? Number(m[1]) : null; };
function span(events, r) {
  const list = events.slice(r[0], r[1] + 1);
  const top = list.reduce((a, e) => ((e.importance || 0) > (a.importance || 0) ? e : a), list[0]);
  const start = list[0].t_start_ms, end = Math.max(...list.map(endOf), start + 1000);
  const best = frameMs(top.frame);
  return { start_ms: start, end_ms: end, best_ms: best != null ? clamp(best, start, end) : Math.round((top.t_start_ms + endOf(top)) / 2), frame: top.frame || null };
}
const strList = (x, n = 30) => (Array.isArray(x) ? x : x ? [x] : []).map((s) => str(typeof s === 'object' && s ? s.name || s.title || JSON.stringify(s) : s, 120)).filter(Boolean).slice(0, n);
function cleanDigest(j, id, events) {
  const n = events.length;
  if (!j || typeof j !== 'object' || !n) return null;
  const chapters = (Array.isArray(j.chapters) ? j.chapters : []).map((c) => {
    const r = c && range(c.from, c.to, n); if (!r) return null;
    const s = span(events, r);
    return { video: id, start_ms: s.start_ms, end_ms: s.end_ms, frame: s.frame, location: str(c.location, 120), title: str(c.title, 160), summary: text(c.summary, 1500) };
  }).filter((c) => c && (c.title || c.summary)).sort((a, b) => a.start_ms - b.start_ms);
  if (!chapters.length || !text(j.summary, 10)) return null;
  const st = j.state && typeof j.state === 'object' ? j.state : {};
  return {
    id, title: str(j.title, 160), summary: text(j.summary, 3000), chapters,
    state: { location: str(st.location, 120), health: str(st.health, 120), money: str(st.money, 200), gear: strList(st.gear), quests_active: strList(st.quests_active), quests_done: strList(st.quests_done, 60), note: str(st.note, 400) },
    close_calls: (Array.isArray(j.close_calls) ? j.close_calls : []).map((c) => {
      const r = c && range(c.event, c.event, n); if (!r) return null;
      return { video: id, ...span(events, r), text: text(c.text, 600) };
    }).filter((c) => c && c.text),
    highlights: (Array.isArray(j.highlights) ? j.highlights : []).map((h) => {
      const r = h && range(h.from, h.to, n); if (!r) return null;
      return { video: id, ...span(events, r), title: str(h.title, 160), why: text(h.why, 500), kind: KINDS.includes(h.kind) ? h.kind : 'story', score: clamp(Math.round(Number(h.score)) || 5, 1, 10) };
    }).filter((h) => h && h.title).sort((a, b) => a.start_ms - b.start_ms).map((h, i) => ({ hid: id + '#' + (i + 1), ...h })),
  };
}

// короткі позначки V3 / V3H5 замість довгих назв: дешевше, і модель не помиляється в іменах
function index(digests) {
  const v = new Map(), h = new Map();
  digests.forEach((d, i) => { v.set('V' + (i + 1), d); d.highlights.forEach((x, k) => h.set(`V${i + 1}H${k + 1}`, x)); });
  return { v, h, alias: (id) => { for (const [k, d] of v) if (d.id === id) return k; return null; } };
}
function digestText(d, a, { highlights = true, state = true } = {}) {
  const s = d.state;
  return [
    `== ${a} (${d.id}, ${tc(d.duration_ms || 0)}): ${d.title}`,
    d.summary,
    ...d.chapters.map((c) => `- ${tc(c.start_ms)}-${tc(c.end_ms)} [${c.location}] ${c.title}: ${c.summary}`),
    d.close_calls.length ? 'Close calls: ' + d.close_calls.map((c) => `${tc(c.start_ms)} ${c.text}`).join(' / ') : null,
    state ? `State at the end: ${[s.location, s.health && 'health ' + s.health, s.money && 'money ' + s.money, s.gear.length && 'gear: ' + s.gear.join(', '), s.quests_active.length && 'active quests: ' + s.quests_active.join(', '), s.note].filter(Boolean).join('; ')}` : null,
    highlights ? 'Highlights:\n' + d.highlights.map((h, k) => `${a}H${k + 1} ${tc(h.start_ms)} (${Math.round((h.end_ms - h.start_ms) / 1000)} s, ${h.kind}, score ${h.score}) ${h.title}: ${h.why}`).join('\n') : null,
  ].filter(Boolean).join('\n');
}

// стисло - для розмови, коли відео багато: інакше кожне питання коштувало б як уся хроніка
const digestShort = (d, a) => [`== ${a} (${d.id}, ${tc(d.duration_ms || 0)}): ${d.title}`, d.summary, d.chapters.map((c) => `${tc(c.start_ms)} [${c.location}] ${c.title}`).join('; '),
  d.close_calls.length ? 'Close calls: ' + d.close_calls.map((c) => `${tc(c.start_ms)} ${str(c.text, 160)}`).join(' / ') : null, d.state.money ? 'Money: ' + d.state.money : null].filter(Boolean).join('\n');

function overallPrompt(lang, game) {
  return [
    `You are the chronicler of one gameplay playthrough${game ? ' of ' + game : ''}. The player tries to finish the game without dying. You get digests of all recordings so far, in order (V1, V2, ...).`,
    'Write one connected chronicle of the whole playthrough: how it develops, what the player wants, what he gains and loses, where the tension is. It should read like a story, not like a list.',
    'Use only facts from the digests.',
    `Write in ${langName(lang)}. Keep names of places, items, characters and quests as in the game.`,
    'Answer with JSON only:',
    '{"title":"","logline":"","parts":[{"title":"","videos":["V1"],"text":""}],"progress":[{"video":"V1","text":""}],"now":"","top":["V1H3"],"video_idea":""}',
    '- logline: 1-2 sentences, what this playthrough is about.',
    '- parts: the story by stages (usually one per big location or turning point), 3-8 sentences each.',
    '- progress: how the character grows - gear, money, reputation, one short line per recording where something changed.',
    '- now: where the player stands now and what lies ahead.',
    '- top: ids of the 5-15 strongest highlights of the whole playthrough, best first.',
    '- video_idea: 2-4 sentences - the best angle for a YouTube video made from this footage.',
  ].join('\n');
}
function cleanOverall(j, ix) {
  if (!j || typeof j !== 'object') return null;
  const vid = (x) => { const d = ix.v.get(String(x).trim()); return d ? d.id : null; };
  const parts = (Array.isArray(j.parts) ? j.parts : []).map((p) => p && ({ title: str(p.title, 160), videos: strList(p.videos).map(vid).filter(Boolean), text: text(p.text, 4000) })).filter((p) => p && p.text);
  if (!parts.length) return null;
  const top = [...new Set(strList(j.top, 40))].map((k) => ix.h.get(k)).filter(Boolean).map((h) => h.hid);
  return {
    title: str(j.title, 200), logline: text(j.logline, 800), parts,
    progress: (Array.isArray(j.progress) ? j.progress : []).map((p) => p && ({ video: vid(p.video), text: str(p.text, 400) })).filter((p) => p && p.video && p.text),
    now: text(j.now, 1500), top, video_idea: text(j.video_idea, 1500),
  };
}

const zero = () => ({ prompt: 0, completion: 0, cost: 0 });
const addUsage = (a, u) => { a.prompt += u.prompt || 0; a.completion += u.completion || 0; a.cost += u.cost || 0; return a; };
const metered = (o, sum) => ({ ...o, onUsage: (u) => { addUsage(sum, u); o.onUsage && o.onUsage(u); } });

// ---- дописування: новий запис додає свої розділи, написане раніше лишається слово в слово
function appendPrompt(lang, game, fix, k = 1) {
  return [
    `You are the chronicler of one gameplay playthrough${game ? ' of ' + game : ''}. The player tries to finish the game without dying. The chronicle below is already written and read.`,
    fix ? 'The log of one recording was corrected. Write again only the passage marked PASSAGE, using the digests. Everything before and after it stays as it is, so the new passage must fit between them.'
      : 'New recordings have arrived. Write only the continuation: what these recordings add. Do not retell, summarize or change the earlier parts.',
    'Keep the tone and style of the existing chronicle. Use only facts from the digests.',
    `Write in ${langName(lang)}. Keep names of places, items, characters and quests as in the game.`,
    'Answer with JSON only:',
    '{"parts":[{"title":"","videos":["V1"],"text":""}],"progress":[{"video":"V1","text":""}],"now":"","top":["V1H3"]}',
    `- parts: ${fix ? 'the passage, by stages' : 'the new parts, usually 1-2 per recording (one per big location or turning point)'}, 3-8 sentences each.`,
    '- progress: how the character grew - gear, money, reputation; at most one short line per recording, none if nothing changed.',
    '- now: where the player stands at the end of the last digest and what lies ahead.',
    `- top: ids of the ${Math.round(2 * k)}-${Math.round(5 * k)} strongest highlights of each recording${k > 1 ? ' (fewer for a short one)' : ''}.`,
  ].join('\n');
}
function cleanPatch(j, ix, ids) {
  const c = cleanOverall(j, ix); if (!c) return null;
  const own = new Set(ids);
  return { parts: c.parts.map((p) => (p.videos.length ? p : { ...p, videos: [...ids] })), progress: c.progress.filter((p) => own.has(p.video)), now: c.now, top: c.top.filter((h) => own.has(h.split('#')[0])) };
}
// попередня хроніка - поруч, у story.prev.json
const keepOld = (dir) => { try { fs.copyFileSync(path.join(dir, 'story.json'), path.join(dir, 'story.prev.json')); } catch { } };
// old - готова хроніка тією самою мовою. Платимо за дайджест кожного нового (чи зміненого) запису й за його розділи - однаково, скільки б записів уже було
async function append(o, oo, usage, videos, old, digestOf) {
  const model = o.model || ai.DEFAULT_MODEL, hash = new Map(videos.map((v) => [v.id, eventsHash(v.events)])), have = new Map((old.videos || []).map((v) => [v.id, v.hash])), at = new Map(videos.map((v, i) => [v.id, i]));
  // запис саги, якого зараз не прочитати (його саме дорозпізнають, диск відключено), не прибрано: його розділи лишаються
  const known = new Set(o.known || []), order = new Map([...new Set([...videos.map((v) => v.id), ...[...have.keys()].filter((id) => known.has(id))])].map((id) => ({ id })).sort(byOrder).map((v, i) => [v.id, i])), newest = [...order.keys()].pop();
  const D = new Map(old.digests.filter((d) => order.has(d.id)).map((d) => [d.id, d])), fresh = videos.filter((v) => have.get(v.id) !== hash.get(v.id) || !D.has(v.id)), gone = [...have.keys()].filter((id) => !order.has(id));
  if (!fresh.length && !gone.length) return { ...old, usage };
  let ov = { ...old.overall, parts: old.overall.parts.map((p) => ({ ...p, videos: (p.videos || []).filter((id) => order.has(id)) })).filter((p, i) => p.videos.length || !(old.overall.parts[i].videos || []).length), progress: (old.overall.progress || []).filter((p) => order.has(p.video)), top: (old.overall.top || []).filter((h) => order.has(h.split('#')[0])) };
  const done = new Map([...have].filter(([id, h]) => order.has(id) && D.has(id) && (!hash.has(id) || hash.get(id) === h))), byOrd = (a, b) => order.get(a) - order.get(b);
  keepOld(o.dir);
  const save = () => {
    const ids = [...done.keys()].sort(byOrd), st = { ...old, v: 1, lang: o.lang, model, game: o.game || null, at: Date.now(), usage, videos: ids.map((id) => ({ id, hash: done.get(id) })), digests: ids.map((id) => D.get(id)), overall: ov };
    writeAtomic(path.join(o.dir, 'story.json'), JSON.stringify(st, null, 1)); return st;
  };
  // усі нові в кінці дописуємо разом; виправлений чи вставлений посередині - окремо
  let k = videos.length; while (k > 0 && !have.has(videos[k - 1].id)) k--;
  const tail = videos.slice(k), groups = [...fresh.filter((v) => !tail.includes(v)).map((v) => [v]), ...(tail.length ? [tail] : [])], total = fresh.length + groups.length;
  let n = 0; const tick = (stage) => o.onProgress && o.onProgress({ stage, done: n, total, usage });
  for (const g of groups) {
    const ids = g.map((v) => v.id), fix = have.has(ids[0]);
    for (const v of g) { tick('digest'); const i = at.get(v.id), before = videos.slice(0, i).reverse().find((x) => D.has(x.id)); D.set(v.id, await digestOf(v, i, before ? D.get(before.id) : null)); n++; }
    tick('overall');
    const own = new Set(ids), hit = ov.parts.map((p, i) => (p.videos.some((id) => own.has(id)) ? i : -1)).filter((i) => i >= 0);
    // розділи про цей запис - або місце за останнім розділом про раніші записи
    // переписуємо лише перший суцільний уривок про цей запис; що між уривками - чуже, його не чіпаємо
    let len = 0; while (len < hit.length && hit[len] === hit[0] + len) len++;
    const from = hit.length ? hit[0] : ov.parts.reduce((a, p, i) => (!p.videos.length || p.videos.some((id) => byOrd(id, ids[0]) < 0) ? i + 1 : a), 0);
    const cut = ov.parts.slice(from, from + len), all = [...new Set([...ids, ...cut.flatMap((p) => p.videos)])].filter((id) => D.has(id)).sort(byOrd), ix = index(all.map((id) => D.get(id)));
    const say = (l) => l.map((p) => `## ${p.title}\n${p.text}`).join('\n\n');
    const user = [`Chronicle: ${ov.title}. ${ov.logline}`, ov.parts.slice(0, from).length ? say(ov.parts.slice(0, from)) : '(nothing before)', len ? 'PASSAGE (write it again):\n' + say(cut) : null, ov.parts.length > from + len ? 'WHAT FOLLOWS (do not write it):\n' + say(ov.parts.slice(from + len)) : null,
      `DIGESTS${fix || len ? '' : ' OF THE NEW RECORDINGS'}:\n` + all.map((id, i) => digestText(D.get(id), 'V' + (i + 1))).join('\n\n')].filter(Boolean).join('\n\n') + ai.notes(o.hint);
    const p = await ai.askJson(oo, [{ role: 'system', content: appendPrompt(o.lang, o.game, !!len, Math.max(...g.map((v) => longK(v.duration_ms)))) }, { role: 'user', content: user }], { maxTokens: 24000, check: (j) => cleanPatch(j, ix, ids) });
    ov = { ...ov, parts: [...ov.parts.slice(0, from), ...p.parts, ...ov.parts.slice(from + len).filter((x) => !x.videos.length || x.videos.some((id) => !own.has(id)))], progress: [...ov.progress.filter((x) => !own.has(x.video)), ...p.progress].sort((a, b) => byOrd(a.video, b.video)),
      top: [...ov.top.filter((h) => !own.has(h.split('#')[0])), ...p.top], now: own.has(newest) && p.now ? p.now : ov.now };
    for (const v of g) done.set(v.id, hash.get(v.id));
    n++; save();   // зупинили чи скінчились гроші - дописане лишається
  }
  return save();
}

// Хроніка. o: { dir, videos: [{ id, events, duration_ms }], lang, game, url, key, model, signal, fetch, onUsage, onWait, onProgress }
// Дайджест кожного відео кешується: додали нове відео - платимо лише за нього і за загальну історію
async function build(o) {
  const videos = o.videos.filter((v) => v.events && v.events.length).sort(byOrder);
  if (!videos.length) throw new Error('Немає жодного розпізнаного відео.');
  const cache = path.join(o.dir, '.state', 'digests');
  fs.mkdirSync(cache, { recursive: true });
  const usage = zero(), oo = metered(o, usage);
  const model = o.model || ai.DEFAULT_MODEL, digests = [];
  const keys = [];
  // переписуємо все заново. Перервали - наступного разу продовжимо: переписане після початку вдруге не оплачуємо
  const mark = path.join(o.dir, '.state', 'rewrite.json');
  let since = 0;
  if (o.again) { const m = readJson(mark); since = m && m.at && m.lang === o.lang && m.model === (o.model || ai.DEFAULT_MODEL) ? m.at : Date.now(); writeAtomic(mark, JSON.stringify({ at: since, lang: o.lang, model: o.model || ai.DEFAULT_MODEL })); }
  const recent = (f) => { try { return fs.statSync(f).mtimeMs >= since - 1000; } catch { return false; } };
  const digestOf = async (v, i, prev) => {
    // ключ - лише власний журнал: змінився один запис чи вибрали іншу модель - прочитане вдруге не читаємо й не оплачуємо
    const h = eventsHash(v.events), key = sha([PROMPT_V, o.lang, o.game || '', h]);
    const file = path.join(cache, v.id + '-' + key + '.json');
    let d = since && !recent(file) ? null : readJson(file);
    // 0.7.30 зберігала дайджести окремо для кожної моделі
    for (const m of d || since ? [] : [model, 'google/gemini-4-carbon', 'google/gemini-3.5-flash-lite', 'google/gemini-4-neon']) { d = readJson(path.join(cache, v.id + '-' + sha([PROMPT_V, m, o.lang, o.game || '', h]) + '.json')); if (d) break; }
    if (!d || !d.chapters) {
      const user = `${prev ? 'State at the end of the previous recording:\n' + JSON.stringify(prev.state) + '\nPrevious recording: ' + prev.summary : 'This is the first recording of the playthrough.'}\n\nRecording ${i + 1} of ${videos.length}, ${v.id}, length ${tc(v.duration_ms || 0)}. Event log:\n${journal(v.events)}${ai.notes(o.hint)}`;
      d = await ai.askJson(oo, [{ role: 'system', content: digestPrompt(o.lang, o.game, longK(v.duration_ms)) }, { role: 'user', content: user }], { maxTokens: 24000, check: (j) => cleanDigest(j, v.id, v.events) });
      d.duration_ms = v.duration_ms || endOf(v.events[v.events.length - 1]);
      writeAtomic(file, JSON.stringify(d));
    }
    keys[i] = key;
    return d;
  };
  // хроніка вже є - лише дописуємо; переписуємо повністю тільки на прохання (again) або іншою мовою
  const had = since ? null : readJson(path.join(o.dir, 'story.json'));
  if (had && had.overall && had.lang === o.lang && Array.isArray(had.digests) && had.overall.parts.length && had.digests.length) return append(o, oo, usage, videos, had, digestOf);
  for (const [i, v] of videos.entries()) {
    o.onProgress && o.onProgress({ stage: 'digest', done: i, total: videos.length + 1, usage });
    digests.push(await digestOf(v, i, digests[i - 1] || null));
  }
  o.onProgress && o.onProgress({ stage: 'overall', done: videos.length, total: videos.length + 1, usage });
  const ix = index(digests);
  const okey = path.join(cache, 'overall-' + sha([PROMPT_V, model, ...videos.map((v) => v.id), ...keys]) + '.json');
  // якщо якийсь запис переписали пізніше, загальна історія застаріла: номери найкращих моментів у ній від старих
  const stale = () => { try { const t = fs.statSync(okey).mtimeMs; return videos.some((v, i) => fs.statSync(path.join(cache, v.id + '-' + keys[i] + '.json')).mtimeMs > t); } catch { return false; } };
  let overall = since || stale() ? null : readJson(okey);
  if (!overall) {
    overall = await ai.askJson(oo, [{ role: 'system', content: overallPrompt(o.lang, o.game) }, { role: 'user', content: digests.map((d, i) => digestText(d, 'V' + (i + 1))).join('\n\n') }], { maxTokens: 24000, check: (j) => cleanOverall(j, ix) });
    writeAtomic(okey, JSON.stringify(overall));
  }
  keepOld(o.dir);
  const story = { v: 1, lang: o.lang, model, game: o.game || null, at: Date.now(), usage, videos: videos.map((v) => ({ id: v.id, hash: eventsHash(v.events) })), digests, overall };
  writeAtomic(path.join(o.dir, 'story.json'), JSON.stringify(story, null, 1));
  if (since) fs.rmSync(mark, { force: true });
  return story;
}

// ---------------------------------------------------------------- сценарій ролика
function filmPrompt(lang, game, minutes) {
  return [
    `You are an experienced YouTube editor. From the highlights of a gameplay playthrough${game ? ' of ' + game : ''} (the player tries to finish without dying) you make the plan of one gripping video.`,
    `Target length: ${minutes} minutes (${minutes * 60} seconds in total). Come close to it, but do not pad it with weak moments.`,
    'Structure: a cold open (one very strong moment, a short teaser), a title card, then the story in chronological order with rising tension, title cards between stages, a strong ending.',
    'Every clip must earn its place: tension, humour, discovery or meaning for the story. Alternate intense and calm clips. Vary the length: 4-8 s for quick ones, 10-25 s for fights and important scenes, more only for a really great scene.',
    `Write in ${langName(lang)}. Keep names from the game.`,
    'Answer with JSON only:',
    '{"title":"","description":"","items":[{"type":"clip","id":"V1H3","seconds":12,"caption":"","voice":"","hook":false},{"type":"title","text":"","sub":""}]}',
    '- title: a catchy, honest video title. description: 2-3 sentences for YouTube.',
    '- id: a highlight id from the list. Use each id once; only the cold open may be repeated later in full, with "hook": true on the teaser.',
    '- seconds: not longer than the highlight itself.',
    '- caption: a short on-screen text, up to 60 characters; empty string when the clip speaks for itself (most clips need none).',
    '- voice: what the author could say over this clip, 1-2 lively sentences in the first person that connect the story.',
    '- title cards: text up to 40 characters, sub up to 70. No more than one card per 4 clips.',
  ].join('\n');
}
const MIN_CLIP = 2500;
const uid = () => crypto.randomBytes(5).toString('hex');   // стала позначка рядка сценарію: порядок можна міняти
// шматок потрібної довжини навколо найпоказовішого кадру моменту
function windowOf(h, sec) {
  const len = h.end_ms - h.start_ms, want = clamp(Math.round(sec * 1000), MIN_CLIP, Math.max(MIN_CLIP, len));
  if (len <= want) return [h.start_ms, h.start_ms + want];
  const a = clamp(Math.round(h.best_ms - want * 0.6), h.start_ms, h.end_ms - want);
  return [a, a + want];
}
const itemMs = (x) => (x.off ? 0 : x.type === 'title' ? x.ms : x.end_ms - x.start_ms);
const filmMs = (items) => items.reduce((s, x) => s + itemMs(x), 0);
// skip: Map(відео -> [[початок, кінець]]) - технічні моменти, їх у ролик не беремо
function cleanFilm(j, ix, durations, minutes, skip = new Map()) {
  if (!j || !Array.isArray(j.items)) return null;
  const seen = new Set(), items = [];
  for (const x of j.items) {
    if (!x) continue;
    if (x.type === 'title') {
      const t = str(x.text, 80); if (!t) continue;
      items.push({ uid: uid(), type: 'title', text: t, sub: str(x.sub, 120), ms: 2800 });
      continue;
    }
    const h = ix.h.get(String(x.id || '').trim());
    if (!h) continue;
    const hook = x.hook === true && !items.some((y) => y.type === 'clip');
    if (!hook) { if (seen.has(h.hid)) continue; seen.add(h.hid); }
    let [a, b] = windowOf(h, Number(x.seconds) || 10);
    const dur = durations.get(h.video);
    if (dur && b > dur) { b = dur; a = Math.max(0, Math.min(a, b - MIN_CLIP)); }
    const clear = tech.avoid(a, b, skip.get(h.video), MIN_CLIP - 1); if (!clear) continue;
    [a, b] = clear;
    items.push({ uid: uid(), type: 'clip', hid: h.hid, video: h.video, start_ms: a, end_ms: b, from_ms: h.start_ms, to_ms: h.end_ms, frame: h.frame, name: h.title, why: h.why, kind: h.kind, score: h.score, caption: str(x.caption, 90), voice: text(x.voice, 600), ...(hook ? { hook: true } : {}) });
  }
  while (items.length && items[items.length - 1].type === 'title' && items.filter((y) => y.type === 'clip').length === 0) items.pop();
  if (!items.some((y) => y.type === 'clip')) return null;
  // помітно довше, ніж просили, - вимикаємо найслабші кліпи (їх можна повернути галочкою)
  const limit = minutes * 60000 * 1.2;
  while (filmMs(items) > limit) {
    const c = items.filter((y) => y.type === 'clip' && !y.off && !y.hook);
    if (c.length < 2) break;
    c.reduce((m, y) => (y.score < m.score || (y.score === m.score && itemMs(y) > itemMs(m)) ? y : m)).off = true;
  }
  return { title: str(j.title, 200), description: text(j.description, 1500), items };
}
async function plan(o, story, { minutes = 10, wish = '', skip } = {}) {
  const ix = index(story.digests), usage = zero(), oo = metered(o, usage);
  const durations = new Map(story.digests.map((d) => [d.id, d.duration_ms]));
  const ov = story.overall;
  const user = [`Playthrough: ${ov.title}. ${ov.logline}`, ...ov.parts.map((p) => `${p.title}: ${p.text}`), ov.video_idea && 'Angle: ' + ov.video_idea,
    wish && `The author's wishes (most important): ${text(wish, 1500)}`, '', ...story.digests.map((d, i) => `${digestText(d, 'V' + (i + 1), { state: false })}`)].filter((x) => x != null && x !== false).join('\n');
  const f = await ai.askJson(oo, [{ role: 'system', content: filmPrompt(o.lang, o.game, minutes) }, { role: 'user', content: user }], { maxTokens: 32000, check: (j) => cleanFilm(j, ix, durations, minutes, skip) });
  return { v: 1, at: Date.now(), lang: o.lang, model: o.model || ai.DEFAULT_MODEL, minutes, wish: text(wish, 1500), usage, ...f };
}

// Точні межі: модель передивляється саме цей шматок відео й каже, де найкраще почати й закінчити
function refinePrompt(lang) {
  return [
    'You are a video editor choosing exact cut points. You see one piece of gameplay footage with sound and the idea of the clip.',
    'Choose the best continuous part: start just before the action or the line begins, end right after its result. Never cut speech in the middle. No menus, inventory or map screens unless they are the point.',
    'Times are in seconds from the start of THIS piece.',
    `Answer with JSON only: {"start_s":0,"end_s":0,"good":true,"reason":"","caption":""}`,
    `- good: false if the piece does not really show the idea or is boring; reason: why (short, in ${langName(lang)}).`,
    `- caption: keep the given caption if it fits what is seen, fix it if it is wrong; empty string if none is needed. In ${langName(lang)}.`,
  ].join('\n');
}
const PAD = 4000, MAX_LOOK = 90000;
async function refineItem(o, x, source, duration, dir) {
  const want = x.end_ms - x.start_ms, mid = (x.start_ms + x.end_ms) / 2;
  let a = Math.max(0, x.from_ms - PAD), b = Math.min(duration || Infinity, x.to_ms + PAD);
  if (b - a > MAX_LOOK) { a = Math.max(a, mid - MAX_LOOK / 2); b = Math.min(b, a + MAX_LOOK); }
  a = Math.round(a); b = Math.round(b);
  if (b - a < 3000) return x;
  const key = sha([PROMPT_V, o.model, o.lang, x.video, a, b, want, x.name, x.caption]);
  const cf = path.join(dir, key + '.json');
  let r = readJson(cf);
  // тизер і сама сцена можуть бути тим самим шматком - питаємо модель один раз
  if (!r && o.inflight.has(key)) r = await o.inflight.get(key).catch(() => null);
  if (!r) {
    let ready; o.inflight.set(key, new Promise((res) => { ready = res; }));
    const clip = path.join(dir, key + '.mp4');
    try {
      if (!(await ai.cutClip({ ...o, source }, { start: a, end: b }, clip))) return x;
      r = await ai.askJson(o, [{ role: 'system', content: refinePrompt(o.lang) }, { role: 'user', content: [
        { type: 'text', text: `The piece is ${Math.round((b - a) / 1000)} seconds long. Idea of the clip: ${x.name}. ${x.why}\nCaption: ${x.caption || '(none)'}\nWanted length: about ${Math.round(want / 1000)} seconds (from ${Math.max(3, Math.round(want / 2000))} to ${Math.round(want * 1.5 / 1000)}).` },
        ai.videoPart(clip)] }], { hasVideo: true, maxTokens: 8000, check: (j) => {
        const s = ai.secToMs(j.start_s, { start: 0, end: b - a }), e = ai.secToMs(j.end_s, { start: 0, end: b - a });
        return Number.isFinite(s) && Number.isFinite(e) ? { s, e, good: j.good !== false, reason: str(j.reason, 300), caption: j.caption == null ? null : str(j.caption, 90) } : null;
      } });
      writeAtomic(cf, JSON.stringify(r));
    } finally { ready(r); fs.rmSync(clip, { force: true }); }
  }
  let s = clamp(a + r.s, a, b - MIN_CLIP), e = clamp(a + r.e, s + MIN_CLIP, b);
  if (e - s > want * 1.8) e = s + Math.round(want * 1.8);
  const clear = tech.avoid(s, e, o.skip && o.skip.get(x.video), MIN_CLIP - 1);
  if (!clear) return { ...x, refined: true, off: true, note: 'технічний момент' };
  [s, e] = clear;
  // тизер на початку - короткий, навіть якщо сама сцена довга
  return { ...x, start_ms: Math.round(s), end_ms: Math.round(e), refined: true, ...(r.caption != null && (r.caption || !x.keepCaption) ? { caption: r.caption } : {}), ...(r.good ? {} : { off: true, note: r.reason }) };
}
// sources: Map(video -> шлях); durations: Map(video -> мс)
async function refine(o, film, sources, durations, onItem) {
  const dir = path.join(o.dir, '.state', 'refine');
  fs.mkdirSync(dir, { recursive: true });
  const usage = { ...zero(), ...film.usage }, oo = { ...metered(o, usage), jsonMode: { on: true }, audioKw: { on: true }, inflight: new Map() };
  const todo = film.items.map((x, i) => [x, i]).filter(([x]) => x.type === 'clip' && !x.off && !x.refined && sources.has(x.video));
  let next = 0, done = 0, fatal = null;
  const stop = new AbortController();
  oo.signal = o.signal ? AbortSignal.any([o.signal, stop.signal]) : stop.signal;
  await Promise.all(Array.from({ length: Math.min(3, todo.length) }, async () => {
    while (next < todo.length && !oo.signal.aborted) {
      const [x, i] = todo[next++];
      try { film.items[i] = await refineItem(oo, x, sources.get(x.video), durations.get(x.video), dir); } catch (e) {
        if (e instanceof ai.Stop) return;
        // один зіпсований шматок - лишаємо межі з журналу; ключ, гроші, заборона - зупиняємо все
        if (e instanceof ai.ApiError && e.kind !== 'unusable') { if (!fatal) { fatal = e; stop.abort(); } return; }
        o.log && o.log('story: refine failed', x.hid, String(e.message || e).slice(0, 200));
      }
      done++;
      film.usage = usage;
      onItem && onItem(done, todo.length, film);
    }
  }));
  if (fatal) throw fatal;
  if (o.signal && o.signal.aborted) throw new ai.Stop('stopped');
  return film;
}

// правки користувача з вікна: лише те, що можна міняти, і в межах відео
function applyEdits(film, items, durations) {
  if (!Array.isArray(items)) return film;
  const by = new Map(film.items.map((x) => [x.uid, x])), out = [];
  for (const y of items.slice(0, 500)) {
    const x = y && by.get(y.uid);
    if (!x) continue;
    by.delete(y.uid);
    const { off, note, ...rest } = x, tail = y.off ? { off: true, ...(note ? { note } : {}) } : {};
    // порожню заставку не викидаємо: користувач міг саме переписувати текст
    if (x.type === 'title') { out.push({ ...rest, text: str(y.text, 80) || x.text, sub: str(y.sub, 120), ...tail }); continue; }
    const dur = durations.get(x.video) || Infinity;
    const s = clamp(Math.round(Number(y.start_ms)) || 0, 0, Math.max(0, dur - 1000)), e = clamp(Math.round(Number(y.end_ms)) || 0, s + 1000, dur);
    out.push({ ...rest, start_ms: s, end_ms: e, caption: str(y.caption, 90), ...tail });
  }
  return out.some((x) => x.type === 'clip') ? { ...film, items: out } : film;
}

// ---------------------------------------------------------------- склейка
// частота кадрів - одна зі стандартних: у записів зі змінною частотою середня виходить 57.3, і монтажка читала б час не так
const STD_FPS = [24000 / 1001, 24, 25, 30000 / 1001, 30, 48, 50, 60000 / 1001, 60, 100, 120000 / 1001, 120, 144];
function stdFps(avg, r) {
  const val = (x) => { const [n, d] = String(x || '').split('/').map(Number); return n && d ? n / d : 0; };
  const near = (x) => STD_FPS.reduce((a, b) => (Math.abs(b - x) < Math.abs(a - x) ? b : a));
  const a = val(avg), b = val(r);
  for (const x of [a, b]) if (x > 1 && Math.abs(near(x) - x) / x < 0.0004) return near(x);
  return a > 1 && a < 200 ? STD_FPS.filter(Number.isInteger).reduce((x, y) => (Math.abs(y - a) < Math.abs(x - a) ? y : x)) : 30;
}
async function probeSource(ffprobe, file) {
  const r = run(ffprobe, ['-v', 'error', '-show_entries', 'stream=codec_type,avg_frame_rate,r_frame_rate,width,height:format=duration', '-of', 'json', file]);
  const res = await r.done;
  let j = null; try { j = JSON.parse(res.lines.join('\n')); } catch { }
  const v = j && (j.streams || []).find((s) => s.codec_type === 'video');
  if (!v) throw new Error('Не вдалося прочитати відео: ' + path.basename(file));
  return { fps: stdFps(v.avg_frame_rate, v.r_frame_rate), w: v.width || 854, h: v.height || 480, audio: j.streams.some((s) => s.codec_type === 'audio'), duration_ms: Math.round((Number(j.format && j.format.duration) || 0) * 1000) };
}
const assText = (s) => String(s || '').replace(/\\/g, '/').replace(/[{}]/g, (c) => (c === '{' ? '(' : ')')).replace(/\r?\n/g, '\\N');
const assTime = (ms) => { const c = Math.max(0, Math.round(ms / 10)); return `${Math.floor(c / 360000)}:${String(Math.floor(c / 6000) % 60).padStart(2, '0')}:${String(Math.floor(c / 100) % 60).padStart(2, '0')}.${String(c % 100).padStart(2, '0')}`; };
function assFile(x, ms) {
  const head = ['[Script Info]', 'ScriptType: v4.00+', 'PlayResX: 1280', 'PlayResY: 720', 'WrapStyle: 0', 'ScaledBorderAndShadow: yes', '', '[V4+ Styles]',
    'Format: Name, Fontname, Fontsize, PrimaryColour, SecondaryColour, OutlineColour, BackColour, Bold, Italic, Underline, StrikeOut, ScaleX, ScaleY, Spacing, Angle, BorderStyle, Outline, Shadow, Alignment, MarginL, MarginR, MarginV, Encoding',
    'Style: Cap,Manrope,38,&H00FFFFFF,&H00FFFFFF,&HB0000000,&H80000000,-1,0,0,0,100,100,0,0,1,3,1,1,56,200,52,1',
    'Style: Big,Unbounded,56,&H00F6EDEE,&H00FFFFFF,&H00000000,&H00000000,-1,0,0,0,100,100,0,0,1,0,0,5,90,90,0,1',
    'Style: Sub,Manrope,30,&H0041B8F5,&H00FFFFFF,&H00000000,&H00000000,0,0,0,0,100,100,0,0,1,0,0,5,90,90,0,1',
    '', '[Events]', 'Format: Layer, Start, End, Style, Name, MarginL, MarginR, MarginV, Effect, Text'];
  if (x.type === 'title') {
    head.push(`Dialogue: 0,${assTime(0)},${assTime(ms)},Big,,0,0,0,,{\\fad(350,350)\\pos(640,${x.sub ? 335 : 360})}${assText(x.text)}`);
    if (x.sub) head.push(`Dialogue: 0,${assTime(250)},${assTime(ms)},Sub,,0,0,0,,{\\fad(350,350)\\pos(640,430)}${assText(x.sub)}`);
  } else if (x.caption) head.push(`Dialogue: 0,${assTime(200)},${assTime(Math.min(ms - 100, 5200))},Cap,,0,0,0,,{\\fad(250,300)}${assText(x.caption)}`);
  return head.join('\n') + '\n';
}
const activeItems = (film) => film.items.filter((x) => !x.off);

// o: { dir, ffmpeg, ffprobe, fonts: [[назва, Buffer]], signal, register, log, onProgress({ done, total }) } -> { file, ms, bytes }
// Кожен шматок кодується окремо й лишається на диску: поправили один кліп - перекодується лише він
async function render(o, film, sources, { quality = '720', out }) {
  const items = activeItems(film);
  if (!items.some((x) => x.type === 'clip')) throw new Error('У сценарії немає жодного ввімкненого кліпу.');
  const work = path.join(o.dir, '.state', 'film');
  fs.mkdirSync(path.join(work, 'fonts'), { recursive: true });
  for (const [name, buf] of o.fonts || []) { const f = path.join(work, 'fonts', name); if (!fs.existsSync(f)) fs.writeFileSync(f, buf); }
  const info = new Map();
  for (const v of new Set(items.filter((x) => x.type === 'clip').map((x) => x.video))) {
    const src = sources.get(v);
    if (!src || !fs.existsSync(src)) throw new Error('Не знайдено оригінальне відео для ' + v + (src ? ': ' + src : ''));
    info.set(v, await probeSource(o.ffprobe, src));
  }
  const [W, H] = quality === '1080' ? [1920, 1080] : [1280, 720];
  // 60 к/с - лише у фінальній якості й коли так записано більшість кліпів
  const fast = items.filter((x) => x.type === 'clip' && info.get(x.video).fps > 45).length;
  const fps = quality === '1080' && fast * 2 > items.filter((x) => x.type === 'clip').length ? 60 : 30;
  const enc = ['-c:v', 'libx264', '-preset', 'veryfast', '-crf', quality === '1080' ? '18' : '21', '-pix_fmt', 'yuv420p', '-r', String(fps), '-g', String(fps * 2), '-video_track_timescale', '90000', '-c:a', 'pcm_s16le', '-ar', '48000', '-ac', '2'];
  const frames = (ms) => Math.max(1, Math.round(ms / 1000 * fps));
  const total = items.reduce((s, x) => s + itemMs(x), 0);
  const ff = async (args, onSec) => {
    if (o.signal && o.signal.aborted) throw new ai.Stop('stopped');
    const r = run(o.ffmpeg, ['-hide_banner', '-nostdin', '-y', ...args], { cwd: work, onLine: (l) => { const m = onSec && /time=(\d+):(\d+):([\d.]+)/.exec(l); if (m) onSec(Number(m[1]) * 3600 + Number(m[2]) * 60 + Number(m[3])); } });
    try { os.setPriority(r.child.pid, os.constants.priority.PRIORITY_BELOW_NORMAL); } catch { }
    o.register && o.register(r.child);
    const res = await r.done;
    if (o.signal && o.signal.aborted) throw new ai.Stop('stopped');
    if (res.code !== 0) throw new Error('ffmpeg: ' + res.lines.filter((l) => !/^frame=/.test(l)).slice(-3).join(' | '));
  };
  const files = [];
  let done = 0;
  for (const x of items) {
    const ms = frames(itemMs(x)) / fps * 1000, sec = (ms / 1000).toFixed(5);
    const src = x.type === 'clip' ? sources.get(x.video) : null, st = src ? fs.statSync(src) : null;
    const name = sha([3, W, H, fps, x.type, src, st && st.size, x.start_ms, x.end_ms, x.caption, x.text, x.sub, ms]);
    const seg = name + '.mov';
    files.push(seg);
    if (!fs.existsSync(path.join(work, seg))) {
      const hasText = x.type === 'title' || x.caption;
      if (hasText) fs.writeFileSync(path.join(work, name + '.ass'), assFile(x, ms));
      const ass = hasText ? `,ass=f=${name}.ass:fontsdir=fonts` : '';
      const part = name + '.part.mov';
      const onSec = (s) => o.onProgress && o.onProgress({ done: done + Math.min(ms, s * 1000), total });
      if (x.type === 'title') {
        await ff(['-f', 'lavfi', '-i', `color=c=0x0d0e1a:s=${W}x${H}:r=${fps}`, '-f', 'lavfi', '-i', 'anullsrc=r=48000:cl=stereo', '-vf', `format=yuv420p${ass}`, '-map', '0:v', '-map', '1:a', '-t', sec, '-frames:v', String(frames(itemMs(x))), ...enc, part], onSec);
      } else {
        const a = info.get(x.video).audio;
        const vf = `fps=${fps},scale=${W}:${H}:force_original_aspect_ratio=decrease:flags=lanczos,pad=${W}:${H}:(ow-iw)/2:(oh-ih)/2,setsar=1,format=yuv420p,tpad=stop_mode=clone:stop_duration=2${ass}`;
        const af = `aresample=48000:async=1:first_pts=0,afade=t=in:d=0.12,afade=t=out:st=${Math.max(0, ms / 1000 - 0.18).toFixed(3)}:d=0.18,apad`;
        await ff(['-ss', (x.start_ms / 1000).toFixed(3), '-i', src, ...(a ? [] : ['-f', 'lavfi', '-i', 'anullsrc=r=48000:cl=stereo']),
          '-map', '0:v:0', '-map', a ? '0:a:0' : '1:a', '-vf', vf, ...(a ? ['-af', af] : []), '-t', sec, '-frames:v', String(frames(itemMs(x))), ...enc, part], onSec);
      }
      fs.renameSync(path.join(work, part), path.join(work, seg));
      fs.rmSync(path.join(work, name + '.ass'), { force: true });
    }
    done += itemMs(x);
    o.onProgress && o.onProgress({ done, total });
  }
  fs.writeFileSync(path.join(work, 'list.txt'), files.map((f) => `file '${f}'\nduration ${(frames(itemMs(items[files.indexOf(f)])) / fps).toFixed(6)}`).join('\n') + '\n');
  await ff(['-f', 'concat', '-safe', '0', '-i', 'list.txt', '-map', '0:v', '-map', '0:a', '-c:v', 'copy', '-c:a', 'aac', '-b:a', '192k', '-movflags', '+faststart', 'out.part.mp4']);
  fs.renameSync(path.join(work, 'out.part.mp4'), out);
  // шматки, яких у цьому ролику вже немає, більше не потрібні
  for (const f of fs.readdirSync(work)) if (/\.(mov|ass)$/.test(f) && !files.includes(f)) fs.rmSync(path.join(work, f), { force: true });
  return { file: out, ms: Math.round(items.reduce((s, x) => s + frames(itemMs(x)) / fps * 1000, 0)), bytes: fs.statSync(out).size };
}

// ---------------------------------------------------------------- монтажка: Final Cut Pro 7 XML (DaVinci Resolve, Premiere)
const xmlEsc = (s) => String(s == null ? '' : s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&apos;' }[c])).replace(/[\x00-\x08\x0b\x0c\x0e-\x1f]/g, '');
function fileUrl(p) {
  const s = p.replace(/\\/g, '/');
  return 'file://localhost/' + s.replace(/^\/+/, '').split('/').map((x, i) => (i === 0 && /^[A-Za-z]:$/.test(x) ? x : encodeURIComponent(x))).join('/');
}
const rateOf = (fps) => { const base = Math.round(fps), ntsc = Math.abs(fps - base * 1000 / 1001) < 0.005; return { base, ntsc, real: ntsc ? base * 1000 / 1001 : base }; };
const rateXml = (r) => `<rate><timebase>${r.base}</timebase><ntsc>${r.ntsc ? 'TRUE' : 'FALSE'}</ntsc></rate>`;
async function fcpXml(o, film, sources) {
  const items = activeItems(film), info = new Map();
  for (const x of items) if (x.type === 'clip' && !info.has(x.video)) { const f = sources.get(x.video); if (f && fs.existsSync(f)) info.set(x.video, await probeSource(o.ffprobe, f)); }
  if (!info.size) throw new Error('Не знайдено оригінальні відео.');
  const first = info.values().next().value, seq = rateOf(first.fps), ids = new Map(), written = new Set();
  let at = 0, n = 0;
  const v = [], a = [], marks = [];
  for (const x of items) {
    const len = Math.round(itemMs(x) / 1000 * seq.real);
    if (x.type === 'title') { marks.push(`<marker><name>${xmlEsc(x.text)}</name><comment>${xmlEsc(x.sub)}</comment><in>${at}</in><out>-1</out></marker>`); at += len; continue; }
    const s = info.get(x.video);
    if (!s) continue;
    const r = rateOf(s.fps), inF = Math.round(x.start_ms / 1000 * r.real), outF = inF + Math.round(itemMs(x) / 1000 * r.real);
    if (!ids.has(x.video)) ids.set(x.video, 'file-' + (ids.size + 1));
    const fid = ids.get(x.video), src = sources.get(x.video);
    const file = () => {
      if (written.has(fid)) return `<file id="${fid}"/>`;
      written.add(fid);
      return `<file id="${fid}"><name>${xmlEsc(path.basename(src.replace(/\\/g, '/')))}</name><pathurl>${xmlEsc(fileUrl(src))}</pathurl>${rateXml(r)}<duration>${Math.round(s.duration_ms / 1000 * r.real)}</duration><media><video><samplecharacteristics><width>${s.w}</width><height>${s.h}</height></samplecharacteristics></video>${s.audio ? '<audio><channelcount>2</channelcount></audio>' : ''}</media></file>`;
    };
    n++;
    const clip = (kind) => `<clipitem id="${kind}-${n}"><name>${xmlEsc(x.name)}</name><duration>${Math.round(s.duration_ms / 1000 * r.real)}</duration>${rateXml(r)}<start>${at}</start><end>${at + len}</end><in>${inF}</in><out>${outF}</out>${file()}${kind === 'a' ? '<sourcetrack><mediatype>audio</mediatype><trackindex>1</trackindex></sourcetrack>' : ''}`
      + (s.audio ? `<link><linkclipref>v-${n}</linkclipref><mediatype>video</mediatype></link><link><linkclipref>a-${n}</linkclipref><mediatype>audio</mediatype></link>` : '') + '</clipitem>';
    v.push(clip('v'));
    if (s.audio) a.push(clip('a'));
    if (x.caption || x.voice) marks.push(`<marker><name>${xmlEsc(x.caption || x.name)}</name><comment>${xmlEsc(x.voice)}</comment><in>${at}</in><out>-1</out></marker>`);
    at += len;
  }
  return `<?xml version="1.0" encoding="UTF-8"?>\n<!DOCTYPE xmeml>\n<xmeml version="5"><sequence id="seq-1"><name>${xmlEsc(film.title || 'Clean Video')}</name><duration>${at}</duration>${rateXml(seq)}<media><video><format><samplecharacteristics>${rateXml(seq)}<width>1920</width><height>1080</height><pixelaspectratio>square</pixelaspectratio></samplecharacteristics></format><track>${v.join('\n')}</track></video><audio><track>${a.join('\n')}</track></audio></media>${marks.join('')}</sequence></xmeml>\n`;
}
// сценарій текстом: що показуємо, підпис, текст за кадром
function scriptMd(film, tr = (s) => s) {
  const out = [`# ${film.title}`, '', film.description, ''];
  let at = 0, n = 0;
  for (const x of activeItems(film)) {
    if (x.type === 'title') out.push(`## ${x.text}`, '', ...(x.sub ? [x.sub, ''] : []));
    else {
      out.push(`**${++n}. ${tc(at)} · ${x.name}** (${x.video}, ${tc(x.start_ms)}–${tc(x.end_ms)})`, '');
      if (x.caption) out.push(`${tr('Підпис')}: ${x.caption}`, '');
      if (x.voice) out.push(`> ${x.voice.replace(/\n/g, '\n> ')}`, '');
    }
    at += itemMs(x);
  }
  return out.join('\n');
}

// ---------------------------------------------------------------- розмова
function chatPrompt(lang, game, last) {
  return [
    `You talk with a player about his own playthrough${game ? ' of ' + game : ''} (he tries to finish without dying and wants to make a YouTube video of it). You know the chronicle of all recordings (V1, V2, ...)${last ? ' and the full event logs of the recordings you asked for' : ''}.`,
    `Answer in the language of the player's question (default ${langName(lang)}), directly and lively, short unless he asks for details. Use only facts from the chronicle and logs; if something is not there, say so.`,
    'Whenever you mention a concrete moment, put its time right after it in the form [[V1 12:34]] - the player clicks it to watch.',
    last ? 'Answer with JSON only: {"answer":""}' : 'Answer with JSON only: {"answer":"","need":[]}. If the chronicle is not detailed enough for a good answer, leave answer empty and list in need up to 3 recordings (like "V2") whose full logs you want to read. Otherwise need is empty.',
  ].join('\n');
}
const KNOW_MAX = 60000;       // символів докладної хроніки; більше - стисла
const ALL_LOGS_MAX = 90000;   // символів: коли журналів небагато, модель одразу читає їх усі
// позначки [[V1 12:34]] -> [[id|мс]]; невідоме відео чи час за його кінцем - без посилання
function cleanAnswer(s, ix) {
  return text(s, 12000).replace(/\[\[?\s*(V\d+)[\s,@:]+((?:\d+:)?\d+:\d{2})(?:\s*[-–]\s*(?:\d+:)?\d+:\d{2})?\s*\]?\]/g, (m, a, t) => {
    const d = ix.v.get(a), ms = t.split(':').reduce((x, y) => x * 60 + Number(y), 0) * 1000;
    return d && ms <= (d.duration_ms || Infinity) ? `[[${d.id}|${ms}]]` : t;
  }).replace(/\bV(\d+)\b(?!H)/g, (m) => (ix.v.has(m) ? ix.v.get(m).id : m));
}
// events: (id) => події відео
async function chat(o, story, events, history, question) {
  const ix = index(story.digests), usage = zero(), oo = metered(o, usage);
  const logs = (list) => list.map(([a, d]) => `== Full log of ${a} (${d.id})\n${journal(events(d.id) || [])}`).join('\n\n');
  const ov = story.overall;
  let all = '';   // коротке проходження - модель одразу бачить усі журнали; довге - збирати їх марно
  for (const x of ix.v) { all += logs([x]) + '\n\n'; if (all.length > ALL_LOGS_MAX) break; }
  let list = story.digests.map((d, i) => digestText(d, 'V' + (i + 1), { highlights: false })).join('\n');
  if (list.length > KNOW_MAX) list = story.digests.map((d, i) => digestShort(d, 'V' + (i + 1))).join('\n');
  const know = [`${ov.title}. ${ov.logline}`, ...ov.parts.map((p) => `${p.title}: ${p.text}`), 'Now: ' + ov.now, '', list].join('\n');
  const past = (history || []).slice(-10).map((m) => ({ role: m.role === 'user' ? 'user' : 'assistant', content: m.role === 'user' ? text(m.text, 3000) : JSON.stringify({ answer: text(m.text, 3000).replace(/\[\[([^|\]]+)\|(\d+)\]\]/g, (_, id, ms) => `[[${ix.alias(id) || id} ${tc(Number(ms))}]]`) }) }));
  const q = { role: 'user', content: text(question, 3000) };
  const ask = (extra, last) => ai.askJson(oo, [{ role: 'system', content: chatPrompt(story.lang, story.game, last) + '\n\nCHRONICLE\n' + know + (extra ? '\n\n' + extra : '') }, ...past, q], {
    maxTokens: 12000, maxNet: 2,
    check: (j) => { const need = strList(j.need, 3).filter((k) => ix.v.has(k)), a = text(j.answer, 12000); return a ? { answer: a } : !last && need.length ? { need } : null; } });
  let r = await ask(all.length <= ALL_LOGS_MAX ? all : '', all.length <= ALL_LOGS_MAX);
  if (!r.answer) r = await ask(logs(r.need.map((k) => [k, ix.v.get(k)])), true);
  return { answer: cleanAnswer(r.answer, ix), usage };
}

module.exports = { KINDS, digestText, build, plan, refine, render, fcpXml, scriptMd, chat, applyEdits, stdFps, groupOf, byOrder, eventsHash, journal, filmMs, itemMs, tc,
  cleanDigest, cleanOverall, cleanFilm, cleanAnswer, index, windowOf, assFile, fileUrl, probeSource,
  _: { digestPrompt, longK, str, text, clamp, sha, uid, langName, metered, zero, assText, assTime } };
