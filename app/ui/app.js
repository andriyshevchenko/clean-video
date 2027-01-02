'use strict';
const $ = (s, el = document) => el.querySelector(s);
const $$ = (s, el = document) => [...el.querySelectorAll(s)];
const api = window.cv;
const tr = I18N.t;
const needsKey = (m) => /ключ|key/i.test(m || '');

const S = { settings: {}, jobs: new Map(), order: [], tools: {}, setup: {}, account: {}, detail: null };

// ---------------------------------------------------------------- дрібниці
const esc = (s) => String(s ?? '').replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));
function fmtTime(sec) {
  sec = Math.max(0, Math.floor(sec || 0));
  const h = Math.floor(sec / 3600), m = Math.floor((sec % 3600) / 60), s = sec % 60;
  return h ? `${h}:${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}` : `${m}:${String(s).padStart(2, '0')}`;
}
function fmtSize(b) {
  if (b == null) return '…';
  const u = [tr('Б'), tr('КБ'), tr('МБ'), tr('ГБ'), tr('ТБ')];
  let i = 0; while (b >= 1024 && i < u.length - 1) { b /= 1024; i++; }
  const n = (i >= 3 ? b.toFixed(1) : Math.round(b)).toString();
  return (I18N.lang() === 'en' ? n : n.replace('.', ',')) + ' ' + u[i];
}
// Сторож вікна: зависання довше 0.5 с - у журнал програми разом з тим, що робилось перед ним
const uiRecent = [];
const uiMark = (x) => { uiRecent.push(new Date().toISOString().slice(11, 23) + ' ' + x); if (uiRecent.length > 10) uiRecent.shift(); };
document.addEventListener('click', (e) => {
  const el = e.target.closest('[data-a],button,[id]');
  if (el) uiMark('click ' + (el.dataset.a || el.id || el.textContent.trim().slice(0, 30)));
}, true);
{
  let last = performance.now();
  // у згорнутому вікні Chromium навмисно сповільнює таймери - це не зависання
  document.addEventListener('visibilitychange', () => { last = performance.now(); });
  setInterval(() => {
    const now = performance.now(), lag = now - last - 250;
    last = now;
    if (lag > 500 && !document.hidden) window.cv.call('ui:lag', Math.round(lag), uiRecent.join(' | ')).catch(() => {});
  }, 250);
}

// act: { label, run } - кнопка в повідомленні (напр. «Повернути»)
function toast(text, kind, act) {
  const el = document.createElement('div');
  el.className = 'toast' + (kind === 'bad' ? ' bad' : '');
  el.textContent = text;
  if (act) { const b = document.createElement('button'); b.type = 'button'; b.textContent = act.label; b.addEventListener('click', () => { el.remove(); act.run(); }); el.append(b); }
  $('#toasts').append(el);
  setTimeout(() => el.remove(), kind === 'bad' || act || text.length > 90 ? 9000 : 3500);
  return el;
}
// вікно поверх усього: решта програми не реагує ні на мишу, ні на клавіші, фокус потім повертається
function modal(box, focus) {
  const was = document.activeElement, dead = box.inert, behind = [...document.body.children].filter((x) => x !== box && !x.inert && !['SCRIPT'].includes(x.tagName) && x.id !== 'toasts');
  for (const x of behind) x.inert = true;
  box.inert = false; box.hidden = false;   // могло бути неживим під іншим вікном
  if (focus) focus.focus();
  return () => { box.hidden = true; box.inert = dead; for (const x of behind) x.inert = false; if (was && was.isConnected && was.focus) try { was.focus(); } catch { } };
}
// питання з двома кнопками: дія названа своїм іменем. -> true / false. info - лише прочитати
let askDone = null;
function ask(title, text, okLabel, { danger, info } = {}) {
  if (askDone) askDone(false);
  return new Promise((resolve) => {
    const box = $('#okAsk'), yes = $('#okYes'), no = $('#okNo');
    $('#okTitle').textContent = title; $('#okText').innerHTML = Array.isArray(text) ? `<dl class="facts">${text.map(([k, v]) => `<dt>${esc(k)}</dt><dd>${esc(v)}</dd>`).join('')}</dl>` : esc(text || '').replace(/\n/g, '<br>');
    yes.textContent = okLabel; yes.className = danger ? 'danger-b' : 'primary'; no.hidden = !!info;
    const close = modal(box, danger ? no : yes);
    const key = (e) => { if (e.key === 'Tab') return; e.stopPropagation(); if (e.key === 'Escape') { e.preventDefault(); askDone(false); } else if (e.repeat) e.preventDefault(); };
    askDone = (v) => { askDone = null; document.removeEventListener('keydown', key, true); yes.onclick = no.onclick = box.onmousedown = null; close(); resolve(v); };
    document.addEventListener('keydown', key, true);
    yes.onclick = () => askDone(true); no.onclick = () => askDone(false); box.onmousedown = (e) => { if (e.target === box) askDone(false); };
  });
}
// меню «⋯»: або готове в розмітці (.menu.fixed), або зі списку [[ключ, назва, клас]]
function placeMenu(btn, m) {
  const b = btn.getBoundingClientRect(); m.style.left = m.style.top = '0'; const w = m.offsetWidth, h = m.offsetHeight;
  m.style.left = Math.max(8, Math.min(innerWidth - w - 8, b.right - w)) + 'px';
  m.style.top = (b.bottom + 6 + h > innerHeight && b.top - h - 6 > 0 ? b.top - h - 6 : Math.min(b.bottom + 6, Math.max(8, innerHeight - h - 8))) + 'px';
  btn.setAttribute('aria-expanded', 'true'); const f = $$('button', m).find((x) => !x.hidden && !x.disabled); if (f) f.focus();
}
function openMenu(btn, items, pick) {
  const again = btn.getAttribute('aria-expanded') === 'true'; closeMenus(); if (again) return;
  const m = document.createElement('div'); m.className = 'menu'; m.setAttribute('role', 'menu');
  m.innerHTML = items.map((x) => (x ? `<button type="button" role="menuitem" data-m="${esc(x[0])}" class="${x[2] || ''}">${esc(x[1])}</button>` : '<hr>')).join('');
  btn.parentElement.append(m); placeMenu(btn, m);
  m.addEventListener('click', (e) => { e.stopPropagation(); const b = e.target.closest('[data-m]'); if (!b) return; closeMenus(); btn.focus(); pick(b.dataset.m); });
}
function closeMenus() {
  $$('.menu').forEach((m) => { if (m.classList.contains('fixed')) m.hidden = true; else m.remove(); });
  $$('[aria-haspopup][aria-expanded="true"]').forEach((b) => b.setAttribute('aria-expanded', 'false'));
}
document.addEventListener('click', (e) => {
  const b = e.target.closest('[data-menu]');
  if (b) { const m = b.nextElementSibling, open = m.hidden; closeMenus(); if (open && $$('button', m).some((x) => !x.hidden)) { m.hidden = false; placeMenu(b, m); } return; }
  if (!e.target.closest('.more') || e.target.closest('.menu.fixed')) closeMenus();
});
document.addEventListener('scroll', (e) => { if (!(e.target.closest && e.target.closest('.menu'))) closeMenus(); }, true);
window.addEventListener('resize', closeMenus);
document.addEventListener('keydown', (e) => {
  const m = $$('.menu').find((x) => !x.hidden); if (!m) return;
  const l = $$('button', m).filter((x) => !x.hidden && !x.disabled), i = l.indexOf(document.activeElement);
  if (e.key === 'Escape') { const b = m.parentElement.querySelector('[aria-expanded]'); closeMenus(); if (b) b.focus(); } else if (e.key === 'ArrowDown') l[(i + 1) % l.length].focus(); else if (e.key === 'ArrowUp') l[(i - 1 + l.length) % l.length].focus(); else if (e.key !== 'Enter' && e.key !== ' ') return;
  if (e.key !== 'Enter' && e.key !== ' ') e.preventDefault(); e.stopPropagation();
}, true);
// вкладки: вибрана видна й програмам для незрячих, стрілки перемикають
const tabsOn = (box, k, v) => $$('[role=tab]', box).forEach((b) => { const on = b.dataset[k] === v; b.classList.toggle('on', on); b.setAttribute('aria-selected', String(on)); b.tabIndex = on ? 0 : -1; });
document.addEventListener('keydown', (e) => {
  const t = e.target.closest && e.target.closest('[role=tab]'), d = { ArrowRight: 1, ArrowDown: 1, ArrowLeft: -1, ArrowUp: -1 }[e.key]; if (!t || !d) return;
  const l = $$('[role=tab]', t.closest('[role=tablist]')), n = l[(l.indexOf(t) + d + l.length) % l.length]; e.preventDefault(); e.stopPropagation(); n.click(); n.focus();
}, true);
// список рядків: міняємо лише ті, що справді змінились, - фокус і відкрите меню не зникають
function patchList(box, rows, empty) {
  const have = new Map($$(':scope > [data-row]', box).map((x) => [x.dataset.row, x]));
  if (!have.size) box.textContent = '';
  let prev = null;
  for (const [id, html] of rows) {
    let el = have.get(id); have.delete(id);
    if (!el || (el.rowHtml !== html && !el.querySelector('.menu'))) { const t = document.createElement('template'); t.innerHTML = html.trim(); const n = t.content.firstChild; n.dataset.row = id; n.rowHtml = html; const a = el && el.contains(document.activeElement) ? document.activeElement.dataset : null; if (el) el.replaceWith(n); el = n; if (a) { const f = [...n.querySelectorAll('button')].find((x) => (a.ea && x.dataset.ea === a.ea) || (a.ca && x.dataset.ca === a.ca)); if (f) f.focus(); } }
    if (prev ? prev.nextSibling !== el : box.firstChild !== el) box.insertBefore(el, prev ? prev.nextSibling : box.firstChild);
    prev = el;
  }
  for (const x of have.values()) x.remove();
  if (!rows.length) box.innerHTML = empty || '';
}
function seg(el, value, onChange) {
  const btns = $$('button', el);
  const set = (v) => btns.forEach((b) => b.setAttribute('aria-checked', String(b.dataset.v === v)));
  set(value);
  btns.forEach((b) => b.addEventListener('click', () => { set(b.dataset.v); onChange && onChange(b.dataset.v); }));
  return { set, get: () => (btns.find((b) => b.getAttribute('aria-checked') === 'true') || {}).dataset?.v };
}
const saveSetting = (patch) => api.call('settings:set', patch).then((s) => { S.settings = s; renderBanners(); });

// ---------------------------------------------------------------- головний екран
let quality;
const LANGS_OK = ['auto', 'uk', 'ru', 'en'];
function initComposer() {
  const q = $('#quality'); quality = { set: (v) => { q.value = v; }, get: () => q.value };
  quality.set(S.settings.quality || 'max'); if (!q.value) quality.set('max');
  q.addEventListener('change', () => saveSetting({ quality: q.value }));
  $('#autoClean').checked = !!S.settings.autoClean;
  $('#autoClean').addEventListener('change', (e) => saveSetting({ autoClean: e.target.checked }));
  $('#addForm').addEventListener('submit', async (e) => {
    e.preventDefault();
    const url = $('#url').value.trim();
    if (!url) { $('#url').focus(); return; }
    // посилання з плейлистом: показуємо його відео й даємо вибрати (або лише це одне відео)
    if (playlistOf(url)) {
      const pick = await askPlaylist(url);
      if (!pick) return;
      if (pick !== 'one') {
        const r = await api.call('job:add-many', { items: pick, quality: quality.get(), autoClean: $('#autoClean').checked, music: isMusic(url) });
        if (!r.ok) { toast(r.message, 'bad'); return; }
        $('#url').value = ''; $('#checkResult').hidden = true;
        toast(r.skipped ? tr('Додано в чергу: {n}. Уже були в списку: {m}.', { n: r.added, m: r.skipped }) : tr('Додано в чергу: {n}.', { n: r.added }), 'ok');
        return;
      }
    }
    const r = await api.call('job:add-url', { url, quality: quality.get(), autoClean: $('#autoClean').checked,
      liveFromStart: $('#liveFromStart').checked, waitLive: $('#waitLive').checked });
    if (r.ok) { $('#url').value = ''; $('#checkResult').hidden = true; if (isMusic(url)) toast(tr('Пісня з YouTube Music: скачую лише звук.')); }
    else toast(r.message, 'bad');
  });
  $('#watchBtn').addEventListener('click', async () => {
    const url = $('#url').value.trim();
    if (!url) { $('#url').focus(); return; }
    const lang = await askLang(url, null, null, tr('Дивитися'));
    if (!lang) return;
    const r = await api.call('job:add-url', { url, watch: true, lang });
    if (r.ok) { $('#url').value = ''; $('#checkResult').hidden = true; openLive(r.id); }
    else { toast(r.message, 'bad'); if (needsKey(r.message)) openDrawer(true); }
  });
  $('#url').addEventListener('paste', () => setTimeout(() => { $('#checkResult').hidden = true; }, 0));
  $('#checkBtn').addEventListener('click', async () => {
    $('details.live').open = false;
    const url = $('#url').value.trim();
    const box = $('#checkResult');
    if (!url) { $('#url').focus(); return; }
    box.hidden = false; box.className = 'check-result'; box.textContent = tr('Перевіряю доступ до відео…');
    const r = await api.call('yt:check-url', url, quality.get());
    if (r.ok) {
      const pot = !S.settings.pot ? '' : r.pot ? ' ' + tr('Генератор PO-токенів підключено.') : '';
      box.innerHTML = `${r.thumb && r.thumb !== 'NA' ? `<img src="${esc(r.thumb)}" alt="">` : ''}<div><b>${esc(r.title)}</b>${tr('Доступ є. Скачається {res}', { res: esc(r.resolution) })}${r.fps && r.fps !== 'NA' ? ', ' + tr('{fps} кадрів/с', { fps: esc(r.fps) }) : ''}, ${tr('кодек {c}', { c: esc(r.vcodec) })}${r.duration ? ', ' + fmtTime(r.duration) : ''}.${pot}</div>`;
    } else { box.className = 'check-result bad'; box.textContent = r.message; }
  });
  $('#addFileBtn').addEventListener('click', () => addFiles());
}

// ---------------------------------------------------------------- плейлист
// list=RD… - «мікс» YouTube (нескінченний), це не плейлист
const playlistOf = (u) => {
  let x; try { x = new URL(String(u || '').trim()); } catch { return null; }
  if (!/(^|\.)youtube\.com$|^youtu\.be$/.test(x.hostname)) return null;
  const br = x.hostname === 'music.youtube.com' && /^\/browse\/(?:VL([\w-]+)|(MPREb_[\w-]+))$/.exec(x.pathname);   // альбом чи плейлист YouTube Music
  if (br) return br[1] || br[2];
  const id = x.searchParams.get('list');
  return id && /^[\w-]+$/.test(id) && !/^RD(?!CLAK)/.test(id) ? id : null;
};
const isMusic = (u) => /^https?:\/\/music\.youtube\.com\//i.test(String(u || '').trim());
const hasVideo = (u) => /(?:[?&]v=|youtu\.be\/)[\w-]{11}/.test(u || '');
// Приблизний обсяг: байт на секунду для вибраної якості (H.264 з YouTube + звук ~128 кбіт/с). Точний розмір
// YouTube називає лише під час скачування, а питати його окремо для кожного відео плейлиста - хвилини чекання
const BPS = { max: 370e3, phone: 370e3, 720: 205e3, 480: 110e3, audio: 16e3 };
const estSize = (sec, q) => (sec || 0) * (BPS[q] || BPS.phone);
// повертає: масив вибраних [{vid,title}], 'one' (лише відео з посилання) або null (скасовано)
function askPlaylist(url) {
  const p = askChain.then(() => askPlaylistOnce(url));
  askChain = p.catch(() => null);
  return p;
}
function askPlaylistOnce(url) {
  return new Promise((resolve) => {
    const box = $('#plAsk'), list = $('#plList'), ok = $('#plOk');
    const behind = ['#home', '#rail', '#stView', '#evPlayer', '#detail', '#live', '#drawer', '.titlebar'].map((s) => $(s)).filter(Boolean);
    const prevFocus = document.activeElement;
    let items = [], closed = false;
    $('#plAskTitle').textContent = tr('Плейлист');
    $('#plAskSub').textContent = tr('Отримую список відео…');
    $('#plHead').hidden = true; list.innerHTML = ''; $('#plNote').hidden = true;
    $('#plOne').hidden = !hasVideo(url);
    ok.disabled = true; ok.textContent = tr('Скачати');
    box.hidden = false;
    for (const el of behind) el.inert = true;
    $('#plCancel').focus();
    const vidOf = (j) => j.vid || (/(?:[?&]v=|youtu\.be\/|\/(?:live|shorts|embed)\/)([\w-]{11})/.exec(j.url || '') || [])[1];
    const have = new Set([...S.jobs.values()].filter((j) => vidOf(j) && !['error', 'stopped'].includes(j.status) && !j.watch).map(vidOf));
    const checked = () => [...list.querySelectorAll('input:checked')].map((c) => items[+c.dataset.i]);
    const q = isMusic(url) ? 'audio' : quality.get();
    const sizeText = (sec) => (q === 'max' ? tr('від') + ' ' : '≈ ') + fmtSize(estSize(sec, q));
    const refresh = () => {
      const sel = checked();
      const sec = sel.reduce((a, x) => a + (x.duration || 0), 0);
      ok.disabled = !sel.length;
      ok.textContent = sel.length ? tr('Скачати: {n}', { n: sel.length }) : tr('Скачати');
      $('#plSum').textContent = sel.length ? tr('вибрано {n} з {m}', { n: sel.length, m: items.length }) + (sec ? ', ' + fmtTime(sec) + ', ' + sizeText(sec) : '') : '';
      const all = $('#plAll'), n = list.querySelectorAll('input').length;
      all.checked = sel.length === n; all.indeterminate = sel.length > 0 && sel.length < n;
    };
    const done = (res) => {
      if (closed) return; closed = true;
      box.hidden = true; box.onclick = null; list.onchange = null; $('#plAll').onchange = null;
      if (!items.length) api.call('yt:playlist-cancel');   // список ще читався - зупиняємо yt-dlp
      document.removeEventListener('keydown', onKey, true);
      for (const el of behind) el.inert = false;
      if (prevFocus && prevFocus.isConnected && prevFocus.focus) try { prevFocus.focus(); } catch { }
      resolve(res);
    };
    const onKey = (e) => {
      if (e.key === 'Tab') return;
      e.stopPropagation();
      if (e.key === 'Escape') { e.preventDefault(); done(null); }
      else if (e.key === 'Enter' && !e.repeat && document.activeElement === ok && !ok.disabled) { e.preventDefault(); done(checked()); }
    };
    document.addEventListener('keydown', onKey, true);
    box.onclick = (e) => {
      if (e.target.closest('#plCancel')) done(null);
      else if (e.target.closest('#plOne')) done('one');
      else if (e.target.closest('#plOk') && !ok.disabled) done(checked());
    };
    list.onchange = refresh;
    $('#plAll').onchange = (e) => { for (const c of list.querySelectorAll('input')) c.checked = e.target.checked; refresh(); };
    api.call('yt:playlist', url).then((r) => {
      if (closed || (r && r.cancelled)) return;
      if (!r || !r.ok) { $('#plAskSub').textContent = (r && r.message) || tr('Не вдалося отримати плейлист.'); return; }
      items = r.items;
      $('#plAskTitle').textContent = r.title;
      $('#plAskSub').textContent = tr('Відео в плейлисті: {n}. Скачаються з якістю й налаштуваннями, вибраними на головному екрані.', { n: items.length });
      // уже скачані чи в черзі - без галочки: двічі не качаємо
      list.innerHTML = items.map((x, i) => `<label class="pl-row${have.has(x.vid) ? ' have' : ''}"><input type="checkbox" data-i="${i}"${have.has(x.vid) ? '' : ' checked'}><span class="t" title="${esc(x.title)}">${esc(x.title)}</span><span class="d">${x.duration ? fmtTime(x.duration) : ''}</span><span class="s">${x.duration ? esc(sizeText(x.duration)) : ''}</span></label>`).join('');
      const notes = [tr('Обсяг приблизний, для вибраної якості.')];
      if ([...have].some((v) => items.some((x) => x.vid === v))) notes.push(tr('Сірі - уже є у вашому списку.'));
      if (r.unavailable) notes.push(tr('Приватних чи видалених відео пропущено: {n}.', { n: r.unavailable }));
      if (r.upcoming) notes.push(tr('Трансляції й прем\'єри без готового запису (візьмете пізніше): {n}.', { n: r.upcoming }));
      $('#plNote').hidden = !notes.length; $('#plNote').textContent = notes.join(' ');
      $('#plHead').hidden = false;
      refresh();
      ok.focus();
    });
  });
}

// кнопка «Очистити файл…» завжди чистить; перетягнуті файли - лише з увімкненим автоочищенням
async function addFiles(paths, clean = true) {
  const r = await api.call('job:add-files', paths || null);
  if (!r.ok || !r.ids) return;
  if (!r.ids.length) return toast(tr('Ці файли не схожі на відео чи аудіо.'), 'bad');
  if (!clean) return toast(r.ids.length > 1 ? tr('Файли додано до списку') : tr('Файл додано до списку'));
  if (!S.settings.groqKey) return toast(tr('Файл додано. Щоб очистити, додайте ключ розпізнавання мовлення.'));
  const todo = r.ids.filter((id) => { const j = S.jobs.get(id); return !(j && (j.clean || ACTIVE.includes(j.status))); });   // не очищені й не в роботі
  if (!todo.length) return;
  const first = S.jobs.get(todo[0]);
  const lang = await askLang(todo.length > 1 ? tr('Файлів: {n}', { n: todo.length }) : (first && first.title) || '', first && first.lang);
  if (!lang) return;
  for (const id of todo) {
    const c = await api.call('job:clean', id, lang);
    if (!c.ok && c.message) { toast(c.message, 'bad'); break; }
  }
}

// «Очистити»: питаємо, якою мовою говорять у відео. Повертає мову або null (скасували).
// Одне вікно за раз: наступні запити чекають у черзі
let askChain = Promise.resolve();
function askLang(title, current, note, okLabel) {
  const p = askChain.then(() => askLangOnce(title, current, note, okLabel));
  askChain = p.catch(() => null);
  return p;
}
function askLangOnce(title, current, note, okLabel) {
  return new Promise((resolve) => {
    $('#langAskOk').textContent = okLabel || tr('Очистити');
    const box = $('#langAsk'), btns = [...$('#langAskList').children];
    const behind = ['#home', '#rail', '#stView', '#evPlayer', '#detail', '#live', '#drawer', '.titlebar'].map((s) => $(s)).filter(Boolean);
    let v = LANGS_OK.includes(current) ? current : LANGS_OK.includes(S.settings.language) ? S.settings.language : 'auto';
    const pick = (x) => { v = x; for (const b of btns) b.setAttribute('aria-checked', String(b.dataset.v === v)); };
    pick(v);
    $('#langAskSub').textContent = title || '';
    $('#langAskNote').hidden = !note; $('#langAskNote').textContent = note || '';
    box.hidden = false;
    for (const el of behind) el.inert = true;   // поки вікно відкрите, решта програми не реагує ні на мишу, ні на клавіші
    const prevFocus = document.activeElement;
    $('#langAskOk').focus();   // Enter - одразу очистити з запропонованою мовою
    let downOnBox = false;
    const done = (res) => {
      box.hidden = true; box.onclick = null; box.onmousedown = null; document.removeEventListener('keydown', onKey, true);
      for (const el of behind) el.inert = false;
      if (prevFocus && prevFocus.isConnected && prevFocus.focus) try { prevFocus.focus(); } catch { }
      resolve(res);
    };
    const onKey = (e) => {
      if (e.key === 'Tab') return;
      e.stopPropagation();   // клавіші не йдуть далі (відео, «моменти» тощо)
      if (e.repeat) { e.preventDefault(); return; }   // затиснутий Enter не підтверджує одразу
      if (e.key === 'Escape') { e.preventDefault(); done(null); }
      else if (e.key === 'Enter' && !e.target.closest('#langAskCancel')) {
        e.preventDefault();
        const b = e.target.closest('#langAskList button'); if (b) pick(b.dataset.v);
        done(v);
      }
    };
    document.addEventListener('keydown', onKey, true);
    box.onmousedown = (e) => { downOnBox = e.target === box; };
    box.onclick = (e) => {
      const b = e.target.closest('#langAskList button');
      if (b) { pick(b.dataset.v); if (e.detail === 2) done(v); return; }   // подвійний клік - одразу очистити
      if (e.target.closest('#langAskOk')) done(v);
      else if (e.target.closest('#langAskCancel')) done(null);
      else if (e.target === box && downOnBox && e.detail === 1) done(null);   // клік повз вікно (не подвійний, не виділення)
    };
  });
}
async function cleanWithLang(j, note) {
  // мова, з якою відео вже розпізнавали (у старих відео програма бере її з тексту)
  const cur = await api.call('job:lang', j.id).catch(() => null);
  const lang = await askLang(j.title || j.url || '', (cur && cur.lang) || j.lang, note);
  if (!lang) return null;
  const r = await api.call('job:clean', j.id, lang);
  if (!r.ok && r.message) { toast(r.message, 'bad'); if (needsKey(r.message)) openDrawer(true); }
  return r;
}

function renderBanners() {
  const b = $('#banners');
  const out = [];
  const st = S.setup || {};
  if (st.running) {
    const pct = st.total ? Math.round((st.got / st.total) * 100) : 0;
    const what = st.unpacking ? tr('розпаковую {x}', { x: esc(st.label) }) : tr('завантажую {x}', { x: esc(st.label) }) + (st.size ? ` (≈${st.size} ${tr('МБ')})` : '');
    out.push(`<div class="banner"><b>${tr('Перший запуск')}</b><span class="grow">${tr('Програма готує інструменти: {what}. Це один раз, кілька хвилин.', { what })}</span><div class="bar"><i style="width:${st.unpacking ? 100 : pct}%"></i></div></div>`);
  } else if (st.error) {
    out.push(`<div class="banner err"><span class="grow">${tr('Не вдалося завантажити інструменти: {e}', { e: esc(st.error) })}</span><button class="ghost" data-act="setup">${tr('Спробувати ще раз')}</button></div>`);
  } else if (S.tools && S.tools.core && !S.tools.firefox && S.settings.account === 'firefox' && S.platform === 'win32') {
    out.push(`<div class="banner"><span class="grow">${tr('Вбудований Firefox для входу не завантажився. Відео без входу скачуватимуться і так.')}</span><button class="ghost" data-act="setup">${tr('Докачати')}</button></div>`);
  }
  if (st.running || (S.tools && !S.tools.core)) out.push(`<div class="banner"><span class="grow">${tr('Уже є тестова версія з папкою bin? Програма перенесе інструменти й вхід звідти замість завантаження.')}</span><button class="ghost" data-act="import">${tr('Вказати папку старої версії')}</button></div>`);
  if (S.update && S.update.state === 'ready') out.push(`<div class="banner upd"><span class="grow"><b>${tr('Доступна нова версія {v}.', { v: esc(S.update.version) })}</b> ${tr('Встановиться за кілька секунд, програма відкриється знову.')}</span><button class="primary" data-act="update">${tr('Перезапустити й оновити')}</button></div>`);
  for (const o of S.offers || []) {
    const c = usd(flowNum(o.sec, o));
    out.push(`<div class="banner upd"><span class="grow"><b>${esc(tr('Сага «{n}»', { n: o.name }))}.</b> ${esc((o.n === 1 ? tr('Новий запис, {d}.', { d: recDur(o.sec) }) : tr('Нових записів: {n}, {d}.', { n: o.n, d: recDur(o.sec) })) + ' ' + flowText(o.story))}</span><button class="ghost" data-offer="later" data-id="${esc(o.id)}">${tr('Пізніше')}</button><button class="primary" data-offer="go" data-files="${esc(JSON.stringify(o.files))}" data-id="${esc(o.id)}">${esc(withPrice(tr('Обробити'), c))}</button></div>`);
  }
  const isGroq = /api\.groq\.com/.test(S.settings.asrUrl || 'api.groq.com');
  if (!S.settings.groqKey) out.push(`<div class="banner key"><span class="txt">${isGroq ? `<b>${tr('Ключ Groq')}</b> ${tr('потрібен, щоб очищати відео від матів. Створіть його на')} <button class="link" data-href="https://console.groq.com/keys">console.groq.com/keys</button> ${tr('і вставте сюди. Скачувати й дивитися можна і без нього.')}` : `<b>${tr('Ключ сервісу розпізнавання')}</b> ${tr('(вибраний у налаштуваннях) потрібен, щоб очищати відео від матів. Вставте його сюди.')}`}</span>
    <form class="key-row" id="keyForm"><input id="keyInput" type="password" placeholder="gsk_…" spellcheck="false" autocomplete="off"><button class="primary" type="submit">${tr('Зберегти ключ')}</button></form><small id="keyMsg"></small></div>`);
  const keep = document.activeElement && document.activeElement.id === 'keyInput' ? $('#keyInput').value : null;
  b.innerHTML = out.join('');
  if (keep !== null && $('#keyInput')) { $('#keyInput').value = keep; $('#keyInput').focus(); }
}
document.addEventListener('submit', async (e) => {
  if (e.target.id !== 'keyForm') return;
  e.preventDefault();
  const key = $('#keyInput').value.trim();
  const msg = $('#keyMsg');
  if (!key) { $('#keyInput').focus(); return; }
  msg.className = ''; msg.textContent = tr('Перевіряю ключ…');
  const r = await api.call('groq:verify', key);
  if (!r.ok) { msg.className = 'bad'; msg.textContent = r.message; return; }
  await saveSetting({ groqKey: key });
  toast(tr('Ключ збережено. Тепер відео можна очищати.'));
});
document.addEventListener('click', (e) => {
  const a = e.target.closest('[data-act]');
  if (!a) return;
  if (a.dataset.act === 'setup') api.call('setup:run');
  if (a.dataset.act === 'settings') openDrawer(true);
  if (a.dataset.act === 'import') importOld();
  if (a.dataset.act === 'update') installUpdate();
});
document.addEventListener('click', (e) => { const h = e.target.closest('[data-href]'); if (h) api.call('open-external', h.dataset.href); });
document.addEventListener('click', async (e) => {
  const b = e.target.closest('[data-offer]'); if (!b) return;
  b.disabled = true;
  const r = await api.call('saga:offer', b.dataset.id, b.dataset.offer, b.dataset.files ? JSON.parse(b.dataset.files) : undefined);
  if (!r.ok) { b.disabled = false; return toast(r.message || tr('Помилка'), 'bad'); }
  if (b.dataset.offer === 'go') { toast(tr('Додано: {n}.', { n: r.added }), 'ok'); sagaReload(); loadStCards(); }
});
api.on('saga-offers', (l) => { S.offers = l; renderBanners(); });
api.call('saga:offers').then((l) => { if (l && l.length) { S.offers = l; renderBanners(); } });
async function importOld() {
  const r = await api.call('tools:import');
  if (r && r.message) toast(r.message, r.ok ? '' : 'bad');
  if (r && r.status) { S.tools = r.status; renderBanners(); }
}

// ---------------------------------------------------------------- список
const STATUS_TEXT = { queued: 'У черзі', downloading: '', downloaded: 'Скачано', waiting: 'Чекає на очищення', analyzing: '', rendering: '', done: '', error: '', stopped: 'Зупинено' };   // i18n-keys
const stTxt = (k) => (STATUS_TEXT[k] ? tr(STATUS_TEXT[k]) : '');   // i18n-keys
const ACTIVE = ['downloading', 'analyzing', 'rendering', 'queued', 'waiting'];

function jobRow(j) {
  const el = document.createElement('article');
  el.className = 'job';
  el.dataset.id = j.id;
  el.innerHTML = `
    <div class="thumb"></div>
    <div class="job-main">
      <h3 class="job-title"></h3>
      <div class="job-stage"></div>
      <div class="job-meta"></div>
      <div class="bar" hidden><i></i></div>
      <div class="strip" hidden></div>
    </div>
    <div class="job-actions"></div>`;
  el.addEventListener('click', onRowClick);
  return el;
}

const ytmText = (j) => ({ queued: tr('YouTube Music: у черзі'), uploading: tr('YouTube Music: завантажую…'), checking: tr('YouTube Music: чекаю, поки зʼявиться…'), error: tr('YouTube Music: не вдалося'), cut: tr('YouTube Music: перервано') }[j.ytm.state] || (j.ytm.seen === false ? tr('YouTube Music: не видно в бібліотеці') : j.ytm.rev !== (j.cleanRev || 0) && !j.ytm.dup ? tr('У YouTube Music попередня версія') : j.ytm.seen ? tr('Є у YouTube Music') : tr('YouTube Music: прийнято, не перевірено')));
function updateRow(el, j) {
  el.dataset.status = j.status;
  el.className = 'job ' + j.status;
  const th = $('.thumb', el);
  if (j.thumb && j.thumb !== 'NA') { th.style.backgroundImage = `url("${j.thumb.replace(/"/g, '%22')}")`; th.classList.remove('file'); }
  else { th.classList.add('file'); th.dataset.ext = j.source ? (j.source.split('.').pop() || '').toUpperCase() : 'YouTube'; }
  th.innerHTML = j.duration ? `<span class="dur">${fmtTime(j.duration)}</span>` : '';
  $('.job-title', el).textContent = j.title || j.url || tr('Без назви');
  $('.job-title', el).title = j.title || '';
  let stage = j.status === 'error' ? (j.error || tr('Помилка')) : (j.stage || stTxt(j.status));
  if (j.status === 'done') {
    const n = j.mutedWords ?? j.cutCount;
    stage = n ? tr('Очищено, приглушено слів: {n}', { n }) : n === 0 ? tr('Очищено, матів не знайдено') : tr('Є очищена версія');
  }
  if (j.status === 'downloaded') stage = j.analyzed ? tr('Розпізнано, файл ще не зібрано') : tr('Не очищено');
  $('.job-stage', el).textContent = stage;
  const meta = [];
  if (j.size) meta.push(`<span>${tr('Оригінал {size}', { size: fmtSize(j.size) })}</span>`);
  if (j.cleanSize) meta.push(`<span class="cleaned">${tr('Очищене {size}', { size: fmtSize(j.cleanSize) })}</span>`);
  if (j.source && !j.inLib) meta.push(`<span>${tr('Не з папки з відео')}</span>`);
  if (j.ytm) meta.push(`<span${j.ytm.state === 'error' ? ` title="${esc(j.ytm.error || '')}"` : ''}>${esc(ytmText(j))}${j.ytm.state === 'error' && j.ytm.error ? ': ' + esc(j.ytm.error) : ''}</span>`);
  if (j.cost && costTitle(j.cost)) meta.push(`<span title="${esc(costTitle(j.cost))}">${esc(costShort(j.cost))}</span>`);
  $('.job-meta', el).innerHTML = ACTIVE.includes(j.status) ? '' : meta.join('');
  const bar = $('.bar', el);
  const showBar = ['downloading', 'analyzing', 'rendering'].includes(j.status);
  bar.hidden = !showBar;
  if (showBar) $('i', bar).style.width = (j.pct || 0) + '%';
  const strip = $('.strip', el);
  strip.hidden = !(j.marks && j.marks.length) || showBar;
  if (!strip.hidden) strip.innerHTML = j.marks.map(([a, b]) => `<i style="left:${(a * 100).toFixed(3)}%;width:${Math.max(0, (b - a) * 100).toFixed(3)}%"></i>`).join('');

  const acts = [];
  if (j.watch && j.liveUrl) acts.push(`<button class="primary" data-a="live">${tr('Дивитися')}</button>`);
  if (ACTIVE.includes(j.status)) acts.push(`<button class="ghost" data-a="stop">${['queued', 'waiting'].includes(j.status) ? tr('Скасувати') : tr('Зупинити')}</button>`);
  else {
    if (j.source && ['downloaded', 'stopped', 'error'].includes(j.status)) acts.push(j.analyzed ? `<button class="ghost" data-a="render">${tr('Створити очищений файл')}</button>` : `<button class="ghost" data-a="clean">${tr('Очистити')}</button>`);
    else if (j.source) acts.push(`<button class="ghost" data-a="open">${tr('Дивитися')}</button>`);
    if (!j.source && ['error', 'stopped'].includes(j.status)) acts.push(`<button class="ghost" data-a="retry">${tr('Повторити')}</button>`);
  }
  acts.push(`<div class="more"><button class="icon-btn" data-a="menu" aria-haspopup="menu" aria-expanded="false" aria-label="${tr('Ще')}">⋯</button></div>`);
  const sig = acts.join('');
  const box = $('.job-actions', el);
  if (box.dataset.sig !== sig) { box.innerHTML = sig; box.dataset.sig = sig; }
}

