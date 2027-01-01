'use strict';
const { t: tr } = require('../ui/i18n');
const net = require('net');
const path = require('path');

// Базові аргументи yt-dlp: ті самі, що перевірені в тестовій версії.
function baseArgs(t, s, { proxy, profile }) {
  const a = ['--newline', '--color', 'never', '--no-playlist', '--windows-filenames', '--no-mtime',
    '--socket-timeout', '20', '--retries', '4', '--fragment-retries', '4'];
  if (!t.sys) a.push('--ffmpeg-location', t.bin, '--js-runtimes', 'deno:' + t.deno);
  if (s.account === 'firefox') a.push('--cookies-from-browser', 'firefox:' + profile);
  else if (s.account === 'cookies' && s.cookiesFile) a.push('--cookies', s.cookiesFile);
  if (s.careful) a.push('--sleep-requests', '1', '--sleep-interval', '2');
  if (proxy) a.push('--proxy', proxy);
  if (s.pot && !t.sys && t.potReady) {
    a.push('--plugin-dirs', t.potPlugins, '--extractor-args', 'youtubepot-bgutilcli:cli_path=' + t.pot);
  }
  return a;
}

function formatArgs(q) {
  // 1080p / 720p / 480p: H.264 + AAC у MP4 - грає на будь-якому пристрої ('phone' - старе ім'я для 1080p)
  if (q === 'phone' || q === '1080') return ['-f', 'bv*+ba/b', '-S', 'res:1080,vcodec:h264,acodec:m4a', '--merge-output-format', 'mp4'];
  if (q === '720' || q === '480') return ['-f', 'bv*+ba/b', '-S', `res:${q},vcodec:h264,acodec:m4a`, '--merge-output-format', 'mp4'];
  if (q === 'audio') return ['-f', 'ba[ext=m4a]/ba'];
  return ['-f', 'bv*+ba/b', '--merge-output-format', 'mkv'];
}

function downloadArgs(t, s, ctx, url, opt) {
  const a = baseArgs(t, s, ctx).concat(formatArgs(opt.quality || s.quality));
  if (opt.liveFromStart) a.push('--live-from-start');
  if (opt.waitLive) a.push('--wait-for-video', '30');
  a.push('-P', s.outDir, '-o', '%(title).150B [%(id)s].%(ext)s',
    '--no-simulate', '--no-quiet',
    '-O', 'before_dl:CVINFO\t%(id)s\t%(title)s\t%(thumbnail)s\t%(duration)s\t%(resolution)s\t%(vcodec)s\t%(playable_in_embed)s\t%(availability)s\t%(filesize,filesize_approx)s\t%(artist,creator)s\t%(track)s\t%(album)s\t%(channel,uploader)s',
    '-O', 'after_move:CVFILE\t%(filepath)s',
    '--', url);
  return a;
}

function checkArgs(t, s, ctx, url, quality) {
  return baseArgs(t, s, ctx).concat(formatArgs(quality || s.quality), ['-v', '--simulate',
    '--print', 'CVCHECK\t%(title)s\t%(availability)s\t%(resolution)s\t%(fps)s\t%(vcodec)s\t%(thumbnail)s\t%(duration)s', '--', url]);
}

// для «Дивитися наживо»: назва, тривалість і чи це трансляція, що йде зараз (live_status)
function probeArgs(t, s, ctx, url) {
  return baseArgs(t, s, ctx).concat(['--simulate', '-f', 'ba/b',
    '--print', 'CVPROBE\t%(id)s\t%(title)s\t%(thumbnail)s\t%(duration)s\t%(playable_in_embed)s\t%(availability)s\t%(live_status)s', '--', url]);
}

