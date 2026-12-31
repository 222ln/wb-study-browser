// preload-ui.js —— 浏览器外壳界面与主进程之间的安全桥
const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('wbNative', {
  invoke: (type, payload) => ipcRenderer.invoke('wb:action', { type, payload }),
  onUi: (cb) => ipcRenderer.on('wb:ui', (_e, msg) => { try { cb(msg); } catch (err) { console.error(err); } }),
  platform: process.platform,
});
