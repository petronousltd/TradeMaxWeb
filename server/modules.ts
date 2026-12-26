/**
 * The desktop app's main-process modules (electron/*.cjs), registered on the server's ipcMain shim the way
 * electron/main.cjs registers them — the same files, loaded at run time with `require('electron')` pointing at
 * server/electronShim.ts. Left out: windows, the built-in browser, MT5 / NT8 / ATAS installers, the local DTC
 * server, TradingView trade signals (an auto-trading source) and the Petronous SSO (the server has its own sign-in).
 * Broker REST is read-only here: no order can be placed from the web build.
 */
import Module, { createRequire } from 'node:module';
import path from 'node:path';
import fs from 'node:fs';
import { installDohLookup } from './doh';
import * as shim from './electronShim';
import type { IpcMainShim, SafeStorageShim } from './electronShim';
import type { WebSender } from './ipcRouter';
import { registerUserBroker } from './userBroker';

/** Points `require('electron')` (from any module) at the shim. Idempotent. */
export function installElectronShim(): void {
  const M = Module as unknown as {
    _resolveFilename: (req: string, ...rest: unknown[]) => string;
    _cache: Record<string, unknown>;
    __tmShim?: boolean;
  };
  if (M.__tmShim) return;
  M.__tmShim = true;
  const fake = path.resolve('__trademax_electron_shim__.cjs');
  const orig = M._resolveFilename;
  M._resolveFilename = function (this: unknown, req: string, ...rest: unknown[]) {
    return req === 'electron' ? fake : orig.call(this, req, ...rest);
  };
  M._cache[fake] = { id: fake, filename: fake, loaded: true, exports: shim, children: [], paths: [] };
}

export interface ModuleDeps {
  ipc: IpcMainShim;
  safe: SafeStorageShim;
  /** Folder that holds electron/ (the app root). */
  appDir: string;
  dataDir: string;
  /** Push to every connected page (desktop: the main window). */
  broadcast: (ch: string, ...args: unknown[]) => void;
  /** Report → PDF in headless Chromium. */
  printPdf?: (html: string) => Promise<Buffer>;
}

/** Tools → Network for a new server: Secure DNS always on, through the desktop app's default resolvers. */
export const WEB_NETWORK_DEFAULT = { mode: 'secure', servers: ['https://cloudflare-dns.com/dns-query', 'https://dns.google/dns-query'], dontAsk: false };

/** Live connections one user may hold on the server, so nobody can use up everyone's; and the server's total. */
export const MAX_USER_CONNS = 32;
export const MAX_SHARED_CONNS = 256;
/** PDF reports one user may have waiting (the printer's own queue is shared). */
const MAX_USER_PDFS = 2;
const userOfPage = (s: WebSender): unknown => s.owner ?? s;

export const BROKER_READ_ONLY = 'Broker trading connections are not available in the TradeMax web version (market data only).';

export const RAW_SOCKET_DESKTOP_ONLY = 'This connection (a local TWS / IB Gateway, IQConnect or FIX socket) is only available in the TradeMax desktop app.';

/**
 * The modules every user shares: market data (CCXT, public REST, archives), Secure DNS, and what the admin sets up
 * for everyone: feed API keys and data-vendor connections (secret vault, vendorNet), notification channels, AI key. Per-user modules: registerPersonalModules.
 */
