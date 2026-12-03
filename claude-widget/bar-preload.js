const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('widget', {
  send: (cmd) => ipcRenderer.send('bar', cmd),
  onPinned: (cb) => ipcRenderer.on('pinned', (_e, value) => cb(value)),
  onUpdateReady: (cb) => ipcRenderer.on('update-ready', () => cb()),
  onFps: (cb) => ipcRenderer.on('fps', (_e, info) => cb(info)),
  onVersion: (cb) => ipcRenderer.on('version', (_e, v) => cb(v)),
  platform: process.platform,
});
