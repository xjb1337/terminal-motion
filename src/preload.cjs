const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('motion', {
  availability: () => ipcRenderer.invoke('motion:availability'),
  start: (details) => ipcRenderer.invoke('motion:start', details),
  input: (id, data) => ipcRenderer.send('motion:input', id, data),
  resize: (id, cols, rows) => ipcRenderer.send('motion:resize', id, cols, rows),
  close: (id) => ipcRenderer.send('motion:close', id),
  acknowledgeOutput: (id, bytes) => ipcRenderer.send('motion:acknowledge-output', id, bytes),
  onData: (callback) => ipcRenderer.on('motion:data', (_event, id, data, bytes) => callback(id, data, bytes)),
  onExit: (callback) => ipcRenderer.on('motion:exit', (_event, id, code) => callback(id, code)),
});
