'use strict';
const { contextBridge, ipcRenderer, webUtils } = require('electron');

contextBridge.exposeInMainWorld('cv', {
  call: (ch, ...a) => ipcRenderer.invoke(ch, ...a),
  on: (ch, fn) => {
    const h = (_e, d) => fn(d);
    ipcRenderer.on(ch, h);
    return () => ipcRenderer.removeListener(ch, h);
  },
  // шлях до файлу, перетягнутого у вікно
  filePath: (file) => { try { return webUtils.getPathForFile(file); } catch { return ''; } },
});