function sortedIds() {
  const q = ($('#search').value || '').trim().toLowerCase();
  const arr = [...S.jobs.values()].filter((j) => !q || String(j.title || j.url || '').toLowerCase().includes(q));
  arr.sort((a, b) => (ACTIVE.includes(b.status) - ACTIVE.includes(a.status)) || ((b.createdAt || 0) - (a.createdAt || 0)));
  return arr.map((j) => j.id);
}
function renderJobs() {
  const list = $('#jobs');
  const ids = sortedIds();
  const total = S.jobs.size;
  $('#libCount').textContent = total ? String(total) : '';
  $('#empty').hidden = ids.length > 0;
  $('#emptyText').textContent = total ? tr('Нічого не знайдено.') : tr('Тут з\'являться відео з вашої папки. Вставте посилання вище або перетягніть файл у вікно.');
  const existing = new Map($$('.job', list).map((el) => [el.dataset.id, el]));
  let prev = null;
  for (const id of ids) {
    const j = S.jobs.get(id);
    let el = existing.get(id);
    if (!el) el = jobRow(j);
    existing.delete(id);
    updateRow(el, j);
    const want = prev ? prev.nextSibling : list.firstChild;
    if (el !== want) list.insertBefore(el, want);
    prev = el;
  }
  for (const el of existing.values()) el.remove();
}


async function onRowClick(e) {
  const el = e.currentTarget;
  const j = S.jobs.get(el.dataset.id);
  const a = e.target.closest('[data-a]');
  if (!a) {
    if (e.target.closest('.more')) return;
    if (j.watch && j.liveUrl) openLive(j.id);
    else if (j.source) openDetail(j.id);
    return;
  }
  const act = a.dataset.a;
  if (act === 'stop') api.call('job:stop', j.id);
  if (act === 'open') openDetail(j.id);
  if (act === 'live') openLive(j.id);
  if (act === 'clean') { cleanWithLang(j); return; }
  if (act === 'render') { const r = await api.call('job:render', j.id); if (!r.ok && r.message) toast(r.message, 'bad'); return; }
  if (act === 'retry') {
    const r = await api.call('job:retry', j.id);
    if (!r.ok && r.message) { toast(r.message, 'bad'); if (needsKey(r.message)) openDrawer(true); }
    else if (act === 'retry' && j.watch) openLive(j.id);   // трансляція знову: одразу показуємо
  }
  if (act === 'menu') {
    const items = [];
    if (j.source) items.push(['open', tr('Дивитися')]);
    if (j.source) items.push(['player', tr('Відкрити в плеєрі')]);
    if (j.clean || j.source) items.push(['reveal', tr('Показати в папці')]);
    if (j.source && j.analyzed && (!j.cleanUrl || j.stale) && !ACTIVE.includes(j.status)) items.push(['render', tr('Створити очищений файл')]);
    if (j.cleanUrl && !j.stale && !ACTIVE.includes(j.status)) items.push(['ytm', tr('Додати в YouTube Music…')]);
    if (j.source && !ACTIVE.includes(j.status) && (j.status === 'done' || j.analyzed)) items.push(['reclean', tr('Очистити заново')]);
    if (j.url || j.vid) items.push(['copy', tr('Скопіювати посилання')]);
    if (!ACTIVE.includes(j.status)) {
      if (j.source && j.inLib) items.push(['delete', tr('Видалити файли…'), 'danger']);
      else items.push(['remove', tr('Прибрати зі списку'), 'danger']);
    }
    openMenu(a, items, async (k) => {
      if (k === 'player') api.call('open-player', j.id);
      if (k === 'open') openDetail(j.id);
      if (k === 'reveal') api.call('reveal', j.id);
      if (k === 'ytm') openYtm(j.id);
      if (k === 'render') { const r = await api.call('job:render', j.id); if (!r.ok && r.message) toast(r.message, 'bad'); }
      if (k === 'delete') {
        if (!(await ask(j.clean ? tr('Перемістити в кошик оригінал і очищену версію?') : tr('Перемістити в кошик файл?'), j.title, tr('У кошик'), { danger: true }))) return;
        const r = await api.call('job:delete-files', j.id);
        if (!r.ok && r.message) toast(r.message, 'bad'); else toast(tr('Переміщено в кошик'));
      }
      if (k === 'reclean') await cleanWithLang(j, tr('Мати шукаються заново. Ваші фрази й додані вручну слова лишаться, решту змін у списку буде скинуто. Якщо мова та сама, що й минулого разу, текст береться з кешу і Groq повторно не платиться.'));
      if (k === 'copy') { navigator.clipboard.writeText(j.url || 'https://www.youtube.com/watch?v=' + j.vid); toast(tr('Посилання скопійовано')); }
      if (k === 'remove') { const r = await api.call('job:remove', j.id); if (!r.ok && r.message) toast(r.message, 'bad'); else toast(tr('Прибрано зі списку. Файли залишились у папці.')); }
    });
  }
}

// ---------------------------------------------------------------- перегляд і правка
const KIND = { strong: 'мат', mild: 'грубе слово', custom: 'ваше слово', masked: 'замасковане сервісом', manual: 'додано вручну', phrase: 'ваша фраза' };   // i18n-keys
const kindTxt = (k) => (KIND[k] ? tr(KIND[k]) : k);   // i18n-keys
let viewMode;
const D = { job: null, hits: [], words: [], dirty: false, raf: 0, wordEls: [], hitByWord: new Map() };

async function openDetail(id) {
  const r = await api.call('job:detail', id);
  if (!r.ok) return toast(tr('Не вдалося відкрити'), 'bad');
  renderDCost(r.job);
  $('#detail .detail-body').scrollTop = 0;
  // фокус лишився в полі на головному екрані (під вікном відео) - тоді пробіл, J/L, стрілки не працювали б
  if (document.activeElement && document.activeElement !== document.body && !$('#detail').contains(document.activeElement)) document.activeElement.blur();
  D.job = r.job; D.hits = r.hits.map((h) => ({ ...h })); D.words = r.words || []; D.dirty = false; D.lastHitCount = r.job.hitCount;
  S.detail = id;
  if (r.retimed) toast(tr('Виправлено зсув часу: у звуці цього файлу є пропуски, тому старий очищений файл глушив не там. Натисніть «Створити очищений файл», щоб зібрати його заново.'));
  $('#dTitle').textContent = D.job.title || '';
  $('#detail').hidden = false;
  const startMode = D.job.cleanUrl && !r.retimed ? 'clean' : D.hits.length ? 'preview' : 'orig';
  viewMode.set(startMode);
  setView(startMode, true);
  renderHits(); renderTranscript(); renderTimeline(); updateSave();
  momLoad(id);
  cancelAnimationFrame(D.raf); D.raf = requestAnimationFrame(tick);
}
// обробка завершилась, поки відкрито перегляд: підтягуємо нові слова, плеєр не чіпаємо
async function refreshDetailData() {
  const r = await api.call('job:detail', D.job.id);
  if (!r.ok || S.detail !== D.job.id) return;
  D.hits = r.hits.map((h) => ({ ...h })); D.words = r.words || [];
  renderHits(); renderTranscript(); renderTimeline();
}
// «Мат проскочив» у звичайному відео: так само, як у трансляції - з 10 с тому й доки не натиснуть «Зупинити запис»
function dDiagUi() {
  const on = !!D.diag;
  $('#dDiagBtn').classList.toggle('rec', on);
  $('#dDiagBtn').textContent = on ? tr('Зупинити запис') : tr('Мат проскочив');
  $('#dDiagRec').hidden = !on;
  if (on) {
    const sec = Math.max(0, Math.round((Date.now() - D.diag.at) / 1000 + D.diag.tStart - D.diag.from));
    $('#dDiagRec').textContent = '● ' + tr('Запис {t}', { t: `${Math.floor(sec / 60)}:${String(sec % 60).padStart(2, '0')}` });
  }
}
function dDiagStart() {
  const v = $('#video');
  if (!D.job || !v.currentSrc) return toast(tr('Цей файл не відтворюється у вбудованому плеєрі.'), 'bad');
  const from = Math.max(0, v.currentTime - 10);
  D.diag = { id: D.job.id, from, tStart: v.currentTime, view: viewMode.get(), at: Date.now() };
  clearInterval(D.diagT);
  D.diagT = setInterval(() => { dDiagUi(); if (D.diag && Date.now() - D.diag.at > 180000) dDiagStop(); }, 500);
  dDiagUi();
}
async function dDiagStop() {
  const d = D.diag; if (!d) return;
  D.diag = null; clearInterval(D.diagT); dDiagUi();
  if (!S.jobs.has(d.id)) return;   // відео прибрали зі списку - зберігати нема чого
  const v = $('#video');
  // кінець - де зараз плеєр; якщо перемотали назад - скільки минуло від натискання
  const cur = S.detail === d.id ? v.currentTime + 1 : 0;
  const to = cur > d.from + 1 ? cur : d.tStart + (Date.now() - d.at) / 1000 + 1;
  let r;
  const busy = toast(tr('Зберігаю діагностику…'));
  try { r = await api.call('job:diag', d.id, d.from, to, viewMode.get(), D.hits.filter((h) => h.e >= d.from - 5 && h.s <= to + 5), { dirty: !!D.dirty, viewAtStart: d.view }); } catch (e) { r = { ok: false, message: e.message }; }
  if (busy && busy.remove) busy.remove();
  if (r && r.ok) toast(tr('Діагностику збережено: {f}', { f: r.name }));
  else toast((r && (r.error || r.message)) || tr('Не вдалося зберегти діагностику'), 'bad');
}
const leaveDetail = async () => !D.dirty || ask(tr('Вийти без збереження?'), tr('Зміни ще не збережено у файл.'), tr('Вийти'), { danger: true });
async function closeDetail() {
  if (!(await leaveDetail()) || !S.detail) return;
  if (D.diag) dDiagStop();   // вийшли під час запису - зберігаємо, що встигли
  clearTimeout(M.advT);
  $('#video').pause(); $('#video').removeAttribute('src'); $('#video').load();
  cancelAnimationFrame(D.raf);
  $('#detail').hidden = true; S.detail = null;
}

function setView(mode, initial) {
  const v = $('#video');
  const t = initial ? 0 : v.currentTime;
  const playing = !v.paused;
  const src = mode === 'clean' ? D.job.cleanUrl : D.job.sourceUrl;
  $('#playerError').hidden = true;
  if (!src) {
    v.removeAttribute('src'); v.load();
    $('#playerError').hidden = false;
    $('#playerError').firstChild.textContent = (mode === 'clean' ? tr('Очищений файл ще не створено.') : tr('Оригінальний файл не знайдено.')) + ' ';
    return;
  }
  if (v.dataset.src !== src) {
    v.dataset.src = src; v.src = src; D.seekT = null;
    v.addEventListener('loadedmetadata', () => { v.currentTime = D.seekT != null ? D.seekT : t; if (playing) v.play(); }, { once: true });
  }
  $('#dStatus').textContent = mode === 'preview'
    ? tr('Перегляд зі змінами: грає оригінал, програма глушить позначені слова на льоту. Щоб отримати файл, натисніть «Створити очищений файл».')
    : mode === 'clean' ? tr('Готовий файл без матів.') : tr('Оригінал без змін.');
}

function intervals() {
  const pre = (S.settings.padBefore || 0) / 1000, post = (S.settings.padAfter || 0) / 1000;
  return D.hits.filter((h) => h.on).map((h) => [Math.max(0, h.s - pre), (h.kind === 'phrase' ? h.e : Math.min(h.e, h.s + 1.5)) + post]).sort((a, b) => a[0] - b[0]);
}

function tick() {
  const v = $('#video');
  const t = v.currentTime;
  const dur = v.duration || D.job.duration || 1;
  $('#tlHead').style.left = (t / dur * 100) + '%';
  momTick(t);
  if (viewMode.get() === 'preview' && !v.paused) {
    const inMute = intervals().some(([a, b]) => t >= a && t <= b);
    if (v.dataset.autoMuted !== String(inMute)) { v.muted = inMute; v.dataset.autoMuted = String(inMute); }
  } else if (v.dataset.autoMuted === 'true') { v.muted = false; v.dataset.autoMuted = 'false'; }
  // підсвітка поточного слова
  const li = $$('#hits li');
  let cur = -1, near = -1;
  D.hits.forEach((h, i) => { if (t >= h.s - 0.3 && t <= h.e + 0.3) cur = i; if (h.s <= t + 0.3) near = i; });
  li.forEach((x, i) => x.classList.toggle('playing', i === cur));
  // права панель іде разом з відео: список - до останнього пройденого мату, текст - до поточного слова
  if (near !== D.nearHit) { D.nearHit = near; follow(li[Math.max(0, near)]); }
  const wi = wordAt(t);
  if (wi !== D.nowWord) {
    if (D.wordEls && D.wordEls[D.nowWord]) D.wordEls[D.nowWord].classList.remove('now');
    D.nowWord = wi;
    const el = D.wordEls && D.wordEls[wi];
    if (el) { el.classList.add('now'); follow(el); }
  }
  D.raf = requestAnimationFrame(tick);
}

// останнє слово, що вже почалося (двійковий пошук: слів у довгому відео - десятки тисяч)
function wordAt(t) {
  const w = D.words || [];
  let lo = 0, hi = w.length - 1, ans = -1;
  while (lo <= hi) { const m = (lo + hi) >> 1; if (w[m].s <= t) { ans = m; lo = m + 1; } else hi = m - 1; }
  return ans;
}
// прокрутити панель так, щоб рядок був на третині висоти; поки людина сама гортає панель - не заважаємо (5 с)
function follow(el) {
  if (!el) return;
  const pane = el.closest('.tab-pane');
  if (!pane || pane.hidden || Date.now() - (D.userScrollAt || 0) < 5000) return;
  const top = pane.scrollTop + el.getBoundingClientRect().top - pane.getBoundingClientRect().top - pane.clientHeight / 3;
  if (Math.abs(top - pane.scrollTop) > 4) pane.scrollTo({ top: Math.max(0, top), behavior: 'smooth' });
}
for (const id of ['#paneHits', '#paneText']) {
  for (const ev of ['wheel', 'touchmove', 'pointerdown', 'keydown']) $(id).addEventListener(ev, () => { D.userScrollAt = Date.now(); }, { passive: true });
}

function renderTimeline() {
  const dur = D.job.duration || (D.words.length ? D.words[D.words.length - 1].e : 1) || 1;
  $('#tlMarks').innerHTML = D.hits.map((h) => `<i class="${h.on ? '' : 'off'}" style="left:${(h.s / dur * 100).toFixed(3)}%;width:${(Math.max(0.05, h.e - h.s) / dur * 100).toFixed(3)}%"></i>`).join('');
}

function renderHits() {
  const ol = $('#hits');
  $('#hitCount').textContent = D.hits.length ? tr('{a} з {b}', { a: D.hits.filter((h) => h.on).length, b: D.hits.length }) : '';
  if (!D.hits.length) {
    const j = S.jobs.get(D.job.id) || D.job;
    ol.innerHTML = D.words.length
      ? `<li class="hits-empty">${tr('Матів не знайдено. Якщо щось пропущено, знайдіть слово у вкладці «Текст» і двічі клацніть його.')}</li>`
      : `<li class="hits-empty">${tr('Це відео ще не очищено.')}${ACTIVE.includes(j.status) ? ` ${esc(j.stage || '')}` : `<br><button class="primary" data-a="detail-clean">${tr('Очистити від матів')}</button>`}</li>`;
    return;
  }
  ol.innerHTML = D.hits.map((h, i) => `
    <li data-i="${i}" class="${h.on ? '' : 'off'}">
      <span class="t">${fmtTime(h.s)}</span>
      <span><span class="w" title="${esc(h.w)}">${esc(h.w)}</span><span class="k">${kindTxt(h.kind)}${h.kind === 'phrase' ? ` <span class="ph-ed">${tr('початок')} <button type="button" data-e="s-">−</button><button type="button" data-e="s+">+</button> ${tr('кінець')} <button type="button" data-e="e-">−</button><button type="button" data-e="e+">+</button> ${(h.e - h.s).toFixed(1)} ${tr('с')}</span>` : ''}</span></span>
      <label class="switch" title="${h.on ? tr('Приглушується') : tr('Не приглушується')}"><input type="checkbox" ${h.on ? 'checked' : ''}><span></span></label>
    </li>`).join('');
  D.nearHit = undefined;
}
$('#hits').addEventListener('click', async (e) => {
  if (e.target.closest('[data-a="detail-clean"]')) {
    cleanWithLang(D.job);
    return;
  }
  const li = e.target.closest('li[data-i]');
  if (!li) return;
  const h = D.hits[Number(li.dataset.i)];
  const ed = e.target.closest('[data-e]');
  if (ed) {   // межі фрази по 0.1 с: у піснях розпізнаний час слова буває неточним
    const [side, dir] = ed.dataset.e, d = dir === '+' ? 0.1 : -0.1, r1 = (x) => Math.round(x * 1000) / 1000;
    if (side === 's') h.s = r1(Math.max(0, Math.min(h.e - 0.1, h.s + d))); else h.e = r1(Math.max(h.s + 0.1, h.e + d));
    changed(false); return seek(Math.max(0, (side === 's' ? h.s : h.e) - 1.5), true);
  }
  if (e.target.closest('.switch')) {
    if (e.target.tagName !== 'INPUT') return;          // клік по мітці дублюється на input
    h.on = e.target.checked; changed(); return;
  }
  seek(h.s - 1.5, true);
});

function renderTranscript() {
  const box = $('#transcript');
  box.textContent = '';
  D.wordEls = [];
  if (!D.words.length) { box.innerHTML = `<p class="hint">${tr('Текст з\'явиться після розпізнавання.')}</p>`; return; }
  const frag = document.createDocumentFragment();
  let p = null, last = -10;
  D.words.forEach((w, i) => {
    if (!p || w.s - last > 1.6) {
      p = document.createElement('p');
      const tt = document.createElement('span'); tt.className = 'tt'; tt.textContent = fmtTime(w.s);
      p.append(tt); frag.append(p);
    }
    const sp = document.createElement('span');
    sp.className = 'wd'; sp.dataset.i = i; sp.textContent = w.w;
    p.append(sp, ' ');
    D.wordEls[i] = sp;
    last = w.e;
  });
  box.append(frag);
  D.nowWord = undefined;
  paintWords(); phraseBar();
}
// слово може бути і в окремій позначці, і всередині фрази: глушиться, якщо увімкнена хоч одна
const covers = (h, i) => i >= h.i && i < h.i + (h.n || 1);
function paintWords() {
  const st = new Map();
  for (const h of D.hits) for (let i = h.i; i < h.i + (h.n || 1); i++) if (h.on || !st.has(i)) st.set(i, h.on);
  D.hitByWord = new Map(D.hits.filter((h) => h.kind !== 'phrase').map((h) => [h.i, h]));
  D.wordEls.forEach((sp, i) => { const s = st.get(i); sp.classList.toggle('mute', s === true); sp.classList.toggle('muteoff', s === false); });
}
// ---- власна фраза: виділили мишею кілька слів - глушимо їх одним шматком, від першого слова до останнього
const normW = (s) => String(s || '').toLowerCase().normalize('NFC').replace(/[^\p{L}\p{N}]+/gu, '');
function selectedWords() {
  const s = window.getSelection();
  if (!s || s.isCollapsed || !s.rangeCount || !$('#transcript').contains(s.anchorNode) || !$('#transcript').contains(s.focusNode)) return null;
  const r = s.getRangeAt(0), box = $('#transcript').getBoundingClientRect();
  if (!box.height) return null;
  let a = -1, b = -1;
  const near = (n) => { const el = n.nodeType === 1 ? n : n.parentElement; return el && el.closest('p'); };
  const p0 = near(r.startContainer), p1 = near(r.endContainer);
  for (let p = p0 || $('#transcript').firstElementChild; p; p = p.nextElementSibling) {   // лише абзаци виділення: слів у довгому відео десятки тисяч
    for (const el of p.querySelectorAll('.wd')) if (r.intersectsNode(el) && !(r.endContainer === el.firstChild && r.endOffset === 0) && !(r.startContainer === el.firstChild && r.startOffset === el.textContent.length)) { const i = Number(el.dataset.i); if (a < 0) a = i; b = i; }
    if (p === p1) break;
  }
  return a < 0 ? null : [a, b];
}
const phraseText = ([a, b]) => D.words.slice(a, b + 1).map((w) => w.w).join(' ');
// усі місця, де звучать ті самі слова (приспів)
function samePhrases([a, b]) {
  const key = D.words.slice(a, b + 1).map((w) => normW(w.w)), all = D.words.map((w) => normW(w.w)), out = [];
  if (!key.some(Boolean)) return [[a, b]];
  for (let i = 0; i + key.length <= all.length; i++) if (key.every((k, j) => all[i + j] === k)) { out.push([i, i + key.length - 1]); i += key.length - 1; }
  return out.some(([x]) => x === a) ? out : [[a, b], ...out.filter(([x, y]) => y < a || x > b)];
}
const phraseOn = ([a, b]) => D.hits.find((h) => h.kind === 'phrase' && h.on && h.i <= a && h.i + h.n - 1 >= b);
function phraseBar() {
  const sel = D.words.length ? selectedWords() : null, bar = $('#phraseBar');
  D.sel = sel; bar.hidden = !sel;
  if (!sel) return;
  const t = phraseText(sel), on = phraseOn(sel), n = on ? 0 : samePhrases(sel).filter((x) => !phraseOn(x)).length;
  $('#phText').textContent = '«' + (t.length > 90 ? t.slice(0, 90) + '…' : t) + '»';
  $('#phMute').textContent = on ? tr('Повернути звук') : tr('Заглушити'); $('#phAll').hidden = n < 2; $('#phAll').textContent = tr('Заглушити всі такі: {n}', { n });
}
function mutePhrases(list) {
  // кінець слова розпізнавання часом тягне через увесь програш - довше 2.5 с на слово самі не глушимо, кінець можна посунути у списку
  for (const [a, b] of list) {
    if (phraseOn([a, b])) continue;
    D.hits = D.hits.filter((h) => !(h.kind === 'phrase' && h.i >= a && h.i + h.n - 1 <= b));   // менша фраза всередині більшої вже не потрібна
    D.hits.push({ i: a, n: b - a + 1, w: phraseText([a, b]).slice(0, 300), s: D.words[a].s, e: Math.max(...D.words.slice(a, b + 1).map((w) => Math.min(w.e, w.s + 2.5))), kind: 'phrase', on: true });
  }
  D.hits.sort((x, y) => x.s - y.s);
}
document.addEventListener('selectionchange', () => { if (S.detail && !$('#paneText').hidden) { clearTimeout(D.selT); D.selT = setTimeout(phraseBar, 120); } });
// кнопки панелі не мають знімати виділення
$('#phraseBar').addEventListener('mousedown', (e) => e.preventDefault());
$('#phraseBar').addEventListener('click', (e) => {
  const sel = D.sel, b = e.target.closest('button'); if (!sel || !b) return;
  if (b.id === 'phPlay') { const t0 = D.words[sel[0]].s - 0.5; return seek(t0, true); }
  const on = phraseOn(sel);
  if (b.id === 'phAll') mutePhrases(samePhrases(sel)); else if (on) on.on = false; else mutePhrases([sel]);
  window.getSelection().removeAllRanges();
  changed();
});
$('#transcript').addEventListener('click', (e) => {
  const sp = e.target.closest('span.wd');
  if (sp && window.getSelection().isCollapsed) seek(D.words[Number(sp.dataset.i)].s - 1, false);
});
$('#transcript').addEventListener('dblclick', (e) => {
  const sp = e.target.closest('span.wd');
  if (!sp) return;
  window.getSelection().removeAllRanges();
  const i = Number(sp.dataset.i);
  const ph = D.hits.find((x) => x.kind === 'phrase' && x.on && covers(x, i));   // слово всередині заглушеної фрази - вимикаємо всю фразу
  let h = ph || D.hitByWord.get(i) || D.hits.find((x) => x.kind === 'phrase' && covers(x, i));
  if (h) h.on = !h.on;
  else {
    const w = D.words[i];
    h = { i, w: w.w, s: w.s, e: w.e, kind: 'manual', on: true };
    D.hits.push(h); D.hits.sort((a, b) => a.s - b.s);
  }
  changed();
});

function changed(rerenderText = true) {
  D.dirty = true;
  renderHits(); renderTimeline(); updateSave();
  if (rerenderText) paintWords();
  if (viewMode.get() !== 'preview') { viewMode.set('preview'); setView('preview'); }
}
function updateSave() {
  const j = S.jobs.get(D.job.id) || D.job;
  const busy = ACTIVE.includes(j.status);
  const btn = $('#dSave');
  $('#dStop').hidden = !busy;
  $('#dStop').textContent = ['queued', 'waiting'].includes(j.status) ? tr('Скасувати') : tr('Зупинити');
  const fresh = !!j.cleanUrl && !j.stale;
  $('#dYtm').hidden = !fresh; $('#dYtm').disabled = busy || D.dirty || !!(j.ytm && ['queued', 'uploading', 'checking'].includes(j.ytm.state));
  $('#dYtm').textContent = j.ytm ? ytmText(j) : tr('У YouTube Music'); $('#dYtm').title = D.dirty ? tr('Спершу збережіть зміни у файл') : (j.ytm && j.ytm.error) || '';
  btn.disabled = busy || (!D.dirty && fresh) || (!j.analyzed && !D.dirty);
  btn.hidden = !busy && btn.disabled;   // одна головна дія: нічого зберігати - кнопки немає
  btn.textContent = busy ? (j.stage || tr('Обробляю…')) : !fresh ? tr('Створити очищений файл') : D.dirty ? tr('Зберегти зміни у файл') : tr('Збережено');
}
$('#dStop').addEventListener('click', () => api.call('job:stop', D.job.id));
// ---- очищена пісня -> бібліотека YouTube Music
let ytmId = null;
$('#dYtm').addEventListener('click', () => openYtm(D.job.id));
async function openYtm(id) {
  const r = await api.call('ytm:info', id);
  if (!r.ok) return;
  ytmId = id;
  $('#ytmArtist').value = r.tags.artist || ''; $('#ytmName').value = r.tags.title || ''; $('#ytmAlbum').value = r.tags.album || '';
  $('#ytmAutoBox').checked = r.auto; $('#ytmErr').hidden = r.signed && !(r.ytm && r.ytm.state === 'error');
  $('#ytmErr').textContent = !r.signed ? tr('Щоб додавати пісні в YouTube Music, увійдіть в акаунт YouTube (кнопка внизу зліва).') : (r.ytm && r.ytm.error) || '';
  $('#ytmOk').disabled = !r.signed;
  const done = r.signed && r.ytm && r.ytm.state === 'done'; $('#ytmState').hidden = !done;
  if (done) { ytmState(r.ytm, true); api.call('ytm:check', id).then((c) => { if (ytmId === id) ytmState(c.ok ? c : r.ytm, false, c.ok ? '' : c.message); }); }
  $('#ytmAsk').hidden = false; $('#ytmName').focus();
}
// чи пісня справді там, у якому акаунті й де її шукати
function ytmState(y, checking, err) {
  $('#ytmStateText').textContent = [checking ? tr('Перевіряю, чи пісня на місці…') : err ? tr('Не вдалося перевірити: {e}', { e: err }) : y.seen === true ? (y.pl ? tr('Пісня є в YouTube Music, додано у плейлист Clean Video.') : tr('Пісня є у вашій бібліотеці.')) : y.seen === false ? tr('YouTube Music не показує цю пісню. Щойно додана може зʼявитися за кілька хвилин. Якщо не зʼявиться, натисніть «Додати» ще раз.') : tr('YouTube Music прийняв пісню, але побачити її в бібліотеці програма не змогла. Подивіться самі.'),
    y.who ? tr('Акаунт: {a}.', { a: y.who }) : '', y.other ? tr('Зараз у програмі інший акаунт: {a}.', { a: y.other }) : ''].filter(Boolean).join(' ');
  $('#ytmState').classList.toggle('bad', !checking && y.seen === false);
}
$('#ytmOpen').addEventListener('click', async () => { const r = await api.call('ytm:open'); if (!r.ok) toast(r.message || tr('Помилка'), 'bad'); });
const closeYtm = () => { $('#ytmAsk').hidden = true; ytmId = null; };
$('#ytmCancel').addEventListener('click', closeYtm);
$('#ytmAsk').addEventListener('mousedown', (e) => { if (e.target === $('#ytmAsk')) closeYtm(); });
document.addEventListener('keydown', (e) => { if ($('#ytmAsk').hidden) return; e.stopPropagation(); if (e.key === 'Escape') { e.preventDefault(); closeYtm(); } }, true);
$('#ytmAutoBox').addEventListener('change', (e) => { S.settings.ytmAuto = e.target.checked; api.call('ytm:auto', e.target.checked); });
$('#ytmForm').addEventListener('submit', async (e) => {
  e.preventDefault();
  const r = await api.call('ytm:add', ytmId, { artist: $('#ytmArtist').value, title: $('#ytmName').value, album: $('#ytmAlbum').value });
  if (!r.ok) { $('#ytmErr').hidden = false; $('#ytmErr').textContent = r.message || tr('Помилка'); return; }
  closeYtm(); toast(tr('Завантажую в YouTube Music…'));
});
function seek(t, play) {
  const v = $('#video');
  M.stop = null;
  D.seekT = Math.max(0, t);   // якщо відео саме перемикається, воно відкриється тут
  v.currentTime = D.seekT;
  if (play) v.play().catch(() => {});
}

$('#timeline').addEventListener('click', (e) => {
  const r = e.currentTarget.getBoundingClientRect();
  const v = $('#video');
  const dur = v.duration || D.job.duration || 0;
  if (dur) seek(((e.clientX - r.left) / r.width) * dur, false);
});
$('#video').addEventListener('error', () => {
  if (!$('#video').getAttribute('src')) return;
  $('#playerError').hidden = false;
  $('#playerError').firstChild.textContent = tr('Цей файл не відтворюється у вбудованому плеєрі.') + ' ';
});
$('#openExternal').addEventListener('click', () => api.call('open-player', D.job.id, viewMode.get() === 'clean' ? 'clean' : 'orig'));
$('#backBtn').addEventListener('click', closeDetail);
$('#dReveal').addEventListener('click', () => api.call('reveal', D.job.id));
$('#dPlayer').addEventListener('click', () => { $('#video').pause(); api.call('open-player', D.job.id); });
$('#dSave').addEventListener('click', async () => {
  // плеєр тримає відкритим готовий файл; на Windows його тоді не вийде замінити
  if (viewMode.get() === 'clean') { viewMode.set('preview'); setView('preview'); }
  const r = await api.call('job:save-hits', D.job.id, D.hits);
  if (!r.ok) return toast(r.message || tr('Не вдалося зберегти'), 'bad');
  D.dirty = false; updateSave();
  toast(tr('Збираю очищений файл. Можна повернутися до списку.'));
});
// лише вкладки перегляду («Знайдені» / «Увесь текст»); у налаштуваннях - свої вкладки
$$('.side .tabs button').forEach((b) => b.addEventListener('click', () => {
  tabsOn($('.side .tabs'), 'tab', b.dataset.tab);
  $('#paneHits').hidden = b.dataset.tab !== 'hits';
  $('#paneText').hidden = b.dataset.tab !== 'text';
  $('#paneMoments').hidden = b.dataset.tab !== 'moments';
  momShow(b.dataset.tab === 'moments');
  D.nearHit = D.nowWord = undefined; D.userScrollAt = 0;   // одразу до поточного місця
}));
// ---- швидкість, перемотка, «2×» поки відео затиснуте (як на YouTube). Для звичайного відео й «Дивитися одразу»
const RATES = [0.5, 0.75, 1, 1.25, 1.5, 1.75, 2];
// одна швидкість на обидва плеєри (вікно відео й «Дивитися одразу»), запам'ятовується
let playRate = 1;
try { const r = Number(localStorage.getItem('cv.rate')); if (RATES.includes(r)) playRate = r; } catch { }
function attachPlayback(v, ctl, isOn) {
  const badge = v.parentElement.querySelector('.rate-badge'), sel = ctl.querySelector('[data-pb-rate]');
  let hold = null, suppressClick = false;   // hold: { timer, active }
  const apply = () => {
    sel.value = String(playRate);
    if (!isOn() || (hold && hold.active)) return;   // справжня трансляція: швидкістю керує сам плеєр (наздоганяє «наживо»)
    v.playbackRate = playRate; v.defaultPlaybackRate = playRate;
  };
  const setRate = (r) => { playRate = r; try { localStorage.setItem('cv.rate', String(r)); } catch { } apply(); };
  const seek = (d) => {
    if (!isOn()) return;
    const end = isFinite(v.duration) ? v.duration : v.seekable.length ? v.seekable.end(v.seekable.length - 1) : v.currentTime + d;
    v.currentTime = Math.max(0, Math.min(end - 0.5, v.currentTime + d));
  };
  // кнопки й список не забирають фокус: інакше пробіл/стрілки діяли б на них, а не на відео
  ctl.addEventListener('mousedown', (e) => { if (e.target.closest('button')) e.preventDefault(); });
  ctl.addEventListener('click', (e) => { const b = e.target.closest('[data-pb-seek]'); if (b) seek(Number(b.dataset.pbSeek)); });
  sel.addEventListener('change', () => { setRate(Number(sel.value)); sel.blur(); });
  // нове джерело (інший режим перегляду) скидає швидкість - повертаємо вибрану
  for (const ev of ['loadedmetadata', 'play']) v.addEventListener(ev, apply);
  apply();
  // затиснули відео (не кнопки внизу) на 0.35 с, поки грає - удвічі швидше; відпустили - знову вибрана швидкість
  const endHold = () => {
    if (!hold) return;
    clearTimeout(hold.timer);
    if (hold.active) {
      badge.hidden = true;
      v.playbackRate = playRate;
      suppressClick = true;   // клік, що завершує затискання, не ставить на паузу
      setTimeout(() => { suppressClick = false; }, 0);
    }
    hold = null;
  };
  v.addEventListener('click', (e) => { if (suppressClick) { suppressClick = false; e.preventDefault(); e.stopImmediatePropagation(); } }, true);
  v.addEventListener('pointerdown', (e) => {
    if (!isOn() || e.button !== 0 || v.paused || e.clientY > v.getBoundingClientRect().bottom - 56) return;   // унизу - кнопки плеєра
    hold = { active: false };
    hold.timer = setTimeout(() => { if (!hold) return; hold.active = true; v.playbackRate = 2; badge.hidden = false; }, 350);
  });
  for (const ev of ['pointerup', 'pointercancel', 'pointerleave']) v.addEventListener(ev, endHold);
  return {
    seek, apply, faster: () => setRate(RATES[Math.min(RATES.length - 1, RATES.indexOf(playRate) + 1)]),
    slower: () => setRate(RATES[Math.max(0, RATES.indexOf(playRate) - 1)]),
  };
}
const PBD = attachPlayback($('#video'), $('#dPb'), () => !$('#detail').hidden);
const PBL = attachPlayback($('#liveVideo'), $('#lPb'), () => !$('#live').hidden && !!LV.vod);
// клавіші, як на YouTube: J/L - 10 с, ←/→ - 5 с, K - пауза, Shift+< / Shift+> - швидкість
function playbackKeys(e, pb, v) {
  if (e.ctrlKey || e.metaKey || e.altKey) return false;
  const k = e.code;
  if (k === 'KeyJ') pb.seek(-10);
  else if (k === 'KeyL') pb.seek(10);
  else if (k === 'KeyK') { if (!e.repeat) { if (v.paused) v.play().catch(() => {}); else v.pause(); } }
  else if (e.shiftKey && k === 'Period') pb.faster();
  else if (e.shiftKey && k === 'Comma') pb.slower();
  else if ((k === 'ArrowLeft' || k === 'ArrowRight') && !e.target.closest('input, select')) pb.seek(k === 'ArrowLeft' ? -5 : 5);   // і коли відео у фокусі - завжди 5 с
  else return false;
  e.preventDefault();
  return true;
}
// «Дивитися одразу» (звичайне відео у вікні трансляції)
document.addEventListener('keydown', (e) => {
  if ($('#live').hidden || !LV.vod || !$('#drawer').hidden || e.target.closest('input:not([type=range]):not([type=checkbox]), textarea, select, [contenteditable]')) return;
  const v = $('#liveVideo');
  if (e.code === 'Space' && document.activeElement !== v && !e.target.closest('button')) { e.preventDefault(); if (!e.repeat) { if (v.paused) v.play().catch(() => {}); else v.pause(); } return; }
  playbackKeys(e, PBL, v);
});

