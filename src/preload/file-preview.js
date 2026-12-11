'use strict';

const { contextBridge, ipcRenderer } = require('electron');

if (process.isMainFrame === true
  && typeof location === 'object'
  && location !== null
  && /^file:.*\/file-preview\.html(?:[?#].*)?$/iu.test(location.href)) {
  contextBridge.exposeInMainWorld('filePreview', {
    getState: () => ipcRenderer.invoke('shell:file-preview-state'),
    openInWorkbench: () => ipcRenderer.invoke('shell:file-preview-open-in-workbench'),
    /** @param {(state: unknown) => void} handler */
    onUpdate(handler) {
      const listener = (/** @type {Electron.IpcRendererEvent} */ _event, /** @type {unknown} */ state) => handler(state);
      ipcRenderer.on('shell:file-preview-update', listener);
      return () => ipcRenderer.removeListener('shell:file-preview-update', listener);
    },
    /** @param {(theme: unknown) => void} handler */
    onTheme(handler) {
      const listener = (/** @type {Electron.IpcRendererEvent} */ _event, /** @type {unknown} */ theme) => handler(theme);
      ipcRenderer.on('shell:theme', listener);
      return () => ipcRenderer.removeListener('shell:theme', listener);
    },
  });
}
