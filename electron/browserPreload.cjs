// Bridge for the TradeMax Browser toolbar page (dist/browser.html) only. Website tabs have NO preload.
const { contextBridge, ipcRenderer } = require('electron');

const CALLS = [
  'state', 'new-tab', 'close-tab', 'activate', 'move-tab', 'duplicate', 'reopen', 'navigate', 'back', 'forward', 'reload', 'stop', 'home',
  'zoom', 'find', 'find-stop', 'print', 'devtools', 'mute', 'bookmark-toggle', 'bookmark-remove', 'history', 'history-clear', 'suggest',
  'downloads', 'download-action', 'ui-height', 'expand', 'dock', 'detach', 'close', 'new-window', 'clear-data', 'open-external',
];
const EVENTS = ['state', 'downloads', 'find-result', 'find-open', 'focus-omnibox', 'panel', 'toggle-bookmark-bar'];

contextBridge.exposeInMainWorld('tmBrowser', {
  call(name, args) {
    if (!CALLS.includes(name)) return Promise.reject(new Error('unknown call'));
    return ipcRenderer.invoke(`tmb:${name}`, args && typeof args === 'object' ? args : {});
  },
  on(name, cb) {
    if (!EVENTS.includes(name)) return () => undefined;
    const l = (_e, payload) => cb(payload);
    ipcRenderer.on(`tmb:${name}`, l);
    return () => ipcRenderer.removeListener(`tmb:${name}`, l);
  },
});
