'use strict';

const { contextBridge, ipcRenderer } = require('electron');
contextBridge.exposeInMainWorld('lockScreen', {
  onLite: (apply) => { ipcRenderer.on('lock-screen:lite', (_event, lite) => apply(lite === true)); },
  status: () => ipcRenderer.invoke('lock-screen:status'),
  password: (value) => ipcRenderer.invoke('lock-screen:password', value),
  touch: () => ipcRenderer.invoke('lock-screen:touch'),
  quit: () => ipcRenderer.invoke('lock-screen:quit'),
});
