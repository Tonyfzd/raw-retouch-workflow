// Hardened preload script for ShibaRAW Desktop (Electron).
// Exposes only minimal, explicit local-first desktop capabilities to the Studio UI.
const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('shibaDesktop', Object.freeze({
  isDesktop: true,
  platform: process.platform,
  arch: process.arch,
  pickFolder: () => ipcRenderer.invoke('shiba:pickFolder'),
  notify: (title, body) => ipcRenderer.invoke('shiba:notify', { title: String(title || 'ShibaRAW'), body: String(body || '') }),
  getRuntimeInfo: () => ipcRenderer.invoke('shiba:runtimeInfo'),
  verifyOfflineUpdate: (packagePath, manifestPath, options = {}) =>
    ipcRenderer.invoke('shiba:verifyOfflineUpdate', {
      packagePath,
      manifestPath,
      allowRollback: Boolean(options?.allowRollback)
    })
}));