export function registerSharedModules(d: ModuleDeps): { stop(): void } {
  installElectronShim();
  const req = createRequire(path.join(d.appDir, 'electron', 'main.cjs'));
  const { ipc, safe } = d;
  const userData = shim.app.getPath('userData');
  const p = (...a: string[]) => path.join(userData, ...a);

  // Secure DNS: on by default in the web version (the desktop's default is "auto"); the user can still turn it off.
  installDohLookup();
  const netFile = p('network.json');
  // Turned on once per server (also over an earlier saved setting); after that the user's choice is kept.
  const onceFile = p('network.web-secure-default');
  if (!fs.existsSync(onceFile)) {
    let saved: { servers?: string[] } | undefined;
    try {
      saved = JSON.parse(fs.readFileSync(netFile, 'utf8'));
    } catch {
      /* none yet */
    }
    fs.writeFileSync(netFile, JSON.stringify({ ...WEB_NETWORK_DEFAULT, ...(Array.isArray(saved?.servers) && saved.servers.length ? { servers: saved.servers } : {}) }, null, 2));
    fs.writeFileSync(onceFile, new Date().toISOString());
  }
  req('./secureDns.cjs').registerSecureDns(ipc);
  req('./secretVault.cjs').registerSecretVault({ ipcMain: ipc, safeStorage: safe, userData });
  // Notification channels and the AI key: set up once by the admin, used by everyone's alerts and AI tools.
  req('./aiForecast.cjs').registerAiForecast({ ipcMain: ipc, net: shim.net, safeStorage: safe, userData });
  req('./notifyOut.cjs').registerNotifyOut({ ipcMain: ipc, net: shim.net, safeStorage: safe, userData });
  req('./publicRest.cjs').registerPublicRest(ipc);
  req('./propRules.cjs').registerPropRules(ipc);
  req('./tradeArchive.cjs').registerTradeArchive(ipc, { cacheDir: p('archives'), send: d.broadcast });
  const ccxt = req('./ccxtFeeds.cjs');
  ccxt.registerCcxt(ipc, { maxFeeds: MAX_SHARED_CONNS, maxPerOwner: MAX_USER_CONNS, send: d.broadcast, fxArchiveDir: p('fx-archive'), resolveHost: shim.net.resolveHost });

  // Tools → Connections (data vendors): as electron/main.cjs registerVendorNet(), one owner page per connection id.
  const vendorOwner = new Map<string, WebSender>();
  const vendorNet = req('./vendorNet.cjs').createVendorNet({
    file: p('vendor-connections.json'),
    safeStorage: safe,
    maxConnections: MAX_SHARED_CONNS,
    send: (ch: string, payload: { id?: unknown }) => {
      const owner = payload && vendorOwner.get(String(payload.id));
      if (owner && !owner.isDestroyed()) owner.send(ch, payload);
      else if (!owner && !(payload && payload.id !== undefined)) d.broadcast(ch, payload);
    },
    reservedPorts: () => [Number(process.env.PORT) || 8080],
  });
  const ownsVendor = (e: { sender: WebSender }, id: unknown) => {
    const o = vendorOwner.get(String(id));
    return !o || o === e.sender || o.isDestroyed();
  };
  ipc.handle('vendor-config-get', () => vendorNet.view());
  ipc.handle('vendor-config-save', (_e, vendor, patch) => vendorNet.save(String(vendor), patch && typeof patch === 'object' ? patch : {}));
  // Broker APIs and FIX venues can place orders by writing raw frames: not opened at all in the web build.
  const vn = req('./vendorNet.cjs');
  const tradingVendors = new Set<string>([...Object.keys(vn.BROKERS ?? {}), ...(vn.FIX_VENUES ?? [])]);
  // Raw-socket vendors (IB API, IQConnect, FIX): the page writes arbitrary bytes and reads the replies — on the server
  // that is a TCP relay into its own network (loopback, containers, cloud metadata). Desktop only.
  const rawSocketVendors = new Set<string>(vn.RAW_SOCKET_VENDORS ?? ['ib', 'iqfeed', ...(vn.FIX_VENUES ?? [])]);
  ipc.handle('vendor-open', (e, id, vendor, channel, opts) => {
    const ev = e as { sender: WebSender };
    if (tradingVendors.has(String(vendor))) return { error: BROKER_READ_ONLY };
    if (rawSocketVendors.has(String(vendor))) return { error: RAW_SOCKET_DESKTOP_ONLY };
    if (!ownsVendor(ev, id)) return { error: 'This connection id belongs to another window.' };
    const who = userOfPage(ev.sender);
    let open = 0;
    for (const [k, s] of vendorOwner) if (k !== String(id) && userOfPage(s) === who && vendorNet.isOpen(k)) open++;
    if (open >= MAX_USER_CONNS) return { error: 'You have too many data connections open — close some charts first.' };
    vendorOwner.set(String(id), ev.sender);
    ev.sender.once('destroyed', () => {
      if (vendorOwner.get(String(id)) === ev.sender) {
        vendorOwner.delete(String(id));
        vendorNet.close(String(id));
      }
    });
    return vendorNet.open(String(id), String(vendor), String(channel), opts && typeof opts === 'object' ? { path: String((opts as { path?: unknown }).path || '') } : {});
  });
  ipc.on('vendor-write', (e, id, data) => {
    if (ownsVendor(e as { sender: WebSender }, id)) vendorNet.write(String(id), typeof data === 'string' ? data : data instanceof Uint8Array ? data : undefined);
  });
  ipc.on('vendor-close', (e, id) => {
    if (!ownsVendor(e as { sender: WebSender }, id)) return;
    vendorOwner.delete(String(id));
    vendorNet.close(String(id));
  });
  ipc.handle('vendor-request', (_e, vendor, q) => vendorNet.request(String(vendor), String(q)));
  // Account / position / candle reads only: anything but GET would be an order or an account change.
  ipc.handle('vendor-broker-request', (_e, broker, r) => {
    const rq = r && typeof r === 'object' ? (r as { method?: unknown }) : {};
    if (String(rq.method ?? 'GET').toUpperCase() !== 'GET') return { status: 0, body: BROKER_READ_ONLY };
    return vendorNet.brokerRequest(String(broker), rq);
  });


  // Economic calendar: same fixed URL as the desktop app.
  ipc.handle('calendar', async () => {
    const r = await fetch('https://nfs.faireconomy.media/ff_calendar_thisweek.json', { headers: { 'User-Agent': 'TradeMax' }, signal: AbortSignal.timeout(15000) });
    if (r.status === 429) throw new Error('calendar provider is rate-limiting this network (HTTP 429) — try Refresh in a few minutes');
    if (!r.ok) throw new Error(`calendar HTTP ${r.status}`);
    return r.text();
  });
  // Nasdaq calendar (actual values) and the OpenBB sidecar (stock / ETF options): the compose service `openbb`,
  // never launched by the server; without it the options calls answer "OpenBB sidecar not running".
  const openbbMod = req('./openbb.cjs');
  ipc.handle('nasdaq-calendar-day', (_e, date) => openbbMod.nasdaqCalendarDay(date));
  ipc.handle('nasdaq-options', (_e, s, from, to) => openbbMod.nasdaqOptionChain(s, from, to));
  ipc.handle('nasdaq-history', (_e, s, from, to) => openbbMod.nasdaqHistory(s, from, to));
  const optFeeds = req('./optionsFeeds.cjs');
  ipc.handle('options-feed', (_e, src, kind, s, from, to) => optFeeds.optionsFeed(src, kind, s, from, to, fetch, (v: string) => vendorNet.credentials(v)));
  openbbMod.registerOpenbb(ipc, { baseUrl: process.env.TRADEMAX_OPENBB_URL || 'http://127.0.0.1:6900' });
  // GS Quant risk sidecar (Tools → Risk): the compose service `gsquant`, never launched by the server.
  req('./gsquant.cjs').registerGsquant(ipc, { baseUrl: process.env.TRADEMAX_GSQUANT_URL || 'http://127.0.0.1:6910' });

  // Report → PDF (desktop: printToPDF of a hidden window with scripts off).
  const printing = new Map<unknown, number>();
  ipc.handle('report-pdf', async (e, html) => {
    const s = String(html ?? '');
    if (!s || s.length > 30_000_000) return { error: 'The report is empty or too large.' };
    if (!d.printPdf) return { error: 'PDF export needs the server’s Chromium (not installed).' };
    const who = userOfPage((e as { sender: WebSender }).sender);
    const mine = printing.get(who) ?? 0;
    if (mine >= MAX_USER_PDFS) return { error: 'Your earlier PDF is still being made: try again in a moment.' };
    printing.set(who, mine + 1);
    try {
      return { data: (await d.printPdf(s)).toString('base64') };
    } catch (e) {
      return { error: e instanceof Error ? e.message : String(e) };
    } finally {
      const left = (printing.get(who) ?? 1) - 1;
      if (left > 0) printing.set(who, left);
      else printing.delete(who);
    }
  });

  return {
    stop() {
      try {
        ccxt.stopAll();
        vendorNet.closeAll();
      } catch {
        /* already stopped */
      }
    },
  };
}

