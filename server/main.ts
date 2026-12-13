/**
 * TradeMax web server: serves the web build (dist-web) behind Petronous SSO (as the desktop app), answers the app's desktop APIs
 * over one WebSocket per page with the desktop main-process modules (server/modules.ts), mirrors the workspace
 * (server/state.ts), proxies the CORS-less market-data hosts (server/proxy.ts), and runs the 24/7 alert engine
 * (server/worker.ts). No live trading: broker orders and auto-trading are not part of the web build.
 *
 * Environment: see .env.example (PORT, TRADEMAX_DOMAIN / TRADEMAX_PUBLIC_URL, TRADEMAX_SSO_CLIENT_ID[_SECRET], TRADEMAX_DATA_DIR, TRADEMAX_SECRET_KEY[_FILE],
 * TRADEMAX_ALERT_ENGINE, CHROMIUM_PATH, TRADEMAX_TZ, TRUST_PROXY, TRADEMAX_ALLOWED_USERS, TRADEMAX_ADMIN_USERS).
 *
 * Users: one workspace each (server/workspaces.ts). The admin's is the server's original workspace and holds the feed
 * API keys / data connections for everybody and everyone's default settings; other users create theirs at first sign-in.
 */
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { WebSocket, WebSocketServer } from 'ws';
import { createRequire } from 'node:module';
import { cookie, COOKIE, createAuth, parseCookies, type TokenInfo } from './auth';
import { createIpcMain, createSafeStorage, loadSecretKey, setDataDir, setSafeStorage } from './electronShim';
import { desktopLoginPage, json, readBody, safeNext, sameOrigin, SECURITY_HEADERS, serveStatic } from './http';
import { WebSso, type SsoCore, type SsoUser } from './sso';
import { createWorkspace, cleanWorkspaceName, isAdmin, isPrimaryAdmin, LayeredState, OwnState, readWorkspaceInfo, userKey, workspaceAccess, type AccessConfig, type WorkspaceState } from './workspaces';
import type { IpcMainShim } from './electronShim';
import { createSender, routeMessage, type WebSender } from './ipcRouter';
import { registerPersonalModules, registerSharedModules } from './modules';
import { proxyHttp, proxyUpgrade } from './proxy';
import { SendLog, wrapNotifySend } from './sendLog';
import { StateStore } from './state';
import { AlertWorker, type BrowserLike } from './worker';
import { AUTH_CLOSE } from '../src/web/ipc';
import { decode, encode, type ClientMsg, type ServerMsg } from '../src/web/wire';

const env = process.env;
const PORT = Number(env.PORT) || 8080;
const HOST = env.HOST || '0.0.0.0';
const APP_DIR = path.resolve(env.TRADEMAX_APP_DIR || process.cwd());
const WEB_DIR = path.resolve(env.TRADEMAX_WEB_DIR || path.join(APP_DIR, 'dist-web'));
const DATA_DIR = path.resolve(env.TRADEMAX_DATA_DIR || path.join(APP_DIR, 'data'));
const TRUST_PROXY = env.TRUST_PROXY === '1' || env.TRUST_PROXY === 'true';
const ENGINE_ON = (env.TRADEMAX_ALERT_ENGINE ?? 'on') !== 'off';

fs.mkdirSync(DATA_DIR, { recursive: true, mode: 0o700 });
setDataDir(DATA_DIR);
const secretKey = loadSecretKey(DATA_DIR);
const safe = createSafeStorage(secretKey);
setSafeStorage(safe);
const auth = createAuth({ key: crypto.createHmac('sha256', secretKey).update('trademax-session-v1').digest() });

