const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('widget', {
  send: (cmd) => ipcRenderer.send('bar', cmd),
  onPinned: (cb) => ipcRenderer.on('pinned', (_e, value) => cb(value)),
  platform: process.platform,
});