// стрічка підписок або вкладка каналу, без завантаження відео
function feedArgs(t, s, ctx, url, max) {
  // approximate_date: без нього у плоскому списку немає дат публікації
  return baseArgs(t, s, ctx).concat(['--flat-playlist', '-I', '1:' + (max || 40), '--ignore-errors', '--extractor-args', 'youtubetab:approximate_date',
    '--print', 'CVFEED\t%(id)s\t%(title)s\t%(channel,uploader)s\t%(channel_url,uploader_url)s\t%(duration)s\t%(availability)s\t%(live_status)s\t%(timestamp,release_timestamp)s\t%(view_count)s',
    '--', url]);
}

// Плейлист: список відео (без скачування). --yes-playlist перекриває --no-playlist з baseArgs
function playlistArgs(t, s, ctx, url) {
  return baseArgs(t, s, ctx).concat(['--yes-playlist', '--flat-playlist', '--ignore-errors',
    '--print', 'CVPL\t%(id)s\t%(duration)s\t%(live_status)s\t%(availability)s\t%(title)s\t%(playlist_title)s', '--', url]);   // назви - в кінці: таб у назві нічого не зсуне
}

// «Транскрипти каналу»: увесь список вкладки каналу (без ліміту), лише id/назва/тривалість/статус
function chanListArgs(t, s, ctx, url) {
  return baseArgs(t, s, ctx).concat(['--flat-playlist', '--ignore-errors',
    '--print', 'CVLIST\t%(id)s\t%(title)s\t%(duration)s\t%(live_status)s\t%(availability)s', '--', url]);
}
// звук в оригіналі (без перекодування) + метадані одним рядком JSON. skip: звук уже є, потрібні лише метадані
function chanAudioArgs(t, s, ctx, url, dir, skip) {
  const meta = 'CVMETA\t%(.{id,title,description,channel,channel_id,upload_date,duration,webpage_url,live_status})j';
  // трансляції, що йдуть зараз, і прем'єри не качаємо: був би неповний запис
  const a = baseArgs(t, s, ctx).concat(['-f', 'ba/b', '-o', path.join(dir, 'audio.%(ext)s'), '--match-filter', 'live_status!=is_live & live_status!=is_upcoming']);
  if (skip) return a.concat(['--skip-download', '-O', meta, '--', url]);
  return a.concat(['--no-simulate', '--no-quiet', '-O', 'before_dl:' + meta, '-O', 'after_move:CVFILE\t%(filepath)s', '--', url]);
}

// звук для Short: лише доріжка, не трансляція і не довше 2 годин (тоді файла просто не буде)
function soundArgs(t, s, ctx, url, dir) {
  return baseArgs(t, s, ctx).concat(['-I', '1', '-f', 'ba[ext=m4a]/ba/b', '-o', path.join(dir, 'audio.%(ext)s'), '--match-filter', 'live_status!=?is_live & live_status!=?is_upcoming & duration<?7200',
    '--no-simulate', '--no-quiet', '-O', 'before_dl:CVSOUND\t%(title)s', '-O', 'after_move:CVFILE\t%(filepath)s', '--', url]);
}

function loginArgs(t, s, ctx) {
  return baseArgs(t, s, ctx).concat(['--flat-playlist', '-I', '1', '--print', 'id', ':ytsubs']);
}

// [download]  12.3% of ~  1.20GiB at  3.41MiB/s ETA 05:12
function parseProgress(line) {
  const m = /^\[download\]\s+(\d+(?:\.\d+)?)%(?:\s+of\s+~?\s*([\d.]+\s*\w+))?(?:\s+at\s+([\d.]+\s*\w+\/s))?(?:\s+ETA\s+([\d:]+))?/.exec(line);
  if (!m) return null;
  return { pct: Number(m[1]), size: m[2] || '', speed: m[3] || '', eta: m[4] || '' };
}

