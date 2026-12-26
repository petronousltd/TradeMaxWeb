/**
 * Web build start-up, before the app's own entry (src/main.ts / src/journalWindow.ts) is imported:
 *  1. pull the workspace (localStorage) from the server, or go to the sign-in page;
 *  2. connect the WebSocket IPC and load the desktop preload (electron/preload.cjs) on top of it, so the page gets
 *     the same window.trademaxDesktop / trademaxAi / trademaxNotify / trademaxNet APIs as the desktop app;
 *  3. adapt the few that are about desktop windows / local programs (see adaptDesktopApi);
 *  4. tabs push their changes back; automatic alerts are left to the server's alert engine while it runs.
 */
import { createWebIpc, WebIpc } from './ipc';
import { createStreamTracker } from './streamTracker';
import { setIpc } from './electronShim';
import { applyRemoteState, AuthRequired, claimBrowser, pullState, repullState, startPush } from './stateSync';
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

interface MeInfo {
  user: unknown;
  admin?: boolean;
  workspace?: { name: string } | null;
}

/** What other users (not the admin) never see: the setup of feed keys, notification channels and the AI key. */
export const MEMBER_HIDDEN_CSS = [
  'html[data-tm-role=member] #finnhubKeyWrap',
  'html[data-tm-role=member] .ntf-card .ntf-steps, html[data-tm-role=member] .ntf-card .ntf-grid, html[data-tm-role=member] .ntf-card .ntf-seg, html[data-tm-role=member] .ntf-card .ntf-chips',
  'html[data-tm-role=member] .ntf-card [data-a=tgSave], html[data-tm-role=member] .ntf-card [data-a=waSave], html[data-tm-role=member] .ntf-card [data-a=emSave], html[data-tm-role=member] .ntf-card [data-a=tgImport], html[data-tm-role=member] .ntf-card [data-a=test]',
  'html[data-tm-role=member] [data-kai=key], html[data-tm-role=member] [data-kai=savekey], html[data-tm-role=member] [data-kai=forget], html[data-tm-role=member] .kai-muted, html[data-tm-role=member] details.ai-key',
].join(',\n') + ' { display: none !important; }\nhtml[data-tm-role=member] .ntf-card h4::after { content: " · set up by the admin"; font-weight: 400; opacity: .65; font-size: .85em; }';

/**
 * Who this browser is: the admin sets up the feeds, notification channels and AI key for everyone; other users
 * ("member") use them and never see that setup. A user's first visit asks them to create their workspace first.
 */
async function setupAccount(base: string): Promise<void> {
  let info: MeInfo | undefined;
  try {
    const r = await fetch(`${base}api/me`, { credentials: 'same-origin', cache: 'no-store' });
    if (r.status === 401) toLogin();
    if (r.ok) info = (await r.json()) as MeInfo;
  } catch {
    return; // offline: the state pull below reports it
  }
  if (!info?.user) return; // the alert engine (or signed out: the state pull sends the page to sign-in)
  claimBrowser(localStorage, String((info.user as { username?: unknown }).username ?? '').toLowerCase());
  document.documentElement.dataset.tmRole = info.admin ? 'admin' : 'member';
  if (!info.admin) {
    const st = document.createElement('style');
    st.textContent = MEMBER_HIDDEN_CSS;
    document.head.append(st);
  }
  if (!info.workspace) await createWorkspaceScreen(base, info.user as { name?: string; username?: string });
}

