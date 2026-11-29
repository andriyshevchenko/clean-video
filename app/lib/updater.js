'use strict';
// Автооновлення з GitHub Releases: перевірка при старті й кожні 4 години, завантаження у фоні,
// встановлення при виході або за кнопкою «Перезапустити». Дані в %USERPROFILE%\.cleanvideo не чіпаються.

let state = { state: 'idle' };

function start({ app, log, send, isBusy }) {
  if (!app.isPackaged || process.env.CV_HOME || process.env.CV_NO_UPDATE) return { get: () => state, install: () => false, check: () => {} };
  const { autoUpdater } = require('electron-updater');
  autoUpdater.logger = { info: (m) => log('updater', m), warn: (m) => log('updater warn', m), error: (m) => log('updater error', m), debug: () => {} };
  autoUpdater.autoDownload = true;
  autoUpdater.autoInstallOnAppQuit = true;
  const set = (s) => { state = s; send('update', state); };
  autoUpdater.on('checking-for-update', () => { if (state.state !== 'ready') set({ state: 'checking' }); });
  autoUpdater.on('update-not-available', () => { if (state.state !== 'ready') set({ state: 'latest', version: app.getVersion() }); });
  autoUpdater.on('update-available', (i) => set({ state: 'downloading', version: i.version, pct: 0 }));
  autoUpdater.on('download-progress', (p) => set({ state: 'downloading', version: state.version, pct: Math.round(p.percent || 0) }));
  autoUpdater.on('update-downloaded', (i) => set({ state: 'ready', version: i.version }));
  autoUpdater.on('error', (e) => { log('updater error', e && (e.stack || e.message || e)); if (state.state !== 'ready') set({ state: 'error', message: String(e && e.message || e).slice(0, 200) }); });
  const check = () => autoUpdater.checkForUpdates().catch((e) => log('updater check failed', e && e.message));
  setTimeout(check, 8000);
  setInterval(check, 4 * 3600 * 1000);
  return {
    get: () => state,
    check,
    install: (force) => {
      if (state.state !== 'ready') return false;
      if (!force && isBusy()) return 'busy';
      setImmediate(() => autoUpdater.quitAndInstall(true, true));   // тихо встановити й запустити знову
      return true;
    },
  };
}

module.exports = { start };
