'use strict';
// Shorts з найкращих моментів хроніки: модель вибирає моменти й пише назву, опис і хештеги, програма збирає вертикальні mp4.
// Як і в ролику, моменти - лише з журналів: модель називає номер (V1H3), а не час.
const fs = require('fs');
const os = require('os');
const crypto = require('crypto');
const path = require('path');
const { run } = require('./proc');
const ai = require('./ai');
const story = require('./story');
const tech = require('./tech');
const { t: tr } = require('../ui/i18n');
const ytitle = require('../ui/ytitle');
const { str, text, clamp, sha, uid, langName, metered, zero, assText, assTime } = story._;

const RENDER_V = 1, W = 1080, H = 1920;
const LAYOUTS = ['mid', 'fit', 'fill'];   // крупно з фоном, увесь кадр з фоном, на весь екран
const MIN = 3000, MAX = 180000;           // YouTube: до 3 хвилин
const AROUND = 8000;                      // скільки можна взяти до й після моменту: Short має бути зрозумілим сам по собі
const MAX_LIST = 160;                     // моментів у запиті; у довгому проходженні їх сотні

const TEXT_RULES = [
  '- titles: three different titles for the same clip, the strongest first, each up to 45 characters. Write them the way a YouTuber shouts about it to a friend, not the way an editor sums it up:',
  '  one - what it felt like, short and emotional, in the first person (in the manner of «ЕЛЕ УНЁС НОГИ»); one - the hero or the situation as one striking image (in the manner of «БЕЗУМЕЦ С ЛОПАТОЙ»); one - calm, two or three very short sentences (in the manner of «Последний патрон. Тёмный подвал. Шаги»).',
  '  The examples are from other games and show only the manner: never reuse their words. Capitals are welcome in the first two. Do not retell the clip and do not list what was in it (a list of objects or enemies is a bad title). No hashtags and no name of the game: the program adds them itself.',
  '- description: 1-3 sentences: what happens, the game and that this is a no-death run.',
  '- hashtags: 2-4 short ones, the most important first: the game (its common name), the genre, the kind of moment. They go to the end of the title, where there is little room.',
];
function pickPrompt(lang, game, count) {
  return [
    `You make YouTube Shorts from a gameplay playthrough${game ? ' of ' + game : ''} (the player tries to finish without dying). From the list of moments choose the ${count} best for separate Shorts, strongest first.`,
    'A good Short works alone, for a person who never saw this playthrough: something is at stake or surprising in the first seconds, and there is a clear outcome. Skip moments that need the previous story to be understood. Take different kinds of moments.',
    'Use only facts from the list. The titles must be honest: promise only what is really in the clip.',
    `Write all texts in ${langName(lang)}. Keep names from the game.`,
    'Answer with JSON only:',
    '{"shorts":[{"id":"V1H3","seconds":25,"hook":"","titles":["","",""],"description":"","hashtags":["#gaming"]}]}',
    '- id: a moment id from the list, each only once.',
    '- seconds: 12-55. Usually 15-35: only as long as it stays interesting.',
    '- hook: text on the screen during the clip, up to 40 characters. It makes people stay: a question, a stake, a situation. Not a retelling of the end.',
    ...TEXT_RULES,
  ].join('\n');
}