export interface PersonalDeps {
  ipc: IpcMainShim;
  safe: SafeStorageShim;
  appDir: string;
  /** This user's folder for module files (saved templates). */
  userData: string;
  /** This user's documents folder (recordings). */
  documents: string;
  /** The shared modules' ipc (for channels this user's modules pass on). */
  shared?: IpcMainShim;
  /** A user's own Rithmic login replaces the shared one (every workspace but the admin's). */
  ownRithmic?: boolean;
}

/** A user-saved Rithmic gateway: only Rithmic's own wss:// hosts (the server must not open sockets anywhere else). */
export function rithmicGatewayAllowed(url: unknown): boolean {
  try {
    const u = new URL(String(url ?? ''));
    return u.protocol === 'wss:' && /(^|\.)rithmic\.com$/i.test(u.hostname);
  } catch {
    return false;
  }
}

/**
 * This user's OWN Rithmic login (web). Rithmic and the exchanges license market data per person, so a user's charts
 * never log in with the admin's Rithmic account: Rithmic settings, saves and connections use this user's own
 * encrypted store; every other data vendor is passed on to the shared modules unchanged.
 */
function registerOwnRithmic(ipc: IpcMainShim, shared: IpcMainShim, req: NodeRequire, userData: string, safe: SafeStorageShim): { stop(): void } {
  const owner = new Map<string, WebSender>();
  const net = req('./vendorNet.cjs').createVendorNet({
    file: path.join(userData, 'vendor-connections.json'),
    safeStorage: safe,
    send: (ch: string, payload: { id?: unknown }) => {
      const o = payload && owner.get(String(payload.id));
      if (o && !o.isDestroyed()) o.send(ch, payload);
    },
    reservedPorts: () => [Number(process.env.PORT) || 8080],
  });
  const handle = (ch: string, e: unknown, ...a: unknown[]) => shared.handlers.get(ch)?.(e, ...a);
  const emit = (ch: string, e: unknown, ...a: unknown[]) => {
    for (const fn of shared.listeners.get(ch) ?? []) fn(e, ...a);
  };
  const senderOf = (e: unknown) => (e as { sender: WebSender }).sender;
  ipc.handle('vendor-config-get', async (e) => {
    const base = ((await handle('vendor-config-get', e)) ?? {}) as Record<string, unknown>;
    return { ...base, rithmic: { ...(net.view() as Record<string, Record<string, unknown>>).rithmic, ownLogin: true } };
  });
  ipc.handle('vendor-config-save', (e, vendor, patch) => {
    if (String(vendor) !== 'rithmic') return handle('vendor-config-save', e, vendor, patch);
    const p = patch && typeof patch === 'object' ? (patch as Record<string, unknown>) : {};
    if ('gateway' in p && !rithmicGatewayAllowed(p.gateway)) return { ok: false, error: 'The Rithmic gateway must be a wss://…rithmic.com address.' };
    return net.save('rithmic', p);
  });
  ipc.handle('vendor-open', (e, id, vendor, channel, opts) => {
    if (String(vendor) !== 'rithmic') return handle('vendor-open', e, id, vendor, channel, opts);
    const key = String(id);
    const s = senderOf(e);
    const cur = owner.get(key);
    if (cur && cur !== s && !cur.isDestroyed()) return { error: 'This connection id belongs to another window.' };
    owner.set(key, s);
    s.once('destroyed', () => {
      if (owner.get(key) === s) {
        owner.delete(key);
        net.close(key);
      }
    });
    return net.open(key, 'rithmic', String(channel), {});
  });
  ipc.on('vendor-write', (e, id, data) => {
    const o = owner.get(String(id));
    if (!o) return emit('vendor-write', e, id, data);
    if (o === senderOf(e)) net.write(String(id), typeof data === 'string' ? data : data instanceof Uint8Array ? data : undefined);
  });
  ipc.on('vendor-close', (e, id) => {
    const o = owner.get(String(id));
    if (!o) return emit('vendor-close', e, id);
    if (o !== senderOf(e) && !o.isDestroyed()) return;
    owner.delete(String(id));
    net.close(String(id));
  });
  return {
    stop() {
      for (const k of owner.keys()) net.close(k);
      owner.clear();
    },
  };
}