// ── Sign-in: Petronous SSO, as in the desktop app (server/sso.ts). ──
const PUBLIC_URL = (env.TRADEMAX_PUBLIC_URL || (env.TRADEMAX_DOMAIN ? `https://${env.TRADEMAX_DOMAIN}` : `http://localhost:${PORT}`)).replace(/\/+$/, '');
/** Like the desktop's TRADEMAX_SSO=off (unpackaged builds only): local testing only, never on a public address. */
const SSO_OFF = env.TRADEMAX_SSO === 'off';
if (SSO_OFF && !/^(127\.0\.0\.1|localhost|::1)$/.test(HOST)) throw new Error('TRADEMAX_SSO=off is only allowed with HOST=127.0.0.1 (local testing)');
const ssoCore = createRequire(path.join(APP_DIR, 'electron', 'main.cjs'))('./sso.cjs') as SsoCore;
/**
 * Who may use this server (the Keycloak role is organisation-wide): admins (TRADEMAX_ADMIN_USERS, or else the first
 * account that signs in — DATA_DIR/owner.json, delete it to hand the server over) and the accounts in
 * TRADEMAX_ALLOWED_USERS (usernames or e-mails, comma-separated). Each user gets their own workspace.
 */
const listEnv = (v: string | undefined) =>
  (v ?? '')
    .split(',')
    .map((s) => s.trim().toLowerCase())
    .filter(Boolean);
const ACCESS: AccessConfig = { allowed: listEnv(env.TRADEMAX_ALLOWED_USERS), admins: listEnv(env.TRADEMAX_ADMIN_USERS) };
const OWNER_FILE = path.join(DATA_DIR, 'owner.json');
let ownerCache: { v: string | undefined; at: number } | undefined;
const readOwner = (): string | undefined => {
  if (ownerCache && Date.now() - ownerCache.at < 10_000) return ownerCache.v;
  let v: string | undefined;
  try {
    const o = JSON.parse(fs.readFileSync(OWNER_FILE, 'utf8')) as { username?: unknown };
    v = typeof o.username === 'string' && o.username ? o.username.toLowerCase() : undefined;
  } catch {
    v = undefined;
  }
  ownerCache = { v, at: Date.now() };
  return v;
};
const allowUser = (user: SsoUser, claim: boolean) =>
  workspaceAccess(user, claim, ACCESS, readOwner, (u) => {
    fs.mkdirSync(DATA_DIR, { recursive: true });
    fs.writeFileSync(OWNER_FILE, JSON.stringify({ username: u.username, email: u.email, claimedAt: new Date().toISOString() }), { mode: 0o600 });
    ownerCache = undefined;
    console.log(`[trademax] ${u.username} is the admin of this server (${OWNER_FILE}); TRADEMAX_ALLOWED_USERS chooses who else may sign in`);
  });
const sso = new WebSso({
  core: ssoCore,
  allowUser,
  safe,
  file: path.join(DATA_DIR, 'sso-sessions.json'),
  redirectUri: `${PUBLIC_URL}/auth/callback`,
  clientId: env.TRADEMAX_SSO_CLIENT_ID || undefined,
  clientSecret: env.TRADEMAX_SSO_CLIENT_SECRET || undefined,
});
setInterval(() => void sso.recheckDue(), 60_000).unref();
const LOGIN_HTML = fs.readFileSync(path.join(APP_DIR, 'electron', 'login.html'), 'utf8');

// ── Pages (one WebSocket each) ──
const senders = new Set<WebSender>();
let senderSeq = 0;
const WORKER_GRACE_MS = 180_000;
/** Market data for every page (CCXT feeds, archives): not personal. */
const broadcast = (ch: string, ...args: unknown[]) => {
  for (const s of senders) s.send(ch, ...args);
};

