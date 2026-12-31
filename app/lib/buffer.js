'use strict';
// Публікація Shorts на YouTube через Buffer (офіційний API, дозволений YouTube). Напряму з програми не можна: відео з
// неперевірених проєктів Google YouTube назавжди робить приватними. Користувач підключає канал у Buffer сам, програма має лише ключ Buffer.
const fs = require('fs');
const path = require('path');

const API = () => process.env.CV_BUFFER_API || 'https://api.buffer.com';
const UP = () => process.env.CV_BUFFER_UP || 'https://uploads.buffer.com/uploads';
const PART = 90 * 1024 * 1024, MAX = 1024 * 1024 * 1024;   // один запит - до 100 МБ, відео - до 1 ГБ
const GAMING = '20', PRIVACY = ['public', 'unlisted', 'private'];

// sent: публікація могла відбутись (відповіді немає чи вона незрозуміла) - повторювати самим не можна, вийшло б два однакових відео
class BufferError extends Error { constructor(msg, kind) { super(msg); this.kind = kind; } }
const reason = (code, msg) => (code === 401 || code === 'UNAUTHORIZED' ? new BufferError('Buffer не прийняв ключ. Створіть новий і вставте його.', 'key')
  : code === 403 || code === 'FORBIDDEN' ? new BufferError('Ключ Buffer не має потрібних дозволів. Створіть новий з усіма дозволами.', 'key')
    : code === 429 || code === 'RATE_LIMIT_EXCEEDED' ? new BufferError('Buffer просить зачекати: забагато запитів. Спробуйте за кілька хвилин.', 'limit')
      : new BufferError('Buffer: ' + String(msg || code).slice(0, 300), 'other'));
const signalOf = (o, ms) => (o.signal ? AbortSignal.any([o.signal, AbortSignal.timeout(ms)]) : AbortSignal.timeout(ms));

async function gql(o, query, variables, okAnyway) {
  let r, text;
  try {
    r = await (o.fetch || fetch)(API(), { method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + o.key }, body: JSON.stringify({ query, variables }), signal: signalOf(o, 60e3) });
    text = await r.text();
  } catch (e) { throw new BufferError('Немає зв\'язку з Buffer: ' + String(e.message || e).slice(0, 200), 'net'); }
  let j = null; try { j = JSON.parse(text); } catch { }
  const e = j && Array.isArray(j.errors) && j.errors[0];
  if (e && !(okAnyway && j.data && okAnyway(j.data))) { const code = (e.extensions && e.extensions.code) || (r.ok ? null : r.status), x = reason(code, e.message); x.code = code; throw x; }
  if (!r.ok) throw r.status >= 500 ? new BufferError('Buffer зараз не працює (' + r.status + ').', 'net') : reason(r.status, text);
  if (!j || !j.data) throw new BufferError('Buffer повернув незрозумілу відповідь.', 'net');
  return j.data;
}

// канали YouTube, підключені в Buffer
async function channels(o) {
  const a = await gql(o, 'query Orgs { account { organizations { id name } } }');
  const out = [];
  for (const org of (a.account && a.account.organizations) || []) {
    const d = await gql(o, 'query Chans($id: OrganizationId!) { channels(input: { organizationId: $id }) { id name displayName service } }', { id: org.id });
    for (const c of d.channels || []) if (String(c.service).toLowerCase() === 'youtube') out.push({ id: c.id, org: org.id, name: c.displayName || c.name || 'YouTube' });
  }
  return out;
}

