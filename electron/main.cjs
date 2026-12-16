// TradeMax desktop shell: loads the static Vite build in a sandboxed window.
// Also hosts the local MT5 bridge listener (MQL5 can only open outgoing TCP sockets, so the
// desktop app listens on 127.0.0.1 and forwards newline-delimited JSON to the UI via the preload API).
const { app, BrowserWindow, Menu, shell, ipcMain, safeStorage, session } = require('electron');
const net = require('node:net');
const path = require('node:path');
const crypto = require('node:crypto');

// Last-resort loggers: message and stack only (never the data being handled, which may hold secrets or orders).
process.on('uncaughtException', (e) => console.error('uncaughtException:', e && e.message, e && e.stack));
process.on('unhandledRejection', (e) => console.error('unhandledRejection:', e && e.message, e && e.stack));

/**
 * IPC guard, installed before any handler is registered (here and in the modules that receive ipcMain): a message is
 * only handled when it comes from TradeMax's own page (the sign-in page only for the sso-* channels), and — apart
 * from sign-in itself — only once a user is signed in. Anything else (an injected frame, a navigated page, the
 * trading API before sign-in) is refused.
 */
function senderOk(e, channel) {
  let file = '';
  try {
    const u = e && e.senderFrame && e.senderFrame.url;
    file = u && u.startsWith('file:') ? decodeURIComponent(new URL(u).pathname).replace(/^\/([A-Za-z]:)/, '$1') : '';
  } catch {
    return false;
  }
  const same = (a, b) => path.normalize(a).toLowerCase() === path.normalize(b).toLowerCase();
  if (channel.startsWith('sso-') && same(file, LOGIN_PAGE)) return true;
  // The built-in browser's toolbar page may use only its own "tmb:" channels (website tabs have no IPC at all).
  if (channel.startsWith('tmb:')) return same(file, BROWSER_PAGE) && (SSO_OFF || !!(sso && sso.currentUser()));
  if (!same(file, APP_PAGE)) return false;
  return channel.startsWith('sso-') || SSO_OFF || !!(sso && sso.currentUser());
}
{
  const handle = ipcMain.handle.bind(ipcMain);
  const on = ipcMain.on.bind(ipcMain);
  ipcMain.handle = (channel, fn) =>
    handle(channel, (e, ...args) => {
      if (!senderOk(e, channel)) throw new Error('refused');
      return fn(e, ...args);
    });
  ipcMain.on = (channel, fn) =>
    on(channel, (e, ...args) => {
      if (senderOk(e, channel)) fn(e, ...args);
    });
}

/** A file: URL of TradeMax's own page (main or chart window, any query string). */
function isAppPageUrl(u) {
  try {
    if (typeof u !== 'string' || !u.startsWith('file:')) return false;
    const file = decodeURIComponent(new URL(u).pathname).replace(/^\/([A-Za-z]:)/, '$1');
    return path.normalize(file).toLowerCase() === path.normalize(APP_PAGE).toLowerCase();
  } catch {
    return false;
  }
}

