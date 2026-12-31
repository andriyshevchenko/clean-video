'use strict';
// YouTube Music: посилання music.youtube.com і завантаження очищених пісень в особисту бібліотеку.
// Офіційного API для бібліотеки немає: шлемо файл так само, як це робить сторінка music.youtube.com («Завантажити музику»),
// з входом, який користувач уже має в програмі. Лише після його явного ввімкнення.
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { run } = require('./proc');
const { t: tr } = require('../ui/i18n');

const ORIGIN = 'https://music.youtube.com';
const UP = () => process.env.CV_YTM_UP || 'https://upload.youtube.com/upload/usermusic/http?authuser=0';
const MAX = 300 * 1024 * 1024;   // обмеження YouTube Music

class MusicError extends Error { constructor(msg, kind) { super(msg); this.kind = kind; } }

// посилання -> { url: звичайне посилання YouTube, vid, list }; { other: true } - сторінка виконавця тощо; null - не YouTube Music
function parse(u) {
  let x; try { x = new URL(String(u || '').trim()); } catch { return null; }
  if (x.hostname !== 'music.youtube.com') return null;
  const v = x.searchParams.get('v'), l = x.searchParams.get('list'), b = /^\/browse\/(VL)?([\w-]+)$/.exec(x.pathname);
  const vid = /^[\w-]{11}$/.test(v || '') ? v : null, list = /^[\w-]+$/.test(l || '') && !/^RD(?!CLAK)/.test(l) ? l : null;
  if (vid) return { vid, list, url: 'https://www.youtube.com/watch?v=' + vid };
  if (list) return { vid: null, list, url: 'https://www.youtube.com/playlist?list=' + list };
  if (b && b[1]) return { vid: null, list: b[2], url: 'https://www.youtube.com/playlist?list=' + b[2] };
  if (b && /^MPREb_/.test(b[2])) return { vid: null, list: b[2], url: ORIGIN + '/browse/' + b[2] };   // альбом: список знайде yt-dlp
  return { other: true };
}

