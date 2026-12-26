/**
 * WebSocket ⇄ ipcMain: each browser page (one socket) is a "webContents" for the desktop main-process modules, so
 * their per-page logic (CCXT feeds and vendor connections stop when their page goes away, data goes only to the page
 * that asked) works as in the desktop app. Invokes answer with a result; `send` calls are fire-and-forget.
 */
import type { IpcMainShim } from './electronShim';
import type { ClientMsg, ServerMsg } from '../src/web/wire';

export type Role = 'tab' | 'worker';

export interface WebSender {
  readonly id: number;
  readonly role: Role;
  /** Whose page it is (their workspace): limits are counted per user. */
  readonly owner?: string;
  send(ch: string, ...args: unknown[]): void;
  isDestroyed(): boolean;
  on(ev: string, cb: () => void): WebSender;
  once(ev: string, cb: () => void): WebSender;
  getZoomFactor(): number;
  getURL(): string;
  /** The socket closed: 'destroyed' listeners run (the modules stop this page's feeds). */
  destroy(): void;
}

export function createSender(id: number, role: Role, push: (m: ServerMsg) => void, owner?: string): WebSender {
  let dead = false;
  const evs = new Map<string, Array<() => void>>();
  const s: WebSender = {
    id,
    role,
    owner,
    send(ch, ...args) {
      if (!dead) push({ t: 'event', ch, args });
    },
    isDestroyed: () => dead,
    on(ev, cb) {
      const l = evs.get(ev) ?? [];
      l.push(cb);
      evs.set(ev, l);
      return s;
    },
    once(ev, cb) {
      return s.on(ev, cb);
    },
    getZoomFactor: () => 1,
    getURL: () => 'trademax-web://app',
    destroy() {
      if (dead) return;
      dead = true;
      for (const cb of evs.get('destroyed') ?? []) {
        try {
          cb();
        } catch (e) {
          console.error('sender destroyed listener:', e instanceof Error ? e.message : e);
        }
      }
      evs.clear();
    },
  };
  return s;
}

/** Desktop channels the web build answers with a reason instead of running them (live orders / local programs). */
export const WEB_REFUSED: Record<string, string> = {
  'mt5-send': 'MetaTrader 5 commands are not available in the web version.',
  'tvsig-config-set': 'TradingView trade signals are not available in the web version.',
};
export const NOT_AVAILABLE = 'Not available in the TradeMax web version.';

export interface RouterOpts {
  /** Optional per-call check (returns a refusal reason). */
  guard?: (ch: string, args: unknown[], sender: WebSender) => string | undefined;
}

/** Runs one page message; returns the reply for an invoke. Never throws. */
export async function routeMessage(ipc: IpcMainShim, sender: WebSender, msg: ClientMsg, o: RouterOpts = {}): Promise<ServerMsg | undefined> {
  if (!msg || typeof msg !== 'object' || typeof msg.ch !== 'string' || !Array.isArray(msg.args)) return undefined;
  const event = { sender, senderFrame: { url: sender.getURL() }, reply: (ch: string, ...a: unknown[]) => sender.send(ch, ...a) };
  const refused = WEB_REFUSED[msg.ch] ?? o.guard?.(msg.ch, msg.args, sender);
  if (msg.t === 'send') {
    if (refused) return undefined;
    for (const fn of ipc.listeners.get(msg.ch) ?? []) {
      try {
        await fn(event, ...msg.args);
      } catch (e) {
        console.error(`ipc ${msg.ch}:`, e instanceof Error ? e.message : e);
      }
    }
    return undefined;
  }
  if (msg.t !== 'invoke' || !Number.isInteger(msg.id)) return undefined;
  if (refused) return { t: 'result', id: msg.id, ok: false, error: refused };
  const fn = ipc.handlers.get(msg.ch);
  if (!fn) return { t: 'result', id: msg.id, ok: false, error: NOT_AVAILABLE };
  try {
    return { t: 'result', id: msg.id, ok: true, value: await fn(event, ...msg.args) };
  } catch (e) {
    return { t: 'result', id: msg.id, ok: false, error: e instanceof Error ? e.message : String(e) };
  }
}
