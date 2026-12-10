// Exposes a small, explicit native API to the renderer.
const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('native', {
  openFile: (kind) => ipcRenderer.invoke('dialog:openFile', kind),
  openFiles: (kind) => ipcRenderer.invoke('dialog:openFiles', kind),
  readFile: (p) => ipcRenderer.invoke('fs:readFile', p),
  saveFile: (opts) => ipcRenderer.invoke('dialog:saveFile', opts),
  saveMany: (opts) => ipcRenderer.invoke('dialog:saveMany', opts),
  getPendingOpen: () => ipcRenderer.invoke('app:getPendingOpen'),
  confirmClose: () => ipcRenderer.invoke('app:confirmClose'),
  confirm: (message, buttons) => ipcRenderer.invoke('app:confirm', { message, buttons }),
  findBlender: () => ipcRenderer.invoke('blender:find'),
  locateBlender: () => ipcRenderer.invoke('blender:locate'),
  blenderExport: (opts) => ipcRenderer.invoke('blender:export', opts),
  liveLink: {
    start: (port) => ipcRenderer.invoke('livelink:start', port),
    stop: () => ipcRenderer.invoke('livelink:stop'),
    status: () => ipcRenderer.invoke('livelink:status'),
    publish: (kind, data) => ipcRenderer.invoke('livelink:publish', { kind, data }),
    openBlender: (addon, port) => ipcRenderer.invoke('livelink:openBlender', { addon, port }),
    onEvent: (cb) => ipcRenderer.on('livelink', (_e, ev) => cb(ev)),
  },
  onMenu: (cb) => ipcRenderer.on('menu', (_e, cmd) => cb(cmd)),
  onBeforeClose: (cb) => ipcRenderer.on('app:before-close', () => cb()),
});