// ---- режим кінотеатру: один на вікно відео й трансляцію, запам'ятовується
function setTheater(on) {
  on = !!on;
  for (const id of ['#detail', '#live']) $(id).classList.toggle('theater', on);
  for (const b of $$('[data-theater]')) { b.setAttribute('aria-pressed', String(on)); b.querySelector('span').textContent = on ? tr('Звичайний вигляд') : tr('Кінотеатр'); }
  try { localStorage.setItem('cv.theater', on ? '1' : '0'); } catch { }
}
const isTheater = () => $('#detail').classList.contains('theater');
for (const b of $$('[data-theater]')) b.addEventListener('click', () => setTheater(!isTheater()));
try { setTheater(localStorage.getItem('cv.theater') === '1'); } catch { setTheater(false); }
// T - кінотеатр (як на YouTube), у вікні відео й у трансляції
document.addEventListener('keydown', (e) => {
  if (e.code !== 'KeyT' || e.repeat || e.ctrlKey || e.metaKey || e.altKey || !$('#drawer').hidden || !$('#langAsk').hidden || document.fullscreenElement) return;
  if ($('#detail').hidden && $('#live').hidden) return;
  if (e.target.closest('input:not([type=range]):not([type=checkbox]):not([type=radio]), textarea, select, [contenteditable]')) return;
  if (M.on && M.list.length && /^[yYnNнНтТ]$/.test(e.key)) return;   // ці літери - «Беру / Пропустити» в моментах
  e.preventDefault(); setTheater(!isTheater());
});
document.addEventListener('keydown', (e) => {
  if ($('#detail').hidden || !$('#live').hidden || /INPUT|TEXTAREA|SELECT/.test(document.activeElement.tagName)) return;
  const v = $('#video');
  const mom = M.on && M.list.length && !e.ctrlKey && !e.metaKey && !e.altKey && $('#drawer').hidden;
  if (e.key === ' ' && document.activeElement !== v) { e.preventDefault(); if (mom) momToggle(); else v.paused ? v.play() : v.pause(); }
  if (!mom && $('#drawer').hidden && playbackKeys(e, PBD, v)) return;
  if (mom && e.key === 'ArrowRight') { e.preventDefault(); momStep(1); }
  if (mom && e.key === 'ArrowLeft') { e.preventDefault(); momStep(-1); }
  if (mom && !e.repeat && /^[yYнН]$/.test(e.key)) momVerdict('ok');
  if (mom && !e.repeat && /^[nNтТ]$/.test(e.key)) momVerdict('no');
  if (e.key === 'Escape' && !$('#detail').hidden && $('#live').hidden && $('#drawer').hidden && !document.fullscreenElement) closeDetail();
});

// ---------------------------------------------------------------- моменти для шортсів
// Список лежить у work/<id>/moments.json; тут - пошук, перегляд, рішення «беру / пропустити» і підрізання меж
const MCAT = { all: 'Усі', funny: 'Смішне й постіронія', rage: 'Бомбьожка', scare: 'Переляк', epic: 'Епічне', custom: 'Ваш запит' };   // i18n-keys
const MOM_HINT = 'Gemini прочитає текст відео, потім подивиться й послухає кожен знайдений шматок і залишить лише справжні моменти: смішне й постіронію, бомбьожки, переляки, епічне.';   // i18n-keys
const M = { list: [], cur: -1, filter: 'all', stop: null, advT: 0, on: false, job: null, busy: false, again: false, drag: null, win: null };
const CHECK_SVG = '<svg viewBox="0 0 24 24" width="13" height="13"><path d="M5 12.5l4.5 4.5L19 7.5" fill="none" stroke="currentColor" stroke-width="3" stroke-linecap="round" stroke-linejoin="round"/></svg>';

async function momLoad(id, keepMsg) {
  clearTimeout(M.advT);
  Object.assign(M, { list: [], cur: -1, filter: 'all', stop: null, job: id, again: false });
  momRender();
  const r = await api.call('moments:get', id);
  if (S.detail !== id) return;
  if (r && r.ok) M.list = r.moments || [];
  M.cur = M.list.length ? 0 : -1;
  momRender();
  const run = await api.call('moments:running', id);
  if (S.detail !== id) return;
  if (run && run.running) momBusy(true);
  else momBusy(false, keepMsg ? undefined : tr(MOM_HINT));
}

// ---- пошук: кнопка, хід, зупинка
function momBusy(on, text, frac) {
  M.busy = on;
  $('#momFindBtn').hidden = on; $('#momStopBtn').hidden = !on; $('#momExtra').disabled = on;
  $('#momBusyBar').hidden = !on;
  if (!on) $('#momBusyFill').style.width = '0';
  else if (frac !== undefined) $('#momBusyFill').style.width = Math.round(frac * 100) + '%';
  if (text !== undefined) $('#momProg').textContent = text;
  else if (on) $('#momProg').textContent = tr('Шукаю…');
  momFindBox();
}
function momFindBox() {
  const n = M.list.length;
  $('#momFindBox').hidden = n > 0 && !M.again && !M.busy;
  $('#momFindBox').classList.toggle('again', n > 0);
  $('#momCancel').hidden = !(n > 0 && M.again && !M.busy);
  $('#momFindBtn').textContent = n ? tr('Шукати заново') : tr('Знайти моменти');
}
$('#momFindBtn').addEventListener('click', async () => {
  const id = M.job;
  if (M.list.some((m) => m.verdict) && !(await ask(tr('Шукати моменти заново?'), tr('Новий пошук замінить поточний список разом із вашими позначками.'), tr('Шукати'), { danger: true }))) return;
  const r = await api.call('moments:find', id, $('#momExtra').value);
  if (!r || !r.ok) {
    toast((r && r.message) || tr('Не вдалося почати пошук.'), 'bad');
    if (r && /Gemini/.test(r.message || '')) { openDrawer(false); setTimeout(() => $('#sGemKey').focus(), 60); }
    return;
  }
  if (S.detail === id) momBusy(true, undefined, 0.02);
});
$('#momStopBtn').addEventListener('click', () => api.call('moments:stop', M.job));
$('#momAgain').addEventListener('click', () => { M.again = true; momFindBox(); $('#momFindBox').scrollIntoView({ block: 'nearest', behavior: 'smooth' }); $('#momExtra').focus(); });
$('#momCancel').addEventListener('click', () => { M.again = false; momFindBox(); });
api.on('moments:progress', (p) => {
  if (p.id !== M.job) return;
  if (p.stage === 'text') momBusy(true, tr('Читаю текст відео: {a} з {b}', { a: p.done, b: p.total }), 0.03 + 0.27 * (p.done / (p.total || 1)));
  else if (p.stage === 'rank') momBusy(true, tr('Порівнюю {n} кандидатів і відбираю найсильніших…', { n: p.total }), 0.3);
  else if (p.stage === 'check') momBusy(true, tr('Дивлюсь і слухаю кандидатів: {a} з {b}. Підходять: {c}', { a: p.done, b: p.total, c: p.found || 0 }), 0.3 + 0.7 * (p.done / (p.total || 1)));
  else momBusy(true, tr('Готуюсь…'), 0.02);
});
api.on('moments:done', (d) => {
  if (d.id !== M.job) { if (d.ok) toast(tr('Пошук моментів завершено: знайдено {n}.', { n: d.moments })); return; }
  if (d.ok) {
    momBusy(false, tr('Знайдено {n} із {c} кандидатів. Модель: {m}.', { n: d.moments, c: d.checked, m: d.model }));
    momLoad(d.id, true);
  } else momBusy(false, d.stopped ? tr('Пошук зупинено.') : d.message);
  if (!d.ok && !d.stopped) toast(d.message, 'bad');
});

// ---- список
const momVis = () => M.list.filter((m) => M.filter === 'all' || m.cat === M.filter);
// зберігаємо одразу: запис крихітний, а відкладений міг загубитися при перезавантаженні чи закритті вікна
function momSave() {
  const id = M.job;
  api.call('moments:save', id, M.list.map(({ id: mid, s, e, verdict }) => ({ id: mid, s, e, verdict })))
    .then((r) => { if ((!r || !r.ok) && S.jobs.has(id)) toast(tr('Не вдалося зберегти моменти'), 'bad'); });
}
function momRender() {
  const n = M.list.length;
  $('#momCount').textContent = n ? String(n) : '';
  $('#momTop').hidden = !n; $('#momFoot').hidden = !n;
  const ok = M.list.filter((m) => m.verdict === 'ok').length, no = M.list.filter((m) => m.verdict === 'no').length;
  $('#momStat').textContent = n ? tr('Взято {a} · пропущено {b} · залишилось {c}', { a: ok, b: no, c: n - ok - no }) : '';
  $('#momMeterOk').style.width = (n ? ok / n * 100 : 0) + '%';
  $('#momMeterNo').style.width = (n ? no / n * 100 : 0) + '%';
  $('#momChips').innerHTML = n ? Object.keys(MCAT).map((k) => {
    const c = k === 'all' ? n : M.list.filter((m) => m.cat === k).length;
    return c ? `<button class="${k === M.filter ? 'on' : ''}" data-k="${k}">${esc(tr(MCAT[k]))}<b>${c}</b></button>` : '';
  }).join('') : '';
  $('#moms').innerHTML = momVis().map((m) => {
    const i = M.list.indexOf(m);
    return `<li data-i="${i}" class="mc${i === M.cur ? ' cur' : ''}${m.verdict ? ' ' + m.verdict : ''}">
      <span class="mc-time"><b>${fmtTime(m.s)}</b><span>${fmtTime(m.e - m.s)}</span></span>
      <span><span class="mc-title">${esc(m.title)}</span><span class="mc-meta">${esc(tr(MCAT[m.cat]))}${m.verdict === 'no' ? ' · ' + esc(tr('пропущено')) : ''}</span>${m.why ? `<span class="mc-why">${esc(m.why)}</span>` : ''}</span>
      <span class="mc-state">${m.verdict === 'ok' ? CHECK_SVG : ''}</span></li>`;
  }).join('');
  momFindBox();
  const active = M.on && n > 0;
  $('#detail').classList.toggle('mom', active);
  $('#tlMoms').hidden = !active; $('#tlMarks').hidden = active;
  if (!active) { $('#detail .player-wrap').classList.remove('v916'); $('#mom916').classList.remove('on'); }
  const dur = momDur();
  $('#tlMoms').innerHTML = M.list.map((m, i) => `<i class="${m.verdict || ''}${i === M.cur ? ' cur' : ''}" data-i="${i}" style="left:${(m.s / dur * 100).toFixed(3)}%;width:${(Math.max(0.15, (m.e - m.s) / dur * 100)).toFixed(3)}%"></i>`).join('');
  momBar();
  const c = $('#moms li.cur');
  // гортаємо лише список (не всю сторінку: у кінотеатрі список під відео)
  if (c && M.on) {
    const p = c.closest('.tab-pane') || c.parentElement;
    const top = p.scrollTop + c.getBoundingClientRect().top - p.getBoundingClientRect().top;
    if (top < p.scrollTop || top + c.offsetHeight > p.scrollTop + p.clientHeight) p.scrollTop = Math.max(0, top - p.clientHeight / 3);
  }
}

// ---- панель під плеєром: назва, межі, керування
function momBar() {
  const m = M.list[M.cur];
  $('#momBar').hidden = !M.on || !m;
  if (!m) return;
  $('#momCat').textContent = tr(MCAT[m.cat]);
  $('#momTitle').textContent = m.title; $('#momTitle').title = m.why || m.title;
  const v = momVis(), k = v.indexOf(m);
  $('#momPos').textContent = k >= 0 ? tr('{a} з {b}', { a: k + 1, b: v.length }) : '';
  $('#momOk').classList.toggle('on', m.verdict === 'ok');
  $('#momNo').classList.toggle('on', m.verdict === 'no');
  if (!M.drag) M.win = momWin(m);
  momTrimDraw();
}
// вікно підрізання: момент і по 12 с навколо (і навколо початкових меж, якщо їх зсунули)
function momWin(m) {
  const dur = momDur();
  return [Math.max(0, Math.min(m.s, m.s0 ?? m.s) - 12), Math.min(dur, Math.max(m.e, m.e0 ?? m.e) + 12)];
}
function momTrimDraw() {
  const m = M.list[M.cur]; if (!m || !M.win) return;
  const [a, b] = M.win, w = Math.max(1, b - a), pct = (t) => ((t - a) / w * 100).toFixed(3) + '%';
  const sel = $('#mtSel');
  sel.style.left = pct(m.s); sel.style.width = ((m.e - m.s) / w * 100).toFixed(3) + '%';
  sel.classList.toggle('ok', m.verdict === 'ok');
  // підписи під краями й посередині; біля країв смуги не вилазять за неї
  const lab = (el, t, txt) => { el.textContent = txt; el.style.left = `clamp(18px, ${pct(t)}, calc(100% - 18px))`; };
  lab($('#momL'), m.s, fmtTime(m.s)); lab($('#momR'), m.e, fmtTime(m.e));
  lab($('#momLen'), (m.s + m.e) / 2, fmtTime(m.e - m.s));
  $('#momLen').hidden = (m.e - m.s) / w < 0.18;   // коротка виділена ділянка - тривалість не влазить між краями
  momHead($('#video').currentTime);
}
function momHead(t) {
  if (!M.win) return;
  const [a, b] = M.win, h = $('#mtHead');
  h.hidden = !(t >= a && t <= b);
  h.style.left = ((t - a) / Math.max(1, b - a) * 100).toFixed(3) + '%';
}
const mtTime = (e) => { const r = $('#mtTrack').getBoundingClientRect(), [a, b] = M.win; return a + Math.max(0, Math.min(1, (e.clientX - r.left) / r.width)) * (b - a); };
$('#mtTrack').addEventListener('pointerdown', (e) => {
  const m = M.list[M.cur]; if (!m || !M.win) return;
  const h = e.target.closest('.mt-h');
  if (!h) {   // клік по смузі: перейти туди; всередині моменту - грати до кінця моменту
    const t = mtTime(e);
    seek(t, false);
    if (t >= m.s && t < m.e) { M.stop = m.e; $('#video').play().catch(() => {}); }
    return;
  }
  e.preventDefault();
  $('#video').pause();
  M.drag = { h: h.dataset.h, m };
  $('#mtTrack').setPointerCapture(e.pointerId);
});
$('#mtTrack').addEventListener('pointermove', (e) => {
  const d = M.drag; if (!d) return;
  const m = d.m, t = Math.round(mtTime(e) * 2) / 2, dur = momDur();
  if (d.h === 's') m.s = Math.max(0, Math.min(m.e - 3, t));
  else m.e = Math.min(dur, Math.max(m.s + 3, t));
  momTrimDraw();
  seek(d.h === 's' ? m.s : m.e, false);   // кадр на межі видно одразу
});
const mtUp = () => {
  const d = M.drag; if (!d) return;
  M.drag = null;
  const m = d.m;
  M.list.sort((x, y) => x.s - y.s); M.cur = M.list.indexOf(m);
  momSave(); momRender();
  seek(d.h === 's' ? m.s : Math.max(m.s, m.e - 4), false); momPlay();
};
$('#mtTrack').addEventListener('pointerup', mtUp);
$('#mtTrack').addEventListener('pointercancel', mtUp);

// тривалість для шкали: з даних завдання, з плеєра або хоча б з кінця останнього моменту
const momDur = () => (D.job && D.job.duration) || $('#video').duration || Math.max(1, ...M.list.map((m) => m.e * 1.02));
function momShow(on) {
  M.on = on;
  if (!on) { M.stop = null; clearTimeout(M.advT); }
  momRender();
}
function momGo(i, play) {
  if (!M.list[i]) return;
  clearTimeout(M.advT);
  M.cur = i;
  momRender();
  seek(M.list[M.cur].s, false);
  if (play) momPlay();
}
function momStep(d) {
  const v = momVis();
  if (!v.length) return;
  const k = v.indexOf(M.list[M.cur]);
  const to = k < 0 ? v[0] : v[k + d];
  if (to) momGo(M.list.indexOf(to), true);
}
// після рішення - до наступного непереглянутого (спершу далі за списком, потім з початку); якщо таких немає - лишаємось
function momNextOpen() {
  const v = momVis(), k = v.indexOf(M.list[M.cur]);
  const to = v.slice(k + 1).find((m) => !m.verdict) || v.slice(0, Math.max(0, k)).find((m) => !m.verdict);
  if (to) momGo(M.list.indexOf(to), true);
  else { $('#video').pause(); toast(tr('Усі моменти переглянуто.')); }
}
function momPlay() {
  const m = M.list[M.cur], v = $('#video');
  if (!m) return;
  if (v.currentTime < m.s - 0.5 || v.currentTime >= m.e - 0.3) v.currentTime = m.s;
  M.stop = m.e;
  v.play().catch(() => {});
}
function momToggle() { const v = $('#video'); if (v.paused) momPlay(); else v.pause(); }
function momVerdict(x) {
  const m = M.list[M.cur];
  if (!m) return;
  m.verdict = m.verdict === x ? null : x;
  momSave(); momRender();
  clearTimeout(M.advT);
  if (m.verdict) M.advT = setTimeout(() => { if (M.list[M.cur] === m && m.verdict) momNextOpen(); }, 300);
}
function momTick(t) {
  if (!M.on) return;
  momHead(t);
  if (M.stop !== null && t >= M.stop) { $('#video').pause(); M.stop = null; }
}
$('#moms').addEventListener('click', (e) => { const li = e.target.closest('li[data-i]'); if (li) momGo(Number(li.dataset.i), true); });
$('#momChips').addEventListener('click', (e) => {
  const b = e.target.closest('button[data-k]'); if (!b) return;
  M.filter = b.dataset.k;
  const v = momVis();
  if (v.length && !v.includes(M.list[M.cur])) M.cur = M.list.indexOf(v[0]);
  momRender();
});
$('#tlMoms').addEventListener('click', (e) => { const i = e.target.closest('i[data-i]'); if (i) { e.stopPropagation(); momGo(Number(i.dataset.i), true); } });
$('#momPrev').addEventListener('click', () => momStep(-1));
$('#momNext').addEventListener('click', () => momStep(1));
$('#momPlay').addEventListener('click', momToggle);
$('#momOk').addEventListener('click', () => momVerdict('ok'));
$('#momNo').addEventListener('click', () => momVerdict('no'));
$('#mom916').addEventListener('click', (e) => { $('#detail .player-wrap').classList.toggle('v916'); e.currentTarget.classList.toggle('on'); });
$('#momCopy').addEventListener('click', () => {
  const kept = M.list.filter((m) => m.verdict === 'ok');
  if (!kept.length) return toast(tr('Ще немає взятих моментів.'));
  const vid = D.job.vid;
  const out = kept.map((m) => ({ start: m.s, end: m.e, start_tc: fmtTime(m.s), end_tc: fmtTime(m.e), category: m.cat, title: m.title,
    ...(vid ? { url: `https://www.youtube.com/watch?v=${vid}&t=${Math.floor(m.s)}s` } : {}) }));
  navigator.clipboard.writeText(JSON.stringify({ title: D.job.title, moments: out }, null, 2))
    .then(() => toast(tr('Скопійовано моментів: {n}', { n: kept.length })), () => toast(tr('Не вдалося скопіювати'), 'bad'));
});
$('#video').addEventListener('play', () => { $('#momPlay').classList.add('playing'); });
$('#video').addEventListener('pause', () => { $('#momPlay').classList.remove('playing'); });
$('#video').addEventListener('loadedmetadata', () => { if (M.on && M.list.length) momRender(); });

// ---------------------------------------------------------------- нове з підписок
const SUBS = { channel: null, items: [], loading: false, channels: new Map() };
function ago(ts) {
  if (!ts) return '';
  const d = (Date.now() / 1000 - ts) / 86400;
  if (d < 1) { const h = Math.max(1, Math.round(d * 24)); return tr('{n} год тому', { n: h }); }
  if (d < 30) return tr('{n} дн тому', { n: Math.round(d) });
  return new Date(ts * 1000).toLocaleDateString({ uk: 'uk-UA', ru: 'ru-RU', en: 'en-GB' }[I18N.lang()]);
}
function showView(v) {
  S.view = v; if (!$('#drawer').hidden) closeDrawer();
  if (!$('#stView').hidden) $('#stBack').click();   // з саги - на вибрану сторінку
  $$('.lib-tabs button').forEach((b) => { const on = b.dataset.view === v; b.classList.toggle('on', on); if (on) b.setAttribute('aria-current', 'page'); else b.removeAttribute('aria-current'); });
  const subs = v === 'subs', chan = v === 'chan', ev = v === 'ev';
  $('#libPage').hidden = subs || chan || ev; $('#subs').hidden = !subs; $('#chanView').hidden = !chan; $('#evView').hidden = !ev; $('#home').scrollTop = 0;
  if (subs) { if (!SUBS.items.length && !SUBS.loading) loadFeed(); renderChips(); } else if (chan) loadChans(); else if (ev) loadEvs(); else renderJobs();
}

// ---------------------------------------------------------------- журнал подій
const EV = { list: new Map(), loaded: false, cur: null, data: null, tags: new Set() };
// режим для нових саг: показуємо лише його налаштування
function evWay(w) {
  $('#evWay').value = w;
  $$('.ev-pane').forEach((p) => { p.hidden = !p.dataset.mode.split(' ').includes(w); });
  $('#evSettings [data-server]').hidden = w !== 'server';   // кадри всього відео потрібні лише копії для свого сервера
  $('#evRefresh').hidden = w !== 'server';   // «Оновити з Hugging Face» має сенс лише зі своїм сервером
  if (w === 'agy') agyLine();
}
async function agyLine(force) {
  $('#agyLine').textContent = tr('Перевіряю…'); $('#agyGo').hidden = true;
  const r = await api.call('way:default', 'agy', !!force).catch(() => null); if (!r || !r.ok) return false;
  const was = $('#agyGo').dataset.step; $('#agyLine').textContent = r.step ? r.step.text : r.line; $('#agyGo').hidden = !r.step;
  if (r.step) { $('#agyGo').textContent = r.step.btn; $('#agyGo').dataset.step = r.step.act; $('#agyGo').dataset.model = r.model; }
  return !!(r.step && r.step.act === was && S.settings.way === 'agy' && !$('#drawer').hidden);
}
$('#agyGo').addEventListener('click', async (e) => { const b = e.currentTarget; b.disabled = true; await wayStep(b.dataset.step, b.dataset.model, agyLine); b.disabled = false; });
async function loadEvs() {
  const r = await api.call('ev:list');
  if (!r || !r.ok) return;
  EV.list = new Map(r.list.map((e) => [e.id, e]));
  sagaSettings(r);
  renderEvs();
  loadStCards();
}
// розділ «Саги» в налаштуваннях
function sagaSettings(r) {
  $('#evRoot').textContent = r.root; $('#evRoot').title = r.root;
  if (!EV.loaded) {
    EV.loaded = true;
    const s = S.settings;
    $('#evInterval').value = String(s.evInterval || 2000);
    $('#evUpload').checked = !!s.evUpload; $('#evRepo').value = s.evRepo || '';
    $('#evAiModel').value = s.evAiModel || '';
    $('#evAiServerUrl').value = s.evAiServerUrl || ''; $('#evAiServerModel').value = s.evAiServerModel || '';
    const saved = tr('Збережено. Вставте новий, щоб замінити');
    if (r.tokenSet) $('#evToken').placeholder = saved;
    if (r.aiKeySet) $('#evAiKey').placeholder = saved;
    if (r.aiServerKeySet) $('#evAiSKey').placeholder = saved;
    evWay(s.way || 'openrouter');
  }
}
const evStatus = (e) => {
  const p = e.progress;
  if (e.status === 'queued') return tr('У черзі');
  if (e.status === 'extracting') {
    if (p && p.stage === 'audio') return tr('Витягую звук…');
    if (!p || !p.total) return tr('Готую…');
    return tr('Кадри: {a} з {b}', { a: fmtTime(p.done), b: fmtTime(p.total) }) + (p.eta != null ? ', ' + tr('лишилось ≈ {t}', { t: fmtTime(p.eta) }) : '');
  }
  if (e.status === 'uploading') {
    if (e.wait) return tr('Немає зв\'язку з Hugging Face. Повторю за {s} с', { s: Math.max(0, Math.round((e.wait.until - Date.now()) / 1000)) });
    const u = e.upload || {};
    return u.total == null ? tr('Перевіряю, що вже є в датасеті…') : tr('Завантажую: {a} з {b}', { a: fmtSize(u.sent || 0), b: fmtSize(u.total) });
  }
  if (e.status === 'recognizing') {
    if (e.wait) return tr('Сервіс розпізнавання не відповідає. Повторю за {s} с', { s: Math.max(0, Math.round((e.wait.until - Date.now()) / 1000)) });
    if (p && p.stage === 'thumbs') return tr('Роблю картинки до подій: {a} з {b}', { a: p.done, b: p.total });
    return (p && p.total ? tr('Розпізнаю події: {a} хв з {b}', { a: p.done, b: p.total }) : tr('Розпізнаю події…')) + ((e.logs || []).length && e.recModel ? ' (' + e.recModel.split('/').pop() + ')' : '');
  }
  if (e.status === 'recognized') return tr('Журнал готовий') + (e.aiFailed ? ' ' + tr('(не розпізнано хвилин: {n}, натисніть «Дорозпізнати»)', { n: e.aiFailed }) : '') + (e.upload && e.upload.at && !(e.aiAt > e.upload.at) ? ', ' + tr('завантажено на Hugging Face') : '');
  if (e.status === 'extracted') return (e.frames ? tr('Кадри готові') : tr('Готово до розпізнавання')) + (e.upload ? ' ' + tr('(не завантажено: немає токена чи датасету)') : '');
  if (e.status === 'uploaded') return tr('Завантажено на Hugging Face');
  if (e.status === 'stopped') return tr('Зупинено');
  if (e.status === 'error') return e.error || tr('Помилка');
  return '';
};
// сага запису - префікс його назви (story.groupOf)
const sagaId = (id) => { const m = /^(.+)_\d{4}-\d{2}-\d{2}_\d+$/.exec(String(id)); return m ? m[1] : 'video'; };
// як людина назвала б запис: дата й час з назви файлу, без службових імен
const LOC = () => ({ uk: 'uk-UA', ru: 'ru-RU', en: 'en-GB' }[I18N.lang()]);
function recWhen(id) {
  const e = EV.list.get(id), f = e ? e.source.split(/[\\/]/).pop() : '', m = /(20\d\d)[-_.](\d\d)[-_.](\d\d)(?:[\sT_-]+(\d\d)[-:.h](\d\d))?/.exec(f), k = /_(20\d\d)-(\d\d)-(\d\d)_(\d+)$/.exec(String(id)), x = m || k; if (!x) return String(id);
  const d = new Date(+x[1], x[2] - 1, +x[3]); if (isNaN(d) || d.getMonth() !== x[2] - 1) return String(id);
  const day = d.toLocaleDateString(LOC(), { day: 'numeric', month: 'long', ...(Math.abs(Date.now() - d) > 300 * 864e5 ? { year: 'numeric' } : {}) });
  return m && m[4] ? day + ', ' + m[4] + ':' + m[5] : k && +k[4] > 1 ? tr('{d}, запис {n}', { d: day, n: +k[4] }) : day;
}
const recTitle = (id) => { const g = ST.d && ST.d.story && ST.d.story.digests.find((x) => x.id === id); return (ST.d && ST.d.names && ST.d.names[id]) || (g && g.title) || ''; };   // своя назва, а якщо немає - та, що дала хроніка
const recDur = (sec) => { const m = Math.max(1, Math.round(sec / 60)), h = Math.floor(m / 60); return h ? tr('{h} год {m} хв', { h, m: m % 60 }) : tr('{m} хв', { m }); };
const withPrice = (t, c) => (c ? t + ' · ' + c : t);
const recMine = (e) => (e.logs || []).find((x) => x.id === evSlug(((ST.d && ST.d.todo) || {}).model));
const recBusy = (e) => ['queued', 'extracting', 'uploading', 'recognizing'].includes(e.status);
// стан запису одним рядком і одна дія для нього
function recState(e) {
  const t = (ST.d && ST.d.todo) || {}, mine = recMine(e), p = e.progress, u = e.upload || {}, cost = (sec) => (t.mode === 'openrouter' ? evPrice(t.model, sec) : null), sec = e.duration || 0;
  if (recBusy(e)) return { text: evStatus(e), busy: true, pct: e.status === 'uploading' && u.total ? (u.sent || 0) / u.total * 100 : p && p.total ? p.done / p.total * 100 : 0, act: 'stop', label: tr('Зупинити') };
  const full = mine && (mine.total == null || mine.done + mine.failed >= mine.total), left = mine && mine.total ? sec * (1 - mine.done / mine.total) : sec;
  if (e.status === 'error') return { text: e.error || tr('Помилка'), cls: 'bad', act: full ? 'resume' : 'recognize', label: withPrice(tr('Повторити'), full ? null : cost(left)) };
  if (mine && !full) return { text: tr('Зупинено: {a} хв з {b}', { a: mine.done, b: mine.total }), act: 'recognize', label: withPrice(tr('Продовжити'), cost(left)) };
  if (mine && mine.failed) return { text: tr('Подій: {n}', { n: mine.events }), sub: tr('Не розпізнано хвилин: {n}', { n: mine.failed }), cls: 'warn', act: 'recognize', label: withPrice(tr('Дорозпізнати'), cost(mine.failed * 60)) };
  if (mine) return { text: tr('Подій: {n}', { n: e.nEvents || mine.events }), act: 'view', label: tr('Відкрити') };
  if (e.status === 'stopped' && !e.prepared) return { text: tr('Зупинено'), act: 'resume', label: tr('Продовжити') };
  if (e.nEvents) return { text: tr('Подій: {n}', { n: e.nEvents }), sub: tr('журнал з файлу'), act: 'view', label: tr('Відкрити') };
  return { text: tr('Не розпізнано'), todo: true, act: 'recognize', label: withPrice(tr('Розпізнати'), cost(sec)) };
}
const againPrice = (e) => (ST.d.todo.mode === 'openrouter' ? evPrice(ST.d.todo.model, e.duration) : null);
const REC = { filter: 'all', sort: 'new' };
const recFiltered = (l) => l.filter((e) => REC.filter === 'all' || (REC.filter === 'bad' ? e.status === 'error' : recState(e).todo || recBusy(e)));
function renderEvs() {
  if (!ST.d || $('#evList .rec-ren')) return;   // саме пишуть назву - оновимо, коли допишуть
  const all = [...EV.list.values()].filter((e) => sagaId(e.id) === ST.g).sort((a, b) => a.id.localeCompare(b.id, 'en', { numeric: true }) * (REC.sort === 'new' ? -1 : 1)), sec = all.reduce((a, e) => a + (e.duration || 0), 0);
  const nTodo = all.filter((e) => recState(e).todo || recBusy(e)).length, nBad = all.filter((e) => e.status === 'error').length, many = all.length > 5 && (nTodo || nBad) && nTodo < all.length;
  if (!many || (REC.filter === 'bad' && !nBad)) REC.filter = 'all';
  $('#recSum').textContent = all.length ? [tr('Записів: {n}', { n: all.length }), sec ? recDur(sec) : null].filter(Boolean).join(' · ') : ''; $('#recSum').hidden = !!many;
  const chips = many ? [['all', tr('Усі: {n}', { n: all.length })], ['todo', tr('Не розпізнані: {n}', { n: nTodo })], nBad ? ['bad', tr('З помилкою: {n}', { n: nBad })] : null].filter(Boolean).map(([k, t]) => `<button type="button" class="chip${REC.filter === k ? ' on' : ''}" aria-pressed="${REC.filter === k}" data-f="${k}">${esc(t)}</button>`).join('') : '';
  if ($('#recFilter').innerHTML !== chips) $('#recFilter').innerHTML = chips; $('#recFilter').hidden = !many; $('#recSort').hidden = all.length < 3;
  patchList($('#evList'), recFiltered(all).map((e) => {
    const s = recState(e), title = recTitle(e.id), when = recWhen(e.id), cover = ST.d.covers && ST.d.covers[e.id], tc = (ST.d.tech || []).find((x) => x.id === e.id), ts = TC.state.get(e.id) || (tc && tc.state), main = (e.logs || []).find((x) => x.id === e.log);
    const sub = [title ? when : null, e.duration ? recDur(e.duration) : null].filter(Boolean).join(' · ');
    const notes = [s.sub ? `<small>${esc(s.sub)}</small>` : '',
      main && main.mixed && !s.busy ? `<small title="${esc(tr('Цей журнал складено версією 0.7.37 або 0.7.38: вона могла домислювати події.'))}">${esc(tr('Можливі вигадані події'))}</small><button type="button" class="link warn" data-ea="again">${esc(withPrice(tr('Розпізнати заново'), againPrice(e)))}</button>` : '',
      !tc || s.busy ? '' : ts && ts.busy ? `<small class="tc-line">${esc(techText(tc, ts))}</small>` : ts && ts.error ? `<small class="tc-line bad">${esc(techText(tc, ts))}</small>` : tc.clean ? `<button type="button" class="link tc-line" data-ea="yt-show">${esc(tr('Відео готове. Завантажити на YouTube'))}</button>` : tc.known && !tc.n ? '' : `<button type="button" class="link" data-ea="yt">${esc(withPrice(tr('Зібрати відео для YouTube'), tc.known ? null : techPrice([tc], ST.d.todo)))}</button>`].join('');
    return [e.id, `<div class="rec ev-card" data-id="${esc(e.id)}" data-status="${esc(e.status)}">
      <span class="rec-pic"${cover ? ` style="background-image:url(&quot;${esc(cover)}&quot;)"` : ''}>${cover ? '' : '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M8 5.5v13l10.5-6.5z" fill="currentColor"/></svg>'}</span>
      <div class="rec-t"><div class="rec-n" title="${esc(tr('Змінити назву. Так само зватиметься зібране відео'))}"><b data-ren>${esc(title || when)}</b><button type="button" data-ren aria-label="${esc(tr('Змінити назву'))}">✎</button></div><small>${esc(sub)}</small></div>
      <div class="rec-s ${s.cls || ''}"><span title="${esc(s.text)}">${esc(s.text)}</span>${s.busy ? `<div class="bar"><i style="width:${Math.round(s.pct)}%"></i></div>` : ''}${notes}</div>
      <button type="button" class="ghost" data-ea="${s.act}">${esc(s.label)}</button>
      <div class="more"><button type="button" class="icon-btn" data-ea="menu" aria-haspopup="menu" aria-expanded="false" aria-label="${esc(tr('Ще'))}">⋯</button></div></div>`];
  }), `<div class="ev-empty big"><b>${esc(tr('У цій сазі ще немає записів'))}</b><p>${esc(tr('Покладіть відео в папку саги або додайте їх кнопкою «Додати записи…».'))}</p></div>`);
}
// назва запису просто у списку: клац по ній - поле, Enter - зберегти, Esc - лишити як було
function recRename(id) {
  const row = () => $$('#evList .rec').find((r) => r.dataset.id === id), b = row()?.querySelector('.rec-n'); if (!b || b.hidden) return;
  const g = ST.g, was = recTitle(id), i = document.createElement('input'); let done = false;
  Object.assign(i, { type: 'text', className: 'rec-ren', maxLength: 100, value: was, placeholder: recWhen(id), spellcheck: false }); i.setAttribute('aria-label', tr('Назва запису'));
  // key - Enter: підтверджує і ту назву, яку дала хроніка
  const end = async (save, key) => {
    if (done) return; done = true; const name = i.value.trim(); i.remove(); b.hidden = false;
    if (save && (name !== was || (key && name && !(ST.d.names || {})[id]))) { const r = await api.call('ev:name', id, name).catch(() => ({})); if (!r.ok) toast(r.message || tr('Не вдалося змінити назву. Спробуйте ще раз.'), 'bad'); else if (ST.g === g && ST.d) { ST.d.names = { ...ST.d.names, [id]: r.name }; renderStory(); } }
    renderEvs(); if (key && document.activeElement === document.body) row()?.querySelector('button[data-ren]').focus();
  };
  i.addEventListener('keydown', (e) => { e.stopPropagation(); if (e.key === 'Enter') { e.preventDefault(); end(true, true); } else if (e.key === 'Escape') { e.preventDefault(); end(false, true); } });
  i.addEventListener('blur', () => end(true)); i.addEventListener('click', (e) => e.stopPropagation());
  b.hidden = true; b.after(i); i.focus(); i.select();
}
$('#evList').addEventListener('click', (e) => { const b = e.target.closest('.rec-n'); if (b) { e.stopImmediatePropagation(); recRename(b.closest('.rec').dataset.id); } }, true);
$('#recFilter').addEventListener('click', (e) => { const b = e.target.closest('[data-f]'); if (b) { REC.filter = b.dataset.f; renderEvs(); } });
$('#recSort').addEventListener('change', (e) => { REC.sort = e.target.value; try { localStorage.setItem('recSort', REC.sort); } catch { } renderEvs(); });
try { if (localStorage.getItem('recSort') === 'old') REC.sort = $('#recSort').value = 'old'; } catch { }
function recMenu(btn, e) {
  const t = ST.d.todo, mine = recMine(e), busy = recBusy(e), u = e.upload || {}, st = recState(e), has = !!(e.nEvents || mine);
  openMenu(btn, [(has || e.prepared) && st.act !== 'view' ? ['view', tr('Відкрити журнал')] : null, has ? ['tech', tr('Монтаж для YouTube')] : null,
    !busy && has && !mine && e.prepared ? ['recognize', withPrice(tr('Розпізнати'), againPrice(e))] : null,
    !busy && mine && st.act === 'view' ? ['again', withPrice(tr('Розпізнати заново'), againPrice(e))] : null,
    !busy && t.mode === 'server' && e.prepared && (!u.at || (e.aiAt && e.aiAt > u.at)) ? ['upload', tr('Завантажити на HF')] : null, u.url && u.at ? ['dataset', tr('Папка в датасеті')] : null,
    ['rename', tr('Змінити назву…')], ['reveal', tr('Показати відео в папці')], ['open', tr('Папка журналу')], ['facts', tr('Деталі')], busy ? null : ['remove', tr('Прибрати із саги'), 'danger']].filter(Boolean), (k) => recAct(k, e.id));
}
const recFacts = (e) => [[tr('Файл'), e.source], [tr('Тривалість'), e.duration ? fmtTime(e.duration) : '?'], e.frames ? [tr('Кадри'), e.frames + (e.bytes ? ', ' + fmtSize(e.bytes) : '')] : null,
  ...(e.logs || []).map((x) => [logName(x) + (x.id === e.log && e.logs.length > 1 ? ' (' + tr('основний') + ')' : ''), [tr('подій: {n}', { n: x.events }), x.usage && x.usage.cost ? '≈ $' + (x.usage.cost < 0.01 ? x.usage.cost.toFixed(4) : x.usage.cost.toFixed(2)) : x.usage && x.usage.prompt ? tr('{n} тис. токенів', { n: Math.round((x.usage.prompt + x.usage.completion) / 1000) }) : null].filter(Boolean).join(', ')]),
  [tr('Службове імʼя'), e.id]].filter(Boolean);