const escHtml = (s: string) => s.replace(/[<>&"]/g, (c) => ({ '<': '&lt;', '>': '&gt;', '&': '&amp;', '"': '&quot;' })[c] as string);

/** First visit: a full-screen form; the app loads only after the workspace exists (exported for tests). */
export function createWorkspaceScreen(base: string, user: { name?: string; username?: string }, doc: Document = document, fetchFn: typeof fetch = fetch.bind(window)): Promise<void> {
  return new Promise((resolve) => {
    const wrap = doc.createElement('div');
    wrap.id = 'tmCreateWorkspace';
    wrap.setAttribute('role', 'dialog');
    wrap.setAttribute('aria-modal', 'true');
    wrap.setAttribute('aria-labelledby', 'tmWsTitle');
    wrap.style.cssText =
      'position:fixed;inset:0;z-index:2147483000;display:grid;place-items:center;background:radial-gradient(1200px 700px at 30% 20%,rgba(255,170,90,.18),transparent 60%),rgba(10,7,5,.92);backdrop-filter:blur(14px);font-family:system-ui,sans-serif;color:#efe4da';
    const who = escHtml(String(user.name || user.username || ''));
    wrap.innerHTML = `<form style="width:min(420px,92vw);padding:28px 28px 22px;border-radius:18px;background:linear-gradient(160deg,rgba(255,255,255,.12),rgba(255,255,255,.03));border:1px solid rgba(255,255,255,.18);box-shadow:0 24px 70px rgba(0,0,0,.55),inset 0 1px 0 rgba(255,255,255,.25)">
<h2 id="tmWsTitle" style="margin:0 0 6px;font-size:22px">Create your workspace</h2>
<p style="margin:0 0 18px;opacity:.8;font-size:13.5px;line-height:1.5">Welcome${who ? ', ' + who : ''}. Your workspace keeps your own charts, settings, alerts and journal. It starts from the admin's setup, and your changes never affect other users.</p>
<label style="display:block;font-size:12.5px;opacity:.85;margin-bottom:6px" for="tmWsName">Workspace name</label>
<input id="tmWsName" required minlength="2" maxlength="60" autocomplete="off" style="width:100%;box-sizing:border-box;padding:10px 12px;border-radius:10px;border:1px solid rgba(255,255,255,.22);background:rgba(0,0,0,.35);color:inherit;font-size:15px">
<div id="tmWsErr" role="alert" style="min-height:18px;color:#ff9d8a;font-size:12.5px;margin:8px 0 4px"></div>
<button type="submit" style="width:100%;padding:11px;border-radius:10px;border:0;font-weight:600;font-size:15px;cursor:pointer;color:#1a120c;background:linear-gradient(180deg,#ffc58a,#ff9a4a);box-shadow:0 8px 22px rgba(255,140,60,.35),inset 0 1px 0 rgba(255,255,255,.6)">Create workspace</button>
</form>`;
    doc.body.append(wrap);
    const form = wrap.querySelector('form') as HTMLFormElement;
    const input = wrap.querySelector('#tmWsName') as HTMLInputElement;
    const err = wrap.querySelector('#tmWsErr') as HTMLElement;
    const btn = wrap.querySelector('button') as HTMLButtonElement;
    input.focus();
    form.addEventListener('submit', (ev) => {
      ev.preventDefault();
      const name = input.value.trim();
      if (name.length < 2) return void (err.textContent = 'Give your workspace a name (2–60 characters).');
      err.textContent = '';
      btn.disabled = true;
      void fetchFn(`${base}api/workspace`, { method: 'POST', credentials: 'same-origin', headers: { 'Content-Type': 'application/json', 'X-TradeMax': '1' }, body: JSON.stringify({ name }) })
        .then(async (r) => {
          const j = (await r.json().catch(() => ({}))) as { ok?: boolean; error?: string };
          if (!r.ok || !j.ok) throw new Error(j.error || `HTTP ${r.status}`);
          wrap.remove();
          resolve();
        })
        .catch((e: unknown) => {
          btn.disabled = false;
          err.textContent = e instanceof Error ? e.message : String(e);
        });
    });
  });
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
  await setupAccount(base);
  let role: WebStatus['role'] = 'tab';
  try {
    const snap = await pullState({ storage: localStorage, fetchFn: fetch.bind(window), base });
    role = snap.role === 'worker' ? 'worker' : 'tab';
  } catch (e) {
    if (e instanceof AuthRequired) toLogin();
    console.warn('TradeMax server state:', e instanceof Error ? e.message : e);
  }
  // Server-side streams this page opened: re-opened after a reconnect (no page reload).
  const streams = createStreamTracker();
  let status: WebStatus = { role, worker: false };
  const cbs = new Set<(s: WebStatus) => void>();
  const ws = `${location.protocol === 'https:' ? 'wss' : 'ws'}://${location.host}${base}api/ipc`;
  let flush: ReturnType<typeof startPush> | undefined;
  let reopens = 0;
  /** The server may hold the dropped socket (and its feed ids) for up to a minute: ask again until they are free. */
  const reopen = async (ch: string, args: unknown[], round: number): Promise<void> => {
    for (let i = 0; i < 20 && round === reopens; i++) {
      if (i && !streams.open().some(([c, a]) => c === ch && JSON.stringify(a) === JSON.stringify(args))) return; // closed meanwhile
      let err = '';
      try {
        err = String(((await raw.invoke(ch, ...args)) as { error?: unknown } | undefined)?.error ?? '');
      } catch (e) {
        err = e instanceof Error ? e.message : String(e);
      }
      if (!err) return;
      if (!/another window/.test(err)) return console.warn(`re-open ${ch} after reconnect:`, err);
      await new Promise((r) => setTimeout(r, 5000));
    }
  };
  const raw = createWebIpc({
    url: ws,
    onAuthLost: toLogin,
    // The server stopped this page's feeds when the socket dropped: re-open just those streams (same ids, so the
    // feeds' listeners keep matching) instead of reloading the whole page.
    onReconnect: () => {
      reopens++;
      for (const [ch, args] of streams.open()) void reopen(ch, args, reopens);
      // Edits made elsewhere while this page was away (laptop asleep) come in, after this page's own went out.
      if (flush) void flush().then((clean) => (clean ? repullState({ storage: localStorage, fetchFn: fetch.bind(window), base }) : undefined)).catch(() => undefined);
    },
  });
  const ipc: WebIpc = Object.assign(Object.create(raw) as WebIpc, {
    invoke: (ch: string, ...a: unknown[]) => (streams.invoked(ch, a), raw.invoke(ch, ...a)),
    send: (ch: string, ...a: unknown[]) => (streams.sent(ch, a), raw.send(ch, ...a)),
  });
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
    flush = startPush({ storage: localStorage, fetchFn: fetch.bind(window), base });
    addEventListener('pagehide', () => void flush?.(true));
    // While the server's alert engine runs it sends the automatic alerts; this tab sending them too would double them.
    const { getOutbox } = await import('../notify/outbox');
    const t0 = Date.now();
    let heard = false;
    raw.onServer((m) => void (m.t === 'hello' && (heard = true)));
    getOutbox().autoGate = () =>
      status.worker ? 'sent by the server alert engine (runs 24/7)' : !heard && Date.now() - t0 < 15_000 ? 'waiting for the server alert engine' : undefined;
  }
}