// ── Desktop modules on the server ──
const ipc = createIpcMain();
const launchChromium = async (): Promise<BrowserLike & { newContext(o: object): Promise<any> }> => {
  const { chromium } = await import('playwright-core');
  const args = (env.CHROMIUM_ARGS ?? '--no-sandbox --disable-dev-shm-usage').split(/\s+/).filter(Boolean);
  return (await chromium.launch({ executablePath: env.CHROMIUM_PATH || undefined, headless: true, args })) as never;
};
/** One PDF at a time (each is a Chromium); the report HTML is self-contained, so no request leaves the server. */
let pdfQueue: Promise<unknown> = Promise.resolve();
const printPdf = (html: string): Promise<Buffer> => {
  const job = pdfQueue.then(() => printPdfNow(html));
  pdfQueue = job.catch(() => undefined);
  return job;
};
const printPdfNow = async (html: string): Promise<Buffer> => {
  const b = await launchChromium();
  try {
    const ctx = await b.newContext({ javaScriptEnabled: false });
    await ctx.route('**/*', (r: { request(): { url(): string }; continue(): Promise<void>; abort(): Promise<void> }) => (/^(data|about|blob):/.test(r.request().url()) ? r.continue() : r.abort()));
    const page = await ctx.newPage();
    await page.setContent(html, { waitUntil: 'load', timeout: 60_000 });
    return await page.pdf({ format: 'A4', printBackground: true });
  } finally {
    await b.close().catch(() => undefined);
  }
};
const modules = registerSharedModules({ ipc, safe, appDir: APP_DIR, dataDir: DATA_DIR, broadcast, printPdf });
/** Feed keys, data connections, notification channels, the AI key and Secure DNS serve every user: only an admin changes them. */
const sendLog = new SendLog(path.join(DATA_DIR, 'send-log.jsonl'));
wrapNotifySend(ipc, sendLog);
const ADMIN_ONLY = new Set(['secret-set', 'vendor-config-save', 'net-set', 'notify-set', 'notify-tg-chats', 'ai-set-key', 'ai-set-model']);
const ADMIN_ONLY_REASON = 'Only the admin of this TradeMax server can change the data feeds, API keys, notification channels, AI key and network settings.';

// ── Workspaces (server/workspaces.ts) ──
interface Workspace {
  /** '' = the admin's (the server's original workspace). */
  id: string;
  name: string;
  state: WorkspaceState;
  /** This user's own modules (saved templates, recordings). */
  ipc: IpcMainShim;
  /** Theirs first, then the shared ones. */
  route: IpcMainShim;
  modules: { stop(): void };
  senders: Set<WebSender>;
  worker?: AlertWorker;
  workerLastSeen: number;
  helloWorker: boolean;
}
const routeVia = (own: IpcMainShim): IpcMainShim =>
  ({
    ...own,
    handlers: { get: (ch: string) => own.handlers.get(ch) ?? ipc.handlers.get(ch) },
    listeners: { get: (ch: string) => own.listeners.get(ch) ?? ipc.listeners.get(ch) },
  }) as unknown as IpcMainShim;
const adminStore = new StateStore(path.join(DATA_DIR, 'state.json'));
const workspaces = new Map<string, Workspace>();
const USERS_DIR = path.join(DATA_DIR, 'users');
const wsDir = (id: string) => (id ? path.join(USERS_DIR, id) : DATA_DIR);
const workerConnected = (w: Workspace) => [...w.senders].some((s) => s.role === 'worker' && !s.isDestroyed());
/** The workspace's alert engine runs (a restart — reload, crash, daily fresh start — keeps its tabs quiet a while). */
const workerUp = (w: Workspace) => workerConnected(w) || (!!w.worker && w.worker.state !== 'stopped' && Date.now() - w.workerLastSeen < WORKER_GRACE_MS);

