const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('motion', {
  workspace: (action, args) => ipcRenderer.invoke('motion:workspace', action, args),
  catalog: () => ipcRenderer.invoke('motion:catalog'),
  shells: () => ipcRenderer.invoke('motion:shells'),
  history: () => ipcRenderer.invoke('motion:history'),
  gitBranches: (dirs) => ipcRenderer.invoke('motion:git-branches', dirs),
  pickDirectory: (defaultPath) => ipcRenderer.invoke('motion:pick-directory', defaultPath),
  start: (details) => ipcRenderer.invoke('motion:start', details),
  input: (id, data) => ipcRenderer.send('motion:input', id, data),
  resize: (id, cols, rows) => ipcRenderer.send('motion:resize', id, cols, rows),
  close: (id) => ipcRenderer.send('motion:close', id),
  acknowledgeOutput: (id, bytes) => ipcRenderer.send('motion:acknowledge-output', id, bytes),
  onData: (callback) => ipcRenderer.on('motion:data', (_event, id, data, bytes) => callback(id, data, bytes)),
  onExit: (callback) => ipcRenderer.on('motion:exit', (_event, id, code) => callback(id, code)),
});
