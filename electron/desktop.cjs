const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('desktop', {
  run: (command, value) => ipcRenderer.invoke('desktop', command, value),
  onTransfer: listener => ipcRenderer.on('transfer', (_, task) => listener(task)),
  onPrompt: listener => ipcRenderer.once('prompt', (_, data) => listener(data))
});
