// Збирає всі тексти для перекладу (розмітка + виклики tr('…')) і перевіряє, що для кожного є ru та en.
// node tests/i18n_keys.js            - перевірка (код виходу 1, якщо чогось бракує)
// node tests/i18n_keys.js --missing  - список ключів без перекладу (JSON)
const fs = require('fs');
const path = require('path');
const APP = path.join(__dirname, '..', 'app');
const keys = new Map();   // ключ -> де знайдено
const add = (k, where) => { if (/[Ѐ-ӿ]/.test(k) && !keys.has(k)) keys.set(k, where); };

// розмітка: текстові вузли й атрибути title/placeholder/aria-label
const html = fs.readFileSync(path.join(APP, 'ui', 'index.html'), 'utf8').replace(/<!--[\s\S]*?-->/g, '').replace(/<script[\s\S]*?<\/script>/g, '');
for (const m of html.matchAll(/(?:title|placeholder|aria-label|alt)="([^"]*)"/g)) add(m[1].replace(/&amp;/g, '&'), 'index.html');
for (const m of html.replace(/<[^>]*translate="no"[^>]*>[^<]*</g, '<').matchAll(/>([^<>]+)</g)) { const k = m[1].trim(); if (k) add(k.replace(/&amp;/g, '&').replace(/&nbsp;/g, ' '), 'index.html'); }

// виклики tr('…') з рядковим літералом
const files = [path.join(APP, 'main.js'), path.join(APP, 'ui', 'app.js'), ...fs.readdirSync(path.join(APP, 'lib')).map((f) => path.join(APP, 'lib', f))];
for (const f of files) {
  const src = fs.readFileSync(f, 'utf8');
  for (const m of src.matchAll(/\btr\(\s*'((?:[^'\\]|\\.)*)'/g)) add(m[1].replace(/\\'/g, "'").replace(/\\n/g, '\n'), path.basename(f));
  // рядки з позначкою «// i18n-keys»: усі літерали в них - ключі (таблиці назв, які перекладаються при показі)
  for (const line of src.split('\n').filter((l) => /\/\/ i18n-keys\s*$/.test(l))) for (const m of line.matchAll(/'((?:[^'\\]|\\.)*)'/g)) add(m[1].replace(/\\'/g, "'"), path.basename(f));
  for (const m of src.matchAll(/\btr\(\s*"((?:[^"\\]|\\.)*)"/g)) add(m[1].replace(/\\"/g, '"').replace(/\\n/g, '\n'), path.basename(f));
}

const ru = require(path.join(APP, 'ui', 'i18n-ru.js')), en = require(path.join(APP, 'ui', 'i18n-en.js'));
const missing = [...keys.keys()].filter((k) => !ru[k] || !en[k]);
const vars = (s) => [...String(s).matchAll(/\{(\w+)\}/g)].map((m) => m[1]).sort().join(',');
const badVars = [...keys.keys()].filter((k) => (ru[k] && vars(ru[k]) !== vars(k)) || (en[k] && vars(en[k]) !== vars(k)));
const unused = [...new Set([...Object.keys(ru), ...Object.keys(en)])].filter((k) => !keys.has(k));
if (process.argv.includes('--missing')) { console.log(JSON.stringify(missing.map((k) => [k, keys.get(k)]), null, 1)); process.exit(0); }
console.log(`keys ${keys.size}, missing ${missing.length}, placeholder mismatch ${badVars.length}, unused ${unused.length}`);
if (badVars.length) console.log('placeholder mismatch:', badVars);
if (missing.length) console.log('missing (first 20):', missing.slice(0, 20));
if (unused.length) console.log('unused (first 20):', unused.slice(0, 20));
process.exit(missing.length || badVars.length ? 1 : 0);