/** One user's own modules: saved templates and recordings. */
export function registerPersonalModules(d: PersonalDeps): { stop(): void } {
  installElectronShim();
  const req = createRequire(path.join(d.appDir, 'electron', 'main.cjs'));
  const { ipc, userData } = d;
  fs.mkdirSync(userData, { recursive: true });
  req('./userStore.cjs').registerUserStore(ipc, userData);
  // This user's OWN Alpaca trading account (paper and real-money keys kept apart): orders never use the admin's keys.
  registerUserBroker({ ipc, safe: d.safe, userData, buildRequest: req('./brokers/alpaca.cjs').buildRequest });

  // Continuous recorder: <data>/documents/TradeMax/recordings (the desktop app uses Documents\TradeMax\recordings).
  // One recording per page: a second page's rec-open / rec-append never touches another page's file.
  type RecStore = { open(s: unknown, h: unknown): string; append(l: unknown): void; close(): Promise<void>; current(): string | undefined; list(): unknown[]; read(id: unknown): Buffer; remove(id: unknown): void };
  const recRoot = path.join(d.documents, 'TradeMax', 'recordings');
  const { createRecorderStore } = req('./recorderStore.cjs') as { createRecorderStore(o: { root: string }): RecStore };
  const rec = createRecorderStore({ root: recRoot }); // list / read / delete only (never opens a recording)
  const recBySender = new Map<WebSender, RecStore>();
  const recFor = (e: unknown) => recBySender.get((e as { sender: WebSender }).sender) ?? rec;
  ipc.handle('rec-open', (e, symbol, header) => {
    const sender = (e as { sender: WebSender }).sender;
    let r = recBySender.get(sender);
    if (!r) {
      const mine = createRecorderStore({ root: recRoot });
      r = mine;
      recBySender.set(sender, mine);
      sender.once('destroyed', () => {
        if (recBySender.get(sender) === mine) recBySender.delete(sender);
        void Promise.resolve(mine.close()).catch(() => undefined);
      });
    }
    return r.open(symbol, header);
  });
  ipc.on('rec-append', (e, lines) => recBySender.get((e as { sender: WebSender }).sender)?.append(lines));
  ipc.handle('rec-close', (e) => recFor(e).close());
  ipc.handle('rec-list', (e) => ({ root: 'server: your recordings folder', current: recFor(e).current(), files: rec.list() }));
  ipc.handle('rec-read', (_e, id) => rec.read(id));
  ipc.handle('rec-delete', (_e, id) => {
    const target = path.resolve(recRoot, String(id));
    for (const r of recBySender.values()) if (r.current() === target) void r.close();
    return rec.remove(id);
  });
  ipc.handle('rec-reveal', () => false);
  const ownRithmic = d.ownRithmic && d.shared ? registerOwnRithmic(ipc, d.shared, req, userData, d.safe) : undefined;

  return {
    stop() {
      for (const r of recBySender.values()) void Promise.resolve(r.close()).catch(() => undefined);
      ownRithmic?.stop();
    },
  };
}

/** Shared and personal modules on one ipcMain (a single-user server, and tests). */
export function registerDesktopModules(d: ModuleDeps): { stop(): void } {
  const a = registerSharedModules(d);
  const b = registerPersonalModules({ ipc: d.ipc, safe: d.safe, appDir: d.appDir, userData: shim.app.getPath('userData'), documents: shim.app.getPath('documents') });
  return {
    stop() {
      a.stop();
      b.stop();
    },
  };
}
