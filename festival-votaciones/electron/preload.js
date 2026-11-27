'use strict';
const { contextBridge, ipcRenderer } = require('electron');

// Solo se expone a las páginas locales (configuración / error), nunca a un servidor remoto.
if (location.protocol === 'file:') {
  contextBridge.exposeInMainWorld('desktop', {
    state: () => ipcRenderer.invoke('state'),
    save: cfg => ipcRenderer.invoke('save', cfg),
    retry: () => ipcRenderer.invoke('retry'),
    changeMode: () => ipcRenderer.invoke('change-mode')
  });
}