// «Artist - Song (Official Video)» -> виконавець і назва; якщо YouTube дав теги - беремо їх
const NOISE = /\s*[([][^)\]]*(?<![\p{L}\d])(official|video|audio|lyrics?|visuali[sz]er|clip|hd|4k|mv|офіційн\p{L}*|официальн\p{L}*|відео|видео|кліп|клип|прем[ʼ'’]?[єь]р\p{L}*)(?![\p{L}\d])[^)\]]*[)\]]/giu;
function guessTags({ title, tags, channel } = {}) {
  const t = tags || {}, s = String(title || '').replace(NOISE, '').replace(/\s+/g, ' ').trim(), m = /^(.{1,100}?)\s+[-–—]\s+(.+)$/.exec(s);
  return { artist: String(t.artist || (m && m[1]) || String(channel || '').replace(/\s+-\s+Topic$/, '') || '').trim(), title: String(t.track || (m && m[2]) || s).trim(), album: String(t.album || '').trim() };
}

// файл cookies (формат Netscape) -> лише записи youtube.com
function cookies(text) {
  return String(text || '').split(/\r?\n/).map((l) => l.replace(/^#HttpOnly_/, '')).filter((l) => l && l[0] !== '#').map((l) => l.split('\t')).filter((p) => p.length >= 7 && /(^|\.)youtube\.com$/.test(p[0]))
    .map(([domain, , p, secure, , name, ...v]) => ({ domain, path: p, secure: secure === 'TRUE', name, value: v.join('\t') }));
}
function authHeader(list, now = Date.now()) {
  const c = list.find((x) => x.name === '__Secure-3PAPISID') || list.find((x) => x.name === 'SAPISID');
  if (!c) throw new MusicError(tr('У програмі немає входу в YouTube. Натисніть «Увійти», увійдіть і закрийте вікно Firefox.'), 'auth');
  const ts = Math.floor(now / 1000);
  return `SAPISIDHASH ${ts}_${crypto.createHash('sha1').update(`${ts} ${c.value} ${ORIGIN}`).digest('hex')}`;
}

// m4a з тегами й обкладинкою; звук не перекодовується
async function prepare(o, src, out, tags, cover) {
  fs.mkdirSync(path.dirname(out), { recursive: true });
  const meta = [['title', tags.title], ['artist', tags.artist], ['album_artist', tags.artist], ['album', tags.album]].filter(([, v]) => v).flatMap(([k, v]) => ['-metadata', `${k}=${v}`]);
  const ff = (args) => { const p = run(o.ffmpeg, ['-v', 'error', '-nostdin', '-y', ...args]); return o.step ? o.step(p) : p.done; };
  // обкладинка - окремим кроком: обмеження «один кадр» в одному запуску обрізало б і звук
  const jpg = out + '.cover.jpg';
  const pic = !!cover && (await ff(['-i', cover, '-vf', "crop='min(iw,ih)':'min(iw,ih)',scale=600:600", '-frames:v', '1', '-q:v', '3', jpg])).code === 0 && fs.existsSync(jpg);
  const mux = (p) => ff(['-i', src, ...(p ? ['-i', jpg] : []), '-map', '0:a:0', ...(p ? ['-map', '1:v:0', '-c:v', 'copy', '-disposition:v:0', 'attached_pic'] : []), '-map_metadata', '-1', '-c:a', 'copy', ...meta, '-movflags', '+faststart', '-f', 'ipod', out]);
  let res = await mux(pic);
  if (res.code !== 0 && pic) res = await mux(false);   // без обкладинки теж добре
  fs.rmSync(jpg, { force: true });
  if (res.code !== 0) throw new MusicError(tr('Не вдалося підготувати пісню: {e}', { e: res.lines.slice(-2).join(' ') }), 'file');
  return out;
}

// o: { fetch - уже з cookies користувача й заголовком Origin, auth, signal }
async function upload(o, file, name) {
  const size = fs.statSync(file).size;
  if (size >= MAX) throw new MusicError(tr('Файл завеликий: YouTube Music приймає до 300 МБ.'), 'file');
  const base = { Authorization: o.auth, 'X-Origin': ORIGIN, 'X-Goog-AuthUser': '0' };
  const send = async (url, headers, body, ms) => {
    try { return await o.fetch(url, { method: 'POST', redirect: 'error', headers: { ...base, ...headers }, body, signal: AbortSignal.any([AbortSignal.timeout(ms), ...(o.signal ? [o.signal] : [])]) }); }
    catch (e) { throw new MusicError(tr('Немає зв\'язку з YouTube Music: {e}', { e: String(e.message || e).slice(0, 160) }), 'net'); }
  };
  const check = async (r) => {
    if (r.ok) return;
    if (r.status === 401 || r.status === 403) throw new MusicError(tr('YouTube Music не прийняв вхід. Натисніть «Увійти», увійдіть знову і закрийте вікно Firefox.'), 'auth');
    if (r.status === 409) throw new MusicError(tr('Ця пісня вже є у вашій бібліотеці.'), 'dup');
    throw new MusicError(tr('YouTube Music відмовив ({c}).', { c: r.status }) + ' ' + (await r.text().catch(() => '')).replace(/<[^>]*>/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 160), 'other');
  };
  const type = 'application/x-www-form-urlencoded;charset=utf-8';
  const a = await send(UP(), { 'Content-Type': type, 'X-Goog-Upload-Command': 'start', 'X-Goog-Upload-Header-Content-Length': String(size), 'X-Goog-Upload-Protocol': 'resumable' }, 'filename=' + name, 60e3);
  await check(a);
  const url = a.headers.get('x-goog-upload-url');
  // вхід іде лише на адреси Google
  if (!url || !(process.env.CV_YTM_UP || /^https:\/\/([\w-]+\.)*(youtube|google|googleapis)\.com\//.test(url))) throw new MusicError(tr('YouTube Music не дав адреси для файлу. Можливо, вхід застарів: увійдіть знову.'), 'auth');
  const b = await send(url, { 'Content-Type': type, 'X-Goog-Upload-Command': 'upload, finalize', 'X-Goog-Upload-Offset': '0' }, fs.readFileSync(file), 10 * 60e3);
  await check(b);
}

// ---- що насправді видно в бібліотеці: «прийнято» від сервера ще не означає, що пісня там зʼявилась
const API = () => process.env.CV_YTM_API || ORIGIN + '/youtubei/v1/';
async function api(o, endpoint, body, next = '') {
  const client = { clientName: 'WEB_REMIX', clientVersion: `1.${new Date().toISOString().slice(0, 10).replace(/-/g, '')}.01.00`, hl: 'en' };
  const r = await o.fetch(API() + endpoint + '?alt=json&prettyPrint=false' + (next && `&ctoken=${encodeURIComponent(next)}&continuation=${encodeURIComponent(next)}`), { method: 'POST', redirect: 'error', headers: { Authorization: o.auth(), 'X-Origin': ORIGIN, 'X-Goog-AuthUser': '0', 'Content-Type': 'application/json' }, body: JSON.stringify({ context: { client, user: {} }, ...body }), signal: AbortSignal.any([AbortSignal.timeout(30e3), ...(o.signal ? [o.signal] : [])]) });
  if (!r.ok) throw Object.assign(new MusicError(`${endpoint}: ${r.status}`, r.status === 401 || r.status === 403 ? 'auth' : 'other'), { status: r.status });
  return r.json();
}
function each(x, key, fn) { if (!x || typeof x !== 'object') return; if (!Array.isArray(x) && x[key]) fn(x[key]); for (const v of Object.values(x)) each(v, key, fn); }
const runs = (x) => ((x && x.runs) || []).map((r) => r.text || '').join('');
// чий це вхід: { name, handle } або null
async function account(o) {
  let a = null; each(await api(o, 'account/account_menu', {}), 'activeAccountHeaderRenderer', (h) => { a = a || { name: runs(h.accountName), handle: runs(h.channelHandle) }; });
  return a && (a.name || a.handle) ? a : null;
}
// завантажені пісні, нові спершу: { rows: [{ id, title }], more }
async function uploads(o) {
  const j = await api(o, 'browse', { browseId: 'FEmusic_library_privately_owned_tracks', params: 'ggMGKgQIABAB' }), rows = []; let more = false;
  each(j, 'musicResponsiveListItemRenderer', (d) => {
    let id = null; each(d, 'queueTarget', (q) => { id = id || q.videoId || null; }); if (!id) each(d, 'watchEndpoint', (w) => { id = id || w.videoId || null; });
    const c = d.flexColumns && d.flexColumns[0] && d.flexColumns[0].musicResponsiveListItemFlexColumnRenderer;
    if (id) rows.push({ id, title: runs(c && c.text) });
  });
  each(j, 'nextContinuationData', () => { more = true; }); each(j, 'continuationItemRenderer', () => { more = true; });
  return { rows, more };
}
const norm = (s) => { const x = String(s || '').normalize('NFKC').toLowerCase().trim(); return x.replace(/[^\p{L}\p{N}]+/gu, ' ').trim() || x; };
const sameTitle = (rows, title) => rows.filter((r) => norm(r.title) === norm(title)).map((r) => r.id);
// old - id пісень з такою самою назвою, які були там до завантаження
const findSong = (rows, title, old) => sameTitle(rows, title).find((id) => !(old || []).includes(id)) || null;

// ---- плейлист «Clean Video»: у телефоні завантажені пісні сховані, а плейлисти видно одразу
const PLAYLIST = 'Clean Video';
const plId = (s) => String(s || '').replace(/^VL/, '');
async function findPlaylist(o) {
  let id = null, next = '';
  for (let page = 0; page < 20 && !id && (page === 0 || next); page++) {
    const j = await api(o, 'browse', { browseId: 'FEmusic_liked_playlists' }, next); next = '';
    each(j, 'musicTwoRowItemRenderer', (d) => {
      const n = d.title && d.title.runs && d.title.runs[0] && d.title.runs[0].navigationEndpoint, x = plId(n && n.browseEndpoint && n.browseEndpoint.browseId);
      // чужий збережений плейлист з такою назвою не наш: у нього немає пункту «Редагувати»
      let own = false; each(d.menu, 'playlistEditorEndpoint', (m) => { if (x && m.playlistId === x) own = true; });
      if (!id && own && runs(d.title).trim() === PLAYLIST) id = x;
    });
    each(j, 'nextContinuationData', (c) => { next = c.continuation || next; });
  }
  return id;
}
// чи плейлист ще є і чи пісня вже в ньому
async function inPlaylist(o, id, videoId) {
  let j; try { j = await api(o, 'browse', { browseId: 'VL' + id }); } catch (e) { if ([400, 403, 404].includes(e.status)) return { exists: false }; throw e; }
  let exists = false, has = false;
  for (const k of ['musicResponsiveHeaderRenderer', 'musicEditablePlaylistDetailHeaderRenderer', 'musicDetailHeaderRenderer', 'musicPlaylistShelfRenderer']) each(j, k, () => { exists = true; });
  each(j, 'musicResponsiveListItemRenderer', (d) => { for (const k of ['playlistItemData', 'watchEndpoint']) each(d, k, (x) => { if (x.videoId === videoId) has = true; }); });
  return { exists, has };
}
async function addToPlaylist(o, id, videoId) {
  const j = await api(o, 'browse/edit_playlist', { playlistId: id, actions: [{ action: 'ACTION_ADD_VIDEO', addedVideoId: videoId }] });
  if (!/SUCCEEDED/.test(String(j.status || ''))) throw new MusicError('edit_playlist: ' + String(j.status || 'no status').slice(0, 60), 'other');
}
// known - id з минулого разу. Плейлист видалили - шукаємо за назвою, інакше створюємо закритий -> id.
// Не вдалося додати в наявний - помилка, а не ще один плейлист
async function toPlaylist(o, videoId, known) {
  for (const get of [() => known, () => findPlaylist(o)]) {
    const id = await get(); if (!id) continue;
    const st = await inPlaylist(o, id, videoId); if (!st.exists) continue;
    if (!st.has) await addToPlaylist(o, id, videoId);
    return id;
  }
  const j = await api(o, 'playlist/create', { title: PLAYLIST, description: '', privacyStatus: 'PRIVATE', videoIds: [videoId] });
  if (!j.playlistId) throw new MusicError('playlist/create', 'other');
  return plId(j.playlistId);
}

module.exports = { PLAYLIST, toPlaylist, account, uploads, findSong, sameTitle, ORIGIN, parse, guessTags, cookies, authHeader, prepare, upload, MusicError };
