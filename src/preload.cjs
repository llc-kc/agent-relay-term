const { contextBridge, ipcRenderer } = require('electron');
const names = [
  'profiles', 'create', 'rename', 'remove', 'connect', 'disconnect', 'key', 'clipboard',
  'copy', 'input', 'resize', 'handoff', 'release', 'logs', 'history',
  'auth', 'localProfiles', 'forget', 'openTab', 'closeTab'
];
const api = Object.fromEntries(names.map(name => [name, value => ipcRenderer.invoke('relay:' + name, value)]));
api.events = callback => ipcRenderer.on('relay:event', (_event, message) => callback(message));
contextBridge.exposeInMainWorld('relay', api);