// YouTube не приймає < і > у назві та описі
const plain = (s) => s.replace(/[<>]/g, '');
const cleanTitle = (s) => str(plain(String(s == null ? '' : s)), 100);
const cleanTags = (x) => ytitle.tags(x).join(' ');
// приписка з поля «Гра» цієї саги: «Серія: Частина — Мод (версія)» -> «СЕРІЯ МОД», тобто серія і те, у що справді грають. Своїх назв ігор програма не знає
function gameTail(game) {
  const [a, ...rest] = String(game || '').split(/[,;(\n|]/)[0].split(/\s[-–—]\s/), [series, sub] = a.split(/:\s*/), mod = rest.filter((x) => !/^\s*(мод|mod)(?!\p{L})/iu.test(x)).pop();
  const nice = (...x) => str(x.filter(Boolean).join(' '), 200).replace(/\.(?=\s|$)/g, '').toUpperCase();
  return [nice(series, mod || sub), nice(series)].find((x) => x && x.length <= 40) || '';
}
const noTags = (s) => String(s || '').replace(/(^|\s)#[^\s#]+/g, ' ').replace(/\s+/g, ' ').trim();
// Чого вчать правки автора: items - усі Shorts усіх саг, own - цієї саги. tail - як він дописує гру, edits - [чернетка моделі, що стало, чи це вибраний варіант моделі]
function titleStyle(items, game, own = []) {
  const base = (t) => ytitle.split(noTags(t)).base, tailOf = (x) => ytitle.split(noTags(x.title)).tail, norm = ytitle.norm;
  const mine = items.filter((x) => x && x.titled && x.title).sort((a, b) => b.titled - a.titled), edits = [], std = gameTail(game), g = norm(std);
  for (const x of mine) { const from = base(x.draft), to = base(x.title); if (from && to && norm(to) + to !== norm(from) + from && !edits.some((y) => y[1] === to)) edits.push([from, to, (x.alts || []).some((t) => base(t) === to)]); }
  // приписка - як він писав у цій сазі: про цю гру або щось постійне (двічі). «| ЧАСТЬ 2» в одній назві - не приписка. В інших сагах гра інша
  const ids = new Set(own.map((x) => x.uid)), here = mine.filter((x) => ids.has(x.uid)), words = std.split(' ').map(norm).filter((w) => w.length > 2);
  const about = (t) => words.some((w) => norm(t).includes(w)), same = (t) => here.filter((x) => norm(tailOf(x)) === norm(t)).length > 1;
  if (here.length > 1 && here.slice(0, 2).every((x) => !tailOf(x) && !about(x.title))) return { tail: '', edits: edits.slice(0, 12) };   // двічі прибрав - більше не дописуємо
  const last = here.map(tailOf).find((t) => norm(t) && (about(t) || same(t))) || mine.map(tailOf).find((t) => g && norm(t) === g);
  return { tail: last || std, edits: edits.slice(0, 12) };
}
const styleText = (s) => (s && s.edits && s.edits.length ? 'What the author did with your earlier titles. Learn the manner and write the new ones so that there is nothing to rewrite; do not reuse the words:\n' + s.edits.map(([a, b, picked]) => `${JSON.stringify(a)} -> ${picked ? 'preferred your other option ' : 'rewrote as '}${JSON.stringify(b)}`).join('\n') : '');
// той самий момент: перекриваються щонайменше наполовину. Номер моменту не годиться: з іншим журналом він означає інше
const overlap = (h, x) => { const a = x.at_ms || [x.start_ms, x.end_ms], c = Math.min(h.end_ms, a[1]) - Math.max(h.start_ms, a[0]); return h.video === x.video && c > 0 && c * 2 >= Math.min(h.end_ms - h.start_ms, a[1] - a[0]); };
const wasUsed = (h, used) => used.some((x) => overlap(h, x));
// модель інколи дає один рядок замість списку, обʼєкти чи старе поле title
function titlesOf(x) {
  const clean = (l) => [...new Set([].concat(l == null ? [] : l).map((t) => (t && typeof t === 'object' ? t.title || t.text : t)).filter((t) => typeof t === 'string').map((t) => cleanTitle(noTags(t))).filter(Boolean))].slice(0, 3);
  const l = clean(x.titles); return l.length ? l : clean(x.title);
}
function cleanPicks(j, ix, durations, used, count, layout, skip = new Map(), tail = '') {
  const out = [], seen = new Set();
  for (const x of j && Array.isArray(j.shorts) ? j.shorts : []) {
    const h = x && ix.h.get(String(x.id || '').trim());
    if (!h || seen.has(h.hid) || wasUsed(h, used)) continue;
    const titles = titlesOf(x); if (!titles.length) continue;
    seen.add(h.hid);
    const dur = durations.get(h.video) || Infinity;
    // дивитись і різати можна трохи ширше за сам момент
    const wide = { ...h, start_ms: Math.max(0, h.start_ms - AROUND), end_ms: Math.min(dur, h.end_ms + AROUND) };
    let [a, b] = story.windowOf(wide, clamp(Number(x.seconds) || 25, 8, 58));
    if (b > dur) { b = dur; a = Math.max(0, Math.min(a, b - MIN)); }
    if (h.found) { [a, b] = [h.start_ms, h.end_ms]; if (b - a > 58000) { a = clamp(Math.round(h.best_ms - 35000), h.start_ms, h.end_ms - 58000); b = a + 58000; } if (b - a < 5000) { b = Math.min(dur, a + 5000); a = Math.max(0, b - 5000); } }   // краї вже точні: модель щойно дивилась саме це місце
    const clear = h.found ? [a, b] : tech.avoid(a, b, skip.get(h.video), MIN); if (!clear) continue;
    [a, b] = clear;
    out.push({ uid: uid(), type: 'clip', ...(h.found ? { refined: true } : {}), hid: h.hid, video: h.video, start_ms: Math.round(a), end_ms: Math.round(b), from_ms: wide.start_ms, to_ms: wide.end_ms, at_ms: [h.start_ms, h.end_ms], frame: h.frame, name: h.title, why: h.why, kind: h.kind, score: h.score,
      caption: str(x.hook, 60), title: ytitle.withTail(titles[0], tail), draft: titles[0], alts: titles.map((t) => ytitle.withTail(t, tail)), description: plain(text(x.description, 1500)), tags: cleanTags(x.hashtags), layout, keepCaption: true, at: Date.now() });
    if (out.length >= count) break;
  }
  return out.length ? out : null;
}
// used - Shorts, які вже є: з тих самих моментів вдруге не робимо
async function pick(o, st, used, { count = 5, wish = '', layout = 'mid', skip, style = {} } = {}) {
  const ix = story.index(st.digests), usage = zero(), oo = metered(o, usage), top = new Set(st.overall.top);
  const all = [...ix.h].filter(([, h]) => !wasUsed(h, used));
  if (!ix.h.size) throw new Error('У хроніці немає моментів для Shorts. Додайте більше відео й оновіть хроніку.');
  if (!all.length) throw new Error('З усіх моментів хроніки Shorts уже зроблено. Додайте нові відео й оновіть хроніку.');
  const rank = ([, h]) => h.score + (top.has(h.hid) ? 3 : 0);
  const best = new Set([...all].sort((a, b) => rank(b) - rank(a)).slice(0, MAX_LIST).map(([k]) => k));
  const lines = all.filter(([k]) => best.has(k)).map(([k, h]) => `${k} (${Math.round((h.end_ms - h.start_ms) / 1000)} s, ${h.kind}, score ${h.score}${top.has(h.hid) ? ', one of the best' : ''}) ${h.title}: ${h.why}`);
  const user = [`Playthrough: ${st.overall.title}. ${st.overall.logline}`, styleText(style), wish && `The author's wishes (most important): ${text(wish, 1500)}`, 'Moments:\n' + lines.join('\n')].filter(Boolean).join('\n\n');
  const durations = new Map(st.digests.map((d) => [d.id, d.duration_ms]));
  const items = await ai.askJson(oo, [{ role: 'system', content: pickPrompt(o.lang, o.game, count) }, { role: 'user', content: user }], { maxTokens: 12000, check: (j) => cleanPicks(j, ix, durations, used, count, layout, skip, style.tail) });
  return { items, usage };
}

// Short з моменту, який вибрав користувач: модель пише лише тексти й довжину
async function one(o, st, hid, { layout = 'mid', skip, style = {} } = {}) {
  const ix = story.index(st.digests), found = [...ix.h].find(([, h]) => h.hid === hid);
  if (!found) throw new Error('Цього моменту вже немає в хроніці. Відкрийте сагу ще раз.');
  const [k, h] = found, usage = zero(), oo = metered(o, usage), durations = new Map(st.digests.map((d) => [d.id, d.duration_ms])), d = st.digests.find((x) => x.id === h.video);
  const probe = (j) => cleanPicks({ shorts: (j && Array.isArray(j.shorts) ? j.shorts : []).slice(0, 1).map((x) => ({ ...x, id: k })) }, ix, durations, [], 1, layout, skip, style.tail);
  if (!probe({ shorts: [{ id: k, title: 'x' }] })) throw new Error('Цей момент позначено як технічний, Short з нього не зробити.');   // до запиту: даремно не платимо
  const near = (d.chapters || []).filter((c) => c.start_ms < h.end_ms && c.end_ms > h.start_ms).map((c) => `[${c.location}] ${c.title}: ${c.summary}`).join('\n');
  const user = [`Playthrough: ${st.overall.title}. ${st.overall.logline}`, near && 'What was going on:\n' + near, h.query && `The author describes this moment himself. Trust his words more than anything else:\n"""\n${h.query}\n"""`, styleText(style), `Moments:\n${k} (${Math.round((h.end_ms - h.start_ms) / 1000)} s, ${h.kind}) ${h.title}: ${h.why}`].filter(Boolean).join('\n\n');
  const items = await ai.askJson(oo, [{ role: 'system', content: pickPrompt(o.lang, o.game, 1) + '\nThe author has already chosen the moment: the list has only one. Always return it.' }, { role: 'user', content: user }], { maxTokens: 6000, check: probe });
  return { item: items[0], usage };
}

// ---------------------------------------------------------------- «Знайти момент»: автор описує своїми словами, модель шукає
// Спершу за журналами (дешево) - де це могло бути, навіть якщо записано інакше; тоді передивляємось самі місця у відео.
// Знайдене живе окремо від хроніки (found.json): хроніку можуть переписати, а знайдене лишається
const FIND_LOGS = 350000, FIND_LOOK = 150000, FIND_TRIES = 4;
const quoted = (q) => `The player's description:\n"""\n${q}\n"""`;
function findPrompt(game, pickOnly) {
  return [
    `A player of${game ? ' ' + game : ' a game'} remembers a moment from his recordings and describes it in his own words. You get ${pickOnly ? 'short digests of the recordings. Name the recordings where it could have happened' : 'the event logs. Find the places where it could have happened'}.`,
    'The logs were written minute by minute by a model that sees little and knows the game badly: it could miss the moment, name a creature or a person wrongly, or describe only a part of it. So look for the same place, people, items and circumstances, not for the same words. If he says roughly when it was, trust him.',
    pickOnly ? 'Answer with JSON only: {"videos":["V2","V1"]} - up to 4, most likely first.' : 'Answer with JSON only: {"places":[{"video":"V1","from":"12:30","to":"13:10","why":""}]} - up to 4 different places, most likely first, each 20-120 seconds long. from, to: times of that recording. An empty list only if nothing is even close.',
  ].join('\n');
}
function lookPrompt(lang, game) {
  return [
    `You watch one piece of gameplay footage${game ? ' of ' + game : ''} with sound. The player describes a moment he remembers. He knows this game much better than you: use his names for creatures, people and places.`,
    'Decide whether that moment really happens in this piece. Do not stretch: a similar place without the event itself is not it.',
    'Times are in seconds from the start of THIS piece.',
    'Answer with JSON only: {"found":true,"start_s":0,"end_s":0,"best_s":0,"title":"","why":"","kind":"story"}',
    '- start_s: just before it begins, so that a viewer understands what is going on; end_s: right after its result. best_s: the most telling second.',
    `- title: what happens, up to 60 characters. why: one sentence, why it is worth watching. Both in ${langName(lang)}.`,
    `- kind: one of ${JSON.stringify(story.KINDS)}.`,
  ].join('\n');
}
const clockMs = (t) => { if (/^\d+(\.\d+)?$/.test(String(t == null ? '' : t).trim())) return Math.round(Number(t) * 1000); const m = /^(?:(\d+):)?(\d+):(\d{1,2})$/.exec(String(t || '').trim()); return m ? (Number(m[1] || 0) * 3600 + Number(m[2]) * 60 + Number(m[3])) * 1000 : NaN; };
function cleanPlaces(j, ix, durations) {
  if (!j || !Array.isArray(j.places)) return null;
  const out = [];
  for (const x of j.places) {
    const d = x && ix.v.get(String(x.video || '').trim()); if (!d) continue;
    const dur = durations.get(d.id) || d.duration_ms || Infinity; let a = clockMs(x.from), b = clockMs(x.to);
    if (!Number.isFinite(a) || a >= dur) continue;
    if (!Number.isFinite(b) || b <= a) b = a + 30000;
    a = Math.max(0, a - 15000); b = Math.min(dur, b + 15000);
    // «десь між 5-ю і 10-ю хвилиною» - дивимось кількома шматками поспіль, а не лише початок
    for (let from = a; from < b && out.length < FIND_TRIES; from += FIND_LOOK) {
      const to = Math.min(b, from + FIND_LOOK); if (from > a && to - from < 20000) break;
      if (!out.some((y) => y.video === d.id && Math.min(y.b, to) - Math.max(y.a, from) > (to - from) / 2)) out.push({ video: d.id, a: from, b: to });
    }
  }
  return out;
}
// o - текстова модель, eye - та, що дивиться відео. events: (id) => події; src: Map(id -> шлях) -> { hit | null, looked, usage }
async function find(o, eye, st, { query, video = '', events, src, durations, onStep }) {
  const usage = zero(), oo = metered(o, usage), ee = { ...metered(eye, usage), jsonMode: { on: true }, audioKw: { on: true } };
  query = text(query, 1500);
  let ix = story.index(st.digests.filter((d) => src.has(d.id) && (!video || d.id === video)));
  if (!ix.v.size) throw new Error(tr('Немає записів, у яких можна шукати.'));
  const user = (body) => `${quoted(query)}\n\n${body}`, log = ([k, d]) => `== ${k}, length ${story.tc(d.duration_ms || 0)}\n${story.journal(events(d.id) || [])}`;
  let logs = [...ix.v].map(log);
  if (logs.join('').length > FIND_LOGS && logs.length > 1) {   // уся довга сага в один запит не влізе: спершу вибираємо записи
    const r = await ai.askJson(oo, [{ role: 'system', content: findPrompt(o.game, true) }, { role: 'user', content: user([...ix.v].map(([k, d]) => story.digestText(d, k)).join('\n\n')) }], { maxTokens: 8000, check: (j) => { const l = (j && Array.isArray(j.videos) ? j.videos : []).map((v) => String(v).trim()).filter((v) => ix.v.has(v)); return l.length ? [...new Set(l)].slice(0, 4) : null; } });
    ix = { ...ix, v: new Map(r.map((k) => [k, ix.v.get(k)])) }; logs = [...ix.v].map(log);
    while (logs.length > 1 && logs.join('').length > FIND_LOGS) logs.pop();
  }
  const places = await ai.askJson(oo, [{ role: 'system', content: findPrompt(o.game) }, { role: 'user', content: user(logs.join('\n\n')) }], { maxTokens: 12000, check: (j) => cleanPlaces(j, ix, durations) });
  const dir = path.join(o.dir, '.state', 'refine'); fs.mkdirSync(dir, { recursive: true });
  for (const [i, p] of places.entries()) {
    onStep && onStep(i, places.length, usage);
    const clip = path.join(dir, 'find-' + uid() + '.mp4');
    try {
      if (!(await ai.cutClip({ ...ee, source: src.get(p.video) }, { start: p.a, end: p.b }, clip))) continue;
      const len = p.b - p.a, at = (x) => ai.secToMs(x, { start: 0, end: len });
      const r = await ai.askJson(ee, [{ role: 'system', content: lookPrompt(o.lang, o.game) }, { role: 'user', content: [{ type: 'text', text: `The piece is ${Math.round(len / 1000)} seconds long. ${quoted(query)}` }, ai.videoPart(clip)] }], { hasVideo: true, maxTokens: 8000, check: (j) => {
        if (!j || j.found === false) return j ? { no: true } : null;
        const s = at(j.start_s), e = at(j.end_s), title = str(j.title, 160) || str(query, 60);
        return j.found === true && Number.isFinite(s) && Number.isFinite(e) && s < len ? { s, e, m: at(j.best_s), title, why: text(j.why, 500), kind: story.KINDS.includes(j.kind) ? j.kind : 'story' } : null;
      } });
      if (r.no) continue;
      const a = Math.round(clamp(p.a + r.s, p.a, p.b - 2000)), b = Math.round(clamp(p.a + r.e, a + 2000, p.b)), best = Math.round(clamp(Number.isFinite(r.m) ? p.a + r.m : (a + b) / 2, a, b));
      const near = (events(p.video) || []).filter((e) => e.frame).sort((x, y) => Math.abs(x.t_start_ms - best) - Math.abs(y.t_start_ms - best))[0];
      return { hit: { hid: `${p.video}#f${uid()}`, video: p.video, start_ms: a, end_ms: b, best_ms: best, frame: near ? near.frame : null, title: r.title, why: r.why, kind: r.kind, score: 9, found: true, query, at: Date.now() }, looked: i + 1, usage };
    } catch (e) {   // одне місце не вийшло - дивимось решту; ключ, гроші, заборона чи Стоп - зупиняємось
      if (e instanceof ai.Stop || (e instanceof ai.ApiError && e.kind !== 'unusable')) throw e;
      o.log && o.log('find: place failed', p.video, p.a, String(e.message || e).slice(0, 200));
    } finally { fs.rmSync(clip, { force: true }); }
  }
  return { hit: null, looked: places.length, usage };
}
// два моменти про те саме: перекриваються щонайменше наполовину коротшого
const same = (a, b) => a.video === b.video && Math.min(a.end_ms, b.end_ms) - Math.max(a.start_ms, b.start_ms) >= Math.min(a.end_ms - a.start_ms, b.end_ms - b.start_ms) / 2;
// хроніка разом зі знайденим: у кінці списків, щоб номери решти моментів не зсунулись
function withFound(st, list) {
  if (!st || !st.overall || !Array.isArray(list) || !list.length) return st;
  const by = (id) => list.filter((h) => h.video === id), ids = new Set(st.digests.map((d) => d.id));
  // той самий момент, який хроніка вже мала, показуємо раз - з точнішими краями
  const twin = new Set(st.digests.flatMap((d) => d.highlights.filter((h) => by(d.id).some((f) => same(f, h))).map((h) => h.hid)));
  return { ...st, digests: st.digests.map((d) => (by(d.id).length ? { ...d, highlights: [...d.highlights, ...by(d.id)] } : d)), overall: { ...st.overall, top: [...st.overall.top.filter((k) => !twin.has(k)), ...list.filter((h) => ids.has(h.video)).map((h) => h.hid)] } };
}

// ---------------------------------------------------------------- нарізка: один Short з кількох коротких шматків
const PART_MIN = 1000, PART_MAX = 30000, PARTS = 12;
function mixPrompt(lang, game) {
  return [
    `You edit ONE YouTube Short: a fast montage of several moments from a gameplay playthrough${game ? ' of ' + game : ''} (the player tries to finish without dying).`,
    'From the list choose 4-7 moments that together answer the theme. Better fewer than weak or off-topic ones; if only 2-3 fit, take only them. Every piece must be understood at once, without the story around it. Take different situations, not the same scene twice.',
    'The order decides whether people stay: the strongest and clearest piece first, then vary the pace, and end with the second strongest.',
    'Use only facts from the list. The titles must be honest: promise only what is really in the montage.',
    `Write all texts in ${langName(lang)}. Keep names from the game.`,
    'Answer with JSON only:',
    '{"parts":[{"id":"V1H3","seconds":6,"caption":""}],"titles":["","",""],"description":"","hashtags":["#gaming"]}',
    '- parts: in the order of the montage. id: from the list, each only once.',
    '- seconds: 3-12, only the peak of the moment: usually 5-8. All together 25-58 seconds.',
    '- caption: text on the screen during this piece, up to 30 characters: what is at stake, a count or a joke. Not a retelling.',
    ...TEXT_RULES,
  ].join('\n').replace('for the same clip', 'for the same montage').replace('what happens, the game and that', 'what the montage is about, the game and that');
}
// моменти для нарізки: найкращі сцени й «на волосині», яких серед них немає. video - лише з одного запису; have - записи, файли яких на місці
function mixMoments(st, video, have) {
  const out = new Map();
  st.digests.forEach((d, i) => {
    if ((video && d.id !== video) || (have && !have.has(d.id))) return;
    const own = d.highlights.filter((h) => h.found);
    d.highlights.forEach((h, k) => { if (h.found || !own.some((f) => same(f, h))) out.set(`V${i + 1}H${k + 1}`, h); });
    (d.close_calls || []).forEach((c, k) => { if (!d.highlights.some((h) => h.start_ms < c.end_ms && h.end_ms > c.start_ms)) out.set(`V${i + 1}C${k + 1}`, { ...c, hid: `${d.id}#c${k + 1}`, title: str(c.text, 90), why: c.text, kind: 'close_call', score: 7 }); });
  });
  return out;
}
function partOf(h, sec, durations, skip, caption = '') {
  const dur = durations.get(h.video) || Infinity;
  let [a, b] = story.windowOf(h, clamp(Number(sec) || 6, 3, 15));
  if (b > dur) { b = dur; a = Math.max(0, Math.min(a, b - PART_MIN)); }
  const clear = tech.avoid(a, b, skip && skip.get(h.video), 1500); if (!clear) return null;
  return { pid: uid(), hid: h.hid, video: h.video, start_ms: clear[0], end_ms: clear[1], from_ms: h.start_ms, to_ms: h.end_ms, frame: h.frame, name: h.title, why: h.why, caption: str(caption, 60) };
}
const mixMs = (x) => x.parts.reduce((s, p) => s + p.end_ms - p.start_ms, 0);
const clash = (p, l) => l.some((y) => y.video === p.video && Math.min(y.end_ms, p.end_ms) - Math.max(y.start_ms, p.start_ms) > 300);   // ті самі кадри двічі
const MIX_MAX = 120000;   // модель просили про хвилину; далі лишаємо запас на правки
function cleanMix(j, moments, durations, { layout = 'mid', skip, style = {}, theme = '' } = {}) {
  const parts = [], seen = new Set();
  for (const x of j && Array.isArray(j.parts) ? j.parts : []) {
    const h = x && moments.get(String(x.id || '').trim()); if (!h || seen.has(h.hid) || parts.length >= PARTS) continue;
    const p = partOf(h, x.seconds, durations, skip, x.caption); if (p && !clash(p, parts) && mixMs({ parts: [...parts, p] }) <= MIX_MAX) { seen.add(h.hid); parts.push(p); }
  }
  const titles = j ? titlesOf(j) : [];
  if (parts.length < 2 || !titles.length) return null;
  return { uid: uid(), type: 'mix', theme, parts, video: parts[0].video, frame: parts[0].frame, name: theme || titles[0], title: ytitle.withTail(titles[0], style.tail), draft: titles[0], alts: titles.map((t) => ytitle.withTail(t, style.tail)),
    description: plain(text(j.description, 1500)), tags: cleanTags(j.hashtags), caption: '', layout, at: Date.now() };
}
async function mix(o, st, { theme = '', video = '', layout = 'mid', skip, style = {}, have } = {}) {
  const usage = zero(), oo = metered(o, usage), durations = new Map(st.digests.map((d) => [d.id, d.duration_ms])), top = new Set(st.overall.top);
  theme = text(theme, 300);
  let all = [...mixMoments(st, video, have)].filter(([, h]) => partOf(h, 6, durations, skip));
  if (all.length < 2) throw new Error(tr('Для нарізки треба хоча б два моменти. Виберіть усю сагу або допишіть хроніку.'));
  const rank = ([, h]) => h.score + (top.has(h.hid) ? 3 : 0), best = new Set([...all].sort((a, b) => rank(b) - rank(a)).slice(0, MAX_LIST).map(([k]) => k));
  all = all.filter(([k]) => best.has(k));
  const moments = new Map(all), user = [`Playthrough: ${st.overall.title}. ${st.overall.logline}`, `Theme of the montage (most important): ${theme || 'the most gripping moments'}`, styleText(style),
    'Moments:\n' + all.map(([k, h]) => `${k} (${Math.round((h.end_ms - h.start_ms) / 1000)} s, ${h.kind}, score ${h.score}${top.has(h.hid) ? ', one of the best' : ''}) ${h.title}: ${h.why}`).join('\n')].filter(Boolean).join('\n\n');
  const item = await ai.askJson(oo, [{ role: 'system', content: mixPrompt(o.lang, o.game) }, { role: 'user', content: user }], { maxTokens: 12000, check: (j) => cleanMix(j, moments, durations, { layout, skip, style, theme }) });
  return { item, usage };
}
// шматки для story.refine і назад. Ті, де насправді нічого немає, відкидаємо, якщо решти вистачає
const mixClips = (x) => x.parts.map((p) => ({ ...p, type: 'clip', keepCaption: true }));
function mixTake(x, clips) {
  // модель могла зсунути сусідні моменти один на одного або зробити їх довшими
  const fit = (l) => l.reduce((a, c) => (clash(c, a) || mixMs({ parts: [...a, c] }) > MAX ? a : [...a, c]), []);
  const good = fit(clips.filter((c) => !c.off)), use = good.length >= 2 ? good : fit(clips);
  return { ...x, parts: use.map(({ type, keepCaption, refined, off, note, ...p }) => ({ ...p, caption: str(p.caption, 60) })), dropped: clips.length - use.length };
}
function addPart(x, st, hid, durations, skip, have) {
  const h = [...mixMoments(st, '', have).values()].find((y) => y.hid === hid), p = h && partOf(h, 6, durations, skip);
  if (!p) return null;
  const parts = [...x.parts, p];
  if (parts.length > PARTS || mixMs({ parts }) > MAX) throw new Error(tr('Short не може бути довшим за 3 хвилини. Приберіть або вкоротіть інший момент.'));
  return { ...x, parts };
}
// правки шматків: порядок, краї, текст; чого немає у списку - прибрано
function editParts(x, list, durations) {
  const by = new Map(x.parts.map((p) => [p.pid, p])), out = [];
  for (const y of Array.isArray(list) ? list : []) {
    const p = y && by.get(y.pid); if (!p) continue; by.delete(y.pid);
    const dur = durations.get(p.video) || Infinity, n = (v, d) => (Number.isFinite(Number(v)) && v != null ? Math.round(Number(v)) : d);
    const s = clamp(n(y.start_ms, p.start_ms), 0, Math.max(0, dur - PART_MIN)), e = clamp(n(y.end_ms, p.end_ms), s + PART_MIN, Math.min(dur, s + PART_MAX));
    out.push({ ...p, start_ms: s, end_ms: e, caption: typeof y.caption === 'string' ? str(y.caption, 60) : p.caption });
  }
  if (!out.length) return x.parts;
  // задовго: не беремо лише подовжені краї, а порядок і тексти лишаємо
  return mixMs({ parts: out }) <= MAX ? out : out.map((p) => { const was = x.parts.find((y) => y.pid === p.pid); return p.end_ms - p.start_ms > was.end_ms - was.start_ms ? { ...p, start_ms: was.start_ms, end_ms: was.end_ms } : p; });
}

// правки з вікна: лише те, що можна міняти
function applyEdits(items, edits, durations) {
  const by = new Map((Array.isArray(edits) ? edits : []).filter((y) => y && y.uid).map((y) => [y.uid, y]));
  return items.map((x) => {
    const y = by.get(x.uid);
    if (!y) return x;
    const dur = durations.get(x.video) || Infinity, n = (v, d) => (Number.isFinite(Number(v)) && v != null ? Math.round(Number(v)) : d), mixed = x.type === 'mix';
    const parts = mixed ? editParts(x, y.parts, durations) : null;
    const s = clamp(n(y.start_ms, x.start_ms), 0, Math.max(0, dur - MIN)), e = clamp(n(y.end_ms, x.end_ms), s + MIN, Math.min(dur, s + MAX));
    const has = (k) => typeof y[k] === 'string', title = (has('title') && cleanTitle(y.title)) || x.title;
    return { ...x, ...(mixed ? { parts, video: parts[0].video, frame: parts[0].frame } : { start_ms: s, end_ms: Math.max(e, s + 1000) }), caption: has('caption') ? str(y.caption, 60) : x.caption,
      title, ...(title !== x.title ? { titled: Date.now() } : {}), ...(has('mine') && cleanTitle(y.mine) ? { mine: cleanTitle(y.mine) } : {}), description: has('description') ? plain(text(y.description, 4000)) : x.description, tags: has('tags') ? cleanTags(y.tags) : x.tags,
      layout: LAYOUTS.includes(y.layout) ? y.layout : x.layout, ...(x.sound && y.sound && y.sound.file === x.sound.file ? { sound: cleanSound(x.sound, y.sound) } : {}) };
  });
}
// назва, як вона йде на YouTube: з хештегами в кінці
const fullTitle = (x) => ytitle.full(x.title, x.tags).text;

// ---------------------------------------------------------------- збірка
// YouTube бере назву відео з імені файла, тож файл називаємо так само (без символів, яких Windows не дозволяє)
function fileName(title) {
  let s = String(title || '').replace(/["“”„]/g, "'").replace(/\|/g, '｜').replace(/[<>:/\\?*\x00-\x1f]/g, ' ').replace(/\s+/g, ' ').trim();
  s = [...s].slice(0, 100).join('').replace(/[. ]+$/, '');
  if (!s || /^(con|prn|aux|nul|com\d|lpt\d)(\.|$)/i.test(s)) s = ('Short ' + s).trim();
  return s;
}
function freeName(dir, title, own, taken) {   // taken - назви інших Shorts, навіть якщо їхні файли хтось видалив
  const base = fileName(title), busy = new Set([...taken].map((x) => x.toLowerCase()));
  for (let i = 1; ; i++) { const f = base + (i > 1 ? ` (${i})` : '') + '.mp4'; if ((own && f.toLowerCase() === own.toLowerCase()) || (!busy.has(f.toLowerCase()) && !fs.existsSync(path.join(dir, f)))) return f; }
}
// чужий звук у Short (пісня): файл лежить поруч із сагою під іменем зі свого вмісту; mix: 0 - лише гра, 100 - лише пісня
const MIX = 75;
const cleanSound = (s, y = {}) => {
  const n = (v, d) => (Number.isFinite(Number(v)) && v != null && v !== '' ? Number(v) : d);
  return { ...s, from_ms: Math.round(clamp(n(y.from_ms, s.from_ms || 0), 0, Math.max(0, s.dur_ms - 1000))), mix: Math.round(clamp(n(y.mix, s.mix == null ? MIX : s.mix), 0, 100)) };
};
const soundDir = (dir) => path.join(dir, '.state', 'sounds');
// src: шлях до запису, а для нарізки - Map(запис -> шлях)
const sizeOf = (src, was) => { try { return fs.statSync(src).size; } catch { return was || null; } };
const partKey = (x, p, src, fps) => sha([RENDER_V, 'part', x.layout, fps || 0, p.video, sizeOf(src.get(p.video), (x.sizes || {})[p.video]), p.start_ms, p.end_ms, p.caption]);
const keyOf = (x, src) => { if (x.type === 'mix') return sha([RENDER_V, 'mix', x.parts.map((p) => partKey(x, p, src)), ...(x.sound ? [[x.sound.file, x.sound.from_ms, x.sound.mix]] : [])]);
  let st = null; try { st = fs.statSync(src); } catch { }   // оригінал прибрали - звіряємо з його запамʼятаним розміром
  return sha([RENDER_V, x.layout, x.video, st ? st.size : x.src_size || null, x.start_ms, x.end_ms, x.caption, ...(x.sound ? [[x.sound.file, x.sound.from_ms, x.sound.mix]] : [])]); };
// чи готовий файл відповідає тому, що зараз на картці
const isFresh = (x, src, dir) => !!(x.file && x.key === keyOf(x, src) && fs.existsSync(path.join(dir, x.file)));

// де стоїть відео в кадрі 1080x1920: від цього залежить місце тексту
function box(layout, w, h) {
  if (layout === 'fill') return { top: 0, h: H };
  if (layout === 'mid') return { top: (H - W) / 2, h: W };
  const k = Math.min(W / w, H / h), vh = Math.round(h * k / 2) * 2;
  return { top: Math.round((H - vh) / 2), h: vh };
}
function assFile(x, ms, info) {
  const b = box(x.layout, info.w, info.h), over = b.top < 330;   // над відео немає місця - текст поверх нього
  const y = over ? 250 : b.top - 36;
  return ['[Script Info]', 'ScriptType: v4.00+', `PlayResX: ${W}`, `PlayResY: ${H}`, 'WrapStyle: 0', 'ScaledBorderAndShadow: yes', '', '[V4+ Styles]',
    'Format: Name, Fontname, Fontsize, PrimaryColour, SecondaryColour, OutlineColour, BackColour, Bold, Italic, Underline, StrikeOut, ScaleX, ScaleY, Spacing, Angle, BorderStyle, Outline, Shadow, Alignment, MarginL, MarginR, MarginV, Encoding',
    `Style: Hook,Unbounded,80,&H00FFFFFF,&H00FFFFFF,&H00100E0D,&H80000000,-1,0,0,0,100,100,0,0,1,6,2,${over ? 8 : 2},70,70,${over ? y : H - y},1`,
    '', '[Events]', 'Format: Layer, Start, End, Style, Name, MarginL, MarginR, MarginV, Effect, Text',
    `Dialogue: 0,${assTime(0)},${assTime(over ? Math.min(ms, 5000) : ms)},Hook,,0,0,0,,${over ? '{\\fad(0,350)}' : ''}${assText(x.caption)}`].join('\n') + '\n';
}
function graph(layout, fps, ass) {
  const src = `[0:v:0]fps=${fps},setsar=1,tpad=stop_mode=clone:stop_duration=2`;
  if (layout === 'fill') return `${src},scale=${W}:${H}:force_original_aspect_ratio=increase:flags=lanczos,crop=${W}:${H},format=yuv420p${ass}[v]`;
  const front = layout === 'mid' ? `crop='min(iw,ih)':'min(iw,ih)',scale=${W}:${W}:flags=lanczos` : `scale=${W}:${H}:force_original_aspect_ratio=decrease:force_divisible_by=2:flags=lanczos`;
  // фон: те саме відео, розмите в малому розмірі (швидко) й притемнене
  return `${src},split[a][b];[a]scale=270:480:force_original_aspect_ratio=increase,crop=270:480,gblur=sigma=9,scale=${W}:${H},eq=brightness=-0.16:saturation=0.85[bg];[b]${front}[fg];[bg][fg]overlay=(W-w)/2:(H-h)/2,setsar=1,format=yuv420p${ass}[v]`;
}

const ffRun = async (o, args, cwd, onSec) => {
  if (o.signal && o.signal.aborted) throw new ai.Stop('stopped');
  const r = run(o.ffmpeg, ['-hide_banner', '-nostdin', '-y', ...args], { cwd, onLine: (l) => { const m = onSec && /time=(\d+):(\d+):([\d.]+)/.exec(l); if (m) onSec(Number(m[1]) * 3600 + Number(m[2]) * 60 + Number(m[3])); } });
  try { os.setPriority(r.child.pid, os.constants.priority.PRIORITY_BELOW_NORMAL); } catch { }
  o.register && o.register(r.child);
  const res = await r.done;
  if (o.signal && o.signal.aborted) throw new ai.Stop('stopped');
  return res;
};
// Бере звук з будь-якого файлу (пісня чи відео) -> { file, name, dur_ms, from_ms, mix }. Власна копія: оригінал можна прибрати, а грає вона в будь-якому вікні
const SOUND_MAX = 2 * 3600;
async function addSound(o, src, name) {
  const dir = soundDir(o.dir), part = path.join(dir, uid() + '.part.m4a');
  fs.mkdirSync(dir, { recursive: true });
  try {
    const p = await run(o.ffprobe, ['-v', 'error', '-select_streams', 'a:0', '-show_entries', 'stream=codec_type:format=duration', '-of', 'json', src]).done;
    let j = null; try { j = JSON.parse(p.lines.join('\n')); } catch { }
    if (!j || !(j.streams || []).length) throw new Error(tr('У цьому файлі немає звуку.'));
    const total = Math.min(SOUND_MAX, Number(j.format && j.format.duration) || 0);
    const res = await ffRun(o, ['-i', src, '-map', '0:a:0', '-vn', '-sn', '-dn', '-map_metadata', '-1', '-t', String(SOUND_MAX), '-c:a', 'aac', '-b:a', '192k', '-ar', '48000', '-ac', '2', '-movflags', '+faststart', part], dir, (t) => o.onProgress && total && o.onProgress(Math.min(1, t / total)));
    if (res.code !== 0) throw new Error('ffmpeg: ' + res.lines.slice(-3).join(' | '));
    const q = await run(o.ffprobe, ['-v', 'error', '-show_entries', 'format=duration', '-of', 'csv=p=0', part]).done, dur = Math.round(Number(q.lines[0]) * 1000);
    if (!(dur >= 1000)) throw new Error(tr('Звук коротший за секунду.'));
    const h = crypto.createHash('sha1'); for await (const b of fs.createReadStream(part)) h.update(b);
    const file = h.digest('hex').slice(0, 16) + '.m4a', to = path.join(dir, file);
    if (!fs.existsSync(to)) fs.renameSync(part, to);
    return cleanSound({ file, name: str(name, 120) || 'audio', dur_ms: dur, from_ms: 0, mix: MIX });
  } finally { try { fs.rmSync(part, { force: true }); } catch { } }
}
// звук, який більше не потрібен жодному Short; заразом зібрані частини нарізок, якщо нарізок не лишилось
function pruneSounds(dir, items) {
  if (!items.some((x) => x.type === 'mix')) { try { fs.rmSync(path.join(dir, '.state', 'shorts', 'parts'), { recursive: true, force: true }); } catch { } }
  const keep = new Set(items.map((x) => x.sound && x.sound.file).filter(Boolean));
  let l = []; try { l = fs.readdirSync(soundDir(dir)); } catch { }
  for (const f of l) if (!keep.has(f)) { try { fs.rmSync(path.join(soundDir(dir), f), { force: true }); } catch { } }   // саме грає у вікні - приберемо наступного разу
}
// Гра і пісня спершу однакової гучності (-14 LUFS), тоді повзунок: одне тихіше, друге гучніше, разом - так само гучно
async function soundGraph(o, x, sec, game, idx) {
  const s = cleanSound(x.sound), file = path.join(soundDir(o.dir), s.file), left = Math.min(sec, (s.dur_ms - s.from_ms) / 1000);
  if (!fs.existsSync(file)) throw new Error(tr('Не знайдено звук «{n}». Додайте його ще раз.', { n: s.name }));
  const from = (s.from_ms / 1000).toFixed(3), m = await ffRun(o, ['-ss', from, '-t', left.toFixed(3), '-i', file, '-af', 'ebur128', '-f', 'null', '-'], soundDir(o.dir));
  const I = Number((m.lines.join('\n').match(/^\s*I:\s+(-?[\d.]+) LUFS/gm) || []).map((l) => /-?[\d.]+/.exec(l)[0]).pop());
  const a = s.mix / 100 * Math.PI / 2, db = (v) => (v < 0.001 ? '0' : v.toFixed(4)), gain = clamp(-14 - (Number.isFinite(I) ? I : -14), -30, 24), out = Math.min(1.5, left / 3);
  return { input: ['-ss', from, '-i', file],
    graph: `;${game},volume=${db(Math.cos(a))}[g];[${idx}:a:0]aresample=48000,aformat=channel_layouts=stereo,volume=${gain.toFixed(2)}dB,volume=${db(Math.sin(a))},afade=t=in:d=0.15,afade=t=out:st=${Math.max(0, left - out).toFixed(3)}:d=${out.toFixed(3)},apad[s];[g][s]amix=inputs=2:duration=first:normalize=0,alimiter=limit=0.84:level=0[ao]` };
}

const putFonts = (o, work) => { fs.mkdirSync(path.join(work, 'fonts'), { recursive: true }); for (const [name, buf] of o.fonts || []) { const f = path.join(work, 'fonts', name); if (!fs.existsSync(f)) fs.writeFileSync(f, buf); } };
const X264 = (fps) => ['-c:v', 'libx264', '-preset', 'veryfast', '-crf', '18', '-r', String(fps), '-g', String(fps * 2)];
// людині - просте речення, подробиці - в журнал програми (там пишеться stack)
const ffErr = (res) => { const e = new Error(tr('Не вдалося зібрати відео. Спробуйте ще раз.')); e.stack = 'ffmpeg: ' + res.lines.filter((l) => !/^frame=/.test(l)).slice(-4).join(' | '); return e; };
// Нарізка: кожен шматок кодуємо окремо (звук без стиснення, щоб на стиках не було пауз) і тримаємо поруч: змінили порядок чи
// один шматок - решту вдруге не кодуємо. Склеюємо без перекодування відео, пісня йде суцільно поверх усього
async function renderMix(o, x, src, { key, taken, own }) {
  const gone = x.parts.find((p) => !src.get(p.video) || !fs.existsSync(src.get(p.video)));
  if (gone) throw new Error(tr('Не знайдено запис для моменту «{n}». Поверніть файл на місце або приберіть цей момент.', { n: gone.name }));
  const work = path.join(o.dir, '.state', 'shorts'), pdir = path.join(work, 'parts'); fs.mkdirSync(pdir, { recursive: true }); putFonts(o, work);
  const infos = new Map(); for (const p of x.parts) if (!infos.has(p.video)) infos.set(p.video, await story.probeSource(o.ffprobe, src.get(p.video)));
  const fps = [...infos.values()].some((i) => i.fps > 45) ? 60 : 30, files = [], N = x.parts.length + 0.5; let total = 0;
  for (const [i, p] of x.parts.entries()) {
    const info = infos.get(p.video), pk = partKey(x, p, src, fps), f = pk + '.mov', n = Math.max(1, Math.round((p.end_ms - p.start_ms) / 1000 * fps)), sec = n / fps;
    files.push(f); total += n;
    if (!fs.existsSync(path.join(pdir, f))) {
      const sub = pk + '.ass', part = pk + '.part.mov';
      try {
        if (p.caption) fs.writeFileSync(path.join(work, sub), assFile({ layout: x.layout, caption: p.caption }, sec * 1000, info));
        const af = `aresample=48000:async=1:first_pts=0,loudnorm=I=-14:TP=-1.5:LRA=11,aresample=48000,afade=t=in:d=0.03,afade=t=out:st=${Math.max(0, sec - 0.08).toFixed(3)}:d=0.08,apad`;
        const res = await ffRun(o, ['-ss', (p.start_ms / 1000).toFixed(3), '-i', src.get(p.video), ...(info.audio ? [] : ['-f', 'lavfi', '-i', 'anullsrc=r=48000:cl=stereo']),
          '-filter_complex', graph(x.layout, fps, p.caption ? `,ass=f=${sub}:fontsdir=fonts` : ''), '-map', '[v]', '-map', info.audio ? '0:a:0' : '1:a', ...(info.audio ? ['-af', af] : []),
          '-t', sec.toFixed(5), '-frames:v', String(n), ...X264(fps), '-video_track_timescale', '60000', '-c:a', 'pcm_s16le', '-ar', '48000', '-ac', '2', 'parts/' + part], work, (t) => o.onProgress && o.onProgress((i + Math.min(1, t / sec)) / N));
        if (res.code !== 0) throw ffErr(res);
        fs.renameSync(path.join(pdir, part), path.join(pdir, f));
      } finally { for (const z of [path.join(work, sub), path.join(pdir, part)]) { try { fs.rmSync(z, { force: true }); } catch { } } }
    }
    o.onProgress && o.onProgress((i + 1) / N);
  }
  const sec = total / fps, part = key + '.part.mp4', list = key + '.txt';
  try {
    const snd = x.sound ? await soundGraph(o, x, sec, '[0:a:0]anull', 1) : null;
    fs.writeFileSync(path.join(work, list), files.map((f) => `file 'parts/${f}'`).join('\n') + '\n');
    const res = await ffRun(o, ['-f', 'concat', '-safe', '0', '-i', list, ...(snd ? snd.input : []), ...(snd ? ['-filter_complex', snd.graph.slice(1)] : []), '-map', '0:v:0', '-map', snd ? '[ao]' : '0:a:0',
      '-t', sec.toFixed(5), '-c:v', 'copy', '-video_track_timescale', '60000', '-c:a', 'aac', '-b:a', '192k', '-ar', '48000', '-ac', '2', '-movflags', '+faststart', part], work);
    if (res.code !== 0) throw ffErr(res);
    if (own) { try { fs.rmSync(path.join(o.out, own), { force: true }); } catch { } }
    const file = freeName(o.out, fullTitle(x), null, taken);
    fs.renameSync(path.join(work, part), path.join(o.out, file));
    for (const f of fs.readdirSync(pdir)) if (!files.includes(f)) { try { fs.rmSync(path.join(pdir, f), { force: true }); } catch { } }   // тримаємо шматки лише останньої нарізки
    return { file, key, sizes: Object.fromEntries([...infos.keys()].map((v) => [v, sizeOf(src.get(v))])) };
  } finally { for (const f of [part, list]) { try { fs.rmSync(path.join(work, f), { force: true }); } catch { } } }
}

// Збирає один Short. o: { dir, out, ffmpeg, ffprobe, fonts, signal, register, onProgress(частка) } -> { file, key }
async function render(o, x, src, others = []) {
  fs.mkdirSync(o.out, { recursive: true });
  const key = keyOf(x, src), taken = new Set(others.map((y) => y.file).filter(Boolean)), own = x.file && !taken.has(x.file) ? x.file : null;
  if (own && isFresh(x, src, o.out)) {   // змінили лише назву - перейменовуємо, не перекодовуємо
    const want = freeName(o.out, fullTitle(x), own, taken);
    if (want !== own) { try { fs.renameSync(path.join(o.out, own), path.join(o.out, want)); return { file: want, key }; } catch { } }   // файл зайнятий (саме заливається) - лишаємо як є
    return { file: own, key };
  }
  if (x.type === 'mix') return renderMix(o, x, src, { key, taken, own });
  if (!src || !fs.existsSync(src)) throw new Error('Не знайдено оригінальне відео для ' + x.video + (src ? ': ' + src : ''));   // готовий Short можна публікувати й без нього
  const work = path.join(o.dir, '.state', 'shorts');
  fs.mkdirSync(path.join(work, 'fonts'), { recursive: true });
  putFonts(o, work);
  const info = await story.probeSource(o.ffprobe, src), fps = info.fps > 45 ? 60 : 30;
  const n = Math.max(1, Math.round((x.end_ms - x.start_ms) / 1000 * fps)), sec = n / fps, part = key + '.part.mp4', sub = key + '.ass';
  // гучність - як радить YouTube (-14 LUFS): записи гри часто тихі
  const af = `aresample=48000:async=1:first_pts=0,loudnorm=I=-14:TP=-1.5:LRA=11,aresample=48000,afade=t=in:d=0.08,afade=t=out:st=${Math.max(0, sec - 0.25).toFixed(3)}:d=0.25,apad`;
  const snd = x.sound ? await soundGraph(o, x, sec, info.audio ? `[0:a:0]${af}` : '[1:a]anull', info.audio ? 1 : 2) : null;
  if (x.caption) fs.writeFileSync(path.join(work, sub), assFile(x, sec * 1000, info));
  const args = ['-hide_banner', '-nostdin', '-y', '-ss', (x.start_ms / 1000).toFixed(3), '-i', src, ...(info.audio ? [] : ['-f', 'lavfi', '-i', 'anullsrc=r=48000:cl=stereo']), ...(snd ? snd.input : []),
    '-filter_complex', graph(x.layout, fps, x.caption ? `,ass=f=${sub}:fontsdir=fonts` : '') + (snd ? snd.graph : ''), '-map', '[v]', '-map', snd ? '[ao]' : info.audio ? '0:a:0' : '1:a', ...(info.audio && !snd ? ['-af', af] : []),
    '-t', sec.toFixed(5), '-frames:v', String(n), '-c:v', 'libx264', '-preset', 'veryfast', '-crf', '18', '-r', String(fps), '-g', String(fps * 2), '-c:a', 'aac', '-b:a', '192k', '-ar', '48000', '-ac', '2', '-movflags', '+faststart', part];
  try {
    if (o.signal && o.signal.aborted) throw new ai.Stop('stopped');
    const r = run(o.ffmpeg, args, { cwd: work, onLine: (l) => { const m = o.onProgress && /time=(\d+):(\d+):([\d.]+)/.exec(l); if (m) o.onProgress(Math.min(1, (Number(m[1]) * 3600 + Number(m[2]) * 60 + Number(m[3])) / sec)); } });
    try { os.setPriority(r.child.pid, os.constants.priority.PRIORITY_BELOW_NORMAL); } catch { }
    o.register && o.register(r.child);
    const res = await r.done;
    if (o.signal && o.signal.aborted) throw new ai.Stop('stopped');
    if (res.code !== 0) throw ffErr(res);
    if (own) { try { fs.rmSync(path.join(o.out, own), { force: true }); } catch { } }   // старий файл зайнятий - новий ляже поруч
    const file = freeName(o.out, fullTitle(x), null, taken);
    fs.renameSync(path.join(work, part), path.join(o.out, file));
    return { file, key, src_size: fs.statSync(src).size };
  } finally { for (const f of [part, sub]) { try { fs.rmSync(path.join(work, f), { force: true }); } catch { } } }
}

module.exports = { same, freeName, find, withFound, mix, mixClips, mixTake, mixMs, mixMoments, cleanMix, addPart, addSound, pruneSounds, soundDir, one, pick, applyEdits, render, isFresh, fullTitle, titleStyle, fileName, cleanTags, cleanPicks, LAYOUTS };
