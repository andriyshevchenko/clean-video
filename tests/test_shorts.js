// Пошук моментів через Gemini: вибір моделі, нарізка тексту, злиття кандидатів і весь шлях
// «текст -> перевірка відео й звуком -> moments.json» на підробленому Gemini (без мережі й ffmpeg).
const fs = require('fs');
const path = require('path');
const os = require('os');
const assert = require('assert');
const S = require(path.join(__dirname, '..', 'app', 'lib', 'shorts'));
const M = require(path.join(__dirname, '..', 'app', 'lib', 'moments'));

(async () => {
  // модель: найновіша потрібного рівня, без lite/live/image; без списку - запасна
  const ids = ['models/gemini-2.5-pro', 'models/gemini-3.1-pro-preview', 'models/gemini-3-flash-preview', 'models/gemini-3.1-flash-lite',
    'models/gemini-3.1-flash-image-preview', 'models/gemini-2.5-flash', 'models/gemini-3.1-pro-preview-customtools'];
  assert.strictEqual(S.pickModel(ids, 'pro'), 'gemini-3.1-pro-preview');
  assert.strictEqual(S.pickModel(ids, 'flash'), 'gemini-3-flash-preview');
  assert.strictEqual(S.pickModel(['models/gemini-3.5-pro', 'models/gemini-3.5-pro-preview'], 'pro'), 'gemini-3.5-pro', 'стабільна краще за preview');
  assert.ok(/pro/.test(S.pickModel([], 'pro')));

  // вікна тексту покривають усе відео з перекриттям
  const w = S.windows(2000);
  assert.deepStrictEqual(w[0], [0, 900]);
  assert.strictEqual(w[w.length - 1][1], 2000);
  for (let i = 1; i < w.length; i++) assert.ok(w[i][0] < w[i - 1][1], 'перекриття');

  // компактний текст: час у секундах, тиша позначена
  const words = [];
  for (let t = 0; t < 1200; t += 0.5) if (t < 300 || t > 310) words.push({ s: t, e: t + 0.4, w: 'слово' + Math.round(t) });
  const c = S.compact(words, 0, 400);
  assert.ok(/^\[0\] слово0/.test(c));
  assert.ok(/\(silence 1[01] s\)/.test(c));

  // злиття: перетин - лишається впевненіший
  const d = S.dedupe([{ s: 10, e: 40, confidence: 0.5 }, { s: 15, e: 45, confidence: 0.9 }, { s: 100, e: 130, confidence: 0.3 }]);
  assert.deepStrictEqual(d.map((x) => x.confidence), [0.9, 0.3]);

  // весь шлях на підробленому Gemini
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cvshorts-'));
  fs.writeFileSync(path.join(dir, 'transcript.json'), JSON.stringify({ duration: 1200, words }));
  const calls = { list: 0, text: 0, check: 0 };
  const reply = (obj, usage) => ({ ok: true, status: 200, json: async () => ({ candidates: [{ content: { parts: [{ text: JSON.stringify(obj) }] } }], usageMetadata: usage }) });
  const fetcher = async (url, init) => {
    assert.ok(!/key=/.test(url), 'ключ не в адресі (потрапив би в журнали)');
    if (/\/models\?/.test(url)) { calls.list++; return { ok: true, status: 200, json: async () => ({ models: ids.map((n) => ({ name: n, supportedGenerationMethods: ['generateContent'] })) }) }; }
    assert.ok(/gemini-3\.1-pro-preview:generateContent$/.test(url));
    assert.strictEqual(init.headers['x-goog-api-key'], 'KEY');
    const body = JSON.parse(init.body);
    const parts = body.contents[0].parts;
    if (parts.some((p) => p.inline_data)) {
      calls.check++;
      assert.strictEqual(parts[0].inline_data.mime_type, 'video/mp4');
      const txt = parts[1].text;
      const a = Number(/clip time 0 s = (\d+) s/.exec(txt)[1]);
      // кандидат біля 305 с - справжній переляк; біля 700 - хибний
      if (a < 400) return reply({ keep: true, cat: 'scare', start: 300 - a - 5, end: 300 - a + 20, title: 'Переляк', why: 'Тиша, а потім крик', score: 8 }, { promptTokenCount: 1000, candidatesTokenCount: 50 });
      return reply({ keep: false, cat: 'funny', start: 0, end: 10, title: '-', why: '-', score: 2 });
    }
    calls.text++;
    const from = Number(/between (\d+) s/.exec(parts[0].text)[1]);
    const out = [];
    if (from <= 300 && 300 < from + 900) out.push({ cat: 'scare', start: 290, end: 320, title: 'Тиша і крик', why: 'w', quote: 'а!', confidence: 0.8 });
    if (from <= 700 && 700 < from + 900) out.push({ cat: 'funny', start: 700, end: 730, title: 'Жарт', why: 'w', confidence: 0.6 });
    out.push({ cat: 'rage', start: 5000, end: 5030, title: 'поза вікном', why: 'w', confidence: 1 });   // вигадані секунди - відкидаємо
    return reply({ moments: out }, { promptTokenCount: 5000, candidatesTokenCount: 300, thoughtsTokenCount: 200 });
  };
  const clips = [];
  const cutClip = async (from, dur, out) => { clips.push([from, dur]); fs.writeFileSync(out, Buffer.alloc(64)); };
  const prog = [];
  const r = await S.findMoments({ fetcher, key: 'KEY', tier: 'pro', lang: 'uk', job: { id: 'j', duration: 1200, title: 'Стрім' }, workDir: dir, cutClip, onProgress: (p) => prog.push(p) });
  assert.strictEqual(calls.text, S.windows(1200).length);
  assert.strictEqual(r.candidates, 2, 'дублі з вікон, що перекриваються, злиті');
  assert.strictEqual(calls.check, 2);
  assert.strictEqual(r.moments, 1);
  assert.ok(clips.every(([a, dur]) => a >= 0 && dur > 0 && dur <= 150));
  assert.ok(clips.some(([a]) => a === 290 - 25), 'кліп починається із запасом до кандидата');
  assert.ok(r.usage.in > 0 && r.usage.out > 0);
  assert.ok(prog.some((p) => p.stage === 'text') && prog.some((p) => p.stage === 'check' && p.done === 2));
  assert.ok(!fs.existsSync(path.join(dir, 'shorts-tmp')), 'тимчасові кліпи прибрано');

  // результат читає вкладка «Моменти»
  const loaded = M.load(dir, 1200);
  assert.strictEqual(loaded.found, true);
  assert.strictEqual(loaded.source, 'gemini');
  assert.strictEqual(loaded.moments.length, 1);
  assert.deepStrictEqual([loaded.moments[0].cat, loaded.moments[0].s, loaded.moments[0].e, loaded.moments[0].checked], ['scare', 295, 320, 'frames']);

  // немає тексту - зрозуміла помилка; поганий ключ - теж
  const empty = fs.mkdtempSync(path.join(os.tmpdir(), 'cvshorts-'));
  await assert.rejects(S.findMoments({ fetcher, key: 'KEY', job: { id: 'x', duration: 10 }, workDir: empty, cutClip }), (e) => e.kind === 'nodata');
  const badKey = async () => ({ ok: false, status: 400, json: async () => ({ error: { message: 'API key not valid' } }) });
  await assert.rejects(S.findMoments({ fetcher: badKey, key: 'BAD', job: { id: 'j', duration: 1200 }, workDir: dir, cutClip }), (e) => e.kind === 'key');
  const v = await S.verifyKey(badKey, 'BAD', 'pro');
  assert.strictEqual(v.ok, false);

  // зупинка
  const ac = new AbortController(); ac.abort();
  await assert.rejects(S.findMoments({ fetcher, key: 'KEY', job: { id: 'j', duration: 1200 }, workDir: dir, cutClip, signal: ac.signal }), (e) => e.kind === 'abort');

  // відбір перед переглядом: кандидатів більше за бюджет - дивимось лише «top»; думання - низьке; смак - у підказках
  const seen = { rank: 0, checkedAt: [], thinking: [], tastes: 0 };
  const fetch2 = async (url, init) => {
    if (/\/models\?/.test(url)) return { ok: true, status: 200, json: async () => ({ models: ids.map((n) => ({ name: n, supportedGenerationMethods: ['generateContent'] })) }) };
    const body = JSON.parse(init.body), parts = body.contents[0].parts, text = parts.map((p) => p.text || '').join('');
    if (/KEPT \(want more like these\)/.test(text) && /Кабани/.test(text) && /SKIPPED/.test(text)) seen.tastes++;
    if (body.generationConfig.thinkingConfig) seen.thinking.push(body.generationConfig.thinkingConfig.thinkingLevel);
    if (/Compare the candidates WITH EACH OTHER/.test(text)) {
      seen.rank++;
      const idsIn = [...text.matchAll(/^(c\d+) \|/gm)].map((m) => m[1]);
      assert.strictEqual(idsIn.length, 4);
      return reply({ ranked: idsIn.map((id) => ({ id, tier: id === 'c3' || id === 'c4' ? 'top' : 'banal' })) });
    }
    if (parts.some((p) => p.inline_data)) {
      const a = Number(/clip time 0 s = (\d+) s/.exec(text)[1]);
      seen.checkedAt.push(a);
      return reply({ keep: true, cat: 'funny', start: 10, end: 30, title: 'x', why: 'y', score: a > 500 ? 8 : 7 });   // 7 - «звичайне», не береться
    }
    const from = Number(/between (\d+) s/.exec(text)[1]);
    const all = [[100, 'funny', 0.9], [300, 'rage', 0.8], [450, 'funny', 0.5], [800, 'epic', 0.4]].filter(([t]) => t >= from && t < from + 840);
    return reply({ moments: all.map(([t, cat, c]) => ({ cat, start: t, end: t + 25, title: 'm' + t, why: 'w', confidence: c })) });
  };
  const taste = { liked: [{ cat: 'funny', title: 'Кабани', why: 'NPC злякався' }], skipped: [{ cat: 'funny', title: 'Консерви', why: 'історія' }] };
  const r2 = await S.findMoments({ fetcher: fetch2, key: 'KEY', tier: 'pro', lang: 'uk', job: { id: 'j', duration: 1200 }, workDir: dir, cutClip, checks: 2, taste });
  assert.strictEqual(seen.rank, 1);
  assert.deepStrictEqual(seen.checkedAt.sort((x, y) => x - y), [450 - 25, 800 - 25], 'на перевірку пішли лише «top», а не найупевненіші');
  assert.strictEqual(r2.checked, 2);
  assert.strictEqual(r2.moments, 1, 'оцінка 7 не проходить');
  assert.deepStrictEqual(seen.thinking.filter((t) => t === 'low').length, 3, 'відбір і перевірка - з низьким думанням');
  assert.ok(seen.thinking.includes('medium'), 'текст - із середнім');
  assert.ok(seen.tastes >= 3, 'смак людини є у відборі й перевірці');
  assert.strictEqual(M.load(dir, 1200).moments.length, 1);

  fs.rmSync(dir, { recursive: true, force: true }); fs.rmSync(empty, { recursive: true, force: true });
  console.log('shorts ok');
})().catch((e) => { console.error(e); process.exit(1); });
