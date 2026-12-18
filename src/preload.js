'use strict';

const { contextBridge, ipcRenderer } = require('electron');

const on = (channel) => (cb) => {
  const h = (_e, payload) => cb(payload);
  ipcRenderer.on(channel, h);
  return () => ipcRenderer.removeListener(channel, h);
};

contextBridge.exposeInMainWorld('api', {
  loadSettings: () => ipcRenderer.invoke('settings:load'),
  pickKeyFile: () => ipcRenderer.invoke('keyfile:pick'),
  forgetHost: (hostId) => ipcRenderer.invoke('host:forget', hostId),
  connect: (opts) => ipcRenderer.invoke('ssh:connect', opts),
  disconnect: () => ipcRenderer.invoke('ssh:disconnect'),
  input: (data) => ipcRenderer.send('ssh:input', data),
  resize: (cols, rows) => ipcRenderer.send('ssh:resize', { cols, rows }),
  onData: on('ssh:data'),
  onStats: on('ssh:stats'),
  onStatus: on('ssh:status'),
});