async function ytGo(id) { const r = await api.call('tech:youtube', id); if (!r.ok) return toast(r.message || tr('Помилка'), 'bad'); toast(r.text ? tr('Назву й короткий зміст скопійовано. Перетягніть файл з папки у вікно YouTube.') : tr('Перетягніть файл з папки у вікно YouTube.'), 'ok'); }
async function recAct(a, id) {
  const e = EV.list.get(id); if (!e) return;
  if (a === 'view') return openEvPlayer(id);
  if (a === 'rename') return recRename(id);
  if (a === 'tech') { await openEvPlayer(id); return evTab('tech'); }
  if (a === 'yt-show') return ytGo(id);
  if (a === 'yt') { const r = await api.call('tech:run', [id], { scan: true, build: true }); if (!r.ok) toast(r.message || tr('Помилка'), 'bad'); return; }
  if (a === 'facts') return ask(recTitle(id) || recWhen(id), recFacts(e), tr('Закрити'), { info: true });
  if (a === 'dataset') return api.call('open-external', e.upload.url);
  if (a === 'again') { const c = againPrice(e); if (!(await ask(tr('Розпізнати запис заново?'), tr('Модель ще раз подивиться весь запис: {w}. Теперішній журнал лишиться поруч, його можна буде порівняти з новим.', { w: recWhen(id) }) + ' ' + (c && /\d/.test(c) ? tr('Це коштуватиме {c}.', { c }) : ST.d.todo.mode === 'agy' ? tr('Це витратить частину ліміту вашої підписки.') : tr('Це платно.')), withPrice(tr('Розпізнати'), c)))) return; }
  if (a === 'upload') {   // перед завантаженням - розмір
    const p = await api.call('ev:upload-plan', id);
    if (!p.ok) return toast(p.message, 'bad');
    if (!p.files) { toast(tr('Усе вже є в датасеті.'), 'ok'); } else if (!(await ask(tr('Завантажити в приватний датасет?'), tr('Файлів: {n}, {s}.', { n: p.files, s: fmtSize(p.todo) }), tr('Завантажити')))) return;
  }
  const r = await api.call('ev:' + a, id);
  if (r && r.ok === false && r.message) toast(r.message, 'bad');
  if (a === 'remove') { const g = ST.g; EV.list.delete(id); renderEvs(); sagaReload(); toast(tr('Запис прибрано. Файли лишились на диску.'), '', { label: tr('Повернути'), run: async () => { const x = await api.call('ev:add', [e.source], g, { ai: false }); if (!x.ok) toast(x.message || tr('Помилка'), 'bad'); sagaReload(); } }); }
}
setInterval(() => { if (!$('#stView').hidden && [...EV.list.values()].some((e) => e.wait)) renderEvs(); }, 1000);
api.on('ev', (e) => {
  const was = EV.list.get(e.id);
  EV.list.set(e.id, e);
  if ($('#evView').hidden) return;
  if (!$('#stView').hidden && sagaId(e.id) === ST.g) renderEvs();
  if (!was || was.status !== e.status) { loadStCards(); sagaTools(e); }   // нове розпізнане відео - можна доповнити хроніку
});
const evAdded = (r) => { if (!r.ok) return toast(r.message || tr('Помилка'), 'bad'); toast(r.skipped ? tr('Додано: {n}. Уже були в списку: {m}.', { n: r.added, m: r.skipped }) : tr('Додано: {n}.', { n: r.added }), 'ok'); sagaReload(); };
$('#evPickFiles').addEventListener('click', async () => {
  const g = ST.g, paths = await api.call('ev:pick', 'files');
  if (paths && paths.length) evAdded(await api.call('ev:add', paths, g, { ai: false }));   // платне - лише окремою кнопкою з ціною
});
// ---- нова сага і зміна назви
const EV_PRICE = { 'google/gemini-4-carbon': 2.5, 'google/gemini-3.5-flash-lite': 0.15 };   // $ за годину відео, перевірено
const evPrice = (model, sec) => (!EV_PRICE[model] || sec == null ? tr('платно') : sec ? '≈ $' + (EV_PRICE[model] * sec / 3600).toFixed(EV_PRICE[model] * sec / 3600 < 1 ? 2 : EV_PRICE[model] * sec / 3600 < 10 ? 1 : 0) : null);
const SG = { p: null, id: null };
function sagaDialog(p, id) {
  Object.assign(SG, { p, id: id || null, named: !!id, ai: !!p.ai });
  $('#sagaTitle').textContent = id ? tr('Налаштування саги') : tr('Нова сага');
  $('#sagaSub').textContent = id ? p.folder || '' : `${p.folder} · ${tr('відео: {n}', { n: p.count })}, ${fmtSize(p.bytes)}`;
  const lang = p.language || '', ls = $('#sagaLang'); $$('[data-x]', ls).forEach((x) => x.remove()); if (![...ls.options].some((x) => x.value === lang)) { const x = new Option(lang, lang); x.dataset.x = 1; ls.add(x); }
  $('#sagaName').value = p.name || ''; $('#sagaGame').value = p.game || ''; $('#sagaHint').value = p.hint || ''; ls.value = lang;
  for (const x of [$('#sagaAiRow'), $('#sagaModelRow')]) x.hidden = !!id;
  for (const x of $$('#sagaAsk .sg-new')) x.hidden = false; $('#sagaAi').checked = !!p.ai;
  if (id) $('#sagaModelNote').textContent = tr('Модель: {m}. Змінити її в сазі не можна: для іншої моделі створіть ще одну сагу з тієї самої папки.', { m: p.model }) + ' ' + tr('Гра, мова й підказка діють для наступних розпізнавань.');
  else {   // цю папку вже мали й прибрали - пропонуємо повернути саме ту сагу
    const h = p.same.find((x) => x.hidden);
    $('#sagaWay').value = h ? (h.mode === 'server' ? 'server' : p.way === 'server' ? 'openrouter' : p.way) : p.way; $('#sagaModel').value = h ? h.model : p.models[p.way]; sagaWayInfo();
  }
  $('#sagaHide').hidden = !id; if (id) { $('#sagaOk').textContent = tr('Зберегти'); $('#sagaOk').disabled = false; } $('#sagaErr').hidden = true;
  $('#sagaAsk').hidden = false; $('#sagaName').focus(); $('#sagaName').select();
}
// що вийде з вибраним режимом і моделлю: чи все готово, скільки коштує, чи немає вже такої саги
let sagaWaySeq = 0;
async function sagaWayInfo() {
  const n = ++sagaWaySeq, w = $('#sagaWay').value; SG.way = null; sagaModelNote();
  const r = await api.call('way:default', w, false, $('#sagaModel').value.trim()).catch(() => null);
  if (n !== sagaWaySeq) return;
  SG.way = r && r.ok ? r : { families: [], ready: false };
  $('#sagaModels').innerHTML = (w === 'agy' && SG.way.families.length ? SG.way.families.map((f) => 'google/' + f) : ['google/gemini-4-carbon', 'google/gemini-3.5-flash-lite']).map((m) => `<option value="${esc(m)}"></option>`).join('');
  sagaModelNote();
}
function sagaModelNote() {
  const p = SG.p, way = $('#sagaWay').value, mode = way === 'server' ? 'server' : 'cloud', w = SG.way, m = $('#sagaModel').value.trim(), same = p.same, twins = same.filter((x) => x.model === m && x.mode === mode), twin = twins.find((x) => x.hidden) || twins[0], price = ['claude', 'openrouter'].includes(way) && EV_PRICE[m];
  const has = way !== 'agy' || !!(w && (w.ready || w.families.includes(m.split('/').pop()))), ready = !!(w && (way === 'agy' ? has && !w.step : w.ready));
  $('#sagaModelNote').textContent = twin ? (twin.hidden ? tr('Ви прибрали сагу «{n}» зі списку. Вона повернеться з усіма журналами, платити вдруге не треба.', { n: twin.name }) : tr('Така сага вже є: «{n}». Відкрию її.', { n: twin.name })) : [tr('Модель закріплюється за сагою назавжди, режим потім можна змінити.'), same.length ? tr('Для цієї папки вже є: {l}.', { l: same.map((x) => `«${x.name}» (${x.model.split('/').pop()})`).join(', ') }) : null].filter(Boolean).join(' ');
  $('#sagaAi').disabled = !ready; $('#sagaAi').checked = ready && SG.ai; $('#sagaAiRow').hidden = !!twin;
  for (const x of $$('#sagaAsk .sg-new')) x.hidden = !!twin;
  const nm = m.split('/').pop();
  $('#sagaAiText').textContent = !w ? tr('Перевіряю…') : !ready ? (way === 'agy' && w.families.length && !has ? tr('На вашому плані Google немає {m}. Є: {l}.', { m: nm, l: w.families.join(', ') }) : tr('Режим ще не налаштовано: створіть сагу, і вгорі буде наступний крок. Розпізнати події можна потім.')) : way === 'agy' ? tr('Одразу розпізнавати події ({m}, за підпискою Google)', { m: nm }) : price ? tr('Одразу розпізнавати події (платно: {m}, ≈ ${c} за годину відео)', { m: nm, c: price }) : tr('Одразу розпізнавати події (платно: {m})', { m: nm });
  $('#sagaOk').disabled = !w && !twin;   // поки перевіряємо режим, не знаємо, чи можна розпізнавати
  $('#sagaOk').textContent = !twin ? tr('Створити') : twin.hidden ? tr('Повернути') : tr('Відкрити');
  // друга сага з тієї ж папки: щоб назви не збіглись, додаємо модель
  if (!SG.named) $('#sagaName').value = twin ? twin.name : p.name + (same.length && m ? ` (${nm})` : '');
}
let sagaModelT = null;
$('#sagaModel').addEventListener('input', () => { SG.way = null; sagaModelNote(); clearTimeout(sagaModelT); sagaModelT = setTimeout(sagaWayInfo, 500); });
$('#sagaWay').addEventListener('change', () => { const w = $('#sagaWay').value; $('#sagaModel').value = SG.p.models[w]; sagaWayInfo(); });
$('#sagaAi').addEventListener('change', (e) => { SG.ai = e.target.checked; });
$('#sagaName').addEventListener('input', () => { SG.named = true; });
const sagaClose = () => { $('#sagaAsk').hidden = true; };
$('#sagaNew').addEventListener('click', async () => {
  const p = await api.call('saga:folder');
  if (!p.ok) { if (p.message) toast(p.message, 'bad'); return; }
  sagaDialog(p);
});
$('#sagaCancel').addEventListener('click', sagaClose);
$('#sagaAsk').addEventListener('mousedown', (e) => { if (e.target === $('#sagaAsk')) sagaClose(); });
document.addEventListener('keydown', (e) => { if ($('#sagaAsk').hidden || askDone) return; e.stopPropagation(); if (e.key === 'Escape') { e.preventDefault(); sagaClose(); } }, true);
$('#sagaForm').addEventListener('submit', async (e) => {
  e.preventDefault();
  if (!$('#sagaName').value.trim()) return $('#sagaName').focus();
  const v = { name: $('#sagaName').value, game: $('#sagaGame').value, language: $('#sagaLang').value, hint: $('#sagaHint').value };
  $('#sagaOk').disabled = true;
  const r = await (SG.id ? api.call('saga:edit', SG.id, v) : api.call('saga:create', { ...v, folder: SG.p.folder, way: $('#sagaWay').value, model: $('#sagaModel').value.trim(), ai: $('#sagaAi').checked && !$('#sagaAi').disabled })).catch((x) => ({ message: String(x.message || x) }));
  $('#sagaOk').disabled = false;
  if (!r.ok) { $('#sagaErr').hidden = false; $('#sagaErr').textContent = r.message || tr('Помилка'); return; }
  sagaClose(); await loadEvs();
  if (SG.id) return sagaReload();
  openSt(r.id);
  if (r.writing) toast(tr('Відео в папці ще записуються. Коли запис закінчиться, додайте їх кнопкою «Додати нові з папки».'));
  if (r.existing) toast(r.restored ? tr('Сагу повернуто з усіма журналами.') : tr('Сага для цієї папки вже є.'));
});
$('#sagaHide').addEventListener('click', async () => {
  if (!(await ask(tr('Прибрати сагу зі списку?'), tr('Файли, журнали й хроніка лишаться на диску. Щоб повернути, створіть сагу для тієї самої папки.'), tr('Прибрати'), { danger: true }))) return;
  const r = await api.call('saga:hide', SG.id);
  if (!r.ok) { $('#sagaErr').hidden = false; $('#sagaErr').textContent = r.message || tr('Помилка'); return; }
  sagaClose(); $('#stBack').click();
});
$('#sagaEdit').addEventListener('click', () => sagaDialog({ ...ST.d.saga, name: ST.d.name, model: ST.d.todo.model }, ST.g));
$('#sagaFolder').addEventListener('click', () => api.call('saga:open-folder', ST.g));
async function sagaReload() { await loadEvs(); if (ST.g && !$('#stView').hidden) await openSt(ST.g, true); }
// кнопки над списком відео: нове з папки і те, чого вибрана модель ще не дивилась
let sagaT = null;
function sagaTools(e) {
  if (e) {   // запис змінив стан - оновимо лічильники трохи згодом, одним запитом
    if ($('#stView').hidden || sagaId(e.id) !== ST.g) return;
    clearTimeout(sagaT); sagaT = setTimeout(async () => { const g = ST.g, d = await api.call('st:get', g); if (d && d.ok && ST.g === g && !$('#stView').hidden) { Object.assign(ST.d, { tech: d.tech, newFiles: d.newFiles, todo: d.todo, ready: d.ready, waiting: d.waiting, fresh: d.fresh, frames: d.frames, covers: d.covers }); renderEvs(); sagaTools(); if (!$('#stStory').contains(document.activeElement)) renderStory(); } }, 600);
    return;
  }
  const d = ST.d, t = d.todo, make = techTodo(d), o = (S.offers || []).find((x) => x.id === ST.g);
  // один наступний крок: нові файли -> розпізнати -> хроніка
  const step = d.newFiles && o ? 'add' : t.n ? 'rec' : d.ready.length && (!d.story || d.fresh) && !(d.state && d.state.busy) ? 'tell' : d.newFiles ? 'add' : null;   // відкладені «Пізніше» - в останню чергу
  $('#sagaNext').hidden = !step; $('#sagaAddNew').hidden = step !== 'add'; $('#sagaRec').hidden = step !== 'rec'; $('#sagaTell').hidden = step !== 'tell';
  const oc = o ? usd(flowNum(o.sec, o)) : null, fc = usd(flowNum(t.sec, { ...t, way: d.way, story: !!d.story, fresh: d.fresh }));
  $('#sagaNextText').textContent = step === 'add' ? (o ? tr('Нових записів у папці: {n}, {d}.', { n: o.n, d: recDur(o.sec) }) + ' ' + flowText(!!d.story) : tr('Нових записів у папці: {n}', { n: d.newFiles })) : step === 'rec' ? tr('Не розпізнано записів: {n}.', { n: t.n }) + ' ' + flowText(!!d.story) : step === 'tell' ? (d.story ? tr('Хроніка ще не знає про нові записи: {n}', { n: d.fresh }) : tr('Усі записи розпізнано. Можна скласти хроніку.')) : '';
  $('#sagaAddNew').textContent = o ? withPrice(tr('Обробити'), oc) : tr('Додати'); $('#sagaAddNew').dataset.offer1 = o ? JSON.stringify(o.files) : '';
  $('#sagaRec').textContent = withPrice(tr('Обробити'), fc ? (t.unknown && /\d/.test(fc) ? tr('від') + ' ' : '') + fc : null);
  $('#sagaTell').textContent = withPrice(d.story ? tr('Дописати хроніку') : tr('Скласти хроніку'), storyPrice(d, d.story ? d.fresh : d.ready.length));
  $('#sagaClean').hidden = !make.length; $('#sagaClean').textContent = tr('Зібрати відео для YouTube: {n}…', { n: make.length });
  $('#sagaFolder').hidden = !d.saga.folder; $('#sagaFolder').title = d.saga.folder || ''; $('#sagaFolder').disabled = !d.saga.folderOk;
}
// скільки коштує хроніка: ≈ $0.2 за запис моделлю рівня Gemini Carbon; за підпискою - нічого
const TEXT_MODELS = [['anthropic/claude-opus-5.6', 1], ['anthropic/claude-fable-5.2', 2], ['openai/gpt-6.3-astra', 2], ['google/gemini-4-carbon', 1]];   // $ відносно Carbon, з цін OpenRouter
// «Обробити»: подивитись запис, знайти технічне (не більше п'ятої частини запису) і дописати хроніку
const textK = (t) => (t.mode !== 'openrouter' || t.way !== 'openrouter' ? 0 : (TEXT_MODELS.find((m) => m[0] === (t.textModel || t.model)) || [0, NaN])[1]);   // NaN - ціни не знаємо
const flowNum = (sec, t) => { if (t.mode !== 'openrouter') return 0; const k = EV_PRICE[t.model] || NaN; return k * (sec + Math.min(sec, Math.max(240, sec * 0.2))) / 3600 + (t.story ? textK(t) * 0.2 * ((t.n || 1) + (t.fresh || 0)) : 0); };
const usd = (x) => (Number.isNaN(x) ? tr('платно') : x ? '≈ $' + x.toFixed(x < 1 ? 2 : x < 10 ? 1 : 0) : null);
const flowText = (story) => (story ? tr('Розпізнаю, зберу відео для YouTube і допишу хроніку.') : tr('Розпізнаю і зберу відео для YouTube.'));
function storyPrice(d, n) { return n ? usd(textK({ ...d.todo, way: d.way }) * 0.2 * n) : null; }
$('#sagaTell').addEventListener('click', () => { stTab('story'); $('#stBuild').click(); });
$('#sagaAddNew').addEventListener('click', async (e) => {
  const b = e.currentTarget; b.disabled = true;
  evAdded(b.dataset.offer1 ? await api.call('saga:offer', ST.g, 'go', JSON.parse(b.dataset.offer1)) : await api.call('saga:add-new', ST.g, { ai: false }));
  b.disabled = false;
});
$('#sagaRec').addEventListener('click', async () => {
  const t = ST.d.todo, c = usd(flowNum(t.sec, { ...t, way: ST.d.way, story: !!ST.d.story, fresh: ST.d.fresh }));
  if (!(await ask(tr('Обробити записів: {n}?', { n: t.n }), flowText(!!ST.d.story) + ' ' + tr('Дивитиметься {m}.', { m: niceModel(t.model) }) + (c ? ' ' + (/\d/.test(c) ? tr('Це коштуватиме {c}.', { c }) : tr('Це платно.')) : t.mode === 'agy' ? ' ' + tr('Це витратить частину ліміту вашої підписки.') : '') + (t.unknown ? ' ' + tr('Довжина ще невідома для {n} відео, тож вийде більше.', { n: t.unknown }) : ''), withPrice(tr('Обробити'), c)))) return;
  const r = await api.call('saga:recognize', ST.g, t.ids, true);
  if (!r.ok) return toast(r.message, 'bad');
  sagaReload();
});
// записи без свіжої чистої копії; де технічного немає - копія не потрібна
const techTodo = (d) => (d.tech || []).filter((x) => !x.clean && (!x.known || x.n) && !(TC.state.get(x.id) || x.state || {}).busy);
$('#sagaClean').addEventListener('click', async () => {
  const d = ST.d, make = techTodo(d), blind = make.filter((x) => !x.known);
  if (!(await ask(tr('Зібрати відео для YouTube: {n}?', { n: make.length }), tr('Копії записів без меню, робочого столу й вильотів. Оригінали не змінюються.') + (blind.length ? ' ' + techAsk(blind, d.todo) : ''), withPrice(tr('Зібрати'), blind.length ? techPrice(blind, d.todo) : null)))) return;
  const r = await api.call('tech:run', make.map((x) => x.id), { scan: true, build: true });
  if (!r.ok) toast(r.message || tr('Помилка'), 'bad');
});
$('#evRoot').addEventListener('click', () => api.call('ev:open-root'));
for (const [sel, key, fn] of [['#evInterval', 'evInterval', (el) => Number(el.value)], ['#evUpload', 'evUpload', (el) => el.checked], ['#evRepo', 'evRepo', (el) => el.value.trim()],
  ['#evAiModel', 'evAiModel', (el) => el.value.trim()],
  ['#evAiServerUrl', 'evAiServerUrl', (el) => el.value.trim()], ['#evAiServerModel', 'evAiServerModel', (el) => el.value.trim()]]) {
  $(sel).addEventListener('change', async (e) => {
    const v = fn(e.target);
    await saveSetting({ [key]: v });
    if (key !== 'evAiServerUrl') return;
    // програма приймає лише https (http - тільки в локальній мережі); ключі - окремо для кожної адреси
    $('#evAiServerUrl').value = S.settings.evAiServerUrl || '';
    const st = $('#evAiSKeyStatus');
    if (v && !S.settings.evAiServerUrl) { st.className = 'bad'; st.textContent = tr('Потрібна адреса https:// (http - лише для сервера в локальній мережі).'); }
    else { st.className = ''; st.textContent = ''; }
    const r = await api.call('ev:list');
    $('#evAiSKey').placeholder = r && r.aiServerKeySet ? tr('Збережено. Вставте новий, щоб замінити') : '';
    renderEvs();
  });
}
$('#evWay').addEventListener('change', async (e) => { await saveSetting({ way: e.target.value }); evWay(e.target.value); });
$('#evTokenSave').addEventListener('click', async () => {
  const st = $('#evTokenStatus');
  st.className = ''; st.textContent = tr('Перевіряю…');
  const r = await api.call('hf:set-token', $('#evToken').value);
  st.className = r.ok ? 'ok' : 'bad'; st.textContent = r.message;
  if (r.ok) { $('#evToken').value = ''; $('#evToken').placeholder = tr('Збережено. Вставте новий, щоб замінити'); }
});
for (const [btn, input, status, mode] of [['#evAiKeySave', '#evAiKey', '#evAiKeyStatus', 'openrouter'], ['#evAiSKeySave', '#evAiSKey', '#evAiSKeyStatus', 'server']]) {
  $(btn).addEventListener('click', async () => {
    const st = $(status);
    st.className = ''; st.textContent = tr('Перевіряю…');
    const r = await api.call('ai:set-key', { key: $(input).value, mode });
    st.className = r.ok ? 'ok' : 'bad'; st.textContent = r.message;
    if (r.ok) { $(input).value = ''; $(input).placeholder = tr('Збережено. Вставте новий, щоб замінити'); if (!$('#stView').hidden) wayCheck(true); }
  });
}
$('#evList').addEventListener('click', (e) => {
  const card = e.target.closest('.ev-card'), b = e.target.closest('[data-ea]'); if (!card) return;
  const x = EV.list.get(card.dataset.id); if (!x) return;
  if (b) return b.dataset.ea === 'menu' ? recMenu(b, x) : recAct(b.dataset.ea, x.id);
  if (!e.target.closest('.more') && (x.nEvents || recMine(x))) openEvPlayer(x.id);   // увесь рядок - кнопка, коли є що показати
});

// перегляд журналу: відео зліва, події справа; клік - перемотка на початок події
const msTime = (ms) => fmtTime(Math.floor(ms / 1000));
// коротка назва журналу: модель без видавця
const logName = (x) => (/^imported/.test(x.id) ? tr('З файлу') + (x.model ? ': ' + x.model.split('/').pop() : '') : /^hugging-face/.test(x.id) ? 'Hugging Face' : niceModel(x.model || x.id) + (/-old(-\d+)?$/.test(x.id) ? ' (' + tr('попередній') + ')' : ''));
const niceModel = (m) => String(m || '').split('/').pop().replace(/:.*$/, '').split('-').map((w) => (/^gpt$/i.test(w) ? 'GPT' : w.charAt(0).toUpperCase() + w.slice(1))).join(' ');
const evSlug = (m) => String(m || '').replace(/[^\w.-]+/g, '_').slice(0, 80);
function renderEvLogs() {
  const r = EV.data, list = (r && r.logs) || [];
  $('#evLogs').hidden = list.length < 2; $('#evLogSave').hidden = !list.length; $('#evExport').hidden = !(r && r.events);
  $('#evLog').innerHTML = list.map((x) => `<option value="${esc(x.id)}">${esc([logName(x) + (x.id === r.main ? ' (' + tr('основний') + ')' : ''), tr('подій: {n}', { n: x.events }), x.total && x.done < x.total ? tr('{a} хв з {b}', { a: x.done, b: x.total }) : null].filter(Boolean).join(', '))}</option>`).join('');
  $('#evLog').value = r && r.log ? r.log : '';
  // журнал іншої моделі основним не робимо: у саги модель одна. Можна - журнали з файлу чи Hugging Face і повернути свій
  const own = r && (r.log === evSlug(((ST.d || {}).todo || {}).model) || /^(imported|hugging-face)/.test(r.log || ''));
  $('#evLogDel').hidden = !r || r.log === r.main; $('#evMain').hidden = $('#evLogDel').hidden || !own;
}
async function openEvPlayer(id, refresh, log) {
  const r = await api.call('ev:events', id, { refresh: !!refresh, log });
  if (!r || !r.ok) return toast(tr('Не вдалося відкрити'), 'bad');
  EV.cur = id; EV.data = r; EV.tags = new Set();
  const tt = recTitle(id); $('#evTitle').textContent = tt ? `${tt} · ${recWhen(id)}` : recWhen(id); $('#evTitle').title = id; $('#evFind').value = '';
  const v = $('#evVideo');
  if (v.dataset.src !== r.video) { v.src = r.video; v.dataset.src = r.video; }
  $('#evPlayer').hidden = false;
  if (r.missing) toast(tr('У датасеті ще немає events.json для цього відео.'));
  renderEvLogs(); renderEvEvents();
  if (TC.saveT) await techSave();
  if (TC.id !== id) { TC.id = id; TC.items = []; TC.d = null; evTab('events'); }
  techLoad(id);
}
// ---- технічні моменти: що вирізати з копії для YouTube
const TC = { id: null, d: null, items: [], state: new Map(), saveT: null };
const TC_KIND = { launch: 'запуск гри', menu: 'головне меню', loading: 'завантаження', desktop: 'робочий стіл', crash: 'виліт', exit: 'закриття гри', other: 'інше' };   // i18n-keys
const tcKind = (k) => tr(TC_KIND[k] || TC_KIND.other);   // i18n-keys
const tcMs = (ms) => { const d = Math.floor(ms / 100) % 10; return msTime(ms) + (d ? '.' + d : ''); };
const tcDur = (ms) => { const s = Math.round(ms / 1000); return s < 60 ? tr('{n} с', { n: s }) : tr('{m} хв {s} с', { m: Math.floor(s / 60), s: s % 60 }); };
const techBusyText = (s) => (s.wait && s.wait > Date.now() ? tr('Сервіс зайнятий, чекаю {n} с…', { n: Math.ceil((s.wait - Date.now()) / 1000) }) : { queued: tr('У черзі'), read: tr('Читаю журнал: де могло бути щось технічне…'), scan: tr('Модель передивляється підозрілі хвилини: {a} з {b}', { a: s.done, b: s.total }), build: tr('Збираю відео для YouTube: {p}%', { p: s.done }) }[s.stage] || tr('Обробляю…'));
const techText = (t, s) => (s && s.busy ? techBusyText(s) : s && s.error ? tr('Відео для YouTube: {e}', { e: s.error }) : t.clean ? tr('Відео для YouTube готове, вирізано {d}', { d: tcDur(t.ms) }) : !t.known ? tr('Технічні моменти ще не шукали') : t.n ? tr('Технічних моментів: {n}, разом {d}', { n: t.n, d: tcDur(t.ms) }) : tr('Технічних моментів немає'));
const techPrice = (list, t) => (t.mode === 'openrouter' ? evPrice(t.model, list.reduce((a, x) => a + Math.min(x.sec, Math.max(240, x.sec * 0.2)), 0)) : null);
function techAsk(list, t) {
  // модель дивиться не все: початок, кінець і підозрілі хвилини
  const c = techPrice(list, t);
  return tr('Записів, де технічні моменти ще не шукали: {n}. Модель передивиться лише початок, кінець і підозрілі хвилини.', { n: list.length }) + ' ' + (c && /\d/.test(c) ? tr('Це коштуватиме приблизно {c}.', { c }) : t.mode === 'agy' ? tr('Це витратить частину ліміту вашої підписки.') : tr('Це платно.'));
}
function evTab(t) { tabsOn($('#evTabs'), 'v', t); $('#evPaneEvents').hidden = t !== 'events'; $('#evPaneTech').hidden = t !== 'tech'; }
$('#evTabs').addEventListener('click', (e) => { const b = e.target.closest('[data-v]'); if (b) evTab(b.dataset.v); });
async function techLoad(id) {
  const r = await api.call('tech:get', id);
  if (!r.ok || EV.cur !== id || TC.id !== id || TC.saveT) return;   // за цей час відкрили інший запис або правлять список
  TC.d = r; TC.items = r.items; if (r.state) TC.state.set(id, r.state); renderTech();
}
async function techSave() {
  clearTimeout(TC.saveT); TC.saveT = null;
  const id = TC.id, r = await api.call('tech:save', id, TC.items);
  if (r.ok && TC.d && TC.id === id) { if (TC.d.clean) TC.d.clean.fresh = r.fresh; renderTechFoot(); }
  if (r.ok) sagaTools({ id });
}
function techEdited() { TC.items.sort((a, b) => a.s - b.s); renderTech(); clearTimeout(TC.saveT); TC.saveT = setTimeout(techSave, 400); }
function renderTech() {
  const d = TC.d; if (!d) return;
  $('#tcCount').textContent = TC.items.filter((x) => x.on !== false).length || '';
  $('#tcList').innerHTML = TC.items.map((x, i) => `<div class="tc-it${x.on === false ? ' off' : ''}" data-i="${i}">
      <label class="tc-top"><input type="checkbox" data-tc="on"${x.on === false ? '' : ' checked'}><b>${esc(tcKind(x.kind))}</b><span class="tm">${tcMs(x.s)}–${tcMs(x.e)}</span><span class="tc-d">${esc(tcDur(x.e - x.s))}</span></label>
      <div class="tc-row"><button type="button" class="ghost" data-tc="play">${tr('Подивитись')}</button>
        <span>${tr('початок')} <button type="button" data-tc="s-" aria-label="${esc(tr('Початок раніше на секунду'))}">−</button><button type="button" data-tc="s+" aria-label="${esc(tr('Початок пізніше на секунду'))}">+</button><button type="button" data-tc="s=" title="${esc(tr('Поставити початок там, де зараз відео'))}">${tr('тут')}</button></span>
        <span>${tr('кінець')} <button type="button" data-tc="e-" aria-label="${esc(tr('Кінець раніше на секунду'))}">−</button><button type="button" data-tc="e+" aria-label="${esc(tr('Кінець пізніше на секунду'))}">+</button><button type="button" data-tc="e=" title="${esc(tr('Поставити кінець там, де зараз відео'))}">${tr('тут')}</button></span></div></div>`).join('')
    || `<div class="ev-empty">${esc(d.partial ? tr('Запис ще не розпізнано до кінця, тож технічні моменти показано не всі.') : d.known ? tr('Технічних моментів немає. Якщо якийсь пропущено, відкрийте його у відео й натисніть «Додати тут».') : tr('Тут буде те, що варто вирізати перед публікацією: головне меню, робочий стіл, вильоти. Модель знайде це сама, або додайте вручну.'))}</div>`;
  if (TC.items.length && !d.known) $('#tcList').insertAdjacentHTML('afterbegin', `<div class="tc-note">${esc(d.partial ? tr('Запис ще не розпізнано до кінця, тож технічні моменти показано не всі.') : tr('Модель перевірила ще не весь запис.'))}</div>`);
  renderTechFoot();
}
function renderTechFoot() {
  const d = TC.d, s = TC.state.get(TC.id) || {}, on = TC.items.filter((x) => x.on !== false), ms = on.reduce((a, x) => a + x.e - x.s, 0), c = d.clean;
  $('#tcFind').hidden = d.known || d.partial || s.busy; $('#tcFind').textContent = withPrice(tr('Знайти'), techPrice([{ sec: d.sec }], d)); $('#tcAdd').disabled = !!s.busy; $('#tcList').inert = !!s.busy;
  $('#tcInfo').textContent = s.busy ? techBusyText(s) : s.error ? s.error : c && c.fresh ? tr('Готово: {f}', { f: c.name }) : on.length ? tr('Вирізати {d}. Оригінал не зміниться.', { d: tcDur(ms) }) : '';
  $('#tcInfo').className = !s.busy && s.error ? 'bad' : '';
  $('#tcBar').parentNode.hidden = !s.busy; $('#tcBar').style.width = (s.total ? Math.round(s.done / s.total * 100) : 3) + '%';
  $('#tcStop').hidden = !s.busy; $('#tcBuild').hidden = !!s.busy || !on.length || !!(c && c.fresh); $('#tcBuild').textContent = c ? tr('Зібрати заново') : tr('Зібрати відео');
  $('#tcShow').hidden = $('#tcYt').hidden = !!s.busy || !(c && c.fresh);
}
$('#tcList').addEventListener('change', (e) => { if (e.target.dataset.tc === 'on') { TC.items[e.target.closest('.tc-it').dataset.i].on = e.target.checked; techEdited(); } });
$('#tcList').addEventListener('click', (e) => {
  const b = e.target.closest('button[data-tc]'); if (!b) return;
  const x = TC.items[b.closest('.tc-it').dataset.i], v = $('#evVideo'), a = b.dataset.tc, now = Math.round(v.currentTime * 1000), max = TC.d.duration || Infinity;
  if (a === 'play') { v.currentTime = Math.max(0, x.s - 2000) / 1000; v.play().catch(() => {}); return; }
  const k = a[0], to = a[1] === '=' ? now : x[k] + (a[1] === '+' ? 1000 : -1000), val = Math.max(0, Math.min(max, to));
  if (k === 's' ? val > x.e - 200 : val < x.s + 200) return toast(tr('Кінець має бути пізніше за початок.'), 'bad');
  x[k] = val; if (a[1] !== '=') { v.pause(); v.currentTime = val / 1000; }   // видно, куди потрапив край
  techEdited();
});
$('#tcAdd').addEventListener('click', () => { if (!TC.d) return; const s = Math.round($('#evVideo').currentTime * 1000), e = Math.min(TC.d.duration || Infinity, s + 10e3); if (e - s < 200) return; TC.items.push({ s, e, kind: 'other', on: true }); techEdited(); });
$('#tcFind').addEventListener('click', async () => { if (!TC.d) return; const r = await api.call('tech:run', [TC.id], { scan: true }); if (!r.ok) toast(r.message, 'bad'); });
$('#tcBuild').addEventListener('click', async () => {
  if (!TC.d.known && !(await ask(tr('Зібрати відео для YouTube?'), tr('Модель перевірила ще не весь запис. Вирізано буде лише те, що є у списку.'), tr('Зібрати')))) return;
  if (TC.saveT) await techSave(); const r = await api.call('tech:run', [TC.id], { build: true }); if (!r.ok) toast(r.message, 'bad'); });