// файл -> id у Buffer. До 90 МБ - одним запитом, більший - частинами (протокол tus)
async function upload(o, file, org) {
  const size = fs.statSync(file).size;
  if (size > MAX) throw new BufferError('Файл завеликий: Buffer приймає відео до 1 ГБ.', 'other');
  const b64 = (s) => Buffer.from(String(s)).toString('base64');
  const send = async (url, method, headers, body) => {
    let r;
    try { r = await (o.fetch || fetch)(url, { method, headers: { Authorization: 'Bearer ' + o.key, 'Tus-Resumable': '1.0.0', 'Content-Type': 'application/offset+octet-stream', ...headers }, body, signal: signalOf(o, 15 * 60e3) }); }
    catch (e) { throw new BufferError('Не вдалося відправити відео в Buffer: ' + String(e.message || e).slice(0, 200), 'net'); }
    if (!r.ok) throw r.status === 413 || r.status === 415 || r.status === 422 ? new BufferError('Buffer не прийняв файл: ' + (await r.text().catch(() => '')).slice(0, 200), 'other') : reason(r.status, await r.text().catch(() => ''));
    return r;
  };
  const fd = fs.openSync(file, 'r');
  try {
    const part = (at) => { const b = Buffer.alloc(Math.min(PART, size - at)); let n = 0; while (n < b.length) { const k = fs.readSync(fd, b, n, b.length - n, at + n); if (!k) throw new BufferError('Не вдалося прочитати файл.', 'other'); n += k; } return b; };
    const first = part(0);
    let r = await send(UP(), 'POST', { 'Upload-Length': String(size), 'Upload-Metadata': `filename ${b64(path.basename(file))},organizationId ${b64(org)}` }, first);
    const loc = r.headers.get('location');
    for (let at = first.length; at < size;) {
      if (!loc) throw new BufferError('Buffer не дав адреси для решти файлу.', 'other');
      const b = part(at);
      r = await send(new URL(loc, UP()).href, 'PATCH', { 'Upload-Offset': String(at) }, b);
      at += b.length;
    }
    const j = await r.json().catch(() => null), id = j && (j.id || (j.asset && j.asset.id));
    if (!id) throw new BufferError('Buffer не підтвердив, що отримав файл.', 'other');
    return id;
  } finally { fs.closeSync(fd); }
}

const cut16 = (s, n) => { s = String(s || '').replace(/[<>]/g, ''); if (s.length <= n) return s; s = s.slice(0, n); return /[\ud800-\udbff]$/.test(s) ? s.slice(0, -1) : s; };
// публікує одразу; повертає { id, status }
async function publish(o, { channelId, assetId, title, text, privacy }) {
  let d;
  try {
    d = await gql(o, 'mutation Publish($input: CreatePostInput!) { createPost(input: $input) { __typename ... on PostActionSuccess { post { id status } } ... on MutationError { message } } }', { input: {
      channelId, text: cut16(text, 4900), schedulingType: 'automatic', mode: 'shareNow', assets: [{ video: { id: assetId } }],
      metadata: { youtube: { title: cut16(title, 100), categoryId: GAMING, privacy: PRIVACY.includes(privacy) ? privacy : 'public', madeForKids: false } } } }, (x) => x.createPost && x.createPost.post && x.createPost.post.id);
  } catch (e) { e.sent = !(e.kind === 'key' || e.kind === 'limit' || /VALIDATION|BAD_USER_INPUT|NOT_FOUND|PARSE/.test(String(e.code || ''))); throw e; }
  const c = d.createPost || {}, p = c.post;
  if (!p || !p.id) {
    const x = new BufferError('Buffer не прийняв: ' + String(c.message || '?').slice(0, 300), 'other');
    x.sent = !/^(InvalidInput|LimitReached|NotFound|Unauthorized)Error$/.test(c.__typename || '');   // точна відмова - відео не вийшло; усе інше - невідомо
    throw x;
  }
  return { id: p.id, status: p.status };
}
// { state: 'sending' | 'sent' | 'error' | 'unknown', url, error }
async function status(o, id) {
  const p = (await gql(o, 'query Status($input: PostInput!) { post(input: $input) { id status externalLink error { message } } }', { input: { id } })).post;
  const s = String((p && p.status) || '').toLowerCase();
  return { state: s === 'sent' ? 'sent' : s === 'error' ? 'error' : p ? 'sending' : 'unknown', url: p && /^https:\/\//.test(p.externalLink || '') ? p.externalLink : null, error: (p && p.error && String(p.error.message || '').slice(0, 300)) || null };
}

module.exports = { channels, upload, publish, status, BufferError, PRIVACY };
