'use strict';
// Найпростіший .zip (для архіву діагностики): файли стискаються deflate, без папок і шифрування.
const zlib = require('zlib');

const CRC = (() => {
  const t = new Uint32Array(256);
  for (let n = 0; n < 256; n++) { let c = n; for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1; t[n] = c >>> 0; }
  return t;
})();
function crc32(buf) {
  if (typeof zlib.crc32 === 'function') return zlib.crc32(buf) >>> 0;
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i++) c = CRC[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

// files: [{ name, data: Buffer|string }] → Buffer з архівом
function zip(files, when = new Date()) { return build(files, when, files.map((f) => zlib.deflateRawSync(asBuf(f.data)))); }
// те саме, але стискає не блокуючи програму (великий звук)
async function zipAsync(files, when = new Date()) {
  const { promisify } = require('util'), deflate = promisify(zlib.deflateRaw);
  const packed = [];
  for (const f of files) packed.push(await deflate(asBuf(f.data)));
  return build(files, when, packed);
}
const asBuf = (d) => (Buffer.isBuffer(d) ? d : Buffer.from(String(d), 'utf8'));
function build(files, when, packedAll) {
  const dosTime = (when.getHours() << 11) | (when.getMinutes() << 5) | (when.getSeconds() >> 1);
  const dosDate = ((when.getFullYear() - 1980) << 9) | ((when.getMonth() + 1) << 5) | when.getDate();
  const parts = [], central = [];
  let off = 0;
  files.forEach((f, k) => {
    const data = asBuf(f.data);
    const name = Buffer.from(f.name, 'utf8');
    const packed = packedAll[k];
    const store = packed.length >= data.length;   // вже стиснуте (звук) - кладемо як є
    const body = store ? data : packed, method = store ? 0 : 8, crc = crc32(data);
    const loc = Buffer.alloc(30);
    loc.writeUInt32LE(0x04034b50, 0); loc.writeUInt16LE(20, 4); loc.writeUInt16LE(0x0800, 6);   // UTF-8 імена
    loc.writeUInt16LE(method, 8); loc.writeUInt16LE(dosTime, 10); loc.writeUInt16LE(dosDate, 12);
    loc.writeUInt32LE(crc, 14); loc.writeUInt32LE(body.length, 18); loc.writeUInt32LE(data.length, 22);
    loc.writeUInt16LE(name.length, 26); loc.writeUInt16LE(0, 28);
    const cen = Buffer.alloc(46);
    cen.writeUInt32LE(0x02014b50, 0); cen.writeUInt16LE(20, 4); cen.writeUInt16LE(20, 6); cen.writeUInt16LE(0x0800, 8);
    cen.writeUInt16LE(method, 10); cen.writeUInt16LE(dosTime, 12); cen.writeUInt16LE(dosDate, 14);
    cen.writeUInt32LE(crc, 16); cen.writeUInt32LE(body.length, 20); cen.writeUInt32LE(data.length, 24);
    cen.writeUInt16LE(name.length, 28); cen.writeUInt32LE(off, 42);
    parts.push(loc, name, body); central.push(cen, name);
    off += loc.length + name.length + body.length;
  });
  const cd = Buffer.concat(central);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0); end.writeUInt16LE(files.length, 8); end.writeUInt16LE(files.length, 10);
  end.writeUInt32LE(cd.length, 12); end.writeUInt32LE(off, 16);
  return Buffer.concat([...parts, cd, end]);
}

module.exports = { zip, zipAsync, crc32 };