$('#tcStop').addEventListener('click', () => api.call('tech:stop', TC.id));
$('#tcYt').addEventListener('click', () => ytGo(TC.id));
$('#tcShow').addEventListener('click', () => api.call('tech:show', TC.id));
api.on('tech', (s) => {
  TC.state.set(s.id, s);
  if (EV.cur === s.id && TC.id === s.id && TC.d) { if (s.busy) renderTechFoot(); else techLoad(s.id); }
  if (!$('#stView').hidden && sagaId(s.id) === ST.g) { renderEvs(); if (!s.busy || s.stage === 'queued') sagaTools({ id: s.id }); }
  if (!s.busy && s.result === 'none') toast(tr('Технічних моментів немає, вирізати нічого.'));
  if (!s.busy && s.result === 'built') toast(tr('Відео для YouTube готове.'), 'ok');
});
// картинки ще немає на диску - порожнє місце замість зламаного значка
document.addEventListener('error', (e) => { if (e.target.tagName === 'IMG' && e.target.closest('.ev-ev, .mx-th')) e.target.style.visibility = 'hidden'; }, true);
function renderEvEvents() {
  const r = EV.data;
  const box = $('#evEvents');
  if (!r || !r.events) {
    $('#evTags').innerHTML = '';
    box.innerHTML = `<div class="ev-empty">${esc(tr('Журналу ще немає: цей запис не розпізнано.'))}</div>`;
    return;
  }
  const all = [...new Set(r.events.flatMap((x) => x.tags))].sort();
  $('#evTags').innerHTML = all.map((t) => `<button type="button" data-tag="${esc(t)}" aria-pressed="${EV.tags.has(t)}">${esc(tagName(t))}</button>`).join('');
  box.innerHTML = shownEvents().map((x) => `<button type="button" class="ev-ev" data-t="${x.t_start_ms}">
      ${x.frame ? `<img loading="lazy" src="${esc(r.frameBase + x.frame)}" alt="">` : '<span></span>'}
      <span><span class="tm">${msTime(x.t_start_ms)}</span>${x.location ? ` <span class="loc">${esc(x.location)}</span>` : ''}${x.importance > 2 ? ` <span class="imp" title="${esc(tr('важливість') + ' ' + x.importance)}">${'★'.repeat(x.importance)}</span>` : ''}
      <div class="sum">${esc(x.summary || '')}</div>
      <div class="xtra"><div class="meta">${esc([x.t_end_ms != null ? msTime(x.t_start_ms) + '–' + msTime(x.t_end_ms) : null, x.tags.map(tagName).join(', ') || null, x.hp && x.hp !== 'high' ? tr('здоровʼя') + ': ' + hpName(x.hp) : null].filter(Boolean).join(' · '))}</div>
      ${x.heard ? `<div class="meta">${esc(tr('Чути: {t}', { t: x.heard }))}</div>` : ''}
      ${x.text_seen ? `<div class="meta">${esc(tr('На екрані: {t}', { t: x.text_seen }))}</div>` : ''}</div></span></button>`).join('')
    || `<div class="ev-empty">${esc(tr('Немає подій з такими фільтрами.'))}</div>`;
}
const TAG_NAME = { combat: 'бій', mutants: 'мутанти', humans: 'люди', loot: 'здобич', trade: 'торгівля', dialog: 'діалог', pda_task: 'завдання', travel: 'дорога', rest: 'відпочинок', emission: 'викид', low_hp: 'мало здоровʼя', repair: 'ремонт', stash: 'схованка' };   // i18n-keys
const tagName = (t) => (TAG_NAME[t] ? tr(TAG_NAME[t]) : t);   // i18n-keys
const HP_NAME = { high: 'добре', mid: 'середнє', low: 'мало', critical: 'на межі' };   // i18n-keys
const hpName = (h) => (HP_NAME[h] ? tr(HP_NAME[h]) : h);   // i18n-keys
// події з урахуванням фільтрів і пошуку
function shownEvents() {
  const min = Number($('#evImp').value) || 0, q = $('#evFind').value.trim().toLowerCase();
  return EV.data.events.filter((x) => (!min || (x.importance || 0) >= min) && (!EV.tags.size || x.tags.some((t) => EV.tags.has(t))) && (!q || [x.summary, x.location, x.heard, x.text_seen].some((t) => t && String(t).toLowerCase().includes(q))));
}
$('#evFind').addEventListener('input', renderEvEvents);
$('#evEvents').addEventListener('click', (e) => {
  const b = e.target.closest('.ev-ev');
  if (!b) return;
  for (const x of $$('#evEvents .ev-ev.on')) x.classList.remove('on');
  b.classList.add('on');
  const v = $('#evVideo');
  v.currentTime = Number(b.dataset.t) / 1000;
  v.play().catch(() => {});
});
$('#evTags').addEventListener('click', (e) => {
  const b = e.target.closest('[data-tag]');
  if (!b) return;
  const t = b.dataset.tag;
  if (EV.tags.has(t)) EV.tags.delete(t); else EV.tags.add(t);
  renderEvEvents();
});
$('#evImp').addEventListener('change', renderEvEvents);
$('#evBack').addEventListener('click', () => { if (TC.saveT) techSave(); const v = $('#evVideo'); v.pause(); v.removeAttribute('src'); v.dataset.src = ''; v.load(); $('#evPlayer').hidden = true; EV.cur = null; });
$('#evRefresh').addEventListener('click', () => EV.cur && openEvPlayer(EV.cur, true));
$('#evImport').addEventListener('click', async () => {
  if (!EV.cur) return;
  const r = await api.call('ev:import-events', EV.cur);
  if (r.ok) openEvPlayer(EV.cur, false, r.log); else if (r.message) toast(r.message, 'bad');
});
// інший журнал того самого запису: відео лишається на тому ж місці - зручно порівнювати моделі
$('#evLog').addEventListener('change', (e) => openEvPlayer(EV.cur, false, e.target.value));
$('#evMain').addEventListener('click', async () => {
  const id = EV.cur, log = EV.data.log, name = logName(EV.data.logs.find((x) => x.id === log) || { id: log });
  let r = await api.call('ev:log-main', id, log);
  if (r.ok && r.rest && await ask(tr('Зробити основним і в інших записах?'), tr('Журнал «{m}» є ще в записах: {n}.', { m: name, n: r.rest }), tr('Зробити основним'))) r = await api.call('ev:log-main', id, log, true);
  if (r.ok) { toast(tr('Основний журнал: {m}. Хроніку можна оновити.', { m: name }), 'ok'); openEvPlayer(id, false, log); }
});
$('#evLogSave').addEventListener('click', async () => { const r = await api.call('ev:log-save', EV.cur, EV.data.log); if (r.ok) toast(tr('Збережено: {f}', { f: r.path }), 'ok'); });
$('#evLogDel').addEventListener('click', async () => {
  const x = EV.data.logs.find((y) => y.id === EV.data.log);
  if (!x || !(await ask(tr('Видалити журнал «{m}»?', { m: logName(x) }), tr('Повернути його не можна. Щоб мати такий знову, запис доведеться розпізнати ще раз.'), tr('Видалити'), { danger: true }))) return;
  const r = await api.call('ev:log-del', EV.cur, x.id);
  if (r.ok) openEvPlayer(EV.cur); else if (r.message) toast(r.message, 'bad');
});
// Markdown для роботи над сценарієм: ті події, що зараз видно (з урахуванням фільтрів)
$('#evExport').addEventListener('click', async () => {
  const r = EV.data;
  if (!r || !r.events) return toast(tr('Журналу ще немає.'), 'bad');
  const shown = shownEvents();
  const lines = [`# ${$('#evTitle').textContent}`, '', r.model ? `${tr('Модель')}: ${r.model}` : '', ''];
  for (const x of shown) {
    lines.push(`## ${msTime(x.t_start_ms)}${x.t_end_ms != null ? '–' + msTime(x.t_end_ms) : ''}${x.location ? ' · ' + x.location : ''}`);
    if (x.summary) lines.push('', x.summary);
    const meta = [x.importance ? `${tr('важливість')} ${x.importance}` : null, x.tags.length ? x.tags.join(', ') : null, x.hp ? 'HP: ' + x.hp : null].filter(Boolean).join('; ');
    if (meta) lines.push('', `_${meta}_`);
    if (x.heard) lines.push('', `🔊 ${x.heard}`);
    if (x.text_seen) lines.push('', `> ${x.text_seen.replace(/\n/g, '\n> ')}`);
    lines.push('');
  }
  const out = await api.call('ev:export-md', EV.cur, lines.join('\n'));
  if (out.ok) toast(tr('Збережено: {f}', { f: out.path }), 'ok');
});

// ---------------------------------------------------------------- проходження: хроніка, Shorts, розмова
const ST = { g: null, d: null, tab: 'story', cards: [], asking: new Map(), playing: null, seq: 0, open: 0 };
async function loadStCards() {
  const r = await api.call('st:list');
  if (!r || !r.ok) return;
  ST.cards = r.list;
  renderStCards();
}
const stTaskText = (s) => {
  if (!s) return '';
  if (s.wait) return tr('Сервіс розпізнавання не відповідає. Повторю за {s} с', { s: Math.max(0, Math.round((s.wait - Date.now()) / 1000)) });
  const usd = s.usage && s.usage.cost ? ', ≈ $' + s.usage.cost.toFixed(2) : '';
  if (s.stage === 'digest') return tr('Читаю журнали: {a} з {b}', { a: s.done + 1, b: s.total - 1 }) + usd;
  if (s.stage === 'overall') return tr('Складаю загальну історію…') + usd;
  if (s.stage === 'refine') return (s.total ? tr('Передивляюсь кліпи: {a} з {b}', { a: s.done, b: s.total }) : tr('Передивляюсь кліпи…')) + usd;
  if (s.stage === 'shorts') return tr('Вибираю моменти для Shorts…') + usd;
  if (s.stage === 'find') return tr('Шукаю в журналах…') + usd;
  if (s.stage === 'look') return tr('Дивлюсь відео: місце {a} з {b}', { a: Math.min(s.total, s.done + 1), b: s.total }) + usd;
  if (s.stage === 'sound') return tr('Додаю звук: {p}%', { p: s.done || 0 });
  if (s.stage === 'short' && s.total === 100) return tr('Збираю відео: {p}%', { p: s.done || 0 });
  if (s.stage === 'short') return tr('Збираю Shorts: {a} з {b}', { a: Math.min(s.total / 100, Math.floor(s.done / 100) + 1), b: s.total / 100 });
  return tr('Готую…');
};
function renderStCards() {
  patchList($('#stCards'), ST.cards.map((c) => {
    const s = c.state && c.state.busy ? c.state : null;
    const st = s ? ['busy', stTaskText(s)] : c.busy ? ['busy', tr('В роботі записів: {n}', { n: c.busy })] : c.failed ? ['bad', tr('Помилка в записах: {n}', { n: c.failed })] : c.newFiles ? ['todo', tr('Нових записів у папці: {n}', { n: c.newFiles })] : c.todo ? ['todo', tr('Не розпізнано записів: {n}', { n: c.todo })] : c.ready && !c.title ? ['todo', tr('Можна скласти хроніку')] : c.title && c.fresh ? ['todo', tr('Хроніку можна оновити')] : c.title ? ['ok', c.best ? tr('Хроніка готова, найкращих моментів: {n}', { n: c.best }) : tr('Хроніка готова')] : ['', tr('Записів ще немає')];
    return [c.group, `<div class="st-card" data-g="${esc(c.group)}"><button type="button" data-g-open>
      <span class="st-cover"${c.cover ? ` style="background-image:url(&quot;${esc(c.cover)}&quot;)"` : ''}></span>
      <b>${esc(c.name)}</b><small>${esc(!c.total ? '' : [tr('Записів: {n}', { n: c.total }), c.minutes ? recDur(c.minutes * 60) : null].filter(Boolean).join(' · '))}</small>
      <span class="st-dot ${st[0]}">${esc(st[1])}</span></button></div>`];
  }), `<div class="ev-empty big"><b>${esc(tr('Перетворіть проходження на історію'))}</b><p>${esc(tr('Сага - це одне проходження гри. Виберіть папку із записами: модель подивиться їх, складе хроніку, знайде найкращі моменти й зробить з них Shorts.'))}</p><button type="button" class="primary" data-new>${esc(tr('Вибрати папку'))}</button></div>`);
}
$('#stCards').addEventListener('click', (e) => { if (e.target.closest('[data-new]')) return $('#sagaNew').click(); const c = e.target.closest('[data-g-open]'); if (c) openSt(c.closest('.st-card').dataset.g); });
const stFrame = (video, frame) => (frame && ST.d.frames[video] ? ST.d.frames[video] + frame : null);
const stTime = (ms) => fmtTime(Math.floor(ms / 1000));
const stJump = (video, ms, label) => `<button type="button" class="st-t" data-v="${esc(video)}" data-ms="${Math.round(ms)}" title="${esc(recWhen(video))}">${esc(label || stTime(ms))}</button>`;

async function openSt(g, reload) {
  const same = ST.g === g && !$('#stView').hidden, n = ++ST.open;
  if (SH.dirty) await shSave();
  const d = await api.call('st:get', g);
  if (n !== ST.open || (reload && ($('#stView').hidden || ST.g !== g || SH.dirty))) return;   // уже пішли звідси або правлять далі
  if (!d || !d.ok) return toast(tr('Не вдалося відкрити'), 'bad');
  ST.g = g; ST.d = d;
  SH.items = d.shorts.map((x) => ({ ...x })); SH.dirty = false;
  $('#stTitle').textContent = $('#stTitle').title = d.name;
  $('#stLang').value = d.lang;
  if (!same) $('#stQ').value = '';
  $('#stView').hidden = false;
  const top = $('#stStory').scrollTop;
  if (!same) stTab(d.story ? 'story' : 'videos');
  if (!same) { REC.filter = 'all'; stageOn(false); }
  renderEvs(); sagaTools();
  renderStTask(d.state); renderStory(); if (!same) trimClose(); renderTrim(); renderChat(); renderWay();
  if (!same || !WAY.st || WAY.st.way !== d.way) { WAY.st = null; wayCheck(); }
  if (same) $('#stStory').scrollTop = top;
}
function stTab(t) {
  ST.tab = t;
  tabsOn($('#stTabs'), 'v', t);
  $$('.st-pane').forEach((p) => { p.hidden = p.dataset.p !== t; });
  $('#stBody').classList.toggle('wide', t === 'videos');
  if (t === 'videos') { ST.seq++; $('#stVideo').pause(); }
  if (t === 'chat') { const c = $('#stChat'); c.scrollTop = c.scrollHeight; }
}
// відео зліва зʼявляється, коли клацнули момент; до того текст займає весь екран
function stageOn(on) { $('#stBody').classList.toggle('solo', !on); }
$('#stX').addEventListener('click', () => { ST.seq++; ST.playing = null; $('#stVideo').pause(); trimClose(); stageOn(false); });
$('#stTabs').addEventListener('click', (e) => { const b = e.target.closest('[data-v]'); if (!b || b.dataset.v === ST.tab) return; ST.seq++; ST.playing = null; $('#stVideo').pause(); trimClose(); stageOn(false); stTab(b.dataset.v); });
function renderStTask(s) {
  const busy = !!(s && s.busy), box = $('#stStory'), y0 = box.getBoundingClientRect().top;
  $('#stTask').hidden = !busy;
  $('#stErr').hidden = busy || !(s && s.error) || s.task === 'shorts';   // про Shorts каже сповіщення $('#stErr').textContent = (s && s.error) || '';
  if (busy) { $('#stTaskText').textContent = stTaskText(s); $('#stBar').style.width = (s.total ? Math.round(s.done / s.total * 100) : 3) + '%'; }
  $('#stBuild').disabled = busy;
  $('#trim').classList.toggle('busy', busy);
  const dy = box.getBoundingClientRect().top - y0; if (dy && box.scrollTop) box.scrollTop += dy;   // смужка завдання не штовхає текст
  $('#stStory').classList.toggle('busy', busy);   // читати й дивитись можна, а кнопки Shorts чекають
}
api.on('story-changed', (g) => stReload(g));
api.on('story', (s) => {
  const c = ST.cards.find((x) => x.group === s.group); if (c) { c.state = s; if (!$('#evView').hidden) renderStCards(); }
  if (ST.g !== s.group || $('#stView').hidden) return;
  ST.d.state = s; renderStTask(s);
});
setInterval(() => { if (!$('#stView').hidden && ST.d && ST.d.state && ST.d.state.busy && ST.d.state.wait) renderStTask(ST.d.state); }, 1000);
async function stReload(g) { if (ST.g === g && !$('#stView').hidden) await openSt(g, true); loadStCards(); }

// відео зліва: момент з потрібного запису; end - де зупинитись (перегляд кліпу)
async function stPlay(video, ms, end, note) {
  stageOn(true);
  const v = $('#stVideo'), n = ++ST.seq;   // клацнули ще раз або вийшли - попередній запит уже не грає
  const slow = setTimeout(() => { if (n === ST.seq) { $('#stNow').hidden = false; $('#stNow').textContent = tr('Готую відео до перегляду…'); } }, 700);
  const r = await api.call('st:play', video);
  clearTimeout(slow);
  if (n !== ST.seq) return;
  if (!r.ok) return toast(r.message || tr('Не вдалося відкрити'), 'bad');
  const go = () => { if (n !== ST.seq) return; v.currentTime = ms / 1000; v.play().catch(() => {}); };
  ST.playing = end ? { end: end / 1000 } : null;
  if (v.dataset.src !== r.url) { v.dataset.src = r.url; v.src = r.url; }
  if (v.readyState >= 1) go(); else v.addEventListener('loadedmetadata', go, { once: true });
  $('#stNow').hidden = false; $('#stNow').textContent = `${note ? note + ' · ' : ''}${recWhen(video)}, ${stTime(ms)}`;
}
$('#stVideo').addEventListener('timeupdate', () => { const v = $('#stVideo'); if (ST.playing && v.currentTime >= ST.playing.end) { ST.playing = null; v.pause(); } });
$('#stVideo').addEventListener('seeking', () => { const v = $('#stVideo'); if (ST.playing && v.currentTime > ST.playing.end + 1) ST.playing = null; });
$('#stView').addEventListener('click', (e) => { const b = e.target.closest('.st-t'); if (b) stPlay(b.dataset.v, Number(b.dataset.ms)); });
$('#stBack').addEventListener('click', () => {
  shSave(); trimClose(); ST.seq++; ST.open++;
  const v = $('#stVideo'); v.pause(); v.removeAttribute('src'); v.dataset.src = ''; v.load(); ST.playing = null;
  $('#stNow').hidden = true; $('#stView').hidden = true; stageOn(false); loadStCards();
});
$('#stStop').addEventListener('click', () => api.call('st:stop', ST.g));

// хроніка відстала: є нові чи змінені журнали або вибрано іншу мову
const stStale = (d) => !!d.fresh || d.story.lang !== $('#stLang').value;
// наскільки Short збігається з моментом: точний час важливіший за будь-яке перекриття; 0 - інший момент
const shMatch = (h, x) => { const [a, b] = x.at_ms || [x.start_ms, x.end_ms], c = Math.min(h.end_ms, b) - Math.max(h.start_ms, a); return h.video !== x.video || c <= 0 || c * 2 < Math.min(h.end_ms - h.start_ms, b - a) ? 0 : a === h.start_ms && b === h.end_ms ? Infinity : c / (Math.max(h.end_ms, b) - Math.min(h.start_ms, a)); };
function renderStory() {
  const d = ST.d, st = d.story, box = $('#stStory');
  const stale = !st || stStale(d), all = !st || st.lang !== $('#stLang').value;
  $('#stBuild').textContent = withPrice(!st ? tr('Скласти хроніку') : !stale ? tr('Переписати хроніку') : all ? tr('Переписати цією мовою') : tr('Дописати хроніку'), stale ? storyPrice(d, all ? d.ready.length : d.fresh) : null);
  $('#stBuild').className = stale ? 'primary' : 'ghost'; $('#stBuild').hidden = st ? !stale : !d.ready.length; $('#stRewrite').hidden = !st || all;   // переписати все - рідкісне, у меню
  $('#stFresh').textContent = st && d.fresh ? tr('Нових або змінених записів: {n}', { n: d.fresh }) : '';
  $('#stJump').innerHTML = !st ? '' : [['story', tr('Історія')], mixCan(st) || SH.items.some((x) => x.parts) ? ['mix', tr('Нарізки')] : null, ['best', tr('Найкращі моменти')], ['parts', tr('Розділи')]].filter(Boolean).map(([k, t]) => `<button type="button" class="chip" data-j="${k}">${esc(t)}</button>`).join('');
  if (!st) {
    box.innerHTML = `<div class="ev-empty big"><b>${esc(d.ready.length ? tr('Хроніки ще немає') : tr('Спершу розпізнайте записи'))}</b><p>${esc(d.ready.length ? tr('Модель прочитає журнали всіх розпізнаних записів ({n}) і складе одну історію: розділи, як ріс персонаж, моменти на волосині, найкращі сцени для Shorts.', { n: d.ready.length }) : tr('Хроніка складається з журналів записів. Вони на вкладці «Записи».'))}</p></div>`;
    return;
  }
  const o = st.overall, hl = new Map(st.digests.flatMap((x) => x.highlights.map((h) => [h.hid, h]))), close = st.digests.flatMap((x) => x.close_calls);
  // Short належить тому моменту, з якого зроблений; після оновлення хроніки номери моментів інші, тож звіряємо за часом
  const ord = new Map(st.digests.map((x, i) => [x.id, i])), best = o.top.map((k) => hl.get(k)).filter(Boolean).sort((a, b) => ord.get(a.video) - ord.get(b.video) || a.start_ms - b.start_ms), clipsOf = SH.items.filter((x) => !x.parts), mixes = SH.items.filter((x) => x.parts), own = new Map(clipsOf.map((x) => { const h = best.map((y) => [shMatch(y, x), y]).filter(([k]) => k).sort((p, q) => q[0] - p[0])[0]; return [x.uid, h ? h[1].hid : null]; })), rest = clipsOf.filter((x) => !own.get(x.uid));
  const moment = (h) => { const f = stFrame(h.video, h.frame); return `<button type="button" class="ev-ev st-t" data-v="${esc(h.video)}" data-ms="${h.start_ms}">${f ? `<img loading="lazy" src="${esc(f)}" alt="">` : '<span></span>'}<span><span class="tm">${stTime(h.start_ms)}</span><div class="sum">${esc(h.title || h.text)}</div>${h.why ? `<div class="meta">${esc(h.why)}</div>` : ''}</span></button>`; };
  // моменти стоять під своїм записом: дата, назва, далі час усередині запису; багато записів - розгорнуті лише останні три
  const was = new Map($$('.st-rec', box).map((x) => [x.dataset.k, x.open]));
  const byRec = (list, item, k) => { const g = new Map(); for (const h of list) g.set(h.video, [...(g.get(h.video) || []), h]); const ids = [...g.keys()], n = ids.length; return ids.map((id, i) => `<details class="st-rec" data-k="${k + esc(id)}"${(was.has(k + id) ? was.get(k + id) : n <= 5 || i >= n - 3) ? ' open' : ''}><summary><b>${esc(recWhen(id))}</b> <span class="loc">${esc(recTitle(id))}</span><i>${g.get(id).length}</i></summary><div class="st-list">${g.get(id).map(item).join('')}</div></details>`).join(''); };
  const paras = (s) => s.split(/\n+/).map((p) => `<p>${esc(p)}</p>`).join('');
  const shortPrice = d.todo.mode === 'openrouter' ? '≈ $0.05' : null;
  box.innerHTML = `<p class="st-log" id="j-story">${esc(o.logline)}</p>
    ${o.parts.map((p) => `<h3>${esc(p.title)}</h3>${paras(p.text)}`).join('')}
    ${o.now ? `<h3>${tr('Де ви зараз')}</h3>${paras(o.now)}` : ''}
    ${mixCan(st) || mixes.length ? `<div class="st-hrow"><h3 id="j-mix">${tr('Нарізки')}</h3>${mixCan(st) ? `<button type="button" class="ghost" data-mix-new>${esc(tr('Зробити нарізку…'))}</button>` : ''}</div>${mixes.length ? `<div class="st-list">${mixes.map(mixRow).join('')}</div>` : `<p class="st-hint">${tr('Кілька коротких моментів в одному Short: наприклад, усі рази, коли ви мало не загинули.')}</p>`}` : ''}
    <div class="st-hrow"><h3 id="j-best">${tr('Найкращі моменти')}</h3><button type="button" class="ghost" data-find>${esc(tr('Знайти момент…'))}</button></div>
    ${best.length ? '' : `<p class="st-hint">${tr('Модель нічого не вибрала. Опишіть момент своїми словами, і вона пошукає його у відео.')}</p>`}
    ${best.length ? `${byRec(best, (h) => { const mine = SH.items.filter((x) => own.get(x.uid) === h.hid); return `<div class="st-mom">${moment(h)}${mine.length ? shToggle(mine) : `<button type="button" class="ghost st-mb" data-short="${esc(h.hid)}">${esc(withPrice(tr('Зробити Short'), shortPrice))}</button>${h.found ? `<button type="button" class="link st-fdel" data-found-del="${esc(h.hid)}">${tr('Прибрати')}</button>` : ''}`}${mine.map(shCard).join('')}</div>`; }, 'b')}` : ''}
    ${rest.length ? `<h3>${tr('Інші Shorts')}</h3>${rest.map((x) => `<div class="st-mom">${moment({ video: x.video, frame: x.frame, start_ms: x.start_ms, title: x.name || x.title, why: x.why })}${shToggle([x])}${shCard(x)}</div>`).join('')}` : ''}
    ${close.length ? `<h3>${tr('На волосині')}</h3>${byRec(close, moment, 'c')}` : ''}
    ${o.progress.length ? `<h3>${tr('Як ріс персонаж')}</h3><ul>${o.progress.map((p) => `<li>${stJump(p.video, 0, recWhen(p.video))} ${esc(p.text)}</li>`).join('')}</ul>` : ''}
    <h3 id="j-parts">${tr('Розділи')}</h3>${st.digests.map((x) => `<details${st.digests.length < 3 ? ' open' : ''}><summary>${esc(recTitle(x.id) || x.title)} <span class="loc">${esc(recWhen(x.id))}</span></summary>${x.chapters.map((c) => `<div class="st-ch">${stJump(c.video, c.start_ms)} <b>${esc(c.title)}</b>${c.location ? ` <span class="loc">${esc(c.location)}</span>` : ''}<p>${esc(c.summary)}</p></div>`).join('')}</details>`).join('')}`;
}
$('#stJump').addEventListener('click', (e) => { const b = e.target.closest('[data-j]'), h = b && $('#j-' + b.dataset.j), box = $('#stStory'); if (h) box.scrollTo({ top: h.getBoundingClientRect().top - box.getBoundingClientRect().top + box.scrollTop - 12, behavior: matchMedia('(prefers-reduced-motion: reduce)').matches ? 'auto' : 'smooth' }); });
// режим саги: хто дивиться відео і хто пише текст. Під перемикачем - що працює, або один наступний крок
const WAY = { st: null, seq: 0, n: 0 };
const WAY_NAME = { agy: 'Підписка Google', claude: 'OpenRouter + Claude', openrouter: 'OpenRouter', server: 'Свій сервер' };   // i18n-keys
function renderWay() {
  const d = ST.d, w = WAY.st; if (!d) return;
  const own = d.way === 'server', need = !!(w && w.step), again = !!(w && w.again);
  // смужка вгорі - лише коли чогось бракує; коли все працює, режим видно на кнопці в заголовку
  $('#stWay').hidden = !need && !again; $('#stWay').classList.toggle('need', need);
  $('#wayLine').textContent = !w ? tr('Перевіряю…') : need ? w.step.text : w.line || '';
  $('#wayGo').hidden = !need; if (need) { $('#wayGo').textContent = w.step.btn; $('#wayGo').dataset.step = w.step.act; $('#wayGo').disabled = false; }
  $('#wayCheck').hidden = !again && (!need || ['check', 'agy:test', 'settings'].includes(w.step.act));
  $('#wayChip').className = 'way-chip ' + (!w ? '' : need || again ? 'todo' : 'ok'); $('#wayChip span').textContent = tr(WAY_NAME[d.way]);   // i18n-keys
  // вікно «Чим обробляти»
  for (const x of $$('#stBy input')) { x.checked = x.value === d.way; x.disabled = own; x.closest('.opt').hidden = (x.value === 'server') !== own; }
  $('#wayVideo').textContent = niceModel(d.todo.model);
  $('#stCModel').hidden = d.way !== 'claude'; $('#stCModel').value = S.settings.stClaudeModel || '';
  const pick = d.way === 'openrouter', tm = d.todo.textModel || '', known = TEXT_MODELS.map((x) => x[0]).filter((m) => m !== d.todo.model);
  $('#stTModel').innerHTML = [['', tr('Та сама, що дивиться відео')], ...known.map((m) => [m, niceModel(m)]), ['*', tr('Інша модель з OpenRouter…')]].map(([v, t]) => `<option value="${esc(v)}">${esc(t)}</option>`).join('');
  $('#stTModel').hidden = !pick; const other = !!tm && !known.includes(tm); $('#stTModel').value = other ? '*' : tm;
  if (document.activeElement !== $('#stTOwn')) { $('#stTOwn').hidden = !pick || !other; $('#stTOwn').value = other ? tm : ''; }
  $('#wayText').textContent = d.way === 'agy' ? tr('Gemini за тією ж підпискою') : own ? niceModel(d.todo.model) : ''; $('#wayText').hidden = pick || d.way === 'claude';
  $('#wayTextNote').textContent = pick ? tr('Готова хроніка не зміниться, поки її не переписати.') : '';
  $('#wayNow').textContent = $('#wayLine').textContent;
}
let wayClose = null;
function wayDialog() { if (!ST.d || wayClose) return; renderWay(); const c = modal($('#wayAsk'), $('#wayOk')); wayClose = () => { wayClose = null; c(); }; }
$('#wayChip').addEventListener('click', wayDialog); $('#sagaWayBtn').addEventListener('click', wayDialog);
$('#wayOk').addEventListener('click', () => wayClose && wayClose()); $('#wayAsk').addEventListener('mousedown', (e) => { if (e.target === $('#wayAsk') && wayClose) wayClose(); });
document.addEventListener('keydown', (e) => { if (!wayClose || $('#wayAsk').hidden || askDone) return; if (e.key === 'Escape') { e.preventDefault(); wayClose(); } e.stopPropagation(); }, true);
async function textModel(m) {
  const r = await api.call('saga:text-model', ST.g, m);
  if (!r.ok) { toast(r.message || tr('Помилка'), 'bad'); return renderWay(); }
  WAY.st = null; await openSt(ST.g, true);
}
$('#stTModel').addEventListener('change', (e) => { const v = e.target.value; if (v === '*') { $('#stTOwn').hidden = false; $('#stTOwn').focus(); return; } textModel(v); });
$('#stTOwn').addEventListener('change', (e) => { const v = e.target.value.trim(); e.target.blur(); if (v) textModel(v); });
async function wayCheck(force) {
  const g = ST.g, n = ++WAY.n;
  const r = await api.call('way:status', g, !!force).catch(() => null);
  if (n !== WAY.n || ST.g !== g || !r || !r.ok) return;
  WAY.st = r; renderWay();
}
// виконати крок; після «Встановити» чи «Увійти» самі стежимо, коли все готово
async function wayStep(act, model, again) {
  if (act === 'settings') { const w = ST.d.way; openDrawer(false, 'saga'); evWay(w); $(w === 'server' ? '#evAiServerUrl' : '#evAiKey').focus(); return; }   // сага лишається під налаштуваннями
  if (act === 'check') return again(true);
  const r = await api.call(act, model);
  if (!r.ok && r.message) toast(r.message, 'bad');
  if (act === 'agy:test') { if (r.ok) toast(r.video ? tr('Antigravity бачить відео.') : tr('Antigravity не побачив пробного відео.'), r.video ? 'ok' : 'bad'); return again(); }
  if (r.ok) wayWatch(again);
}
function wayWatch(again) {
  const n = ++WAY.seq, until = Date.now() + 10 * 60e3;
  const tick = async () => { if (n !== WAY.seq || Date.now() > until) return; if ((await again(true)) !== false) setTimeout(tick, 5000); };
  setTimeout(tick, 5000);
}
const wayAgain = async (force) => { if ($('#stView').hidden) return false; const act = WAY.st && WAY.st.step && WAY.st.step.act; await wayCheck(force); return !!(WAY.st && WAY.st.step && WAY.st.step.act === act); };   // крок зроблено - далі не стежимо
$('#wayGo').addEventListener('click', async (e) => {
  const act = e.currentTarget.dataset.step;
  if (act === 'agy:test') { $('#wayGo').disabled = true; $('#wayLine').textContent = tr('Показую Antigravity пробне відео…'); }
  await wayStep(act, ST.d.todo.model, wayAgain);
});
$('#wayCheck').addEventListener('click', () => { WAY.st = null; renderWay(); wayCheck(true); });
// вхід застарів - знову показуємо наступний крок
function agentAuth(r) { if (r && r.kind === 'auth') wayCheck(true); }
$('#stBy').addEventListener('change', async (e) => {
  const r = await api.call('saga:way', ST.g, e.target.value);
  if (!r.ok) { renderWay(); return toast(r.message || tr('Помилка'), 'bad'); }
  S.settings.way = e.target.value; evWay(e.target.value); WAY.seq++; WAY.st = null; await openSt(ST.g, true);
});
$('#stCModel').addEventListener('change', (e) => saveSetting({ stClaudeModel: e.target.value }));
$('#stRewrite').addEventListener('click', () => stBuildGo(true)); $('#stBuild').addEventListener('click', () => stBuildGo());
async function stBuildGo(rewrite) {
  const g = ST.g, d = ST.d, other = !!d.story && d.story.lang !== $('#stLang').value, again = !!d.story && !other && (!stStale(d) || !!rewrite);   // іншою мовою: прочитане нею раніше вдруге не оплачується
  const cost = storyPrice(d, d.ready.length);
  if ((again || other) && !(await ask(tr('Переписати хроніку заново?'), tr('Модель ще раз прочитає всі журнали ({n}) і напише весь текст наново. Щоб додати лише нові записи, хроніку досить дописати.', { n: d.ready.length }) + ' ' + (['claude', 'agy'].includes(d.way) ? tr('Це витратить частину ліміту вашої підписки.') : d.todo.mode === 'server' ? '' : cost && /\d/.test(cost) ? tr('Це коштуватиме {c}.', { c: cost }) : tr('Це платно.')), withPrice(tr('Переписати'), cost)))) return;
  await shSave();
  const r = await api.call('st:build', g, again);
  if (!r.ok && r.message) toast(r.message, 'bad');
  if (r.ok) toast(tr('Хроніка готова.'), 'ok');
  await stReload(g); agentAuth(r);
}
$('#stLang').addEventListener('change', async (e) => { await saveSetting({ stLang: e.target.value }); if (ST.d) renderStory(); });

