const { contextBridge, ipcRenderer } = require('electron');
contextBridge.exposeInMainWorld('walkie', {
  getState: () => ipcRenderer.invoke('get-state'),
  onState: (cb) => ipcRenderer.on('state', (_e, s) => cb(s)),
  onPeerConnected: (cb) => ipcRenderer.on('peer-connected', (_e, d) => cb(d)),
  onPeerDisconnected: (cb) => ipcRenderer.on('peer-disconnected', () => cb()),
  onSignal: (cb) => ipcRenderer.on('signal', (_e, d) => cb(d)),
  onTalk: (cb) => ipcRenderer.on('talk', (_e, d) => cb(d)),
  signal: (d) => ipcRenderer.send('signal', d),
  talk: (on) => ipcRenderer.send('talk', on),
  setDnd: (v) => ipcRenderer.send('set-dnd', v),
  notifyWhenFree: (v) => ipcRenderer.send('notify-when-free', v),
  saveSettings: (s) => ipcRenderer.send('save-settings', s),
  stopFlash: () => ipcRenderer.send('stop-flash'),
});