/** Sites the app may open in the user's browser (window.open and the open-external IPC share this list). */
function externalAllowed(url) {
  return (
    typeof url === 'string' &&
    (/^https:\/\/(www\.)?tradingview\.com\/chart\/\?symbol=[A-Za-z0-9%._!:\-]{1,80}$/.test(url) ||
      /^https:\/\/(www\.)?(ninjatrader\.com|metatrader5\.com|atas\.net|finnhub\.io|alpaca\.markets|deriv\.com|oanda\.com|lmax\.com|cboe\.com|cmegroup\.com|mempool\.space|icons8\.com|github\.com\/petronousltd)(\/[A-Za-z0-9\-._~%\/?=&#]{0,200})?$/.test(url) ||
      // Schwab Trader API sign-in (Option → Settings → Data feeds): the user approves TradeMax in their own browser.
      /^https:\/\/api\.schwabapi\.com\/v1\/oauth\/authorize\?client_id=[A-Za-z0-9%._\-]{1,100}&redirect_uri=[A-Za-z0-9%._\-]{1,300}$/.test(url) ||
      // Prop firms' own rule pages and sources (Report → Optimizer → Prop firms): their domains only, https.
      (url.length <= 400 && require('./propRules.cjs').allowed(url)))
  );
}
const { createDtcServer } = require('./dtcServer.cjs');
const { createRecorderStore } = require('./recorderStore.cjs');
const { registerSecureDns } = require('./secureDns.cjs');
const { registerPublicRest } = require('./publicRest.cjs');
const { registerPropRules } = require('./propRules.cjs');
const { createTvWebhookServer, postTestAlert } = require('./tvWebhook.cjs');
const fs = require('node:fs');
const bridgeSetup = require('./bridgeSetup.cjs');
const { createVendorNet } = require('./vendorNet.cjs');
const { registerUserStore } = require('./userStore.cjs');
const { createSso } = require('./sso.cjs');
const { registerTradeArchive } = require('./tradeArchive.cjs');
const { registerCcxt, stopAll: stopCcxt } = require('./ccxtFeeds.cjs');

// TRADEMAX_MT5_PORT: test override, unpackaged builds only (the EA input Port must match); default 8766.
const MT5_PORT = (!app.isPackaged && Number(process.env.TRADEMAX_MT5_PORT)) || 8766;
// DTC market-data server (JSON encoding) so Sierra Chart and other DTC clients can consume TradeMax data.
const dtc = createDtcServer({ port: 11099 });
let win;
/** Extra chart windows (Layout → New window / a pane's ⧉): id → window. Each is a full TradeMax page with its own
 *  feed, indicators, scanners and strategies, on any monitor; positions are remembered and restored with the app. */
const chartWins = new Map();
const MAX_CHART_WINDOWS = 16;
/** Vendor connection id → the page that opened it (its data goes only there). */
const vendorOwner = new Map();
/** Petronous SSO (created when the app is ready). The trading UI only loads for a verified, authorised user. */
let sso;
let ssoTimer;
const LOGIN_PAGE = path.join(__dirname, 'login.html');
const APP_PAGE = path.join(__dirname, '..', 'dist', 'index.html');
const BROWSER_PAGE = path.join(__dirname, '..', 'dist', 'browser.html');
const JOURNAL_PAGE = path.join(__dirname, '..', 'dist', 'journal.html');
let browserMgr;
let journalWin;
/** Developer escape hatch: unpackaged builds only (the installed app always requires sign-in). */
const SSO_OFF = !app.isPackaged && process.env.TRADEMAX_SSO === 'off';
// Unpackaged builds only: a separate profile folder (end-to-end tests), so a dev run never touches the installed
// app's settings — in development the default folder is %APPDATA%/trademax, the same as the installed TradeMax.
if (!app.isPackaged && process.env.TRADEMAX_USER_DATA) app.setPath('userData', process.env.TRADEMAX_USER_DATA);

function showLogin() {
  clearInterval(ssoTimer);
  ssoTimer = undefined;
  closeChartWindows(true); // signed out: no trading pages anywhere (they come back with the next sign-in)
  if (win && !win.isDestroyed()) win.loadFile(LOGIN_PAGE);
}

/** Loads the trading UI — only with a verified user — and re-checks the session every 15 min. */
function showApp() {
  if (!SSO_OFF && !(sso && sso.currentUser())) return false;
  if (win && !win.isDestroyed()) win.loadFile(APP_PAGE);
  restoreChartWindows();
  clearInterval(ssoTimer);
  if (!SSO_OFF)
    ssoTimer = setInterval(async () => {
      const s = await sso.recheck();
      if (!s.signedIn) showLogin(); // disabled user, ended session or removed role
    }, sso.RECHECK_MS);
  return true;
}

function registerSso() {
  sso = createSso({ app, shell, safeStorage });
  ipcMain.handle('sso-status', () => sso.status());
  ipcMain.handle('sso-sign-in', async () => {
    const s = await sso.signIn();
    if (win && !win.isDestroyed()) {
      if (win.isMinimized()) win.restore();
      win.focus();
    }
    return s;
  });
  ipcMain.handle('sso-enter', () => showApp());
  ipcMain.handle('sso-user', () => (sso.currentUser() ? { ...sso.currentUser() } : null));
  ipcMain.handle('sso-sign-out', async () => {
    await sso.signOut();
    showLogin();
    return true;
  });
}

const APP_WEB_PREFS = () => ({
  contextIsolation: true,
  sandbox: true,
  nodeIntegration: false,
  // Keep feed watchdogs, timers and alert handling running while the window is minimized/hidden.
  backgroundThrottling: false,
  preload: path.join(__dirname, 'preload.cjs'),
});

/** The same guards on every TradeMax page window (main and chart windows). */
function secureAppWindow(w) {
  // External links open in the user's browser, never inside the app. The only in-app windows allowed are
  // TradeMax's own pop-out panels: a blank same-origin window named "tm-pop-…" that the page fills itself.
  w.webContents.setWindowOpenHandler(({ url, frameName }) => {
    if (url === 'about:blank' && /^tm-pop-[\w:-]{1,80}$/.test(frameName)) {
      return {
        action: 'allow',
        overrideBrowserWindowOptions: {
          width: 520,
          height: 560,
          minWidth: 260,
          minHeight: 160,
          title: 'TradeMax',
          icon: path.join(__dirname, '..', 'build', 'icon.png'),
          backgroundColor: '#0e0a09',
          autoHideMenuBar: true,
          webPreferences: { contextIsolation: true, sandbox: true, nodeIntegration: false },
        },
      };
    }
    if (externalAllowed(url)) shell.openExternal(url);
    return { action: 'deny' };
  });
  w.webContents.on('did-create-window', (child) => {
    child.setMenu(null);
    child.webContents.setWindowOpenHandler(({ url }) => {
      if (externalAllowed(url)) shell.openExternal(url);
      return { action: 'deny' };
    });
    child.webContents.on('will-navigate', (e) => e.preventDefault());
  });
  w.webContents.on('will-navigate', (e) => e.preventDefault());
  // A reloaded page forgets its vendor connections: close the ones it opened (other windows keep theirs).
  const wc = w.webContents;
  const closeOwn = () => {
    for (const [id, owner] of vendorOwner)
      if (owner === wc) {
        vendorOwner.delete(id);
        if (vendorNet) vendorNet.close(id);
      }
  };
  wc.on('did-start-loading', closeOwn);
  wc.on('destroyed', closeOwn);
  // localStorage is written to disk lazily: flush it when the window closes so the last changes (templates, layouts,
  // settings) are never lost on exit.
  w.on('close', () => {
    try {
      w.webContents.session.flushStorageData();
    } catch {
      /* already gone */
    }
  });
}

/** Windows 11 22H2+ (build ≥ 22621): the window can use the acrylic (frosted glass) material. */
function acrylicOk() {
  if (process.platform !== 'win32' || process.env.TRADEMAX_NO_GLASS === '1') return false;
  const build = Number(String(require('os').release()).split('.')[2]);
  return Number.isFinite(build) && build >= 22621;
}

function createWindow() {
  const glass = acrylicOk();
  win = new BrowserWindow({
    width: 1600,
    height: 950,
    minWidth: 900,
    minHeight: 600,
    title: 'TradeMax',
    icon: path.join(__dirname, '..', 'build', 'icon.png'),
    // Glass: the desktop shows frosted through the window (the page's glass.css keeps a dark tint on top).
    backgroundColor: glass ? '#00000000' : '#0b1018',
    ...(glass ? { backgroundMaterial: 'acrylic' } : {}),
    webPreferences: APP_WEB_PREFS(),
  });
  if (glass) win.webContents.on('dom-ready', () => win && !win.isDestroyed() && win.webContents.executeJavaScript("document.documentElement.classList.add('tm-acrylic')").catch(() => {}));
  secureAppWindow(win);
  // Closing the main window closes the chart windows too (they reopen where they were on the next start).
  win.on('close', () => {
    closeChartWindows(true);
    browserMgr?.mainClosing(); // a docked browser goes with the window; popped-out browsers stay open
    if (journalWin && !journalWin.isDestroyed()) journalWin.close();
  });
  if (SSO_OFF) showApp();
  else win.loadFile(LOGIN_PAGE);
}

// ── Chart windows ──
const CHART_WINS_FILE = () => path.join(app.getPath('userData'), 'chart-windows.json');
let restoring = false;
function saveChartWindows() {
  if (restoring) return;
  const list = [...chartWins.entries()]
    .filter(([, w]) => !w.isDestroyed())
    .map(([id, w]) => ({ id, bounds: w.getNormalBounds(), maximized: w.isMaximized() }));
  try {
    fs.writeFileSync(CHART_WINS_FILE(), JSON.stringify(list));
  } catch {
    /* read-only profile */
  }
}
/** Bounds that are on a connected display (a monitor that was unplugged must not leave a window off-screen). */
function onScreen(b) {
  const { screen } = require('electron');
  if (!b || ![b.x, b.y, b.width, b.height].every(Number.isFinite)) return undefined;
  const d = screen.getDisplayMatching(b);
  const a = d && d.workArea;
  if (!a) return undefined;
  const visible = Math.min(a.x + a.width, b.x + b.width) - Math.max(a.x, b.x) > 80 && Math.min(a.y + a.height, b.y + b.height) - Math.max(a.y, b.y) > 60;
  return visible ? { x: b.x, y: b.y, width: Math.max(600, b.width), height: Math.max(400, b.height) } : undefined;
}
/** Opens chart window `id` (a new one when omitted). `query` = feed kind / symbol / timeframe to start with. */
function openChartWindow(query = {}, id, bounds, maximized) {
  if (!SSO_OFF && !(sso && sso.currentUser())) return { error: 'Sign in first.' };
  if (chartWins.size >= MAX_CHART_WINDOWS) return { error: `At most ${MAX_CHART_WINDOWS} chart windows.` };
  if (id === undefined) {
    id = 2;
    while (chartWins.has(id)) id++;
  }
  const b = onScreen(bounds);
  const w = new BrowserWindow({
    ...(b ?? { width: 1280, height: 800 }),
    minWidth: 700,
    minHeight: 450,
    title: `TradeMax — Chart ${id}`,
    icon: path.join(__dirname, '..', 'build', 'icon.png'),
    backgroundColor: '#0b1018',
    autoHideMenuBar: true,
    webPreferences: APP_WEB_PREFS(),
  });
  w.setMenu(null);
  secureAppWindow(w);
  if (maximized) w.maximize();
  chartWins.set(id, w);
  const q = { win: String(id) };
  for (const k of ['kind', 'symbol', 'tf']) if (typeof query[k] === 'string' && query[k]) q[k] = query[k];
  w.loadFile(APP_PAGE, { query: q });
  w.on('moved', saveChartWindows);
  w.on('resized', saveChartWindows);
  w.on('maximize', saveChartWindows);
  w.on('unmaximize', saveChartWindows);
  w.on('closed', () => {
    chartWins.delete(id);
    saveChartWindows();
  });
  saveChartWindows();
  return { ok: true, id };
}
/** `keepList`: remember them for the next start (closing the app / signing out), not a user closing them. */
function closeChartWindows(keepList) {
  if (keepList) {
    saveChartWindows();
    restoring = true; // the 'closed' handlers below must not empty the saved list
  }
  for (const w of [...chartWins.values()]) if (!w.isDestroyed()) w.destroy();
  chartWins.clear();
  restoring = false;
}
function restoreChartWindows() {
  if (chartWins.size) return;
  let list = [];
  try {
    list = JSON.parse(fs.readFileSync(CHART_WINS_FILE(), 'utf8'));
  } catch {
    return;
  }
  if (!Array.isArray(list)) return;
  restoring = true;
  for (const e of list.slice(0, MAX_CHART_WINDOWS)) if (e && Number.isInteger(e.id) && e.id >= 2 && e.id < 100) openChartWindow({}, e.id, e.bounds, !!e.maximized);
  restoring = false;
  saveChartWindows();
}
function allAppWindows() {
  return [win, ...chartWins.values()].filter((w) => w && !w.isDestroyed());
}

/**
 * Loopback-only TCP listener for the MT5 EA; each line is one JSON message. The most recent connection (or the
 * last one that sent a hello) is the active one; only its lines are forwarded, and TradeMax commands (resync,
 * ping, accounts, orders) are written back to it.
 */
const mt5 = { server: undefined, listening: false, error: undefined, conns: new Map(), activeId: 0, seq: 0 };
function mt5Active() {
  return mt5.conns.get(mt5.activeId);
}
/**
 * Per-install pairing token (userData/mt5-pairing.txt). Tools → Bridges → MT5 → Install writes it into the EA source
 * it copies, the EA sends it in its hello, and only a hello with this token makes a connection the active EA — any
 * other local process (or a socket the app itself was tricked into opening) gets nothing and can send nothing.
 */
let mt5TokenCache;
function mt5Token() {
  if (mt5TokenCache) return mt5TokenCache;
  const f = path.join(app.getPath('userData'), 'mt5-pairing.txt');
  try {
    const t = fs.readFileSync(f, 'utf8').trim();
    if (/^[a-f0-9]{48}$/.test(t)) return (mt5TokenCache = t);
  } catch {
    /* first run */
  }
  const t = crypto.randomBytes(24).toString('hex');
  fs.mkdirSync(path.dirname(f), { recursive: true });
  fs.writeFileSync(f, t, { mode: 0o600 });
  return (mt5TokenCache = t);
}
function helloToken(line) {
  try {
    const j = JSON.parse(line);
    return j && typeof j.token === 'string' ? j.token : '';
  } catch {
    return '';
  }
}
/** Events without an owner (MT5 bridge, TradingView alerts, archive progress) go to every TradeMax window. */
function sendToWin(channel, payload) {
  for (const w of allAppWindows()) w.webContents.send(channel, payload);
}
/** Pairing-token check: same 48-hex format as mt5Token(), byte lengths compared before timingSafeEqual. */
function mt5TokenOk(tok) {
  if (typeof tok !== 'string' || !/^[a-f0-9]{48}$/.test(tok)) return false;
  const a = Buffer.from(tok, 'utf8');
  const b = Buffer.from(mt5Token(), 'utf8');
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}
// A connection that has not sent a paired hello within this time is closed; at most this many may wait at once.
const MT5_HELLO_MS = 5000;
const MT5_MAX_PENDING = 8;
function startMt5Listener() {
  const server = net.createServer((sock) => {
    if (sock.remoteAddress !== '127.0.0.1' && sock.remoteAddress !== '::ffff:127.0.0.1') return sock.destroy();
    if ([...mt5.conns.values()].filter((c) => !c.hello).length >= MT5_MAX_PENDING) return sock.destroy();
    const id = ++mt5.seq;
    const conn = { id, sock, since: Date.now(), lastMsgAt: 0, hello: undefined };
    mt5.conns.set(id, conn);
    // A new socket only becomes the active EA by sending a hello with the pairing token (below), so a port scanner,
    // stray local tool or self-opened socket can neither read the EA channel nor inject fills and positions.
    const helloTimer = setTimeout(() => {
      if (!conn.hello) sock.destroy();
    }, MT5_HELLO_MS);
    sock.setNoDelay(true);
    sendToWin('mt5-conn', { connected: true, id });
    let buf = '';
    sock.setEncoding('utf8');
    sock.on('data', (chunk) => {
      try {
        buf += chunk;
        let i;
        while ((i = buf.indexOf('\n')) >= 0) {
          const line = buf.slice(0, i).trim();
          buf = buf.slice(i + 1);
          if (!line) continue;
          conn.lastMsgAt = Date.now();
          if (line.startsWith('{"t":"hello"')) {
            if (!mt5TokenOk(helloToken(line))) {
              mt5.error = 'An EA connected without this install’s pairing token — reinstall it: MetaTrader 5 bridge setup → Reinstall + compile.';
              sock.destroy();
              return;
            }
            mt5.error = undefined;
            clearTimeout(helloTimer);
            conn.hello = line.replace(/"token":"[a-f0-9]*",?/, '').slice(0, 400);
            mt5.activeId = id; // a paired hello makes this EA the active one
            sendToWin('mt5-bridge', conn.hello);
            continue;
          }
          if (mt5.activeId === id && conn.hello) sendToWin('mt5-bridge', line);
        }
        if (buf.length > 4_000_000) buf = ''; // malformed sender guard
      } catch {
        sock.destroy(); // never let one sender's bad data throw in the main process
      }
    });
    const drop = () => {
      clearTimeout(helloTimer);
      if (!mt5.conns.delete(id)) return;
      if (mt5.activeId === id) {
        // Hand over only to a connection that identified itself as an EA (sent a hello).
        const rest = [...mt5.conns.values()].filter((c) => c.hello).map((c) => c.id);
        mt5.activeId = rest.length ? rest[rest.length - 1] : 0;
      }
      sendToWin('mt5-conn', { connected: false, id });
    };
    sock.on('close', drop);
    sock.on('error', drop);
  });
  server.on('error', (e) => {
    mt5.listening = false;
    mt5.error = e && e.code === 'EADDRINUSE' ? `port ${MT5_PORT} is in use (another TradeMax?)` : String(e && e.message);
  });
  server.on('listening', () => {
    mt5.listening = true;
    mt5.error = undefined;
  });
  server.listen(MT5_PORT, '127.0.0.1');
  mt5.server = server;
}
function mt5Status() {
  const a = mt5Active();
  return {
    listening: mt5.listening,
    port: MT5_PORT,
    error: mt5.error,
    connections: mt5.conns.size,
    active: a ? { id: a.id, since: a.since, lastMsgAt: a.lastMsgAt, hello: a.hello } : undefined,
  };
}
/** Writes one TradeMax → EA command line to the active EA connection. Only JSON objects with a known t. */
// v3 data API (read-only): symbols / rates / ticks requests and live subscriptions for extra symbols.
const MT5_COMMANDS = new Set(['resync', 'ping', 'pong', 'accounts', 'order', 'modify', 'cancel', 'flatten', 'symbols', 'rates', 'ticks', 'subscribe', 'unsubscribe']);
function mt5Send(line) {
  const a = mt5Active();
  if (!a || typeof line !== 'string' || line.length > 10_000 || line.includes('\n')) return false;
  try {
    const m = JSON.parse(line);
    if (!m || typeof m !== 'object' || !MT5_COMMANDS.has(m.t)) return false;
  } catch {
    return false;
  }
  a.sock.write(line + '\n');
  return true;
}

/** Tools → Bridges: detection, install, MetaEditor compile. Every action is an explicit button click. */
function registerBridgeSetup() {
  const root = bridgeSetup.bridgesRoot(app);
  const docs = () => app.getPath('documents');
  const terminals = async () => bridgeSetup.detectMt5Terminals({ appData: app.getPath('appData'), running: await bridgeSetup.runningTerminals() });
  const findTerm = async (id) => {
    const t = (await terminals()).find((x) => x.id === id);
    if (!t) throw new Error('terminal not found');
    return t;
  };
  const fail = (e) => ({ ok: false, error: String((e && e.message) || e) });
  const atasDetect = async () =>
    bridgeSetup.detectAtas({
      programFilesX86: process.env['ProgramFiles(x86)'] || 'C:\\Program Files (x86)',
      programFiles: process.env.ProgramFiles || 'C:\\Program Files',
      appData: app.getPath('appData'),
      running: await bridgeSetup.atasRunning(),
    });
  ipcMain.handle('bridge-detect', async () => ({
    root,
    mt5: await terminals(),
    nt8: bridgeSetup.detectNt8(docs()),
    atas: await atasDetect(),
    mt5Steps: bridgeSetup.MT5_STEPS,
    nt8Steps: bridgeSetup.NT8_STEPS,
    atasSteps: bridgeSetup.ATAS_STEPS,
    listener: mt5Status(),
  }));
  ipcMain.handle('bridge-mt5-install', async (_e, id) => {
    try {
      const term = await findTerm(String(id));
      const file = bridgeSetup.installMt5(term, root, mt5Token());
      const compile = await bridgeSetup.compileMt5(term, file);
      return { ok: compile.ok, file, compile };
    } catch (e) {
      return fail(e);
    }
  });
  ipcMain.handle('bridge-mt5-compile', async (_e, id) => {
    try {
      const term = await findTerm(String(id));
      return { ok: true, compile: await bridgeSetup.compileMt5(term, path.join(term.expertsDir, 'TradeMaxBridge.mq5')) };
    } catch (e) {
      return fail(e);
    }
  });
  // Explicit button only: starts the terminal the user picked (TradeMax never closes a terminal).
  ipcMain.handle('bridge-mt5-launch', async (_e, id) => {
    try {
      const term = await findTerm(String(id));
      if (!term.terminal64) return { ok: false, error: 'terminal64.exe not found' };
      if (term.running) return { ok: true, already: true };
      const err = await shell.openPath(term.terminal64);
      return err ? { ok: false, error: err } : { ok: true };
    } catch (e) {
      return fail(e);
    }
  });
  // Log in to an MT5 account: the official terminal starts with your login and the bridge EA attached (mt5Account.cjs).
  require('./mt5Account.cjs').registerMt5Account({ ipcMain, app, safeStorage, userData: app.getPath('userData'), findTerm });
  ipcMain.handle('bridge-mt5-reveal', async (_e, id) => {
    try {
      const term = await findTerm(String(id));
      fs.mkdirSync(term.expertsDir, { recursive: true });
      return (await shell.openPath(term.expertsDir)) === '';
    } catch {
      return false;
    }
  });
  ipcMain.handle('bridge-nt8-install', () => {
    try {
      const nt = bridgeSetup.detectNt8(docs());
      if (!nt.found) return { ok: false, error: 'NinjaTrader 8 not found (no Documents\\NinjaTrader 8)' };
      return { ok: true, file: bridgeSetup.installNt8(nt, root) };
    } catch (e) {
      return fail(e);
    }
  });
  // Copies only TradeMax.AtasBridge.dll into %APPDATA%\ATAS\Indicators (never starts / closes ATAS).
  ipcMain.handle('bridge-atas-install', async () => {
    try {
      const det = await atasDetect();
      return { ok: true, file: bridgeSetup.installAtas(det, root), running: det.running };
    } catch (e) {
      return fail(e);
    }
  });
  ipcMain.handle('mt5-send', (_e, line) => mt5Send(line));
  ipcMain.handle('mt5-status', () => mt5Status());
}

/**
 * Tools → Connections: native broker / data-vendor connections (IB, IQFeed, dxFeed + resellers, Exante). Settings and
 * secrets live in userDataendor-connections.json (secrets via safeStorage); sockets / streams run here and their
 * bytes are forwarded to the renderer by connection id. Secrets never go to the renderer and are never logged.
 */
let vendorNet;
function registerVendorNet() {
  vendorNet = createVendorNet({
    file: path.join(app.getPath('userData'), 'vendor-connections.json'),
    safeStorage,
    // A connection's data goes only to the page that opened it.
    send: (ch, payload) => {
      const owner = payload && vendorOwner.get(String(payload.id));
      if (owner && !owner.isDestroyed()) owner.send(ch, payload);
      // A connection's frames never go to every window (e.g. frames arriving while it closes).
      else if (!owner && !(payload && payload.id !== undefined)) sendToWin(ch, payload);
    },
    // TradeMax's own listeners: MT5 bridge, DTC server, both TradingView webhooks, the SSO callback.
    reservedPorts: () => [MT5_PORT, 11099, 53682, tvHook.status().port, tvSig ? tvSig.config().port : 8790].filter((p) => Number.isInteger(p)),
  });
  ipcMain.handle('vendor-config-get', () => vendorNet.view());
  ipcMain.handle('vendor-config-save', (_e, vendor, patch) => vendorNet.save(String(vendor), patch && typeof patch === 'object' ? patch : {}));
  const ownsVendor = (e, id) => {
    const o = vendorOwner.get(String(id));
    return !o || o === e.sender || o.isDestroyed();
  };
  ipcMain.handle('vendor-open', (_e, id, vendor, channel, opts) => {
    if (!ownsVendor(_e, id)) return { error: 'This connection id belongs to another window.' };
    vendorOwner.set(String(id), _e.sender);
    return vendorNet.open(String(id), String(vendor), String(channel), opts && typeof opts === 'object' ? { path: String(opts.path || '') } : {});
  });
  ipcMain.on('vendor-write', (_e, id, data) => {
    if (!ownsVendor(_e, id)) return;
    vendorNet.write(String(id), typeof data === 'string' ? data : data instanceof Uint8Array ? data : undefined);
  });
  ipcMain.on('vendor-close', (_e, id) => {
    if (!ownsVendor(_e, id)) return;
    vendorOwner.delete(String(id));
    vendorNet.close(String(id));
  });
  ipcMain.handle('vendor-request', (_e, vendor, p) => vendorNet.request(String(vendor), String(p)));
  ipcMain.handle('vendor-broker-request', (_e, broker, req) => vendorNet.brokerRequest(String(broker), req && typeof req === 'object' ? req : {}));
  app.on('before-quit', () => vendorNet.closeAll());
}

/** TradingView alert → trade signals (electron/tvSignalHook.cjs): off by default, 127.0.0.1 only, passphrase-checked. */
const { createTvWebhook } = require('./tvSignalHook.cjs');
let tvSig;
function registerTvSignals() {
  tvSig = createTvWebhook({ file: path.join(app.getPath('userData'), 'tv-signals.json'), safeStorage, send: (ch, p) => win && !win.isDestroyed() && win.webContents.send(ch, p) });
  ipcMain.handle('tvsig-config-get', () => tvSig.config());
  ipcMain.handle('tvsig-config-set', (_e, patch) =>
    tvSig.setConfig(patch && typeof patch === 'object' ? { enabled: patch.enabled, port: patch.port, restrictToTvIps: patch.restrictToTvIps, rotatePassphrase: !!patch.rotatePassphrase } : {}),
  );
  ipcMain.handle('tvsig-status', () => tvSig.status());
  ipcMain.handle('tvsig-reveal', () => tvSig.revealPassphrase()); // only behind an explicit Show / Copy click
  if (tvSig.config().enabled) tvSig.start();
  app.on('before-quit', () => void tvSig.stop());
}

Menu.setApplicationMenu(null);
app.setAppUserModelId('com.trademax.app');
app.whenReady().then(() => {
  // Web permissions: notifications, plus camera / microphone for TradeMax's own page only (the Webcam overlay for
  // livestreaming and recording). Location, MIDI, USB … and any other page (a navigated or injected frame) get nothing;
  // the built-in browser's tabs have their own session with their own rules.
  const mediaOk = (wc, details) => {
    const u = (details && (details.requestingUrl || details.securityOrigin)) || (wc && wc.getURL()) || '';
    return isAppPageUrl(u) || (wc && isAppPageUrl(wc.getURL()));
  };
  session.defaultSession.setPermissionRequestHandler((wc, permission, cb, details) => cb(permission === 'notifications' || (permission === 'media' && mediaOk(wc, details))));
  session.defaultSession.setPermissionCheckHandler((wc, permission, _origin, details) => permission === 'notifications' || (permission === 'media' && mediaOk(wc, details)));
  // Webcam → "Record": TradeMax records its own window (chart + camera overlay), never another app or the screen.
  session.defaultSession.setDisplayMediaRequestHandler(async (request, callback) => {
    try {
      const frame = request.frame;
      if (!frame || !isAppPageUrl(frame.url)) return callback({});
      const owner = BrowserWindow.getAllWindows().find((w) => !w.isDestroyed() && w.webContents.mainFrame === frame.top);
      if (!owner) return callback({});
      const { desktopCapturer } = require('electron');
      const id = owner.getMediaSourceId();
      const sources = await desktopCapturer.getSources({ types: ['window'], thumbnailSize: { width: 0, height: 0 } });
      const src = sources.find((s) => s.id === id);
      callback(src ? { video: src } : {});
    } catch (e) {
      console.error('display media:', e && e.message);
      callback({});
    }
  });
  // Before the window loads, so the first feed reachability check already uses the user's DNS choice.
  registerSecureDns(ipcMain);
  // Kumo AI: NVIDIA-hosted model; the user's key stays encrypted in this process.
  require('./aiForecast.cjs').registerAiForecast({ ipcMain, net: require('electron').net, safeStorage, userData: app.getPath('userData') });
  // Finnhub / Alpaca API keys: encrypted with the OS keychain (they used to be plain text in localStorage).
  require('./secretVault.cjs').registerSecretVault({ ipcMain, safeStorage, userData: app.getPath('userData') });
  // Telegram / WhatsApp notifications: credentials stay encrypted in this process; notifications only, never orders.
  require('./notifyOut.cjs').registerNotifyOut({ ipcMain, net: require('electron').net, safeStorage, userData: app.getPath('userData') });
  registerPublicRest(ipcMain);
  registerPropRules(ipcMain);
  // Weltrade live ticks (src/feeds/weltrade.ts): the socket server checks the Origin, so requests to that one host carry
  // the chart site's Origin. Nothing else is touched.
  session.defaultSession.webRequest.onBeforeSendHeaders({ urls: ['wss://ws.weltradecharts.com/*'] }, (d, cb) => {
    d.requestHeaders.Origin = 'https://weltradecharts.com';
    cb({ requestHeaders: d.requestHeaders });
  });
  registerUserStore(ipcMain, app.getPath('userData'));
  registerSso();
  ipcMain.handle('chart-window-open', (_e, q) => openChartWindow(q && typeof q === 'object' ? q : {}));
  // Report tab → PDF: prints the report's self-contained HTML in a hidden window (no scripts) and returns the PDF.
  ipcMain.handle('report-pdf', async (_e, html) => {
    const s = String(html ?? '');
    if (!s || s.length > 30_000_000) return { error: 'The report is empty or too large.' };
    const fs = require('node:fs');
    const file = path.join(app.getPath('temp'), `trademax-report-${process.pid}-${Date.now()}.html`);
    const w = new BrowserWindow({ show: false, webPreferences: { sandbox: true, contextIsolation: true, javascript: false } });
    try {
      fs.writeFileSync(file, s, 'utf8');
      await w.loadFile(file);
      const pdf = await w.webContents.printToPDF({ printBackground: true, pageSize: 'A4', landscape: false, margins: { marginType: 'default' } });
      return { data: pdf.toString('base64') };
    } catch (e) {
      return { error: String((e && e.message) || e) };
    } finally {
      w.destroy();
      fs.rm(file, { force: true }, () => {});
    }
  });
  // ── Built-in web browser (electron/browser.cjs) and the detached Trading Journal window ──
  const { createBrowserManager, registerBrowserIpc } = require('./browser.cjs');
  browserMgr = createBrowserManager({
    uiPage: BROWSER_PAGE,
    preload: path.join(__dirname, 'browserPreload.cjs'),
    icon: path.join(__dirname, '..', 'build', 'icon.png'),
    mainWindow: () => (win && !win.isDestroyed() ? win : undefined),
    signedIn: () => SSO_OFF || !!(sso && sso.currentUser()),
  });
  registerBrowserIpc(ipcMain, browserMgr);
  /** The app page reports its dock rectangle in CSS pixels; the views are laid out in window DIPs. */
  const dipRect = (e, r) => {
    if (!r || ![r.x, r.y, r.width, r.height].every(Number.isFinite)) return undefined;
    const z = e.sender.getZoomFactor() || 1;
    return { x: r.x * z, y: r.y * z, width: Math.max(0, r.width * z), height: Math.max(0, r.height * z) };
  };
  ipcMain.handle('browser-open', (e, a) => browserMgr.open({ rect: dipRect(e, a && a.rect), detached: !!(a && a.detached), url: a && typeof a.url === 'string' ? a.url.slice(0, 2000) : undefined }));
  ipcMain.handle('browser-dock-rect', (e, r) => browserMgr.setDockRect(dipRect(e, r)));
  ipcMain.handle('browser-close', () => browserMgr.closeDocked());
  ipcMain.handle('tool-window-open', (_e, a) => {
    if (!a || a.tool !== 'journal') return { error: 'Unknown window.' };
    if (!SSO_OFF && !(sso && sso.currentUser())) return { error: 'Sign in first.' };
    if (journalWin && !journalWin.isDestroyed()) {
      if (journalWin.isMinimized()) journalWin.restore();
      journalWin.focus();
      return { ok: true };
    }
    journalWin = new BrowserWindow({
      width: 1320,
      height: 880,
      minWidth: 720,
      minHeight: 480,
      title: 'TradeMax — Trading Journal',
      icon: path.join(__dirname, '..', 'build', 'icon.png'),
      backgroundColor: '#0b0e15',
      autoHideMenuBar: true,
      webPreferences: { contextIsolation: true, sandbox: true, nodeIntegration: false },
    });
    journalWin.setMenu(null);
    secureAppWindow(journalWin);
    journalWin.loadFile(JOURNAL_PAGE);
    journalWin.on('closed', () => (journalWin = undefined));
    return { ok: true };
  });
  app.on('before-quit', () => {
    browserMgr?.flush();
    browserMgr?.closeAll();
  });
  // Backtests: free Binance Data Vision / Bybit trade archives → exact footprint bars (cached in userData/archives).
  registerTradeArchive(ipcMain, { cacheDir: path.join(app.getPath('userData'), 'archives'), send: (ch, p) => sendToWin(ch, p) });
  registerCcxt(ipcMain, { send: (ch, p) => sendToWin(ch, p), fxArchiveDir: path.join(app.getPath('userData'), 'fx-archive'), resolveHost: (h) => require('electron').net.resolveHost(h) });
  app.on('before-quit', stopCcxt);
  registerVendorNet();
  registerTvSignals();
  createWindow();
  startMt5Listener();
  registerBridgeSetup();
  dtc.start().catch(() => undefined); // port busy → DTC simply unavailable (same policy as MT5)
  ipcMain.on('dtc-publish', (_e, msg) => {
    if (!msg || typeof msg !== 'object') return;
    try {
      if (msg.kind === 'symbol' && msg.data && typeof msg.data.symbol === 'string') {
        dtc.setSymbol(msg.data.symbol, { tickSize: Number(msg.data.tickSize) || undefined, description: msg.data.description });
      } else if (msg.kind === 'trades' && Array.isArray(msg.data)) {
        for (const t of msg.data) dtc.publishTrade(t);
      } else if (msg.kind === 'book' && msg.data) {
        dtc.publishBook(msg.data);
      }
    } catch (e) {
      console.error('dtc-publish:', e && e.message); // malformed renderer data: drop it (never log the payload)
    }
  });
  ipcMain.handle('dtc-status', () => dtc.clientCount());
  // Continuous recorder: Documents\TradeMax\recordings\<SYMBOL>\*.ndjson.gz
  // One recording per window (sender): a second window's rec-open / rec-append never touches another's file.
  const recRoot = path.join(app.getPath('documents'), 'TradeMax', 'recordings');
  const rec = createRecorderStore({ root: recRoot }); // list / read / delete only (never opens a recording)
  const recBySender = new Map();
  const recFor = (e) => recBySender.get(e.sender) || rec;
  ipcMain.handle('rec-open', (e, symbol, header) => {
    const sender = e.sender;
    let r = recBySender.get(sender);
    if (!r) {
      const mine = createRecorderStore({ root: recRoot });
      r = mine;
      recBySender.set(sender, mine);
      sender.once('destroyed', () => {
        if (recBySender.get(sender) === mine) recBySender.delete(sender);
        Promise.resolve(mine.close()).catch(() => undefined);
      });
    }
    return r.open(symbol, header);
  });
  ipcMain.on('rec-append', (e, lines) => {
    const r = recBySender.get(e.sender);
    if (r) r.append(lines);
  });
  ipcMain.handle('rec-close', (e) => recFor(e).close());
  ipcMain.handle('rec-list', (e) => ({ root: rec.root, current: recFor(e).current(), files: rec.list() }));
  ipcMain.handle('rec-read', (_e, id) => rec.read(id));
  ipcMain.handle('rec-delete', (_e, id) => {
    const target = path.resolve(recRoot, String(id));
    for (const r of recBySender.values()) if (r.current() === target) r.close();
    return rec.remove(id);
  });
  ipcMain.handle('rec-reveal', () => shell.openPath(rec.root));
  // An open recording delays the quit until its last gzip block is on disk (at most 3 s), then quits again.
  let recClosing = false;
  app.on('before-quit', (event) => {
    const open = [...recBySender.values()].filter((r) => r.current());
    if (recClosing || !open.length) return;
    recClosing = true;
    event.preventDefault();
    Promise.race([Promise.all(open.map((r) => r.close())), new Promise((r) => setTimeout(r, 3000))])
      .catch(() => undefined)
      .then(() => app.quit());
  });
  // Economic calendar (no CORS on the feed, so the main process fetches it). Fixed URL; nothing user-supplied.
  ipcMain.handle('calendar', async () => {
    const r = await fetch('https://nfs.faireconomy.media/ff_calendar_thisweek.json', { headers: { 'User-Agent': 'TradeMax' }, signal: AbortSignal.timeout(15000) });
    if (r.status === 429) throw new Error('calendar provider is rate-limiting this network (HTTP 429) — try Refresh in a few minutes');
    if (!r.ok) throw new Error(`calendar HTTP ${r.status}`);
    return r.text();
  });
  // Nasdaq calendar (actual values), one `date=` query at a time; fixed URL, validated date (electron/openbb.cjs).
  ipcMain.handle('nasdaq-calendar-day', (_e, date) => require('./openbb.cjs').nasdaqCalendarDay(date));
  // Option tab: Nasdaq listed-options chain and daily history (electron/openbb.cjs; fixed host, validated input).
  ipcMain.handle('nasdaq-options', (_e, s, from, to) => require('./openbb.cjs').nasdaqOptionChain(s, from, to));
  ipcMain.handle('nasdaq-history', (_e, s, from, to) => require('./openbb.cjs').nasdaqHistory(s, from, to));
  ipcMain.handle('options-feed', (_e, src, kind, s, from, to) => require('./optionsFeeds.cjs').optionsFeed(src, kind, s, from, to, fetch, (v) => vendorNet && vendorNet.credentials(v)));
  // OpenBB sidecar (stock / ETF options chains): started on first use, stopped on quit.
  {
    const { registerOpenbb, findLauncher } = require('./openbb.cjs');
    const openbb = registerOpenbb(ipcMain, { launcher: findLauncher(path.join(__dirname, '..')), log: (s) => console.log(s) });
    app.on('before-quit', () => openbb.stop());
  }
  // GS Quant risk sidecar (Tools → Risk): started on first use, stopped on quit (electron/gsquant.cjs).
  {
    const { registerGsquant, findPython, findScript } = require('./gsquant.cjs');
    const appDir = path.join(__dirname, '..');
    const gsq = registerGsquant(ipcMain, { python: findPython(appDir), script: findScript(appDir), log: (s) => console.log(s) });
    app.on('before-quit', () => gsq.stop());
  }
  // "Open in TradingView": only tradingview.com chart URLs (and the NinjaTrader / MetaTrader web sites) go to the external browser.
  ipcMain.handle('open-external', (_e, url) => {
    if (!externalAllowed(url)) return false;
    shell.openExternal(url);
    return true;
  });
  // TradingView alert webhooks on 127.0.0.1 (off until the user enables it with a passphrase).
  ipcMain.handle('tv-webhook-config', async (_e, cfg) => {
    const c = cfg && typeof cfg === 'object' ? cfg : {};
    const port = Number.isInteger(c.port) && c.port >= 1024 && c.port <= 65535 ? c.port : 8780;
    await tvHook.stop();
    tvSecret = typeof c.secret === 'string' ? c.secret.slice(0, 200) : '';
    tvHook.configure({ port, secret: tvSecret });
    if (c.enabled) await tvHook.start().catch(() => undefined);
    return tvHook.status();
  });
  ipcMain.handle('tv-webhook-status', () => tvHook.status());
  ipcMain.handle('tv-webhook-test', async () => {
    const st = tvHook.status();
    if (!st.listening) return { status: 0, body: st.error ?? 'webhook listener is not running' };
    return postTestAlert(st.port, tvSecret);
  });
});
// Kept in the main process only (the self-test needs it); the renderer holds the user's copy.
let tvSecret = '';
const tvHook = createTvWebhookServer({
  port: 8780,
  onAlert: (alert) => {
    if (win && !win.isDestroyed()) win.webContents.send('tv-alert', alert);
  },
});
app.on('before-quit', () => {
  try {
    require('electron').session.defaultSession.flushStorageData();
  } catch {
    /* not ready */
  }
  dtc.stop();
  void tvHook.stop();
});
app.on('window-all-closed', () => app.quit());