function openWorkspace(id: string): Workspace | undefined {
  const had = workspaces.get(id);
  if (had) return had;
  const dir = wsDir(id);
  const info = id ? readWorkspaceInfo(dir) : { name: 'Admin', username: '', createdAt: '' };
  if (!info) return undefined; // not created yet (the user is asked to create it first)
  const own = createIpcMain();
  const w: Workspace = {
    id,
    name: info.name,
    state: id ? new LayeredState(new StateStore(path.join(dir, 'state.json')), adminStore, path.join(dir, 'removed.json')) : new OwnState(adminStore),
    ipc: own,
    route: routeVia(own),
    modules: registerPersonalModules({ ipc: own, safe, appDir: APP_DIR, userData: path.join(dir, 'userData'), documents: path.join(dir, 'documents') }),
    senders: new Set(),
    workerLastSeen: 0,
    helloWorker: false,
  };
  w.worker = ENGINE_ON
    ? new AlertWorker({
        launch: launchChromium,
        url: `http://127.0.0.1:${PORT}/`,
        cookie: () => ({ name: COOKIE, value: auth.issue('worker', id ? `ws:${id}` : undefined, 3 * 24 * 3600_000) }),
        connected: () => workerConnected(w),
        timezoneId: env.TRADEMAX_TZ || env.TZ || 'UTC',
        log: (l) => console.log(`[alert-engine${id ? ` ${id}` : ''}] ${l}`),
      })
    : undefined;
  w.state.onChange(() => w.worker?.noteStateChange());
  // This workspace's open pages and its alert engine follow its changes live (scanner settings, rules…). Large
  // values are left out (the engine picks those up at its next reload).
  w.state.onChange((keys) => {
    const set: Record<string, string> = {};
    const del: string[] = [];
    for (const k of keys) {
      const v = w.state.get(k);
      if (v === undefined) del.push(k);
      else if (v.length <= BROADCAST_MAX) set[k] = v;
    }
    if (Object.keys(set).length || del.length) for (const s of w.senders) s.send('tm-state', { set, del });
  });
  workspaces.set(id, w);
  if (listening) w.worker?.start();
  return w;
}
const BROADCAST_MAX = 64 * 1024;
let listening = false;
const adminWs = openWorkspace('') as Workspace;
/** The user's workspace (undefined: they have not created it yet). */
const workspaceOf = (u: SsoUser): Workspace | undefined => (SSO_OFF || isPrimaryAdmin(u, ACCESS, readOwner) ? adminWs : openWorkspace(userKey(u.username)));

