/**
 * Web build start-up, before the app's own entry (src/main.ts / src/journalWindow.ts) is imported:
 *  1. pull the workspace (localStorage) from the server, or go to the sign-in page;
 *  2. connect the WebSocket IPC and load the desktop preload (electron/preload.cjs) on top of it, so the page gets
 *     the same window.trademaxDesktop / trademaxAi / trademaxNotify / trademaxNet APIs as the desktop app;
 *  3. adapt the few that are about desktop windows / local programs (see adaptDesktopApi);
 *  4. tabs push their changes back; automatic alerts are left to the server's alert engine while it runs.
 */
import { createWebIpc, WebIpc } from './ipc';
import { setIpc } from './electronShim';
import { applyRemoteState, AuthRequired, pullState, startPush } from './stateSync';
import type { ServerMsg } from './wire';

export interface WebStatus {
  role: 'tab' | 'worker';
  /** The server's alert engine (headless TradeMax) is connected and evaluating alerts. */
  worker: boolean;
}
export interface TradeMaxWeb {
  status(): WebStatus;
  onStatus(cb: (s: WebStatus) => void): () => void;
  signOut(): void;
}

/** Desktop-only parts of window.trademaxDesktop that have no meaning on a server (the app shows its browser fallback). */
export const DESKTOP_ONLY = ['browser', 'onMt5', 'onMt5Conn', 'mt5Send', 'mt5Status', 'bridges', 'dtcPublish', 'dtcStatus', 'tvSignals', 'tvWebhook'] as const;
/** Channels whose server-side state (open feeds / files) belongs to this page's socket. */
const STATEFUL = new Set(['ccxt-start', 'vendor-open', 'rec-open']);

const me = async (): Promise<unknown> => {
  try {
    const r = await fetch('./api/me', { credentials: 'same-origin', cache: 'no-store' });
    return r.ok ? ((await r.json()) as { user?: unknown }).user ?? null : null;
  } catch {
    return null;
  }
};

/** Applies the web differences to the preload's API object (exported for tests). */
export function adaptDesktopApi(d: Record<string, unknown>, win: Pick<Window, 'open'>, storage: Pick<Storage, 'getItem' | 'setItem'>): void {
  for (const k of DESKTOP_ONLY) delete d[k];
  // Layout → New window / a pane's ⧉: another browser tab with the same query the desktop app gives chart windows.
  d.openChartWindow = async (o: { kind?: string; symbol?: string; tf?: string }) => {
    const n = (Number(storage.getItem('trademax.web.nextWin')) || 1) + 1;
    storage.setItem('trademax.web.nextWin', String(n >= 16 ? 1 : n));
    const q = new URLSearchParams({ win: String(n) });
    for (const k of ['kind', 'symbol', 'tf'] as const) if (o?.[k]) q.set(k, String(o[k]));
    return win.open(`./index.html?${q}`, '_blank') ? { ok: true } : { error: 'The browser blocked the new window (allow pop-ups for this site).' };
  };
  d.openToolWindow = async (tool: string) => {
    if (tool !== 'journal') return { error: 'Unknown window.' };
    return win.open('./journal.html', '_blank') ? { ok: true } : { error: 'The browser blocked the new window (allow pop-ups for this site).' };
  };
  // File → Account: the Petronous SSO user of this browser's session and Sign out (ends the Keycloak session).
  d.sso = {
    status: async () => {
      const u = await me();
      return u ? { signedIn: true, user: u, reason: null, detail: null } : { signedIn: false, user: null, reason: 'notSignedIn', detail: null };
    },
    user: me,
    signIn: async () => (win.open('./login', '_self'), { signedIn: false, user: null, reason: 'notSignedIn', detail: null }),
    enter: async () => true,
    signOut: async () => (win.open('./logout', '_self'), true),
  };
  d.openExternal = async (url: string) => {
    if (!/^https:\/\/[^\s]+$/.test(String(url))) return false;
    win.open(String(url), '_blank', 'noopener,noreferrer');
    return true;
  };
}

function toLogin(): never {
  location.replace(`./login?next=${encodeURIComponent(location.pathname + location.search)}`);
  throw new AuthRequired('sign in');
}

export async function bootWeb(): Promise<void> {
  // After an update the server no longer has the code files an already-open page asks for when a button opens a
  // panel: reload once to get the new version (at most once a minute, so a real outage cannot loop).
  addEventListener('vite:preloadError', (ev) => {
    let last = 0;
    try {
      last = Number(sessionStorage.getItem('trademax.web.reloadAt')) || 0;
    } catch {
      /* storage unavailable */
    }
    if (Date.now() - last < 60_000) return;
    ev.preventDefault();
    try {
      sessionStorage.setItem('trademax.web.reloadAt', String(Date.now()));
    } catch {
      /* storage unavailable */
    }
    location.reload();
  });
  const base = new URL('./', location.href).pathname;
  let role: WebStatus['role'] = 'tab';
  try {
    const snap = await pullState({ storage: localStorage, fetchFn: fetch.bind(window), base });
    role = snap.role === 'worker' ? 'worker' : 'tab';
  } catch (e) {
    if (e instanceof AuthRequired) toLogin();
    console.warn('TradeMax server state:', e instanceof Error ? e.message : e);
  }
  let usedStateful = false;
  let status: WebStatus = { role, worker: false };
  const cbs = new Set<(s: WebStatus) => void>();
  const ws = `${location.protocol === 'https:' ? 'wss' : 'ws'}://${location.host}${base}api/ipc`;
  const raw = createWebIpc({
    url: ws,
    onAuthLost: toLogin,
    // The server stopped this page's feeds when the socket dropped: start them again the way the app does at load.
    onReconnect: () => usedStateful && location.reload(),
  });
  const ipc: WebIpc = Object.assign(Object.create(raw) as WebIpc, { invoke: (ch: string, ...a: unknown[]) => ((usedStateful ||= STATEFUL.has(ch)), raw.invoke(ch, ...a)) });
  // Another tab / device (or the Notifications panel there) changed the workspace: follow it live.
  raw.on('tm-state', (_e, p) => void applyRemoteState(localStorage, (p ?? {}) as { set?: Record<string, string>; del?: string[] }));
  raw.onServer((m: ServerMsg) => {
    if (m.t !== 'hello') return;
    status = { role: m.role === 'worker' ? 'worker' : 'tab', worker: !!m.worker };
    for (const cb of cbs) cb(status);
  });
  setIpc(ipc);
  await import('virtual:tm-preload');
  const desk = (window as unknown as { trademaxDesktop?: Record<string, unknown> }).trademaxDesktop;
  if (desk) adaptDesktopApi(desk, window, localStorage);
  const web: TradeMaxWeb = {
    status: () => status,
    onStatus: (cb) => (cbs.add(cb), () => cbs.delete(cb)),
    signOut: () => {
      location.replace(`${base}logout`);
    },
  };
  (window as unknown as { trademaxWeb: TradeMaxWeb }).trademaxWeb = web;
  if (role === 'tab') {
    const flush = startPush({ storage: localStorage, fetchFn: fetch.bind(window), base });
    addEventListener('pagehide', () => void flush());
    // While the server's alert engine runs it sends the automatic alerts; this tab sending them too would double them.
    const { getOutbox } = await import('../notify/outbox');
    const t0 = Date.now();
    let heard = false;
    raw.onServer((m) => void (m.t === 'hello' && (heard = true)));
    getOutbox().autoGate = () =>
      status.worker ? 'sent by the server alert engine (runs 24/7)' : !heard && Date.now() - t0 < 15_000 ? 'waiting for the server alert engine' : undefined;
  }
}
