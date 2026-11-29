/**
 * What `require('electron')` gives electron/preload.cjs in the web build (vite.config.ts maps the import here):
 * contextBridge puts the APIs on window, ipcRenderer is the WebSocket client of src/web/ipc.ts. The preload file
 * itself is the desktop app's, unchanged, so both builds expose the same window.trademax* APIs.
 */
import type { IpcListener, WebIpc } from './ipc';

let ipc: WebIpc | undefined;
export function setIpc(i: WebIpc): void {
  ipc = i;
}
const need = (): WebIpc => {
  if (!ipc) throw new Error('the TradeMax server connection is not ready');
  return ipc;
};

export const ipcRenderer = {
  invoke: (ch: string, ...args: unknown[]) => need().invoke(ch, ...args),
  send: (ch: string, ...args: unknown[]) => need().send(ch, ...args),
  on: (ch: string, l: IpcListener) => need().on(ch, l),
  removeListener: (ch: string, l: IpcListener) => need().removeListener(ch, l),
};

export const contextBridge = {
  exposeInMainWorld(key: string, api: unknown): void {
    (window as unknown as Record<string, unknown>)[key] = api;
  },
};