// ── HTTP ──
const isHttps = (req: http.IncomingMessage) => (TRUST_PROXY && req.headers['x-forwarded-proto'] === 'https') || !!(req.socket as { encrypted?: boolean }).encrypted;
/** The client's address (behind TRUST_PROXY: the hop the proxy appended last to X-Forwarded-For, not a client-set one). */
const clientAddr = (req: http.IncomingMessage): string => {
  const xff = TRUST_PROXY ? String(req.headers['x-forwarded-for'] ?? '').split(',').map((x) => x.trim()).filter(Boolean).pop() : undefined;
  return xff || req.socket.remoteAddress || '?';
};
/** The page's session: the alert engine's token, or a tab whose SSO session is still valid. */
const session = (req: http.IncomingMessage): TokenInfo | undefined => {
  const t = auth.verify(parseCookies(req.headers.cookie)[COOKIE]);
  if (SSO_OFF) return t ?? { kind: 'tab' };
  if (t && t.kind === 'tab' && !sso.user(t.sid)) return undefined;
  return t;
};
const LOCAL_USER = { username: 'local', name: 'Local test (SSO off)', roles: [] as string[] };
const userOf = (t: TokenInfo | undefined) => (t?.kind === 'tab' ? (SSO_OFF ? LOCAL_USER : sso.user(t.sid)) : undefined);
const wsOfToken = (t: TokenInfo | undefined): Workspace | undefined => {
  if (t?.kind === 'worker') return t.sid?.startsWith('ws:') ? openWorkspace(t.sid.slice(3)) : adminWs;
  const u = userOf(t);
  return u ? workspaceOf(u) : undefined;
};
const adminToken = (t: TokenInfo | undefined): boolean => {
  if (t?.kind !== 'tab') return false;
  const u = userOf(t);
  return SSO_OFF || (!!u && isAdmin(u, ACCESS, readOwner));
};
const html = (res: http.ServerResponse, body: string) =>
  void res.writeHead(200, { ...SECURITY_HEADERS, 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' }).end(body);

async function onRequest(req: http.IncomingMessage, res: http.ServerResponse): Promise<void> {
  const url = new URL(req.url ?? '/', 'http://x');
  const p = url.pathname;
  if (p === '/healthz') return json(res, 200, { ok: true, alertEngine: adminWs.worker ? adminWs.worker.status().state : 'off', workspaces: workspaces.size });
  if (p === '/login' && req.method === 'GET') {
    // The desktop app's sign-in page, unchanged (electron/login.html); its trademaxDesktop.sso is answered from here.
    const u = userOf(session(req));
    const st = u ? { signedIn: true, user: u, reason: null, detail: null } : { signedIn: false, user: null, reason: url.searchParams.get('r') || 'notSignedIn', detail: url.searchParams.get('d') || null };
    return html(res, desktopLoginPage(LOGIN_HTML, st, url.searchParams.get('next') ?? '/'));
  }
  if (p === '/auth/login' && req.method === 'GET') {
    const next = safeNext(url.searchParams.get('next'));
    if (SSO_OFF) return void res.writeHead(302, { Location: next, 'Set-Cookie': cookie(COOKIE, auth.issue('tab'), { secure: false, maxAgeSec: 86400 }) }).end();
    if (!sso.allowLogin(clientAddr(req))) return void res.writeHead(429, { ...SECURITY_HEADERS, 'Content-Type': 'text/plain; charset=utf-8', 'Retry-After': '10', 'Cache-Control': 'no-store' }).end('Too many sign-in attempts from this address — wait a few seconds and try again.');
    const { url: to, state: st } = sso.begin(next);
    // Lax: the cookie must come back on Keycloak's (cross-site) redirect to /auth/callback.
    return void res.writeHead(302, { Location: to, 'Set-Cookie': cookie('tm_oidc', st, { secure: isHttps(req), maxAgeSec: 600, sameSite: 'Lax', path: '/auth' }), 'Cache-Control': 'no-store' }).end();
  }
  if (p === '/auth/callback' && req.method === 'GET') {
    const r = await sso.finish(url.searchParams, parseCookies(req.headers.cookie).tm_oidc);
    const clear = cookie('tm_oidc', '', { secure: isHttps(req), maxAgeSec: 0, sameSite: 'Lax', path: '/auth' });
    if (!r.ok) return void res.writeHead(303, { Location: `/login?r=${encodeURIComponent(r.reason)}&d=${encodeURIComponent(r.detail)}`, 'Set-Cookie': clear }).end();
    console.log(`signed in: ${r.user.username}`);
    // A page of our own, then the app: a Strict cookie is not sent on a redirect chain that started at Keycloak.
    res.writeHead(200, {
      ...SECURITY_HEADERS,
      'Content-Type': 'text/html; charset=utf-8',
      'Cache-Control': 'no-store',
      'Content-Security-Policy': "default-src 'none'; style-src 'unsafe-inline'",
      'Set-Cookie': [clear, cookie(COOKIE, auth.issue('tab', r.sid), { secure: isHttps(req), maxAgeSec: 30 * 86400 })],
    });
    const to = safeNext(r.next).replace(/"/g, '%22');
    return void res.end(`<!doctype html><meta charset=utf-8><meta http-equiv="refresh" content="0;url=${to}"><title>TradeMax</title><body style="font-family:system-ui;background:#0f0b09;color:#e9dfd6;display:grid;place-items:center;height:100vh;margin:0">Signed in — opening TradeMax…</body>`);
  }
  if (p === '/api/logout' || p === '/logout') {
    if (req.method === 'POST' && !sameOrigin(req)) return json(res, 403, { error: 'cross-site request' });
    const t = auth.verify(parseCookies(req.headers.cookie)[COOKIE]);
    const known = !!(t?.sid && sso.user(t.sid));
    if (t?.sid) {
      closeSid(t.sid);
      await sso.signOut(t.sid); // ends the Keycloak session too (as the desktop's Sign out)
    }
    // No session here (e.g. "Use another account" after access was denied): end the Keycloak browser session.
    const to = SSO_OFF || known ? '/login' : `${ssoCore.ISSUER}/protocol/openid-connect/logout?client_id=${encodeURIComponent(sso.clientId)}&post_logout_redirect_uri=${encodeURIComponent(`${PUBLIC_URL}/login`)}`;
    return void res.writeHead(303, { Location: to, 'Set-Cookie': cookie(COOKIE, '', { secure: isHttps(req), maxAgeSec: 0 }) }).end();
  }

  const t = session(req);
  const kind = t?.kind;
  if (!kind) {
    if (req.method === 'GET' && (p === '/' || p.endsWith('.html'))) return void res.writeHead(302, { Location: `/login?next=${encodeURIComponent(p + url.search)}` }).end();
    return json(res, 401, { error: 'sign in' });
  }
  const w = wsOfToken(t);
  if (p === '/api/me') return json(res, 200, { user: userOf(t) ?? null, admin: adminToken(t), workspace: w ? { name: w.name } : null });
  if (p === '/api/workspace' && req.method === 'POST') {
    // A new user's first visit: they create their workspace (it starts from the admin's settings).
    if (!sameOrigin(req) || req.headers['x-trademax'] !== '1') return json(res, 403, { error: 'cross-site request' });
    const u = userOf(t);
    if (!u || kind !== 'tab') return json(res, 403, { error: 'sign in' });
    if (w) return json(res, 200, { ok: true, workspace: { name: w.name } });
    try {
      const name = cleanWorkspaceName((JSON.parse(await readBody(req, 4096)) as { name?: unknown }).name);
      if (!name) return json(res, 400, { error: 'Give your workspace a name (2–60 characters).' });
      const id = userKey(u.username);
      createWorkspace(wsDir(id), name, u.username);
      console.log(`workspace created: ${id} ("${name}")`);
      return json(res, 200, { ok: true, workspace: { name: openWorkspace(id)?.name ?? name } });
    } catch (e) {
      return json(res, (e as { status?: number }).status ?? 400, { error: e instanceof Error ? e.message : 'bad request' });
    }
  }
  if (!w) return json(res, 409, { error: 'Create your workspace first.', needsWorkspace: true });
  if (p === '/api/state') {
    if (req.method === 'GET') return json(res, 200, { ...w.state.snapshot(), role: kind });
    if (req.method === 'PUT') {
      if (!sameOrigin(req) || req.headers['x-trademax'] !== '1') return json(res, 403, { error: 'cross-site request' });
      if (kind === 'worker') return json(res, 200, { rev: w.state.rev, rejected: [] }); // the alert engine only reads
      try {
        const patch = JSON.parse(await readBody(req, 70 * 1024 * 1024));
        return json(res, 200, w.state.apply(patch));
      } catch (e) {
        return json(res, (e as { status?: number }).status ?? 400, { error: e instanceof Error ? e.message : 'bad request' });
      }
    }
    return json(res, 405, { error: 'method' });
  }
  if (p === '/api/status') return json(res, 200, { alertEngine: w.worker?.status() ?? { state: 'off' }, pages: w.senders.size, workspaceRev: w.state.rev });
  // The shared channels' log (every user's alerts): the admin's.
  if (p === '/api/sendlog') return json(res, 200, { sends: adminToken(t) ? sendLog.list(Number(url.searchParams.get('limit')) || 200) : [] });
  if (await proxyHttp(req, res)) return;
  if ((req.method === 'GET' || req.method === 'HEAD') && serveStatic(WEB_DIR, req, res)) return;
  json(res, 404, { error: 'not found' });
}

const server = http.createServer((req, res) => {
  onRequest(req, res).catch((e) => {
    console.error('request:', e instanceof Error ? e.message : e);
    if (!res.headersSent) json(res, 500, { error: 'server error' });
    else res.end();
  });
});

// ── WebSocket IPC ──
const wss = new WebSocketServer({ noServer: true, maxPayload: 64 * 1024 * 1024 });
const senderWs = new Map<WebSender, Workspace>();
const hello = (s: WebSender) => {
  const w = senderWs.get(s);
  if (w && s.role === 'tab') sendRaw(s, { t: 'hello', role: s.role, worker: workerUp(w) });
};
// Tabs hear when their engine's grace period after a disconnect runs out (they then send automatic alerts themselves).
setInterval(() => {
  for (const w of workspaces.values()) {
    const up = workerUp(w);
    if (up !== w.helloWorker) for (const s of w.senders) hello(s);
    w.helloWorker = up;
  }
}, 15_000).unref();
const sockets = new Map<WebSender, WebSocket>();
const senderSid = new Map<WebSender, string>();
/** An SSO session ended (sign-out, or Keycloak said no at the 15-min recheck): its pages go to the sign-in page. */
function closeSid(sid: string): void {
  for (const [s, id] of senderSid) if (id === sid) sockets.get(s)?.close(AUTH_CLOSE, 'signed out');
}
sso.onRevoked(closeSid);
function sendRaw(s: WebSender, m: ServerMsg): void {
  const ws = sockets.get(s);
  if (ws && ws.readyState === WebSocket.OPEN) ws.send(encode(m));
}

server.on('upgrade', (req, socket, head) => {
  const p = new URL(req.url ?? '/', 'http://x').pathname;
  const t = session(req);
  const kind = t?.kind;
  if (!sameOrigin(req) || !kind) {
    // Accept, then close with the "signed out" code so the page can go to the sign-in form.
    if (p === '/api/ipc' && sameOrigin(req)) return wss.handleUpgrade(req, socket, head, (ws) => ws.close(AUTH_CLOSE, 'sign in'));
    socket.end('HTTP/1.1 401 Unauthorized\r\n\r\n');
    return;
  }
  if (proxyUpgrade(req, socket, head)) return;
  if (p !== '/api/ipc') return void socket.end('HTTP/1.1 404 Not Found\r\n\r\n');
  const w = wsOfToken(t);
  if (!w) return void socket.end('HTTP/1.1 409 Conflict\r\n\r\n'); // workspace not created yet
  const admin = adminToken(t);
  const guard = (ch: string) => (ADMIN_ONLY.has(ch) && !admin ? ADMIN_ONLY_REASON : undefined);
  wss.handleUpgrade(req, socket, head, (ws) => {
    const s = createSender(++senderSeq, kind, (m) => ws.readyState === WebSocket.OPEN && ws.send(encode(m)));
    senders.add(s);
    w.senders.add(s);
    senderWs.set(s, w);
    sockets.set(s, ws);
    if (t?.sid) senderSid.set(s, t.sid);
    if (kind === 'worker') for (const x of w.senders) hello(x);
    else hello(s);
    let alive = true;
    ws.on('pong', () => (alive = true));
    const ping = setInterval(() => {
      if (!alive) return ws.terminate();
      alive = false;
      ws.ping();
    }, 30_000);
    ws.on('message', (data) => {
      let msg: ClientMsg;
      try {
        msg = decode<ClientMsg>(data.toString('utf8'));
      } catch {
        return;
      }
      void routeMessage(w.route, s, msg, { guard }).then((reply) => reply && sendRaw(s, reply));
    });
    const gone = () => {
      clearInterval(ping);
      if (!senders.delete(s)) return;
      w.senders.delete(s);
      senderWs.delete(s);
      sockets.delete(s);
      senderSid.delete(s);
      s.destroy();
      if (kind === 'worker') w.workerLastSeen = Date.now();
    };
    ws.on('close', gone);
    ws.on('error', gone);
  });
});

server.listen(PORT, HOST, () => {
  console.log(`TradeMax web server on http://${HOST}:${PORT} (data: ${DATA_DIR}; alert engine: ${ENGINE_ON ? 'on' : 'off'})`);
  listening = true;
  // The admin's engine, and those of users already set up (others start when they first open TradeMax).
  try {
    for (const id of fs.readdirSync(USERS_DIR)) {
      const info = readWorkspaceInfo(path.join(USERS_DIR, id));
      const u = info?.username.toLowerCase();
      if (u && (ACCESS.allowed.includes(u) || ACCESS.admins.includes(u))) openWorkspace(id);
    }
  } catch {
    /* no users yet */
  }
  for (const w of workspaces.values()) w.worker?.start();
});

const shutdown = async () => {
  console.log('shutting down');
  try {
    for (const w of workspaces.values()) w.state.flush();
  } catch (e) {
    console.error('state flush:', e instanceof Error ? e.message : e);
  }
  await Promise.all([...workspaces.values()].map((w) => w.worker?.stop()));
  for (const w of workspaces.values()) w.modules.stop();
  modules.stop();
  server.close();
  setTimeout(() => process.exit(0), 3000).unref();
};
process.on('SIGTERM', () => void shutdown());
process.on('SIGINT', () => void shutdown());
process.on('uncaughtException', (e) => console.error('uncaughtException:', e && e.message, e && e.stack));
process.on('unhandledRejection', (e) => console.error('unhandledRejection:', (e as Error)?.message ?? e));