function explain(lines, code) {
  const t = lines.join('\n');
  const R = (re) => re.test(t);
  if (R(/not a bot|confirm you.re not a bot/i)) return tr('YouTube просить підтвердити, що ви не бот. Це і є блок. Увійдіть в акаунт, спробуйте пізніше або з іншої мережі.');
  if (R(/HTTP Error 429|Too Many Requests/)) return tr('Забагато запитів: YouTube тимчасово обмежив вашу IP-адресу. Зачекайте годину-дві.');
  if (R(/members-only|Join this channel|channel.s members/i)) return tr('Відео лише для спонсорів каналу. Увійдіть акаунтом зі спонсорством.');
  if (R(/Private video/i)) return tr('Відео приватне: доступ лише за запрошенням власника.');
  if (R(/Sign in to confirm your age|age-restricted/i)) return tr('Відео з віковим обмеженням: потрібен вхід в акаунт.');
  if (R(/Failed to decrypt|DPAPI|App-Bound|Could not copy .*cookie|could not find .*cookies database|cookies database/i)) return tr('Не вдалося прочитати вхід. Натисніть «Увійти», увійдіть у вікні Firefox і закрийте його.');
  if (R(/This live event will begin|Premieres in|is upcoming/i)) return tr('Трансляція ще не почалась. Увімкніть «Чекати початку».');
  if (R(/No space left on device|Errno 28|not enough space on the disk|ENOSPC/i)) return tr('На диску закінчилось місце. Звільніть місце або виберіть іншу папку в налаштуваннях і натисніть «Повторити».');
  if (R(/Conversion failed|Postprocessing:/i)) return tr('Не вдалося склеїти відео і звук. Найчастіше причина - бракує місця на диску. Подробиці в журналі (log.txt).');
  if (R(/HTTP Error 407|Proxy Authentication/i)) return tr('Проксі мережі вимагає пароль (407). Спробуйте з іншої мережі.');
  if (R(/googlevideo\.com.*timed out|timed out.*googlevideo/i)) return tr('Мережа не пускає до відеосерверів YouTube (googlevideo.com). Це не блок YouTube. Спробуйте ще раз - докачування продовжиться.');
  if (R(/timed out|Connection reset|getaddrinfo failed|Network is unreachable/i)) return tr('Проблема зі з\'єднанням (час очікування вичерпано). Спробуйте ще раз.');
  if (R(/HTTP Error 403|403: Forbidden/)) return tr('YouTube відмовив у доступі до потоку (403). Спробуйте «Оновити yt-dlp» у налаштуваннях.');
  if (R(/Requested format is not available/)) return tr('Потрібної якості немає. Виберіть іншу якість.');
  if (R(/Video unavailable|This video is unavailable/)) return tr('Відео недоступне (видалене, заблоковане у країні чи помилка в посиланні).');
  if (R(/requires authentication|login required|Sign in/i)) return tr('Потрібен вхід в акаунт YouTube.');
  if (R(/is not a valid URL|Unsupported URL/i)) return tr('Це посилання не підтримується. Вставте посилання на відео YouTube.');
  return tr('Помилка (код {code}). Подробиці в журналі (log.txt).', { code });
}

function tcpTest(host, port, ms) {
  return new Promise((resolve) => {
    const s = net.connect({ host, port });
    const done = (r) => { s.destroy(); resolve(r); };
    s.setTimeout(ms, () => done(tr('немає відповіді')));
    s.on('connect', () => done('OK'));
    s.on('error', (e) => done(tr('помилка: {e}', { e: e.message })));
  });
}

async function netDiag(lines) {
  const m = /host='([a-z0-9.-]+googlevideo\.com)'/i.exec(lines.join('\n'));
  const out = { youtube: await tcpTest('www.youtube.com', 443, 5000) };
  if (m) { out.cdnHost = m[1]; out.cdn = await tcpTest(m[1], 443, 5000); }
  return out;
}

module.exports = { downloadArgs, checkArgs, loginArgs, chanListArgs, chanAudioArgs, soundArgs, playlistArgs, probeArgs, feedArgs, baseArgs, parseProgress, explain, netDiag };
