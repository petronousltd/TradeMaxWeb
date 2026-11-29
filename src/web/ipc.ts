/**
 * The web build's `ipcRenderer`: the same invoke / send / on / removeListener calls electron/preload.cjs makes,
 * carried over one WebSocket to the TradeMax server (server/ipcRouter.ts), where the desktop main-process modules
 * answer them. Calls made before the socket is open wait for it; a dropped socket reconnects with back-off.
 */
import { ClientMsg, decode, encode, ServerMsg } from './wire';

export type IpcListener = (event: { sender: null }, ...args: unknown[]) => void;

export interface WebIpc {
  invoke(ch: string, ...args: unknown[]): Promise<unknown>;
  send(ch: string, ...args: unknown[]): void;
  on(ch: string, l: IpcListener): void;
  removeListener(ch: string, l: IpcListener): void;
  /** Server events for this page (not from the desktop modules): hello, worker status. */
  onServer(cb: (m: ServerMsg) => void): () => void;
  readonly connected: boolean;
  close(): void;
}

interface SocketLike {
  readyState: number;
  send(data: string): void;
  close(code?: number): void;
  onopen: ((ev: unknown) => void) | null;
  onclose: ((ev: { code: number }) => void) | null;
  onmessage: ((ev: { data: unknown }) => void) | null;
  onerror: ((ev: unknown) => void) | null;
}

export interface WebIpcOpts {
  url: string;
  makeSocket?: (url: string) => SocketLike;
  /** An invoke with no answer after this long fails (the server answers every call). */
  timeoutMs?: number;
  /** The server refused the session (signed out / expired). */
  onAuthLost?: () => void;
  /** The socket came back after a drop (the server has forgotten this page's live feeds). */
  onReconnect?: () => void;
  setTimer?: (fn: () => void, ms: number) => unknown;
  clearTimer?: (t: unknown) => void;
}

/** Close code the server uses for a missing / expired session. */
export const AUTH_CLOSE = 4401;
const OPEN = 1;

export function createWebIpc(o: WebIpcOpts): WebIpc {
  const make = o.makeSocket ?? ((u: string) => new WebSocket(u) as unknown as SocketLike);
  const setT = o.setTimer ?? ((fn, ms) => setTimeout(fn, ms));
  const clearT = o.clearTimer ?? ((t) => clearTimeout(t as ReturnType<typeof setTimeout>));
  const timeoutMs = o.timeoutMs ?? 120_000;
  const listeners = new Map<string, Set<IpcListener>>();
  const serverCbs = new Set<(m: ServerMsg) => void>();
  const pending = new Map<number, { resolve(v: unknown): void; reject(e: Error): void; timer: unknown }>();
  const queue: string[] = [];
  let seq = 0;
  let sock: SocketLike | undefined;
  let closed = false;
  let everOpen = false;
  let backoff = 500;

  const failAll = (why: string) => {
    for (const [id, p] of pending) {
      clearT(p.timer);
      p.reject(new Error(why));
      pending.delete(id);
    }
  };

  const connect = () => {
    if (closed) return;
    const s = make(o.url);
    sock = s;
    s.onopen = () => {
      backoff = 500;
      if (everOpen) o.onReconnect?.();
      everOpen = true;
      for (const m of queue.splice(0)) s.send(m);
    };
    s.onmessage = (ev) => {
      let m: ServerMsg;
      try {
        m = decode<ServerMsg>(String(ev.data));
      } catch {
        return;
      }
      if (m.t === 'result') {
        const p = pending.get(m.id);
        if (!p) return;
        pending.delete(m.id);
        clearT(p.timer);
        if (m.ok) p.resolve(m.value);
        else p.reject(new Error(m.error));
      } else if (m.t === 'event') {
        for (const l of [...(listeners.get(m.ch) ?? [])]) {
          try {
            l({ sender: null }, ...m.args);
          } catch (e) {
            console.warn(`ipc listener ${m.ch}:`, e instanceof Error ? e.message : e);
          }
        }
      } else for (const cb of [...serverCbs]) cb(m);
    };
    s.onerror = () => undefined;
    s.onclose = (ev) => {
      if (sock !== s) return;
      sock = undefined;
      failAll('the connection to the TradeMax server was lost');
      if (ev.code === AUTH_CLOSE) {
        closed = true;
        o.onAuthLost?.();
        return;
      }
      if (closed) return;
      setT(connect, backoff);
      backoff = Math.min(backoff * 2, 15_000);
    };
  };

  const post = (m: ClientMsg) => {
    const text = encode(m);
    if (sock && sock.readyState === OPEN) sock.send(text);
    else queue.push(text);
  };

  connect();
  return {
    invoke(ch, ...args) {
      return new Promise((resolve, reject) => {
        if (closed) return reject(new Error('signed out of the TradeMax server'));
        const id = ++seq;
        const timer = setT(() => {
          if (pending.delete(id)) reject(new Error(`the TradeMax server did not answer ${ch}`));
        }, timeoutMs);
        pending.set(id, { resolve, reject, timer });
        post({ t: 'invoke', id, ch, args });
      });
    },
    send(ch, ...args) {
      if (!closed) post({ t: 'send', ch, args });
    },
    on(ch, l) {
      let set = listeners.get(ch);
      if (!set) listeners.set(ch, (set = new Set()));
      set.add(l);
    },
    removeListener(ch, l) {
      listeners.get(ch)?.delete(l);
    },
    onServer(cb) {
      serverCbs.add(cb);
      return () => serverCbs.delete(cb);
    },
    get connected() {
      return !!sock && sock.readyState === OPEN;
    },
    close() {
      closed = true;
      failAll('closed');
      sock?.close();
    },
  };
}
