const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('widget', {
  send: (cmd) => ipcRenderer.send('bar', cmd),
  onPinned: (cb) => ipcRenderer.on('pinned', (_e, value) => cb(value)),
  onUpdateReady: (cb) => ipcRenderer.on('update-ready', () => cb()),
  onVersion: (cb) => ipcRenderer.on('version', (_e, v) => cb(v)),
  platform: process.platform,
});