function stPlayFilm(url) {
  const v = $('#stVideo'); ST.seq++;
  stageOn(true); ST.playing = null; $('#stNow').hidden = true;
  if (v.dataset.src !== url) { v.dataset.src = url; v.src = url; } else v.currentTime = 0;
  v.play().catch(() => {});
}

// ---------------- Shorts: картка на кожен - відео, текст на екрані, назва, опис, хештеги, залив
const SH = { items: [], dirty: false, saveT: null };
const shEdit = () => SH.items.map((x) => ({ uid: x.uid, start_ms: x.start_ms, end_ms: x.end_ms, caption: x.caption, title: x.title, description: x.description, tags: x.tags, layout: x.layout, ...(x.parts ? { parts: x.parts.map((p) => ({ pid: p.pid, start_ms: p.start_ms, end_ms: p.end_ms, caption: p.caption })) } : {}), ...(x.mine ? { mine: x.mine } : {}), ...(x.sound ? { sound: { file: x.sound.file, from_ms: x.sound.from_ms, mix: x.sound.mix } } : {}) }));
// підказка після «Завантажити на YouTube»; старі публікації - з посиланням
function shPost(x) {
  const p = x.post;
  if (p && p.state === 'sent') return `<div class="sh-post ok">${esc(tr('Опубліковано.'))}${p.url ? ` <button type="button" class="link" data-href="${esc(p.url)}">${tr('Відкрити на YouTube')}</button>` : ''}</div>`;
  return x.went ? `<div class="sh-post">${esc(tr('Перетягніть файл з папки у вікно YouTube. Назва підставиться сама, опис уже скопійовано: вставте його (Ctrl+V). Якщо в назві зникли якісь знаки, вставте її з іконки копіювання.'))}</div>` : '';
}
const shOpen = new Set();   // де розгорнуто «Кадр»
// готовий Short - такий самий рядок списку, як інші моменти; поля під ним відкриває кнопка, відкритий лише один
const SHX = new Set();
const shToggle = (l) => `<button type="button" class="ghost st-mb sh-tg${l.some((x) => !x.fresh) ? ' stale' : ''}" data-sh-tg="${esc(l.map((x) => x.uid).join(' '))}" aria-expanded="${l.some((x) => SHX.has(x.uid))}">${esc(shState(l))}</button>`;
// «готовий» - лише коли файл відповідає тому, що на екрані
const shState = (l) => (l.some((x) => !x.url) ? tr('Не зібрано') : l.some((x) => !x.fresh) ? tr('Є зміни') : tr('Short готовий'));
function shMark(x) { const b = $$('#stStory [data-sh-tg]').find((y) => y.dataset.shTg.split(' ').includes(x.uid)); if (!b) return; const l = SH.items.filter((y) => b.dataset.shTg.split(' ').includes(y.uid)); b.textContent = shState(l); b.classList.toggle('stale', l.some((y) => !y.fresh)); }
function shExpand(uids) {
  SHX.clear(); for (const u of uids) SHX.add(u);
  for (const r of $$('#stStory .sh-it')) r.hidden = !SHX.has(r.dataset.u);
  for (const b of $$('#stStory [data-sh-tg]')) b.setAttribute('aria-expanded', b.dataset.shTg.split(' ').some((u) => SHX.has(u)));
  if (SND.uid && !SHX.has(SND.uid)) sndStop();
}
// ---- пісня у Short: звідки почати і що гучніше - гра чи вона
const SND = { uid: null, a: new Audio() };
const sndPlayText = (x) => (SND.uid === x.uid ? tr('Стоп') : tr('Слухати'));
function shSound(x) {
  const s = x.sound;
  if (!s) return `<div><button type="button" class="ghost sh-snd-add" data-snd-add>♪ ${tr('Додати звук…')}</button></div>`;
  return `<div class="sh-snd"><div class="sh-snd-h"><b title="${esc(s.name)}">♪ ${esc(s.name)}</b><button type="button" class="icon-btn" data-snd-del title="${esc(tr('Прибрати звук'))}" aria-label="${esc(tr('Прибрати звук'))}">×</button></div>
    ${s.url ? `<label><span>${tr('Почати пісню з')} <b data-snd-t>${stTime(s.from_ms)}</b></span><input type="range" data-s="from_ms" min="0" max="${Math.max(0, s.dur_ms - 1000)}" step="100" value="${s.from_ms}"></label>
    <div class="sh-snd-b"><button type="button" class="ghost" data-snd-play>${sndPlayText(x)}</button><button type="button" class="ghost" data-snd-here${SND.uid === x.uid ? '' : ' hidden'}>${tr('Почати звідси')}</button></div>
    <label><span>${tr('Що гучніше')}</span><span class="sh-mix"><i>${tr('Гра')}</i><input type="range" data-s="mix" min="0" max="100" step="5" value="${s.mix}" aria-label="${esc(tr('Гучність: гра чи пісня'))}"><i>${tr('Пісня')}</i></span></label>` : `<div class="meta">${tr('Файл звуку зник. Додайте його ще раз.')}</div>`}</div>`;
}
const shRowOf = (uid) => $$('#stStory .sh-it').find((r) => r.dataset.u === uid);
function sndUi() { for (const r of $$('#stStory .sh-it')) { const on = r.dataset.u === SND.uid, p = r.querySelector('[data-snd-play]'); if (p) { p.textContent = on ? tr('Стоп') : tr('Слухати'); r.querySelector('[data-snd-here]').hidden = !on; } } }
function sndStop(free) { SND.a.pause(); SND.uid = null; if (free) { SND.a.removeAttribute('src'); SND.a.load(); } sndUi(); }   // free: відпускаємо файл, його можуть видалити
function sndPlay(x) {
  const a = SND.a, go = () => { if (SND.uid === x.uid) { a.currentTime = x.sound.from_ms / 1000; a.play().catch(() => sndStop()); } };
  $('#stVideo').pause(); SND.uid = x.uid; sndUi();
  if (a.src !== x.sound.url) a.src = x.sound.url;
  if (a.readyState >= 1) go(); else a.addEventListener('loadedmetadata', go, { once: true });
}
SND.a.addEventListener('ended', () => sndStop());
SND.a.addEventListener('timeupdate', () => { const r = SND.uid && shRowOf(SND.uid), b = r && r.querySelector('[data-snd-here]'); if (b) b.textContent = tr('Почати з {t}', { t: stTime(SND.a.currentTime * 1000) }); });
$('#stVideo').addEventListener('play', () => sndStop());
function sndFrom(row, x, ms) {
  x.sound.from_ms = Math.max(0, Math.min(Math.max(0, x.sound.dur_ms - 1000), Math.round(ms)));
  row.querySelector('[data-s="from_ms"]').value = x.sound.from_ms; row.querySelector('[data-snd-t]').textContent = stTime(x.sound.from_ms);
  shStale(row, x); shTouch();
}
// вікно: посилання або файл -> { url } | { file } | null
let sndDone = null;
function sndAsk() {
  const box = $('#sndAsk');
  return new Promise((resolve) => {
    const close = modal(box, $('#sndUrl'));
    sndDone = (v) => { sndDone = null; close(); resolve(v); };
  });
}
$('#sndForm').addEventListener('submit', (e) => { e.preventDefault(); const url = $('#sndUrl').value.trim(); if (!url) return $('#sndUrl').focus(); sndDone && sndDone({ url }); });
$('#sndFile').addEventListener('click', async () => { const file = await api.call('st:sound-pick'); if (file && sndDone) sndDone({ file }); });
$('#sndCancel').addEventListener('click', () => sndDone && sndDone(null));
$('#sndAsk').addEventListener('mousedown', (e) => { if (e.target === $('#sndAsk') && sndDone) sndDone(null); });
document.addEventListener('keydown', (e) => { if (!sndDone || askDone) return; e.stopPropagation(); if (e.key === 'Escape') { e.preventDefault(); sndDone(null); } }, true);
async function sndAdd(x) {
  const g = ST.g, from = await sndAsk(); if (!from || ST.g !== g) return;
  const r = await shRun('st:short-sound', x.uid, from); if (!r.ok) return;
  $('#sndUrl').value = '';
  if (ST.g === g) sndSet(x.uid, r.sound);
  toast(tr('Звук додано. Виберіть, звідки почати, і натисніть «Оновити відео».'), 'ok');
}
// картку могли саме правити, тоді список не перечитано - ставимо звук самі
function sndSet(uid, sound) { const y = SH.items.find((z) => z.uid === uid); if (!y || ((y.sound && y.sound.file) || null) === ((sound && sound.file) || null)) return; if (sound) y.sound = sound; else delete y.sound; y.fresh = false; renderStory(); }
const shAlts = (x) => [...(x.alts || []), ...(x.mine && !(x.alts || []).includes(x.mine) ? [x.mine] : [])];
const altBtns = (x) => shAlts(x).map((t, i) => `<button type="button" data-alt="${i}" aria-pressed="${t === x.title}">${esc(YTITLE.split(t).base)}</button>`).join('');
const copyBtn = (k, t) => `<button type="button" class="icon-btn sh-cp" data-copy="${k}" title="${esc(t)}" aria-label="${esc(t)}"><svg viewBox="0 0 24 24" width="17" height="17" aria-hidden="true"><path d="M9 9h10v11H9zM5 15V4h10" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linejoin="round" stroke-linecap="round"/></svg></button>`;
// як назва виглядатиме на YouTube: окремого поля хештегів там немає
function shFull(x) { const f = YTITLE.full(x.title, x.tags); return `${esc(tr('На YouTube:'))} <b>${esc(f.text)}</b> <span class="${f.left.length ? 'bad' : ''}">${f.text.length}/${YTITLE.MAX}${f.left.length ? '. ' + esc(tr('Не влізло: {t}', { t: f.left.join(' ') })) : ''}</span>`; }
const shMake = (x) => `<button type="button" class="ghost" data-make${x.fresh ? ' hidden' : ''}>${x.url ? tr('Оновити відео') : tr('Зібрати')}</button>`;
const shMs = (x) => (x.parts ? x.parts.reduce((s, p) => s + p.end_ms - p.start_ms, 0) : x.end_ms - x.start_ms);
const shWatch = (x) => `${x.parts && !x.fresh ? tr('Оновити й дивитись') : tr('Дивитись')} · ${Math.round(shMs(x) / 1000)} ${tr('с')}`;
// ---- нарізка: такий самий рядок списку; замість одного тексту на відео - шматки зі своїми текстами
const mixPrice = () => (ST.d.todo.mode === 'openrouter' ? '≈ $0.25' : null);
const mixCan = (st) => st.digests.reduce((n, d) => n + d.highlights.length, 0) >= 2;
const mixMeta = (x) => `${tr('Моментів: {n}', { n: x.parts.length })} · ${Math.round(shMs(x) / 1000)} ${tr('с')}`;
function mixRow(x) {
  const f = x.parts.map((p) => stFrame(p.video, p.frame)).find(Boolean);
  return `<div class="st-mom"><button type="button" class="ev-ev" data-mix-play="${esc(x.uid)}">${f ? `<img loading="lazy" src="${esc(f)}" alt="">` : '<span></span>'}<span><span class="tm" data-mix-meta>${esc(mixMeta(x))}</span><div class="sum">${esc(YTITLE.split(x.title).base)}</div>${x.theme ? `<div class="meta">${esc(x.theme)}</div>` : ''}</span></button>${shToggle([x])}${shCard(x)}</div>`;
}
const PART_MAX_N = 12;
function partRows(x) {
  const one = x.parts.length < 2;
  return x.parts.map((p, i) => { const f = stFrame(p.video, p.frame), t = `${recWhen(p.video)}, ${stTime(p.start_ms)}`;
    return `<div class="mx-p${TR.uid === p.pid ? ' on' : ''}" data-pid="${esc(p.pid)}"><button type="button" class="mx-th" data-p-play title="${esc(tr('Переглянути й підправити краї'))}" aria-label="${esc(tr('Переглянути й підправити краї') + ': ' + p.name)}">${f ? `<img loading="lazy" src="${esc(f)}" alt="">` : ''}<i>${Math.round((p.end_ms - p.start_ms) / 1000)} ${tr('с')}</i></button>
      <div class="mx-b"><div class="mx-n" title="${esc(p.name + ' · ' + t)}"><b>${esc(p.name)}</b><span>${stTime(p.start_ms)}</span></div><input data-p-cap value="${esc(p.caption)}" maxlength="60" placeholder="${esc(tr('без тексту'))}" aria-label="${esc(tr('Текст на відео під час цього моменту'))}"></div>
      <div class="mx-a"><button type="button" class="icon-btn" data-p-up${i ? '' : ' disabled'} title="${esc(tr('Вище'))}" aria-label="${esc(tr('Вище'))}">↑</button><button type="button" class="icon-btn" data-p-down${i < x.parts.length - 1 ? '' : ' disabled'} title="${esc(tr('Нижче'))}" aria-label="${esc(tr('Нижче'))}">↓</button><button type="button" class="icon-btn" data-p-del${one ? ' disabled' : ''} title="${esc(one ? tr('Має лишитися хоча б один момент') : tr('Прибрати з нарізки'))}" aria-label="${esc(tr('Прибрати з нарізки'))}">×</button></div></div>`; }).join('');
}
// які ще моменти можна додати: за записами, без тих, що вже в нарізці
function partAdd(x) {
  const have = new Set(ST.d.have || []), cut = (h, l) => l.some((p) => p.video === h.video && Math.min(p.to_ms, h.end_ms) - Math.max(p.from_ms, h.start_ms) > 300);   // номери моментів після зміни хроніки інші, тож звіряємо час
  const g = ST.d.story.digests.filter((d) => have.has(d.id)).map((d) => [d.id, [...d.highlights, ...(d.close_calls || []).map((c, k) => ({ ...c, hid: `${d.id}#c${k + 1}`, title: c.text })).filter((c) => !d.highlights.some((h) => h.start_ms < c.end_ms && h.end_ms > c.start_ms))].filter((h) => !cut(h, x.parts)).sort((a, b) => a.start_ms - b.start_ms)]).filter(([, l]) => l.length);
  return !g.length || x.parts.length >= PART_MAX_N ? '' : `<select data-p-add aria-label="${esc(tr('Додати момент…'))}"><option value="">${esc(tr('Додати момент…'))}</option>${g.map(([id, l]) => `<optgroup label="${esc(recWhen(id))}">${l.map((h) => `<option value="${esc(h.hid)}">${stTime(h.start_ms)} ${esc(h.title.slice(0, 90))}</option>`).join('')}</optgroup>`).join('')}</select>`;
}
const mixOf = (p) => SH.items.find((x) => x.parts && x.parts.includes(p));
function mixDraw(x, focus) {   // змінили склад чи порядок
  const row = shRowOf(x.uid); if (!row) return;
  row.querySelector('[data-parts]').innerHTML = partRows(x); row.querySelector('[data-padd]').innerHTML = partAdd(x);
  const f = x.parts.map((p) => stFrame(p.video, p.frame)).find(Boolean), img = row.closest('.st-mom').querySelector('.ev-ev img'); if (f && img) { img.src = f; img.style.visibility = ''; }
  shStale(row, x); mixLen(x, row); shTouch();
  if (focus) { const b = row.querySelector(`[data-pid="${focus[0]}"] [data-p-${focus[1]}]`); if (b && !b.disabled) b.focus(); else row.querySelector(`[data-pid="${focus[0]}"] [data-p-cap]`)?.focus(); }
}
function mixLen(x, row) { row.querySelector('[data-play]').textContent = shWatch(x); const m = row.closest('.st-mom').querySelector('[data-mix-meta]'); if (m) m.textContent = mixMeta(x); }
function shCard(x) {
  const opt = [['mid', tr('Крупно, фон розмитий')], ['fit', tr('Весь кадр, фон розмитий')], ['fill', tr('На весь екран, краї обрізано')]].map(([v, t]) => `<option value="${v}"${x.layout === v ? ' selected' : ''}>${esc(t)}</option>`).join('');
  return `<div class="sh-it" data-u="${esc(x.uid)}"${SHX.has(x.uid) ? '' : ' hidden'}>
    <div class="st-ib">
      ${x.parts ? `<div class="mx" role="group" aria-label="${esc(tr('Моменти й текст на відео'))}"><div class="mx-h">${tr('Моменти й текст на відео. Натисніть на кадр, щоб змінити початок і кінець.')}</div><div data-parts>${partRows(x)}</div><div class="mx-f"><span data-padd>${partAdd(x)}</span><span class="grow"></span>${shMake(x)}</div></div>` : ''}
      <div class="sh-f"><label>${tr('Назва')}<input data-f="title" value="${esc(x.title)}" maxlength="100"></label>${copyBtn('title', tr('Скопіювати назву з хештегами'))}</div>
      ${shAlts(x).length > 1 ? `<div class="sh-alts" role="group" aria-label="${esc(tr('Варіанти назви'))}">${altBtns(x)}</div>` : ''}
      <label>${tr('Хештеги')}<input data-f="tags" value="${esc(x.tags)}" maxlength="300"></label>
      <div class="sh-full" data-full>${shFull(x)}</div>
      <div class="sh-f"><label>${tr('Опис')}<textarea data-f="description" rows="3" maxlength="4000">${esc(x.description)}</textarea></label>${copyBtn('description', tr('Скопіювати опис'))}</div>
      ${x.parts ? '' : `<label>${tr('Текст на самому відео')}<span class="sh-cap"><input data-f="caption" value="${esc(x.caption)}" maxlength="60" placeholder="${esc(tr('без тексту'))}">${shMake(x)}</span></label>`}
      ${shSound(x)}
      ${x.note && x.off ? `<div class="meta">${esc(tr('Модель радить пропустити: {t}', { t: x.note }))}</div>` : ''}
      <details class="sh-more"${shOpen.has(x.uid) ? ' open' : ''}><summary>${tr('Кадр')}</summary>
        <label><select aria-label="${esc(tr('Кадр'))}" data-f="layout">${opt}</select></label></details>
      <div class="sh-act"><button type="button" class="${x.went ? 'ghost' : 'primary'}" data-go>${tr('Завантажити на YouTube')}</button><button type="button" class="ghost" data-play title="${esc(x.parts ? tr('Переглянути') : tr('Переглянути й підправити краї'))}">${shWatch(x)}</button>${x.parts ? '' : shMake(x)}<span class="grow"></span>
        <div class="more"><button type="button" class="icon-btn" data-menu aria-haspopup="menu" aria-expanded="false" aria-label="${esc(tr('Ще'))}">⋯</button><div class="menu fixed" role="menu" hidden>
          <button type="button" role="menuitem" data-show${x.url ? '' : ' hidden'}>${tr('Показати в папці')}</button><button type="button" role="menuitem" class="danger" data-del>${x.parts ? tr('Видалити нарізку…') : tr('Видалити Short…')}</button></div></div></div>
      ${shPost(x)}
    </div></div>`;
}
$('#stStory').addEventListener('toggle', (e) => { const u = e.target.matches && e.target.matches('.sh-more') && e.target.closest('.sh-it').dataset.u; if (u) { if (e.target.open) shOpen.add(u); else shOpen.delete(u); } }, true);
async function shSave() {
  clearTimeout(SH.saveT);
  if (!SH.dirty) return;
  SH.dirty = false;
  const g = ST.g, r = await api.call('st:shorts-save', g, shEdit()).catch(() => null);
  if ((r && r.ok) || ST.g !== g || $('#stView').hidden) return;
  SH.dirty = true; SH.saveT = setTimeout(shSave, 3000);   // триває інше завдання - збережемо, щойно закінчиться
}
// назву змінено: готовий файл одразу зветься так само. Якщо він саме у плеєрі - відпускаємо на мить і повертаємо на те саме місце
// Перейменування йдуть по одному; якщо триває інше завдання - чекають його кінця
const REN = { q: new Map(), p: Promise.resolve(), t: null };
const shRename = (x) => { REN.q.set(x.uid, ST.g); return shRenames(); };
const shRenames = () => (REN.p = REN.p.then(async () => {
  clearTimeout(REN.t); await shSave();
  for (const [uid, g] of [...REN.q]) {
    if (ST.g !== g) { REN.q.delete(uid); continue; }
    if (SH.dirty || trimBusy()) { REN.t = setTimeout(shRenames, 3000); return; }
    REN.q.delete(uid); await shRename1(g, uid);
  }
}).catch(() => {}));
async function shRename1(g, uid) {
  const x = SH.items.find((z) => z.uid === uid); if (!x || !x.url || !x.fresh) return;
  const old = x.url, v = $('#stVideo'), held = v.dataset.src === old, at = v.currentTime, on = !v.paused, seq = ST.seq;
  if (held) { v.pause(); v.removeAttribute('src'); v.dataset.src = ''; v.load(); }
  const r = await api.call('st:short-rename', g, uid).catch(() => ({})), y = ST.g === g && SH.items.find((z) => z.uid === uid);
  if (r.message && !r.ok) toast(r.message, 'bad');
  if (y && r.ok) { y.url = r.url; y.file = r.file; if (v.dataset.src === old && old !== y.url) return stPlayFilm(y.url); }   // поки перейменовували, натиснули «дивитись»
  if (!held || seq !== ST.seq || !y || v.dataset.src) return;
  await new Promise((ok) => { v.addEventListener('loadedmetadata', ok, { once: true }); setTimeout(ok, 3000); v.dataset.src = y.url; v.src = y.url; });
  if (seq === ST.seq && v.dataset.src === y.url) { v.currentTime = at; if (on) v.play().catch(() => {}); }
}
const shTouch = () => { SH.dirty = true; clearTimeout(SH.saveT); SH.saveT = setTimeout(shSave, 800); };
const shRow = (e) => { const row = e.target.closest('.sh-it'); return row ? [row, SH.items.find((x) => x.uid === row.dataset.u)] : []; };
function shTitle(row, x) { if (x.parts) row.closest('.st-mom').querySelector('.sum').textContent = YTITLE.split(x.title).base; if (TR.uid === x.uid) $('#trimName').textContent = x.title || x.name; row.querySelector('[data-full]').innerHTML = shFull(x); for (const b of row.querySelectorAll('[data-alt]')) b.setAttribute('aria-pressed', shAlts(x)[b.dataset.alt] === x.title); }
// змінили те, що видно у відео, - файл треба зібрати знову
function shStale(row, x) { x.fresh = false; for (const b of row.querySelectorAll('[data-make]')) { b.hidden = false; b.textContent = x.url ? tr('Оновити відео') : tr('Зібрати'); } if (x.parts) row.querySelector('[data-play]').textContent = shWatch(x); shMark(x); }
async function shRun(ch, ...a) {   // завдання з правками: спершу забираємо незбережене
  sndStop(true);
  const v = $('#stVideo'), held = SH.items.find((x) => x.url && x.url === v.dataset.src), seq = ST.seq; if (held) { v.pause(); v.removeAttribute('src'); v.dataset.src = ''; v.load(); }   // відпускаємо файл: його можуть замінити
  await shSave();
  const g = ST.g, r = await api.call(ch, g, ...a);
  if (!r.ok && r.message) toast(r.message, 'bad');
  await stReload(g); agentAuth(r);
  if (held && seq === ST.seq && ST.g === g && !v.dataset.src) { const x = SH.items.find((y) => y.uid === held.uid); if (x && x.url) { v.dataset.src = x.url; v.src = x.url; } else { trimClose(); stageOn(false); } }   // повертаємо відео в плеєр, а не лишаємо порожній
  return r;
}
// ---- вікно «Знайти момент»
let findDone = null;
// найбільше: чотири місця по 2,5 хв, журнали й тексти
const findPrice = () => { const t = { ...ST.d.todo, way: ST.d.way }; if (t.mode !== 'openrouter') return null; const x = (EV_PRICE[t.model] || NaN) / 6 + textK(t) * 0.12 + 0.02; return Number.isNaN(x) ? tr('платно') : tr('до') + ' $' + (Math.ceil(x * 10) / 10).toFixed(2); };
const recOptions = (min) => { const have = new Set(ST.d.have || []); return ST.d.story.digests.filter((x) => x.highlights.length >= min && have.has(x.id)).reverse().map((x) => `<option value="${esc(x.id)}">${esc([recWhen(x.id), recTitle(x.id)].filter(Boolean).join(' · '))}</option>`).join(''); };
function findAsk() {
  const same = findAsk.g === ST.g, was = $('#findFrom').value; findAsk.g = ST.g; if (!same) $('#findQ').value = '';
  $('#findNote').hidden = !ST.d.fresh;
  $('#findFrom').innerHTML = recOptions(0) + `<option value="">${esc(tr('Уся сага'))}</option>`;
  if ($('#findQ').value) $('#findFrom').value = was; if ($('#findFrom').selectedIndex < 0) $('#findFrom').selectedIndex = 0;
  $('#findOk').textContent = withPrice(tr('Знайти й зробити Short'), findPrice());
  return new Promise((resolve) => { const close = modal($('#findAsk'), $('#findQ')); findDone = (v) => { findDone = null; close(); resolve(v); }; });
}
$('#findForm').addEventListener('submit', (e) => { e.preventDefault(); const query = $('#findQ').value.trim(); if (!query) return $('#findQ').focus(); if (findDone) findDone({ query, video: $('#findFrom').value }); });
$('#findCancel').addEventListener('click', () => findDone && findDone(null));
$('#findAsk').addEventListener('mousedown', (e) => { if (e.target === $('#findAsk') && findDone) findDone(null); });
document.addEventListener('keydown', (e) => { if (!findDone || askDone) return; e.stopPropagation(); if (e.key === 'Escape') { e.preventDefault(); findDone(null); } }, true);
$('#stStory').addEventListener('click', async (e) => { const b = e.target.closest('[data-found-del]'), g = ST.g; if (!b || trimBusy()) return; const r = await api.call('st:found-del', g, b.dataset.foundDel); if (r.ok) stReload(g); else if (r.message) toast(r.message, 'bad'); });
$('#stStory').addEventListener('click', async (e) => {
  if (!e.target.closest('[data-find]') || trimBusy()) return;
  if (WAY.st && WAY.st.step) return toast(WAY.st.step.text, 'bad');
  const g = ST.g, q = await findAsk(); if (!q || ST.g !== g) return;
  const n = ST.seq, r = await shRun('st:find', q); if (r.warn) toast(r.warn, 'bad');
  if (r.none) return toast(tr('Не вдалося знайти цей момент. Перевірте, чи той запис вибрано, і допишіть, де й коли це було.'), 'bad');   // опис лишається у вікні
  if (!r.ok) return;
  $('#findQ').value = '';
  if (r.cut) {   // знайшли, а Short не вийшов: показуємо момент у списку
    toast(tr('Момент знайдено, він у списку. Short ще не зроблено.') + (r.why ? ' ' + r.why : ''), r.why ? 'bad' : '');
    const b = ST.g === g && $$('#stStory .st-mom .st-t').find((y) => y.dataset.v === r.video && y.dataset.ms === String(r.ms)); if (b) b.closest('.st-mom').scrollIntoView({ block: 'center' });
    return;
  }
  toast(r.had ? tr('З цього моменту Short уже є.') : tr('Знайдено, Short готовий.'), 'ok');
  const x = ST.g === g && SH.items.find((y) => y.uid === r.uid); if (x && n === ST.seq && ST.tab === 'story' && !$('#stView').hidden) { shExpand([x.uid]); trimOpen(x.uid); await shPlay(x); shShow(x.uid); }
});
// ---- вікно «Нарізка моментів»
let mixDone = null;
function mixAsk() {
  mixChip(); $('#mixFrom').innerHTML = `<option value="">${esc(tr('Уся сага'))}</option>` + recOptions(2);
  $('#mixOk').textContent = withPrice(tr('Зробити нарізку'), mixPrice());
  return new Promise((resolve) => { const close = modal($('#mixAsk'), $('#mixTheme')); mixDone = (v) => { mixDone = null; close(); resolve(v); }; });
}
$('#mixForm').addEventListener('submit', (e) => { e.preventDefault(); if (mixDone) mixDone({ theme: $('#mixTheme').value.trim(), video: $('#mixFrom').value }); });
$('#mixPre').addEventListener('click', (e) => { const b = e.target.closest('button'); if (b) { $('#mixTheme').value = b.textContent; $('#mixTheme').focus(); mixChip(); } });
function mixChip() { for (const b of $$('#mixPre button')) b.setAttribute('aria-pressed', b.textContent === $('#mixTheme').value.trim()); }
$('#mixTheme').addEventListener('input', mixChip);
$('#mixCancel').addEventListener('click', () => mixDone && mixDone(null));
$('#mixAsk').addEventListener('mousedown', (e) => { if (e.target === $('#mixAsk') && mixDone) mixDone(null); });
document.addEventListener('keydown', (e) => { if (!mixDone || askDone) return; e.stopPropagation(); if (e.key === 'Escape') { e.preventDefault(); mixDone(null); } }, true);
$('#stStory').addEventListener('click', async (e) => {
  const busy = trimBusy(), b = e.target.closest('[data-mix-play]');
  if (b) { const x = SH.items.find((y) => y.uid === b.dataset.mixPlay); return x && (!busy || (x.url && x.fresh)) && mixPlay(x); }
  if (!e.target.closest('[data-mix-new]') || busy) return;
  if (WAY.st && WAY.st.step) return toast(WAY.st.step.text, 'bad');   // без ключа чи входу вікно нічого не дасть
  const g = ST.g, q = await mixAsk(); if (!q || ST.g !== g) return;
  const n = ST.seq, r = await shRun('st:mix-make', q); if (r.warn) toast(r.warn, 'bad');
  if (!r.ok) return;
  $('#mixTheme').value = ''; toast(tr('Нарізка готова. Перегляньте її: порядок, краї й тексти можна поправити.'), 'ok');
  const x = ST.g === g && SH.items.find((y) => y.uid === r.uid); if (x && n === ST.seq && ST.tab === 'story' && !$('#stView').hidden) { shExpand([x.uid]); await mixPlay(x); shShow(x.uid); }
});
$('#stStory').addEventListener('click', (e) => { const b = e.target.closest('[data-sh-tg]'); if (b) shExpand(b.getAttribute('aria-expanded') === 'true' ? [] : b.dataset.shTg.split(' ')); });
$('#stStory').addEventListener('click', async (e) => {
  const b = e.target.closest('[data-short]'); if (!b || (ST.d.state && ST.d.state.busy)) return;
  const was = b.textContent; b.disabled = true; b.textContent = tr('Роблю Short…');
  const r = await shRun('st:short-make', b.dataset.short);
  if (r.ok) { toast(tr('Short готовий. Перегляньте його й натисніть «Завантажити на YouTube».'), 'ok'); const x = SH.items.find((y) => y.uid === r.uid); if (x) { shExpand([x.uid]); trimOpen(x.uid); shPlay(x); } } else if (b.isConnected) { b.disabled = false; b.textContent = was; }
  if (r.warn) toast(r.warn, 'bad');
});
$('#stStory').addEventListener('input', (e) => {
  const [row, x] = shRow(e), f = e.target.dataset.f, s = e.target.dataset.s;
  if (x && s && x.sound) { if (s === 'from_ms') return sndFrom(row, x, Number(e.target.value)); x.sound[s] = Number(e.target.value); shStale(row, x); return shTouch(); }
  if (x && e.target.dataset.pCap != null) { const p = x.parts.find((y) => y.pid === e.target.closest('.mx-p').dataset.pid); if (p) { p.caption = e.target.value; shStale(row, x); shTouch(); } return; }
  if (!x || !f) return;
  x[f] = e.target.value;
  if (f === 'title' || f === 'tags') shTitle(row, x);
  if (f === 'caption' || f === 'layout') shStale(row, x);
  shTouch();
});
$('#stStory').addEventListener('click', async (e) => {
  const [row, x] = shRow(e); if (!x || (ST.d.state && ST.d.state.busy)) return;
  const hit = (a) => e.target.closest(`[data-${a}]`);
  if (hit('play')) { trimOpen(x.uid); return shPlay(x); }
  if (hit('snd-add')) return sndAdd(x);
  if (hit('snd-del')) { const r = await shRun('st:short-sound', x.uid, null); if (r.ok) sndSet(x.uid, null); return; }
  if (hit('snd-play')) return SND.uid === x.uid ? sndStop() : sndPlay(x);
  if (hit('snd-here')) { const t = SND.a.currentTime * 1000; sndStop(); return sndFrom(row, x, t); }
  if (hit('make')) return shMakeGo(x);
  const pr = e.target.closest('.mx-p'); if (pr) {
    const k = x.parts.findIndex((p) => p.pid === pr.dataset.pid), p = x.parts[k], swap = (d) => { x.parts.splice(k, 1); x.parts.splice(k + d, 0, p); mixDraw(x, [p.pid, d < 0 ? 'up' : 'down']); };
    if (!p) return;
    if (hit('p-play')) { trimOpen(p.pid); return trimRun(p, p.start_ms); }
    if (hit('p-up')) return swap(-1);
    if (hit('p-down')) return swap(1);
    if (hit('p-del')) { x.parts.splice(k, 1); if (TR.uid === p.pid) { TR.uid = null; renderTrim(); } return mixDraw(x, [x.parts[Math.min(k, x.parts.length - 1)].pid, 'del']); }
    return;
  }
  if (hit('show')) { const g = ST.g; if (x.url && x.fresh) await shRun('st:shorts-render', shEdit(), x.uid); return api.call('st:short-show', g, x.uid); }   // назву могли змінити: файл спершу перейменовуємо
  if (hit('del')) { if (!(await ask(x.parts ? tr('Видалити цю нарізку?') : tr('Видалити цей Short?'), x.parts ? tr('Файл теж буде видалено. Моменти в хроніці лишаться.') : /#f/.test(x.hid || '') ? tr('Файл і знайдений за описом момент теж буде видалено.') : tr('Файл теж буде видалено. Момент у хроніці лишиться.'), tr('Видалити'), { danger: true }))) return; await shSave(); return shRun('st:short-del', x.uid); }
  const cp = hit('copy'); if (cp) { await api.call('st:copy', cp.dataset.copy === 'title' ? YTITLE.full(x.title, x.tags).text : x.description); return toast(tr('Скопійовано'), 'ok'); }
  const al = hit('alt'); if (al) { const was = x.title.trim(), l = shAlts(x), pick = l[al.dataset.alt];
    x.title = pick; row.querySelector('[data-f="title"]').value = pick;
    if (was && !l.includes(was)) { x.mine = was; row.querySelector('.sh-alts').innerHTML = altBtns(x); row.querySelectorAll('[data-alt]')[al.dataset.alt]?.focus(); }   // власна назва лишається серед варіантів
    shTitle(row, x); shTouch(); return shRename(x); }
  if (hit('go')) return shGo(x);
});

$('#stStory').addEventListener('change', async (e) => {
  const [, x] = shRow(e); if (!x) return;
  if (['title', 'tags'].includes(e.target.dataset.f)) return shRename(x);
  if (e.target.dataset.s === 'from_ms') return sndPlay(x);
  if (e.target.dataset.pAdd != null && e.target.value) {
    const sel = e.target, g = ST.g, hid = sel.value; sel.disabled = true; await shSave();
    const r = await api.call('st:mix-add', g, shEdit(), x.uid, hid); if (!r.ok && r.message) toast(r.message, 'bad');
    const y = ST.g === g && SH.items.find((z) => z.uid === x.uid); if (!y) return;
    if (r.ok && !y.parts.some((p) => p.pid === r.part.pid)) { y.parts.push(r.part); mixDraw(y, [r.part.pid, 'cap']); } else { sel.disabled = false; sel.value = ''; }
  }
});   // відпустили повзунок - чути, з чого почнеться

// ---- краї Short на самому відео: дві ручки під плеєром; середину можна посунути цілою
const TR = { uid: null, a: 0, b: 0, src: null, srcOf: null, drag: null };
const shPlay = (x) => (x.parts ? mixPlay(x) : x.url && x.fresh ? stPlayFilm(x.url) : stPlay(x.video, x.start_ms, x.end_ms, x.name));
async function mixPlay(x) {   // змінену нарізку спершу збираємо: дивитись є що лише цілою
  if (x.url && x.fresh) { TR.uid = null; renderTrim(); return stPlayFilm(x.url); }
  return shMakeGo(x);
}
async function shMakeGo(x) {   // зібрали - одразу показуємо, що вийшло
  const g = ST.g, n = ST.seq, r = await shRun('st:shorts-render', shEdit(), x.uid), y = r.ok && n === ST.seq && ST.g === g && !$('#stView').hidden && ST.tab === 'story' && SH.items.find((z) => z.uid === x.uid);
  if (y && y.url && y.fresh) { trimOpen(y.uid); shPlay(y); shShow(y.uid); }
}
// плеєр відкрився - колонка вужча й текст перескочив: повертаємо рядок, з яким працюють
function shShow(uid) { const r = shRowOf(uid), m = r && r.closest('.st-mom'), box = $('#stStory'); if (m) box.scrollTop += m.getBoundingClientRect().top - box.getBoundingClientRect().top - 12; }
// у ручках - або Short, або один шматок нарізки
const trimFind = (id) => SH.items.find((x) => x.uid === id && !x.parts) || SH.items.flatMap((x) => x.parts || []).find((p) => p.pid === id);
const trimItem = () => trimFind(TR.uid);
const trimDur = (x) => { const e = EV.list.get(x.video); return e && e.duration ? Math.round(e.duration * 1000) : Infinity; };
// нові межі: коротше за 3 с і довше за 3 хв YouTube Shorts не буває. side - який край рухають: другий лишається на місці
function shRange(x, s, e, side) {
  const mix = x.pid ? mixOf(x) : null, max = trimDur(x), SH_MIN = mix ? 1000 : 3000, SH_MAX = mix ? Math.max(x.end_ms - x.start_ms, Math.min(30000, 180000 - shMs(mix) + x.end_ms - x.start_ms)) : 180000;
  if (side === 's') s = Math.max(0, x.end_ms - SH_MAX, Math.min(x.end_ms - SH_MIN, s)), e = x.end_ms;
  else if (side === 'e') e = Math.min(max, x.start_ms + SH_MAX, Math.max(x.start_ms + SH_MIN, e)), s = x.start_ms;
  else { const len = x.end_ms - x.start_ms; s = Math.max(0, Math.min(max - len, s)); e = s + len; }
  if (s === x.start_ms && e === x.end_ms) return;
  x.start_ms = Math.round(s); x.end_ms = Math.round(e);
  const row = shRowOf((mix || x).uid);
  if (row && mix) { row.querySelector(`[data-pid="${x.pid}"] .mx-th i`).textContent = `${Math.round((x.end_ms - x.start_ms) / 1000)} ${tr('с')}`; mixLen(mix, row); shStale(row, mix); mixLen(mix, row); }
  else if (row) { row.querySelector('[data-play]').textContent = shWatch(x); shStale(row, x); }
  shTouch();
}
function trimWindow(x) { const pad = Math.max(15000, (x.end_ms - x.start_ms) / 2); TR.a = Math.max(0, x.start_ms - pad); TR.b = Math.min(trimDur(x), x.end_ms + pad); }
function trimOpen(uid) { const x = trimFind(uid); if (!x) { TR.uid = null; return renderTrim(); } if (TR.uid !== uid || x.start_ms < TR.a || x.end_ms > TR.b) { TR.uid = uid; trimWindow(x); } renderTrim(); }
function trimClose() { sndStop(true); TR.uid = null; TR.drag = null; $('#trim').hidden = true; }
function renderTrim() {
  const x = trimItem(); $('#trim').hidden = !x; for (const r of $$('#stStory .mx-p')) r.classList.toggle('on', r.dataset.pid === TR.uid); if (!x) return;
  const pct = (ms) => (100 * (ms - TR.a) / Math.max(1, TR.b - TR.a)) + '%';
  $('#trimUp').hidden = !!x.pid;   // шматок окремо не публікують
  $('#trimName').textContent = x.title || x.name; $('#trimT').textContent = `${tcMs(x.start_ms)}–${tcMs(x.end_ms)}, ${tcDur(x.end_ms - x.start_ms)}`;
  $('#trimS').style.left = pct(x.start_ms); $('#trimE').style.left = pct(x.end_ms); $('#trimSel').style.left = pct(x.start_ms); $('#trimSel').style.width = `calc(${pct(x.end_ms)} - ${pct(x.start_ms)})`;
  $('#trimA').textContent = stTime(TR.a); $('#trimB').textContent = stTime(TR.b);
  for (const [el, v] of [['#trimS', x.start_ms], ['#trimE', x.end_ms]]) { $(el).setAttribute('aria-valuemin', TR.a); $(el).setAttribute('aria-valuemax', TR.b); $(el).setAttribute('aria-valuenow', v); $(el).setAttribute('aria-valuetext', tcMs(v)); }
  $('#trim').classList.toggle('busy', !!(ST.d.state && ST.d.state.busy));
  trimPos();
}
function trimPos() {
  const v = $('#stVideo'), x = trimItem(), t = v.currentTime * 1000, on = !!x && !!TR.src && v.dataset.src === TR.src && TR.srcOf === x.video && t >= TR.a && t <= TR.b;
  $('#trimPos').hidden = !on; if (on) $('#trimPos').style.left = (100 * (t - TR.a) / (TR.b - TR.a)) + '%';
}
$('#stVideo').addEventListener('timeupdate', trimPos); $('#stVideo').addEventListener('seeked', trimPos);
// показати кадр оригіналу там, де зараз край (без програвання)
// -> true, якщо за цей час не відкрили нічого іншого. Лічильник спільний з stPlay: останній клік перемагає
async function trimSeek(x, ms) {
  stageOn(true);
  const v = $('#stVideo'), n = ++ST.seq;
  ST.playing = null; v.pause(); $('#stNow').hidden = true;
  if (TR.srcOf !== x.video || v.dataset.src !== TR.src) {
    const r = await api.call('st:play', x.video); if (n !== ST.seq) return false;
    if (!r.ok) { toast(r.message || tr('Не вдалося відкрити'), 'bad'); return false; }
    TR.src = r.url; TR.srcOf = x.video;
    if (v.dataset.src !== r.url) { v.dataset.src = r.url; v.src = r.url; }
  }
  const go = () => { if (n === ST.seq) v.currentTime = ms / 1000; };
  if (v.readyState >= 1) go(); else v.addEventListener('loadedmetadata', go, { once: true });
  return true;
}
async function trimRun(x, from) { if (!(await trimSeek(x, from))) return; const v = $('#stVideo'); ST.playing = { end: x.end_ms / 1000 }; v.play().catch(() => {}); }
const trimBusy = () => !!(ST.d && ST.d.state && ST.d.state.busy);
$('#trimBar').addEventListener('pointerdown', (e) => {
  const x = trimItem(); if (!x || e.button || trimBusy()) return;
  const side = e.target.id === 'trimS' ? 's' : e.target.id === 'trimE' ? 'e' : e.target.id === 'trimSel' ? 'm' : null;
  TR.drag = { side, x0: e.clientX, s: x.start_ms, e: x.end_ms, moved: false }; $('#trimBar').setPointerCapture(e.pointerId);
});
const trimAt = (cx) => { const r = $('#trimBar').getBoundingClientRect(); return TR.a + (TR.b - TR.a) * Math.max(0, Math.min(1, (cx - r.left) / r.width)); };
$('#trimBar').addEventListener('pointermove', (e) => {
  const d = TR.drag, x = trimItem(); if (!d || !x) return;
  if (!d.moved && Math.abs(e.clientX - d.x0) < 3) return;
  d.moved = true; if (!d.side) return;
  const dx = (e.clientX - d.x0) / $('#trimBar').getBoundingClientRect().width * (TR.b - TR.a);
  const s = d.side === 'e' ? d.s : Math.max(TR.a, d.s + dx), t = d.side === 's' ? d.e : Math.min(TR.b, d.e + dx);
  if (d.side === 'm') shRange(x, dx < 0 ? s : t - (d.e - d.s), 0, 'm'); else shRange(x, s, t, d.side);
  renderTrim(); trimSeek(x, d.side === 'e' ? x.end_ms : x.start_ms);
});
function trimDrop(e) {
  const d = TR.drag, x = trimItem(); TR.drag = null; if (!d || !x) return;
  if (!d.moved) { if (e.type === 'pointerup' && d.side !== 's' && d.side !== 'e') trimRun(x, trimAt(e.clientX)); return; }
  if (!d.side) return;
  trimWindow(x); renderTrim();   // край біля межі шкали - шкала відсувається, і можна тягнути далі
  trimRun(x, d.side === 'e' ? Math.max(x.start_ms, x.end_ms - 2500) : x.start_ms);
}
$('#trimBar').addEventListener('pointerup', trimDrop); $('#trimBar').addEventListener('pointercancel', trimDrop);
for (const [id, side] of [['#trimS', 's'], ['#trimE', 'e']]) $(id).addEventListener('keydown', (e) => {
  const x = trimItem(), k = { ArrowLeft: -1, ArrowRight: 1 }[e.key]; if (!x || !k || trimBusy()) return;
  e.preventDefault(); const dd = k * (e.shiftKey ? 1000 : 100);
  shRange(x, x.start_ms + dd, x.end_ms + dd, side); trimOpen(x.pid || x.uid); trimSeek(x, side === 's' ? x.start_ms : x.end_ms);
});
$('#trimPlay').addEventListener('click', () => { const x = trimItem(); if (x) trimRun(x, x.start_ms); });
$('#trimUp').addEventListener('click', () => { const x = trimItem(); if (x) shGo(x); });
async function shGo(x) { const r = await shRun('st:short-youtube', shEdit(), x.uid); if (r.ok) toast(tr('Опис скопійовано. Перетягніть файл з папки у вікно YouTube.'), 'ok'); }

function renderChat() {
  const box = $('#stChat'), msgs = ST.d.chat, asking = ST.asking.get(ST.g);
  // [[відео|мс]] - кнопка з часом; **жирне** і списки - найпростіша розмітка
  const fmt = (s) => esc(s).replace(/\[\[([^|\]]+)\|(\d+)\]\]/g, (_, v, ms) => `<button type="button" class="st-t" data-v="${v}" data-ms="${ms}" title="${esc(recWhen(v))}">${stTime(Number(ms))}</button>`).replace(/\*\*([^*\n]+)\*\*/g, '<b>$1</b>').replace(/^\s*[*-] /gm, '• ').replace(/\n{2,}/g, '<br><br>').replace(/\n/g, '<br>');
  $('#stSend').disabled = !!asking || !ST.d.story;
  if (!ST.d.story) { box.innerHTML = `<div class="ev-empty">${esc(tr('Спершу складіть хроніку: модель відповідає за нею і за журналами.'))}</div>`; return; }
  box.innerHTML = (msgs.map((m) => `<div class="st-msg ${m.role === 'user' ? 'me' : ''}">${m.role === 'user' ? esc(m.text) : fmt(m.text)}${m.usd ? `<small>≈ $${m.usd.toFixed(2)}</small>` : ''}</div>`).join('')
    || `<div class="ev-empty">${esc(tr('Питайте що завгодно про проходження. Час у відповіді - кнопка: клацніть, і момент відкриється поруч.'))}<div class="st-sug">${[tr('Де я був найближче до смерті?'), tr('Скільки я заробив і на що витратив?'), tr('Які моменти найсмішніші?')].map((q) => `<button type="button" class="ghost" data-q>${esc(q)}</button>`).join('')}</div></div>`)
    + (asking ? `<div class="st-msg me">${esc(asking)}</div><div class="st-msg wait">${tr('Думаю…')}</div>` : '') + (msgs.length && !asking ? `<button type="button" class="link" id="stClear">${tr('Очистити розмову')}</button>` : '');
  box.scrollTop = box.scrollHeight;
}
async function stAskQ(q) {
  const g = ST.g;
  if (!q || ST.asking.has(g) || !ST.d.story) return;
  ST.asking.set(g, q); $('#stQ').value = ''; renderChat();
  const r = await api.call('st:chat', g, q);
  ST.asking.delete(g);
  if (!r.ok && r.message) toast(r.message, 'bad');
  agentAuth(r);
  if (ST.g !== g) return;
  if (r.ok) ST.d.chat = r.chat; else $('#stQ').value = q;
  renderChat();
}
$('#stAsk').addEventListener('submit', (e) => { e.preventDefault(); stAskQ($('#stQ').value.trim()); });
$('#stQ').addEventListener('keydown', (e) => { if (e.key === 'Enter' && !e.shiftKey && !e.isComposing) { e.preventDefault(); stAskQ($('#stQ').value.trim()); } });
$('#stChat').addEventListener('click', async (e) => {
  const q = e.target.closest('[data-q]'); if (q) return stAskQ(q.textContent);
  if (e.target.id === 'stClear') { await api.call('st:chat-clear', ST.g); ST.d.chat = []; renderChat(); }
});

// ---------------------------------------------------------------- транскрипти каналів
const CH = { list: new Map(), dir: '', loaded: false };
async function loadChans() {
  const r = await api.call('chan:list');
  if (!r || !r.ok) return;
  CH.list = new Map(r.list.map((c) => [c.id, c]));
  if (!CH.loaded) {
    CH.loaded = true;
    CH.dir = r.defaultDir;
    $('#chanLang').value = S.settings.chanLang || 'auto';
    $('#chanSpk').checked = !!S.settings.chanSpeakers && r.speakersSupported;
    $('#chanSpk').disabled = !r.speakersSupported;
    $('#chanKeep').checked = !!S.settings.chanKeepAudio;
    if (!r.speakersSupported) $('#chanSpkRow').title = tr('Визначення спікерів працює лише на 64-бітній Windows.');
    else if (!r.speakersReady) $('#chanSpkRow').title = tr('Першого разу програма скачає модуль спікерів (~42 МБ).');
  }
  renderChanDir();
  $('#chanGroqNote').hidden = !/api\.groq\.com/.test(S.settings.asrUrl || 'api.groq.com');
  renderChans();
}
function renderChanDir() { $('#chanDir').textContent = CH.dir; $('#chanDir').title = CH.dir; }
const clock = (ms) => new Date(ms).toLocaleTimeString({ uk: 'uk-UA', ru: 'ru-RU', en: 'en-GB' }[I18N.lang()], { hour: '2-digit', minute: '2-digit' });
function chanStatus(c) {
  if (c.status === 'listing') return tr('Отримую список відео…');
  if (c.status === 'waiting' && c.wait) {
    const left = Math.max(0, Math.round((c.wait.until - Date.now()) / 1000));
    if (c.wait.kind === 'quota') return tr('Денний ліміт сервісу розпізнавання вичерпано. Перевірю знову о {t}', { t: clock(c.wait.until) });
    if (c.wait.kind === 'network' || c.wait.kind === 'retry') return tr('Немає зв\'язку із сервісом розпізнавання. Повторю за {s} с', { s: left });
    return tr('Чекаю ліміт сервісу розпізнавання: {s} с', { s: left });
  }
  const cur = c.current || {};
  if (c.status === 'running') {
    if (cur.stage === 'speakers-dl') return tr('Скачую модуль спікерів: {p}%', { p: cur.pct || 0 });
    if (cur.stage === 'audio') return tr('Скачую звук: {p}%', { p: Math.round(cur.pct || 0) });
    if (cur.stage === 'scan') return tr('Шукаю паузи');
    if (cur.stage === 'lang') return tr('Визначаю мову');
    if (cur.stage === 'asr') return tr('Розпізнаю: {a} з {b} шматків', { a: cur.done || 0, b: cur.total || 0 });
    if (cur.stage === 'speakers') return tr('Визначаю спікерів');
    return tr('Працюю…');
  }
  if (c.status === 'stopped') return tr('Зупинено. Натисніть «Продовжити»: готове не робитиметься вдруге.');
  if (c.status === 'done') return tr('Готово');
  if (c.status === 'error') return c.error || tr('Помилка');
  return '';
}
function renderChans() {
  const el = $('#chanList');
  const list = [...CH.list.values()].sort((a, b) => (b.createdAt || 0) - (a.createdAt || 0));
  patchList(el, list.map((c) => {
    const busy = ['listing', 'running', 'waiting'].includes(c.status);
    const fin = (c.done || 0) + (c.skipped || 0);
    const handled = fin + (c.nFailed || 0) + (c.live || 0);
    const pct = c.total ? Math.round(handled / c.total * 100) : 0;
    const langName = { auto: tr('визначати'), uk: 'Українська', ru: 'Русский', en: 'English' }[c.lang] || c.lang;
    const meta = [c.total != null ? tr('Готово {a} з {b}', { a: fin, b: c.total }) : null,
      c.nFailed ? tr('з помилкою: {n}', { n: c.nFailed }) : null,
      c.live ? tr('ще не записані трансляції: {n}', { n: c.live }) : null,
      tr('мова: {l}', { l: langName }), c.speakers ? tr('зі спікерами') : null, c.keepAudio ? tr('звук лишається') : null].filter(Boolean).join(', ');
    const cur = busy && c.current && c.current.vid ? `<div class="chan-cur">${tr('Зараз:')} <b>${esc(c.current.title || c.current.vid)}</b></div>` : '';
    const disk = busy && c.diskLow != null ? `<div class="chan-disk">${esc(tr('Мало місця на диску (вільно {g} ГБ, треба 5). Звільніть місце: продовжу сама', { g: (c.diskLow / 1024 ** 3).toFixed(1) }))}</div>` : '';
    const fails = (c.failed || []).length ? `<details><summary>${tr('Відео з помилкою')}</summary><ul>${c.failed.map((f) => `<li>${esc(f.title)} <small>(${esc(f.vid)})</small><br><small>${esc(f.error)}</small></li>`).join('')}</ul></details>` : '';
    return [c.id, `<div class="rec chan-rec chan-card" data-id="${esc(c.id)}" data-status="${esc(c.status)}">
      <div class="rec-t"><b>${esc(c.slug)}</b><small>${esc(meta)}</small></div>
      <div class="rec-s ${c.status === 'error' ? 'bad' : ''}"><span class="chan-st">${esc(chanStatus(c))}</span>${busy ? `<div class="bar"><i style="width:${pct}%"></i></div>` : ''}</div>
      ${busy ? `<button type="button" class="ghost" data-ca="stop">${tr('Зупинити')}</button>` : `<button type="button" class="ghost" data-ca="resume">${c.status === 'done' ? tr('Перевірити нові відео') : tr('Продовжити')}</button>`}
      <div class="more"><button type="button" class="icon-btn" data-ca="menu" aria-haspopup="menu" aria-expanded="false" aria-label="${esc(tr('Ще'))}">⋯</button></div>
      ${cur || disk || fails ? `<div class="rec-x">${cur}${disk}${fails}</div>` : ''}</div>`];
  }), '');
}
setInterval(() => { if (!$('#chanView').hidden && [...CH.list.values()].some((c) => c.status === 'waiting')) renderChans(); }, 1000);
api.on('chan', (c) => { CH.list.set(c.id, c); if (!$('#chanView').hidden) renderChans(); });
$('#chanForm').addEventListener('submit', async (e) => {
  e.preventDefault();
  const url = $('#chanUrl').value.trim();
  if (!url) { $('#chanUrl').focus(); return; }
  const r = await api.call('chan:start', { url, lang: $('#chanLang').value, speakers: $('#chanSpk').checked, dir: CH.dir, keepAudio: $('#chanKeep').checked });
  if (!r.ok) { toast(r.message, 'bad'); return; }
  $('#chanUrl').value = '';
  loadChans();
});
$('#chanDir').addEventListener('click', async () => {
  const d = await api.call('pick-folder');
  if (d) { CH.dir = d; renderChanDir(); }
});
$('#chanList').addEventListener('click', async (e) => {
  const b = e.target.closest('[data-ca]');
  if (!b) return;
  const id = b.closest('.chan-card').dataset.id, a = b.dataset.ca;
  if (a === 'menu') { const busy = ['listing', 'running', 'waiting'].includes((CH.list.get(id) || {}).status); return openMenu(b, [['open', tr('Відкрити папку')], busy ? null : ['remove', tr('Прибрати зі списку'), 'danger']].filter(Boolean), (k) => chanAct(k, id)); }
  chanAct(a, id);
});
async function chanAct(a, id) {
  const r = await api.call('chan:' + a, id);
  if (r && r.ok === false && r.message) toast(r.message, 'bad');
  if (a === 'remove') { CH.list.delete(id); renderChans(); toast(tr('Прибрано зі списку. Файли залишились у папці.')); }
}
let feedReq = 0;
async function loadFeed(force) {
  const my = ++feedReq;
  SUBS.loading = true;
  $('#subsList').innerHTML = `<p class="subs-msg">${SUBS.channel ? tr('Завантажую відео каналу…') : tr('Завантажую стрічку підписок…')}</p>`;
  const r = await api.call('yt:feed', { channelUrl: SUBS.channel, force: !!force });
  if (my !== feedReq) return;   // поки чекали, вибрали інший канал
  SUBS.loading = false;
  if (!r.ok) { const out = (S.account || {}).state !== 'ok' && !SUBS.channel; $('#subsList').innerHTML = `<div class="ev-empty big"><b>${esc(out ? tr('Увійдіть, щоб бачити нові відео') : tr('Не вдалося завантажити'))}</b><p>${esc(r.message)}</p>${out ? `<button type="button" class="primary" data-login>${esc(tr('Увійти в YouTube'))}</button>` : `<button type="button" class="ghost" data-reload>${esc(tr('Спробувати ще раз'))}</button>`}</div>`; return; }
  SUBS.items = r.items;
  if (!SUBS.channel) for (const x of r.items) if (x.channel && x.channelUrl) {
    const c = SUBS.channels.get(x.channelUrl) || { name: x.channel, url: x.channelUrl, n: 0 };
    c.n++; SUBS.channels.set(x.channelUrl, c);
  }
  renderChips(); renderFeed();
}
function renderChips() {
  const saved = S.settings.channels || [];
  const all = new Map(saved.map((c) => [c.url, { ...c, saved: true }]));
  [...SUBS.channels.values()].sort((a, b) => b.n - a.n).slice(0, 14).forEach((c) => { if (!all.has(c.url)) all.set(c.url, c); });
  const chips = [`<button class="chip ${SUBS.channel ? '' : 'on'}" data-ch="">${tr('Усі підписки')}</button>`];
  for (const c of all.values()) chips.push(`<button class="chip ${SUBS.channel === c.url ? 'on' : ''}" data-ch="${esc(c.url)}" title="${esc(c.url)}">${esc(c.name)}</button>`);
  chips.push(`<button class="chip add" data-ch="+">${tr('Додати канал')}</button>`);
  $('#chips').innerHTML = chips.join('');
}
$('#chips').addEventListener('click', async (e) => {
  const b = e.target.closest('[data-ch]');
  if (!b) return;
  let ch = b.dataset.ch;
  if (ch === '+') { showAddChannel(); return; }
  SUBS.channel = ch || null;
  renderChips(); loadFeed();
});
// prompt() в Electron не працює, тому поле введення прямо серед кнопок каналів
function showAddChannel() {
  if ($('#chAdd')) { $('#chAdd input').focus(); return; }
  const f = document.createElement('form');
  f.id = 'chAdd'; f.className = 'ch-add';
  f.innerHTML = `<input type="text" placeholder="${tr('Посилання на канал або @назва')}" spellcheck="false"><button class="ghost" type="submit">${tr('Додати')}</button>`;
  $('#chips').after(f);
  const inp = $('input', f); inp.focus();
  inp.addEventListener('keydown', (e) => { if (e.key === 'Escape') f.remove(); });
  f.addEventListener('submit', async (e) => {
    e.preventDefault();
    let url = inp.value.trim();
    if (!url) return;
    if (/^@[\w.-]+$/.test(url)) url = 'https://www.youtube.com/' + url;
    let u = null;
    try { u = new URL(url); } catch { }
    const okPath = u && /^(www\.|m\.)?youtube\.com$/.test(u.hostname) && /^\/(@[\w.-]+|channel\/[\w-]+|c\/[^/]+|user\/[^/]+)/.test(u.pathname);
    if (!okPath) return toast(tr('Це не схоже на посилання на канал YouTube. Приклад: https://www.youtube.com/@назва'), 'bad');
    url = 'https://www.youtube.com' + u.pathname.replace(/\/+(videos|streams|featured|shorts|live)?\/?$/, '');
    const name = (/\/(@[\w.-]+)/.exec(url) || [])[1] || decodeURIComponent(url.split('/').pop());
    const channels = (S.settings.channels || []).filter((c) => c.url !== url).concat([{ name, url }]);
    await saveSetting({ channels });
    f.remove();
    SUBS.channel = url; renderChips(); loadFeed();
  });
}
function renderFeed() {
  if (!SUBS.items.length) { $('#subsList').innerHTML = `<p class="subs-msg">${tr('Нових відео не знайдено. Відео лише для спонсорів з\'являються тут, якщо ви увійшли акаунтом зі спонсорством; приватних YouTube не показує.')}</p>`; return; }
  const libVids = new Set([...S.jobs.values()].filter((j) => j.vid).map((j) => j.vid));
  $('#subsList').innerHTML = SUBS.items.map((x) => {
    const badges = [];
    if (x.availability === 'subscriber_only') badges.push(`<span class="badge">${tr('Для спонсорів')}</span>`);
    if (x.live === 'is_live') badges.push(`<span class="badge">${tr('Наживо')}</span>`);
    else if (x.live === 'is_upcoming') badges.push(`<span class="badge">${tr('Запланована трансляція')}</span>`);
    else if (x.live === 'was_live') badges.push(`<span>${tr('Запис трансляції')}</span>`);
    const inLib = libVids.has(x.vid);
    return `<article class="sv" data-vid="${esc(x.vid)}">
      <div class="thumb" style="background-image:url('https://i.ytimg.com/vi/${esc(x.vid)}/mqdefault.jpg')">${x.duration ? `<span class="dur">${fmtTime(x.duration)}</span>` : ''}</div>
      <h4 title="${esc(x.title)}">${esc(x.title)}</h4>
      <div class="ch">${x.channel && !SUBS.channel ? `<span>${esc(x.channel)}</span>` : ''}${x.ts ? `<span>${ago(x.ts)}</span>` : ''}${badges.join('')}</div>
      <div class="acts">${inLib ? `<button class="ghost" data-s="lib">${tr('У бібліотеці')}</button>` : `<button class="ghost" data-s="dl">${tr('Скачати')}</button>`}${x.live === 'is_upcoming' ? '' : `<button class="ghost" data-s="watch">${x.live === 'is_live' ? tr('Дивитися наживо') : tr('Дивитися одразу')}</button>`}</div>
    </article>`;
  }).join('');
}
$('#subsList').addEventListener('click', async (e) => {
  if (e.target.closest('[data-login]')) return $('#accountBtn').click();
  if (e.target.closest('[data-reload]')) return loadFeed(true);
  const b = e.target.closest('[data-s]');
  const card = e.target.closest('.sv');
  if (!card) return;
  const vid = card.dataset.vid, url = 'https://www.youtube.com/watch?v=' + vid;
  const act = b ? b.dataset.s : null;
  if (act === 'lib') { const j = [...S.jobs.values()].find((x) => x.vid === vid); showView('lib'); if (j) openDetail(j.id); return; }
  if (act === 'watch') {
    const lang = await askLang(card.querySelector('h4') ? card.querySelector('h4').textContent : url, null, null, tr('Дивитися'));
    if (!lang) return;
    const r = await api.call('job:add-url', { url, watch: true, lang });
    if (!r.ok) { toast(r.message, 'bad'); if (needsKey(r.message)) openDrawer(true); return; }
    return openLive(r.id);
  }
  if (act === 'dl') {
    const r = await api.call('job:add-url', { url, quality: quality.get(), autoClean: $('#autoClean').checked });
    if (!r.ok) { toast(r.message, 'bad'); if (needsKey(r.message)) openDrawer(true); return; }
    toast(tr('Додано до скачування'));
    b.disabled = true;
  }
});

// ---------------------------------------------------------------- жива трансляція
// Програма записує трансляцію, вирізає мати і віддає вже чистий потік (HLS) із затримкою; тут він лише грає.
const LV = { id: null, url: null, hls: null, timer: 0 };
function loadHls() {
  if (window.Hls) return Promise.resolve();
  return new Promise((res, rej) => {
    const sc = document.createElement('script');
    sc.src = '../../node_modules/hls.js/dist/hls.min.js';
    sc.onload = res; sc.onerror = () => rej(new Error('hls.js'));
    document.head.append(sc);
  });
}
function liveNote(text) { $('#liveNote').textContent = text || ''; $('#liveNote').hidden = !text; }
function detachLive() {
  const v = $('#liveVideo');
  // звичайне відео: запам'ятовуємо, де зупинились - відкриють знову, продовжить звідти
  if (LV.vod && LV.url && v.currentTime > 1) (LV.pos || (LV.pos = {}))[LV.url] = v.currentTime;
  if (LV.hls) { LV.hls.destroy(); LV.hls = null; }
  v.defaultPlaybackRate = 1; v.playbackRate = 1;   // швидкість звичайного відео не переходить у трансляцію
  v.pause(); v.removeAttribute('src'); v.load();
  LV.url = null; LV.ourSeekAt = 0; LV.lastT = null;
}
async function openLive(id) {
  LV.id = id; LV.dragging = false; LV.catchUpUntil = 0;
  $('#live').hidden = false; $('#live .live-body').scrollTop = 0;
  if (document.activeElement && document.activeElement !== document.body && !$('#live').contains(document.activeElement)) document.activeElement.blur();
  try { await loadHls(); } catch { liveNote(tr('Не вдалося завантажити плеєр трансляції.')); return; }
  renderLive();
  clearInterval(LV.timer); LV.timer = setInterval(renderLive, 1000);
}
function closeLive() {
  if (LV.diag) diagStop();   // вікно закрили під час запису - зберігаємо, що встигли
  clearInterval(LV.timer); detachLive();
  if (document.fullscreenElement) document.exitFullscreen().catch(() => {});
  $('#live').hidden = true; LV.id = null;
}

// ---- трансляція завжди на найсвіжішому місці: перемотки немає, плеєр сам тримається біля «живого» краю.
// Невелике відставання наздоганяє трохи швидшим відтворенням (непомітно), велике - перескоком.
// «живий» край: де плеєр стоїть, якщо не відставати (hls.js рахує це сам)
function liveEdge() {
  const v = $('#liveVideo'), h = LV.hls;
  if (h && h.liveSyncPosition != null) return h.liveSyncPosition;
  return v.seekable.length ? v.seekable.end(v.seekable.length - 1) - 4 : null;
}
// трансляція ще йде (а не вже закінчений запис, який можна передивитися)
// (звичайне відео в цьому ж вікні - не «наживо»: його дивляться з початку й можна перемотувати)
const isLiveNow = () => !!(LV.url && !LV.vod && LV.hls && LV.hls.latestLevelDetails && LV.hls.latestLevelDetails.live);
const JUMP_BEHIND = 6;   // на стільки секунд відстав - перескакуємо (менше - наздоганяємо швидшим відтворенням)
// свої перескоки позначаємо (на 2 с), щоб обробник «seeking» не вважав їх спробою перемотати
const ourSeek = (t) => { LV.ourSeekAt = Date.now(); $('#liveVideo').currentTime = t; };
const isOurSeek = () => Date.now() - (LV.ourSeekAt || 0) < 2000;
function goLive(play = true) {
  if (!isLiveNow()) return;
  const v = $('#liveVideo'), e = liveEdge();
  if (e != null && isFinite(e) && Math.abs(e - v.currentTime) > 0.5) ourSeek(e);
  LV.lastJump = Date.now();
  if (play) v.play().catch(() => {});
}
const behindLive = () => { const e = liveEdge(); return e != null && isLiveNow() ? e - $('#liveVideo').currentTime : 0; };
function lpUpdate() {
  if ($('#live').hidden) return;
  const v = $('#liveVideo');
  $('#liveBar').hidden = !LV.url;
  const now = isLiveNow();
  $('#liveDot').hidden = !now;
  v.classList.toggle('is-live', now);   // закінчену трансляцію можна передивитися - тоді смуга перемотки є
  // відстали (підвисла мережа, комп'ютер «задумався») - повертаємось до найсвіжішого; не частіше ніж раз на 4 с.
  // Але не в самому кінці: тоді програма разом випускає останні секунди, і їх треба додивитися
  if (now && !LV.ending && !v.paused && !v.seeking && behindLive() > JUMP_BEHIND && Date.now() - (LV.lastJump || 0) > 4000) goLive();
  if (LV.diag) {
    const sec = Math.max(0, Math.round(LV.diag.url === LV.url ? v.currentTime - LV.diag.t0 : (Date.now() - LV.diag.at) / 1000 + 10));
    $('#diagRec').textContent = '● ' + tr('Запис {t}', { t: `${Math.floor(sec / 60)}:${String(sec % 60).padStart(2, '0')}` });
    if (Date.now() - LV.diag.at > 180000) diagStop();   // не довше 3 хв
  }
}

// «Мат проскочив»: запис для діагностики - з 10 с тому й доки не натиснуть «Зупинити запис»
// Час у плеєрі не збігається з часом трансляції (плеєр рахує від першого шматка, який побачив),
// тож передаємо номер шматка відео й зсув у ньому - програма сама знає, де цей шматок у трансляції
function streamPos(t) {
  const fr = LV.hls && LV.hls.latestLevelDetails && LV.hls.latestLevelDetails.fragments;
  if (!fr || !fr.length) return null;
  let f = fr.find((x) => t >= x.start && t < x.start + x.duration);
  if (!f) f = t < fr[0].start ? fr[0] : fr[fr.length - 1];
  return { sn: f.sn, off: +(t - f.start).toFixed(3) };
}
const genOf = (url) => (/^cvlive:\/\/s\/[^/]+\/([^/]+)\//.exec(url || '') || [])[1] || null;
function diagUi() {
  const on = !!LV.diag;
  $('#diagBtn').classList.toggle('rec', on);
  $('#diagBtn').textContent = on ? tr('Зупинити запис') : tr('Мат проскочив');
  $('#diagRec').hidden = !on;
}
function diagStart() {
  const v = $('#liveVideo');
  if (!LV.url || !LV.id) return;
  const t0 = Math.max(0, v.currentTime - 10), from = streamPos(t0);
  if (!from) return;
  LV.diag = { id: LV.id, url: LV.url, t0, from, at: Date.now() };
  diagUi(); lpUpdate();
}
async function diagStop() {
  const d = LV.diag; if (!d) return;
  LV.diag = null; diagUi();
  const v = $('#liveVideo');
  // плеєр той самий - кінець там, де зараз; інакше (вікно закрили, трансляція перезапустилась) - скільки минуло
  const to = d.url === LV.url && v.currentTime > d.t0 ? streamPos(v.currentTime + 1) : { sec: (Date.now() - d.at) / 1000 + 11 };
  let r;
  try { r = await api.call('live:diag', d.id, genOf(d.url), d.from, to); } catch (e) { r = { ok: false, message: e.message }; }
  if (r && r.ok) toast(tr('Діагностику збережено: {f}', { f: r.name }));
  else toast((r && (r.error || r.message)) || tr('Не вдалося зберегти діагностику'), 'bad');
}
function initLivePlayer() {
  const v = $('#liveVideo');
  $('#diagBtn').addEventListener('click', () => { if (LV.diag) diagStop(); else diagStart(); });
  v.addEventListener('pause', () => { LV.catchUpUntil = 0; });
  // гучність запам'ятовуємо між переглядами
  try { const s = localStorage.getItem('cv.vol'); if (s != null && +s >= 0 && +s <= 1) v.volume = +s; v.muted = localStorage.getItem('cv.muted') === '1'; } catch { }
  v.addEventListener('volumechange', () => { try { localStorage.setItem('cv.vol', String(v.volume)); localStorage.setItem('cv.muted', v.muted ? '1' : '0'); } catch { } });   // поставив на паузу - не перескакуємо самі
  for (const ev of ['play', 'pause', 'seeked']) v.addEventListener(ev, lpUpdate);
  // після паузи - одразу до найсвіжішого
  v.addEventListener('play', () => { if (behindLive() > 2) goLive(); });
  // перемотки немає: будь-яку спробу піти назад (клавіші, клік) повертаємо до «наживо».
  // Свої перескоки й дрібні підштовхування самого плеєра (вперед) не чіпаємо
  v.addEventListener('timeupdate', () => { if (!v.seeking) LV.lastT = v.currentTime; });
  v.addEventListener('seeking', () => {
    if (isOurSeek() || !isLiveNow()) return;
    const back = LV.lastT != null && v.currentTime < LV.lastT - 0.5;   // підштовхування самого плеєра - лише вперед
    if (back && behindLive() > 3) setTimeout(() => goLive(!v.paused), 0);
  });
  setInterval(lpUpdate, 500);
}
// чи вже є що грати: очищений звук з'являється через «затримку» після початку запису
async function liveReady(url) {
  try {
    const t = await (await fetch(url.replace(/master\.m3u8.*$/, 'video.m3u8'), { cache: 'no-store' })).text();
    return (t.match(/#EXTINF/g) || []).length >= 4 || /#EXT-X-ENDLIST/.test(t);
  } catch { return false; }
}
let liveBusy = false;
async function renderLive() {
  const j = S.jobs.get(LV.id);
  if (!j) return closeLive();
  $('#liveTitle').textContent = j.title || j.url || '';
  $('#liveStop').hidden = !ACTIVE.includes(j.status);
  $('#liveCtl').hidden = !j.live || !!j.vod;   // у звичайного відео затримки немає
  LV.vod = !!j.vod;
  if ($('#lPb').hidden !== !j.vod) { $('#lPb').hidden = !j.vod; if (j.vod) PBL.apply(); }   // швидкість і перемотка - лише для звичайного відео
  LV.ending = !!j.liveEnding;
  if (LV.unchecked) LV.unchecked.set(S.settings.uncheckedAudio || 'mute');
  if (segUnchecked) segUnchecked.set(S.settings.uncheckedAudio || 'mute');
  if (j.live && !LV.dragging && Date.now() - (LV.setAt || 0) > 1500) { $('#liveDelay').value = j.rsDelay || 30; $('#liveDelayVal').textContent = (j.rsDelay || 30) + ' ' + tr('с'); }
  const delay = j.rsDelay || S.settings.restreamDelay || 30;
  $('#liveStatus').textContent = j.status === 'error' ? (j.error || tr('Помилка'))
    : j.live ? j.stage || '' : ACTIVE.includes(j.status) ? (j.stage || tr('Підключаюсь до трансляції…')) : (j.stage || '');
  // попередньої спроби більше немає (повтор чи прибрано): не тримаємо застиглий кадр
  if (LV.diag && LV.diag.url !== j.liveUrl) diagStop();   // трансляція перезапустилась - зберігаємо записане до того
  if (!j.liveUrl) {
    if (LV.url) detachLive();
    liveNote(j.status === 'error' ? (j.error || tr('Помилка')) : ACTIVE.includes(j.status) ? tr('Підключаюсь до трансляції…') : (j.stage || ''));
    return;
  }
  if (j.liveUrl === LV.url || liveBusy) return;
  // нова трансляція (або перший показ): чекаємо, поки з'являться очищені шматки
  liveBusy = true;
  try {
    if (!(await liveReady(j.liveUrl))) {
      if (LV.url) detachLive();
      liveNote(j.vod ? tr('Відео почнеться за кілька секунд: програма спершу перевіряє звук.') : tr('Трансляція з\'явиться приблизно за {d} с: програма спершу перевіряє звук.', { d: delay }));
      return;
    }
    if (LV.id !== j.id) return;
    detachLive();
    LV.url = j.liveUrl;
    const v = $('#liveVideo');
    // наскільки стояти позаду кінця, плеєр бере з плейлиста (HOLD-BACK) - на це розрахована затримка в програмі
    // liveDurationInfinity: стандартні кнопки показують трансляцію без смуги перемотки;
    // maxLiveSyncPlaybackRate: відстав на секунду-дві - плеєр трохи пришвидшується, поки не наздожене (звук не змінюється)
    // звичайне відео: з самого початку, без погоні за «живим» краєм
    const h = new window.Hls(j.vod ? { enableWorker: false, maxBufferLength: 60, startPosition: (LV.pos && LV.pos[j.liveUrl]) || 0 }
      : { enableWorker: false, maxBufferLength: 30, liveDurationInfinity: true, maxLiveSyncPlaybackRate: 1.08 });
    LV.hls = h;
    h.on(window.Hls.Events.ERROR, (_e, d) => {
      if (!d.fatal) return;
      // мережа чи шматок не вчасно: пробуємо ще раз з «живого» краю
      if (d.type === window.Hls.ErrorTypes.MEDIA_ERROR) h.recoverMediaError();
      else setTimeout(() => { if (LV.hls === h) h.startLoad(j.vod ? v.currentTime : -1); }, 2000);
    });
    // після зменшення затримки: щойно плеєр побачить нові шматки - перескакуємо ближче до «наживо»
    h.on(window.Hls.Events.LEVEL_UPDATED, (_e, d) => {
      // трансляція скінчилась: hls.js міг лишити трохи пришвидшене відтворення
      if (d && d.details && !d.details.live && v.playbackRate !== 1) v.playbackRate = 1;
      if (Date.now() > (LV.catchUpUntil || 0) || LV.hls !== h) return;
      const pos = h.liveSyncPosition;
      if (pos != null && pos > v.currentTime + 2) { ourSeek(pos); LV.catchUpUntil = 0; }
    });
    h.loadSource(j.liveUrl);
    h.attachMedia(v);
    h.once(window.Hls.Events.LEVEL_LOADED, (_e, d) => { if (LV.hls === h && d.details && d.details.live) goLive(); });
    liveNote('');
    v.play().catch(() => {});
  } finally { liveBusy = false; }
}

// ---------------------------------------------------------------- налаштування
const DR = { was: null };
function openDrawer(focusKey, tab) {
  closeMenus(); if ($('#drawer').hidden) DR.was = document.activeElement;
  $('#drawer').hidden = false; $('#settingsBtn').classList.add('on');
  fillDrawer();
  showSettingsTab(tab || (focusKey ? 'clean' : 'clean'));
  if (focusKey) setTimeout(() => $('#sKey').focus(), 50); else $('.drawer-tabs .on').focus();
}
function closeDrawer() { $('#drawer').hidden = true; $('#settingsBtn').classList.remove('on'); if (DR.was && DR.was.isConnected && DR.was.offsetParent) DR.was.focus(); DR.was = null; if (!$('#stView').hidden) wayCheck(); }
let segReplace, segFormat, segUnchecked;
// сервіс розпізнавання: заготовки лише заповнюють адресу й модель; працює будь-який сервіс з протоколом OpenAI
const ASR_HINT = {
  groq: () => tr('Безкоштовно, але з лімітом приблизно 8 годин звуку на добу. Платний тариф Groq зараз часто недоступний.'),
  deepinfra: () => tr('Платно, без денного ліміту: приблизно $0.03 за годину звуку (large-v3).'),
  fireworks: () => tr('Платно, без денного ліміту: приблизно $0.09 за годину звуку (large-v3).'),
  openai: () => tr('Платно: приблизно $0.36 за годину звуку. Модель whisper-1 - старіша за large-v3.'),
  custom: () => tr('Свій сервер чи інший сервіс. Натисніть «Перевірити», щоб дізнатися, чи він повертає час кожного слова.'),
};
let ASR = null, asrCustom = false;   // asrCustom: вибрали «Інший», а адресу ще не ввели
async function fillAsr() {
  if (!ASR) ASR = await api.call('asr:presets');
  const s = S.settings;
  const cur = asrCustom ? 'custom' : Object.keys(ASR.presets).find((k) => ASR.presets[k].url.replace(/\/+$/, '') === String(s.asrUrl || '').replace(/\/+$/, '')) || 'custom';
  $('#sAsr').value = cur;
  $('#asrUrlRow').hidden = cur !== 'custom';
  $('#sAsrUrl').value = s.asrUrl || '';
  $('#sModel').value = s.model || '';
  const p = ASR.presets[cur];
  $('#asrModels').innerHTML = (p ? p.models : []).map((m) => `<option value="${esc(m)}">`).join('');
  $('#sKey').placeholder = cur === 'groq' ? 'gsk_…' : '';
  $('#asrHint').textContent = ASR_HINT[cur]();
  const st = $('#keyStatus'); st.className = '';
  st.innerHTML = p ? `${tr('Ключ створюється на')} <button class="link" data-href="${esc(p.keys)}">${esc(new URL(p.keys).host)}</button>. ${tr('Він зберігається лише на цьому комп\'ютері.')}` : esc(tr('Ключ зберігається лише на цьому комп\'ютері.'));
}
function fillDrawer() {
  const s = S.settings;
  $('#sKey').value = s.groqKey || '';
  fillAsr();
  $('#sGemKey').value = s.geminiKey || ''; $('#sGemTier').value = s.geminiTier || 'pro'; $('#sGemChecks').value = String(s.geminiChecks || 12);
  $('#sModel').value = s.model; $('#sLang').value = s.language; $('#sUiLang').value = s.uiLang || '';
  $('#sMild').checked = !!s.mild; $('#sCustom').value = s.customWords || '';
  segReplace.set(s.replaceWith); segFormat.set(s.cleanFormat);
  $('#sPad').value = s.padBefore; $('#padVal').textContent = s.padBefore + ' ' + tr('мс');
  $('#sCompat').checked = !!s.phoneCompat;
  $('#sAccount').value = s.account; $('#cookiesRow').hidden = s.account !== 'cookies'; $('#sCookies').value = s.cookiesFile || '';
  renderStorage(); api.call('storage').then((st) => { if (st) { S.storage = st; renderStorage(); } });
  $('#sCareful').checked = !!s.careful; $('#sPot').checked = !!s.pot; $('#sProxy').value = s.proxy || '';
  const rsd = Math.max(20, Math.min(60, s.restreamDelay ?? 30)); $('#sRsDelay').value = rsd; $('#rsDelayVal').textContent = rsd + ' ' + tr('с');
  if (segUnchecked) segUnchecked.set(s.uncheckedAudio || 'mute');
  renderUpdate();
  const t = S.tools || {};
  $('#toolsInfo').textContent = [tr('Версія {v}.', { v: S.version }), t.core ? tr('Інструменти готові.') : tr('Інструменти ще не завантажені.'), t.pot ? tr('Генератор PO-токенів є.') : tr('Генератора PO-токенів немає.'), t.firefox ? tr('Вбудований Firefox є.') : tr('Вбудованого Firefox немає.')].join(' ');
}
// ---- витрати: $ - скільки коштувало б на платному тарифі
function fmtUsd(x) {
  if (!x) return '$0';
  return x < 0.001 ? '< $0.001' : x < 0.1 ? '$' + x.toFixed(3) : '$' + x.toFixed(2);
}
function fmtDur(sec) {
  sec = Math.round(sec || 0);
  const h = Math.floor(sec / 3600), m = Math.floor((sec % 3600) / 60);
  return h ? (m ? tr('{h} год {m} хв', { h, m }) : tr('{h} год', { h })) : m ? tr('{m} хв', { m }) : tr('{s} с', { s: sec });
}
const costUsd = (c) => (c.groq || 0) + (c.gemini || 0);
function costShort(c) { const x = costUsd(c); return x > 0 && x < 0.001 ? fmtUsd(x) : '≈ ' + fmtUsd(x); }
function costTitle(c) {
  const parts = [];
  if (c.groqSec) parts.push(tr('Розпізнавання: {d} звуку, {usd}', { d: fmtDur(c.groqSec), usd: fmtUsd(c.groq) }));
  if (c.gemini) parts.push(tr('Gemini: {usd}', { usd: fmtUsd(c.gemini) }) + (c.geminiPaid ? ' - ' + tr('справді списується') : ''));
  if (!parts.length) return '';
  return parts.join(' · ') + ' (' + tr('скільки коштувало б на платному тарифі') + ')';
}
const MODEL_NAME = { 'whisper-large-v3': 'Large v3', 'whisper-large-v3-turbo': 'Turbo' };
async function renderCost() {
  const box = $('#costBox'); if (!box) return;
  const u = await api.call('usage:summary').catch(() => null);
  if (!u) return;
  const meter = (used, lim) => { const p = Math.min(100, used / lim * 100); return `<span class="meter"><i class="${p >= 100 ? 'full' : p >= 80 ? 'warn' : ''}" style="width:${p.toFixed(1)}%"></i></span>`; };
  const lims = Object.entries(u.groqModels).map(([m, x]) => `
    <div class="row"><span>${esc(MODEL_NAME[m] || m)} · ${tr('за останню годину')}</span><b>${fmtDur(x.hourSec)} ${tr('з')} ${fmtDur(u.groqFree.ash)}</b>${meter(x.hourSec, u.groqFree.ash)}</div>
    <div class="row"><span>${esc(MODEL_NAME[m] || m)} · ${tr('за останню добу')}</span><b>${fmtDur(x.daySec)} ${tr('з')} ${fmtDur(u.groqFree.asd)}</b>${meter(x.daySec, u.groqFree.asd)}</div>
    <div class="row"><span>${esc(MODEL_NAME[m] || m)} · ${tr('запитів за добу')}</span><b>${x.dayReq} ${tr('з')} ${u.groqFree.rpd}</b>${meter(x.dayReq, u.groqFree.rpd)}</div>`).join('');
  box.innerHTML = `
    <div class="cost-svc"><h4>${tr('Розпізнавання мовлення')}</h4>
      <div class="big">≈ ${fmtUsd(u.total.groq)}</div>
      <div class="sub">${tr('усього {d} звуку', { d: fmtDur(u.total.groqSec) })}</div>
      <div class="cost-lim">${lims || `<div class="sub">${tr('За останню добу запитів не було.')}</div>`}</div>
      <div class="sub" style="margin-top:6px">${tr('Безкоштовний ліміт - для кожної моделі окремо. Програма рахує його сама; точні цифри - на console.groq.com, розділ Limits.')}</div>
    </div>
    <div class="cost-svc"><h4>${tr('Gemini (моменти для шортсів)')}</h4>
      <div class="big">≈ ${fmtUsd(u.total.gemini)}</div>
      <div class="sub">${tr('сьогодні запитів: {n}, ≈ {usd}', { n: u.geminiToday, usd: fmtUsd(u.geminiTodayUsd) })}</div>
      ${u.total.geminiPaid ? `<div class="sub" style="margin-top:6px;color:var(--amber)">${tr('З них {usd} - за модель Pro, у якої немає безкоштовного тарифу: ці гроші справді списуються з рахунку Google. Дешевше - модель Flash (вкладка «Очищення»).', { usd: fmtUsd(u.total.geminiPaid) })}</div>` : ''}
      ${u.total.unpriced ? `<div class="sub" style="margin-top:6px">${tr('Для частини запитів ціна невідома (нова модель): вони не враховані.')}</div>` : ''}
    </div>
    <div class="cost-svc"><h4>${tr('Саги')}</h4>
      <div class="big">${u.total.events ? fmtUsd(u.total.events) : '$0'}</div>
      <div class="sub">${tr('сьогодні запитів: {n}, {usd}', { n: u.eventsToday, usd: fmtUsd(u.eventsTodayUsd) })} · ${tr('усього токенів: {n} тис.', { n: Math.round(u.total.eventsTok / 1000) })}</div>
      <div class="sub" id="costBalance" style="margin-top:6px">${esc(LV.balText || '')}</div>
      ${u.total.eventsUnpriced ? `<div class="sub" style="margin-top:6px">${tr('Запити до свого сервера тут без ціни: він оплачується погодинно (див. рахунок RunPod).')}</div>` : ''}
      <div class="sub" style="margin-top:6px">${tr('Це справжні гроші: OpenRouter списує їх з балансу.')}</div>
    </div>
    ${u.since ? `<p class="hint">${tr('Рахується з {d}.', { d: new Date(u.since).toLocaleDateString() })}</p>` : ''}`;
  const b = await api.call('ai:balance').catch(() => null);
  const bal = $('#costBalance');
  LV.balText = b && b.ok && b.balance != null ? tr('Залишок на OpenRouter: {usd}', { usd: '$' + b.balance.toFixed(2) }) : '';
  if (bal) { bal.textContent = LV.balText; bal.style.color = b && b.ok && b.balance < 0.5 ? 'var(--amber)' : ''; }
}
// у вікні відео: скільки пішло саме на це відео
function renderDCost(j) {
  const el = $('#dCost'), c = j && j.cost, t = c ? costTitle(c) : '';
  el.hidden = !t;
  if (t) el.textContent = tr('Витрати на це відео: {t}', { t });
}
function showSettingsTab(tab) {
  LV.costTab = tab === 'cost';
  if (tab === 'cost') renderCost();
  tabsOn($('.drawer-tabs'), 'stab', tab);
  if (tab === 'saga') api.call('ev:list').then((r) => { if (r && r.ok) sagaSettings(r); });
  let first = true;
  $$('.drawer section[data-stab]').forEach((sec) => {
    sec.hidden = sec.dataset.stab !== tab;
    sec.classList.toggle('first', !sec.hidden && first);
    if (!sec.hidden) first = false;
  });
  $('.drawer-body').scrollTop = 0;
}
setInterval(() => { if (LV.costTab && !$('#drawer').hidden) renderCost(); }, 5000);   // підсумок оновлюється, поки відкритий
function initDrawer() {
  $$('.drawer-tabs button').forEach((b) => b.addEventListener('click', () => showSettingsTab(b.dataset.stab)));
  showSettingsTab('clean');
  $('#checkUpd').addEventListener('click', async () => { S.update = await api.call('update:check'); renderUpdate(); });
  segUnchecked = seg($('#sUnchecked'), S.settings.uncheckedAudio || 'mute', (v) => saveSetting({ uncheckedAudio: v }));
  $('#sRsDelay').addEventListener('input', (e) => { $('#rsDelayVal').textContent = e.target.value + ' ' + tr('с'); });
  $('#sRsDelay').addEventListener('change', (e) => saveSetting({ restreamDelay: Number(e.target.value) }));
  segReplace = seg($('#sReplace'), 'silence', (v) => saveSetting({ replaceWith: v }));
  segFormat = seg($('#sFormat'), 'mp4', (v) => saveSetting({ cleanFormat: v }));
  $('#settingsBtn').addEventListener('click', () => ($('#drawer').hidden ? openDrawer() : closeDrawer()));
  $('#closeDrawer').addEventListener('click', closeDrawer);
  document.addEventListener('keydown', (e) => { if (e.key === 'Escape' && !$('#drawer').hidden) { e.stopImmediatePropagation(); closeDrawer(); } });
  const bind = (sel, key, ev = 'change', map = (el) => el.value) => $(sel).addEventListener(ev, (e) => saveSetting({ [key]: map(e.target) }));
  bind('#sKey', 'groqKey', 'change', (el) => el.value.trim());
  bind('#sGemKey', 'geminiKey', 'change', (el) => el.value.trim());
  bind('#sGemTier', 'geminiTier');
  bind('#sGemChecks', 'geminiChecks', 'change', (el) => Number(el.value));
  bind('#sModel', 'model', 'change', (el) => el.value.trim()); bind('#sLang', 'language');
  $('#sAsr').addEventListener('change', async (e) => {
    const p = ASR.presets[e.target.value];
    asrCustom = !p;
    if (p) await saveSetting({ asrUrl: p.url, model: p.models[0] });
    await fillAsr();
    $('#sKey').value = S.settings.groqKey || '';
    if (!p) $('#sAsrUrl').focus();
  });
  $('#sAsrUrl').addEventListener('change', async (e) => {
    await saveSetting({ asrUrl: e.target.value.trim() });
    if (S.settings.asrUrl !== e.target.value.trim()) toast(tr('Адреса має починатися з https:// (http:// - лише для свого сервера в локальній мережі).'), 'bad');
    asrCustom = false; await fillAsr(); $('#sKey').value = S.settings.groqKey || '';
  });
  // мова програми: зберігаємо й перезавантажуємо вікно, щоб усі тексти взяли нову мову
  $('#sUiLang').addEventListener('change', async (e) => {
    if (S.detail && !(await leaveDetail())) { e.target.value = S.settings.uiLang || ''; return; }
    await api.call('settings:set', { uiLang: e.target.value });   // вікно перезавантажить програма
  });
  bind('#sMild', 'mild', 'change', (el) => el.checked);
  bind('#sCustom', 'customWords');
  bind('#sCompat', 'phoneCompat', 'change', (el) => el.checked);
  bind('#sCareful', 'careful', 'change', (el) => el.checked);
  bind('#sPot', 'pot', 'change', (el) => el.checked);
  bind('#sProxy', 'proxy', 'change', (el) => el.value.trim());
  $('#sPad').addEventListener('input', (e) => { $('#padVal').textContent = e.target.value + ' ' + tr('мс'); });
  $('#sPad').addEventListener('change', (e) => saveSetting({ padBefore: Number(e.target.value), padAfter: Number(e.target.value) }));
  $('#sAccount').addEventListener('change', (e) => { $('#cookiesRow').hidden = e.target.value !== 'cookies'; saveSetting({ account: e.target.value }); });
  $('#pickCookies').addEventListener('click', async () => { const f = await api.call('pick-cookies'); if (f) { $('#sCookies').value = f; saveSetting({ cookiesFile: f }); } });
  $('#pickOut').addEventListener('click', async () => { const f = await api.call('pick-folder'); if (f) { await saveSetting({ outDir: f }); renderStorage(); } });
  $$('[data-open]').forEach((b) => b.addEventListener('click', () => api.call('open-folder', b.dataset.open)));
  $('#verifyKey').addEventListener('click', async () => {
    const key = $('#sKey').value.trim();
    await saveSetting({ groqKey: key, model: $('#sModel').value.trim() });
    const st = $('#keyStatus'); st.className = ''; st.textContent = tr('Перевіряю…');
    const r = await api.call('groq:verify', key);
    st.className = r.ok ? 'ok' : 'bad'; st.textContent = r.message;
  });
  $('#verifyGem').addEventListener('click', async () => {
    const key = $('#sGemKey').value.trim();
    await saveSetting({ geminiKey: key });
    const st = $('#gemStatus'); st.className = ''; st.textContent = tr('Перевіряю…');
    const r = await api.call('gemini:verify', key, $('#sGemTier').value);
    st.className = r.ok ? 'ok' : 'bad'; st.textContent = r.message;
  });
  $('#loginBtn').addEventListener('click', async () => { const r = await api.call('yt:login'); if (r && r.message) toast(r.message, r.ok ? '' : 'bad'); });
  $('#checkLoginBtn').addEventListener('click', () => api.call('yt:check-login'));
  $('#updateYt').addEventListener('click', async (e) => {
    e.target.disabled = true; e.target.textContent = tr('Оновлюю…');
    const r = await api.call('yt:update');
    e.target.disabled = false; e.target.textContent = tr('Оновити yt-dlp');
    toast(r.message, r.ok ? '' : 'bad');
  });
  $('#openLog').addEventListener('click', () => api.call('open-log'));
}

function renderStorage() {
  const st = S.storage || {};
  $('#stVideoDir').textContent = S.settings.outDir || '';
  $('#stVideoSize').textContent = st.videoDir === S.settings.outDir ? fmtSize(st.videoSize) : '…';
  $('#stDataDir').textContent = st.dataDir || S.home || '';
  $('#stDataSize').textContent = fmtSize(st.dataSize);
  $('#libFolder').textContent = st.videoDir === S.settings.outDir && st.videoSize != null ? tr('Папка з відео: {size}', { size: fmtSize(st.videoSize) }) : tr('Папка з відео');
}
$('#libFolder').addEventListener('click', () => api.call('open-folder', 'video'));

// ---------------------------------------------------------------- оновлення
function renderUpdate() {
  const u = S.update || {};
  const info = $('#updInfo');
  if (info) info.textContent = !S.packaged ? tr('Автооновлення працює у встановленій версії.')
    : u.state === 'checking' ? tr('Перевіряю оновлення…')
    : u.state === 'latest' ? tr('У вас найновіша версія.')
    : u.state === 'downloading' ? tr('Завантажую версію {v}: {p}%', { v: u.version, p: u.pct || 0 })
    : u.state === 'ready' ? tr('Версія {v} готова до встановлення.', { v: u.version })
    : u.state === 'error' ? tr('Не вдалося перевірити оновлення: {e}', { e: u.message || '' }) : '';
  renderBanners();
}
async function installUpdate() {
  let r = await api.call('update:install', false);
  if (r.busy) {
    if (!(await ask(tr('Перервати роботу й оновити?'), tr('Зараз іде скачування чи очищення. Після оновлення недороблене можна продовжити кнопкою «Повторити»: скачане й розпізнане не пропаде.'), tr('Оновити')))) return;
    r = await api.call('update:install', true);
  }
}

// ---------------------------------------------------------------- акаунт
function renderAccount() {
  const a = S.account || {};
  const btn = $('#accountBtn');
  btn.dataset.state = a.state || 'unknown';
  const label = { ok: 'YouTube: ви увійшли', none: 'YouTube: без акаунта', checking: 'Перевіряю вхід…', login: 'Увійдіть у вікні Firefox і закрийте його' }[a.state];   // i18n-keys
  $('#accountText').textContent = tr(label || (a.state === 'bad' ? 'YouTube: вхід не підтверджено' : 'YouTube: вхід не перевірено'));   // i18n-keys
  btn.title = a.text || '';
}
$('#accountBtn').addEventListener('click', async () => {
  const a = S.account || {};
  if (a.state === 'ok' || a.state === 'checking') { openDrawer(false, 'yt'); return; }
  if (S.settings.account === 'firefox' && S.tools.firefox) { const r = await api.call('yt:login'); if (r && r.message) toast(r.message, r.ok ? '' : 'bad'); }
  else openDrawer(false, 'yt');
  if (a.state === 'bad' && a.text) toast(a.text, 'bad');
});

// ---------------------------------------------------------------- перетягування файлів
let dragDepth = 0;
window.addEventListener('dragenter', (e) => { if ([...e.dataTransfer.types].includes('Files')) { dragDepth++; $('#drop').hidden = false; } });
window.addEventListener('dragleave', () => { if (--dragDepth <= 0) { dragDepth = 0; $('#drop').hidden = true; } });
window.addEventListener('dragover', (e) => e.preventDefault());
window.addEventListener('drop', (e) => {
  e.preventDefault(); dragDepth = 0; $('#drop').hidden = true;
  const paths = [...e.dataTransfer.files].map((f) => api.filePath(f)).filter(Boolean);
  if (sndDone) { if (paths[0]) sndDone({ file: paths[0] }); return; }   // кинули файл у вікно «Додати звук»
  if (paths.length) addFiles(paths, !!S.settings.autoClean);
});

// ---------------------------------------------------------------- старт
async function boot() {
  const st = await api.call('state');
  I18N.setLang(st.uiLang);
  document.documentElement.lang = st.uiLang;
  I18N.translateDom(document.body);
  document.title = 'Clean Video';
  S.settings = st.settings; S.tools = st.tools; S.setup = st.setup || {}; S.account = st.account || {};
  S.home = st.home; S.platform = st.platform; S.version = st.version;
  for (const j of st.jobs) S.jobs.set(j.id, j);
  S.storage = st.storage; S.update = st.update; S.packaged = st.packaged;
  viewMode = seg($('#viewToggle'), 'preview', (v) => setView(v));
  $('#dDiagBtn').addEventListener('click', () => { if (D.diag) dDiagStop(); else dDiagStart(); });
  $$('.lib-tabs button').forEach((b) => b.addEventListener('click', () => showView(b.dataset.view)));
  $$('.tabs').forEach((t) => $$('[role=tab]', t).forEach((b) => b.setAttribute('aria-selected', String(b.classList.contains('on')))));
  $('#subsRefresh').addEventListener('click', () => loadFeed(true));
  $('#liveBack').addEventListener('click', closeLive);
  const ld = $('#liveDelay');
  ld.addEventListener('input', () => { LV.dragging = true; $('#liveDelayVal').textContent = ld.value + ' ' + tr('с'); });
  // відпустили на тому самому значенні (change не прийде) чи пішли з повзунка - знову показуємо справжню затримку
  for (const ev of ['pointerup', 'blur']) ld.addEventListener(ev, () => setTimeout(() => { LV.dragging = false; }, 0));
  ld.addEventListener('change', async () => {
    LV.dragging = false; LV.setAt = Date.now();
    const j = S.jobs.get(LV.id); if (!j) return;
    const before = j.rsDelay || 30;
    const r = await api.call('live:delay', LV.id, Number(ld.value));
    if (!r.ok) return;
    S.settings.restreamDelay = r.delay;
    $('#sRsDelay').value = r.delay; $('#rsDelayVal').textContent = r.delay + ' ' + tr('с');
    if (r.delay > before) toast(tr('Набираю затримку: картинка на {s} с зупиниться.', { s: r.delay - before }));
    else if (r.delay < before) LV.catchUpUntil = Date.now() + 20000;   // перескок - при наступному оновленні плейлиста
  });
  $('#liveStop').addEventListener('click', () => { if (LV.id) api.call('job:stop', LV.id); });
  document.addEventListener('keydown', (e) => { if (e.key === 'Escape' && !$('#live').hidden && $('#drawer').hidden && !document.fullscreenElement) closeLive(); });
  initLivePlayer();
  LV.unchecked = seg($('#liveUnchecked'), S.settings.uncheckedAudio || 'mute', (v) => { saveSetting({ uncheckedAudio: v }); });
  initComposer(); initDrawer();
  renderBanners(); renderJobs(); renderAccount();
  api.on('job', (j) => {
    S.jobs.set(j.id, j);
    renderJobs();
    if (S.detail === j.id) {
      const prev = D.job.status;
      D.job = { ...D.job, ...j };
      updateSave();
      const analysisEnded = prev === 'analyzing' && j.status !== 'analyzing';
      const finished = !ACTIVE.includes(j.status) && ACTIVE.includes(prev);
      if ((analysisEnded || finished) && !D.dirty) refreshDetailData();
      else if (ACTIVE.includes(j.status) && !D.dirty && j.hitCount != null && j.hitCount !== D.lastHitCount && Date.now() - (D.lastRefresh || 0) > 2500) {
        // розпізнавання по ходу (перегляд під час скачування): підтягуємо нові слова
        D.lastHitCount = j.hitCount; D.lastRefresh = Date.now(); refreshDetailData();
      } else if (ACTIVE.includes(j.status) && !D.words.length) renderHits();
      if (j.status === 'done' && j.cleanUrl && !D.dirty) $('#dStatus').textContent = tr('Очищений файл збережено.');
      renderDCost(j);
    }
  });
  api.on('removed', (id) => { S.jobs.delete(id); renderJobs(); if (S.detail === id) { D.dirty = false; closeDetail(); } if (LV.id === id) closeLive(); });
  api.on('jobs', (list) => {
    S.jobs = new Map(list.map((j) => [j.id, j]));
    renderJobs();
    if (S.detail && !S.jobs.has(S.detail)) { D.dirty = false; closeDetail(); toast(tr('Файл зник з папки з відео'), 'bad'); }
  });
  api.on('storage', (st) => { S.storage = st; renderStorage(); });
  api.on('update', (u) => { S.update = u; renderUpdate(); });
  $('#search').addEventListener('input', renderJobs);
  renderStorage();
  api.on('setup', (ev) => {
    S.setup = ev;
    if (ev.status) S.tools = ev.status;
    if (ev.warn) toast(`${ev.label}: ${ev.warn}`, 'bad');
    if (ev.done) toast(tr('Інструменти готові'));
    renderBanners();
  });
  api.on('account', (a) => { S.account = a; renderAccount(); });
  api.on('toast', (t) => toast(t.text, t.kind));
  $('#url').focus();
}
boot();
