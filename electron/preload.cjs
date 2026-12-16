// Minimal, read-only bridge surface for the renderer (contextIsolation stays on).
const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('trademaxDesktop', {
  /** Report tab: the report's HTML printed to PDF (base64) by the main process. */
  reportPdf: (html) => ipcRenderer.invoke('report-pdf', String(html ?? '')),
  /** Opens another full TradeMax chart window (its own feed, indicators, scanners and strategies; any monitor). */
  openChartWindow: (opts) =>
    ipcRenderer.invoke('chart-window-open', {
      kind: String(opts?.kind ?? '').slice(0, 40),
      symbol: String(opts?.symbol ?? '').slice(0, 64),
      tf: String(opts?.tf ?? '').slice(0, 40),
    }),
  /** Opens a detached tool window ('journal'). */
  openToolWindow: (tool) => ipcRenderer.invoke('tool-window-open', { tool: String(tool ?? '').slice(0, 20) }),
  /** Built-in web browser: docked in the main window (`rect` = the dock area in CSS px) or in its own window. */
  browser: {
    open: (opts) => {
      const r = opts?.rect;
      const rect = r ? { x: Number(r.x), y: Number(r.y), width: Number(r.width), height: Number(r.height) } : undefined;
      return ipcRenderer.invoke('browser-open', { rect, detached: !!opts?.detached, url: typeof opts?.url === 'string' ? opts.url.slice(0, 2000) : undefined });
    },
    dockRect: (r) => ipcRenderer.invoke('browser-dock-rect', { x: Number(r?.x), y: Number(r?.y), width: Number(r?.width), height: Number(r?.height) }),
    close: () => ipcRenderer.invoke('browser-close'),
    /** The browser was docked into / taken out of this window ({docked, closed}). Returns an unsubscribe function. */
    onDock(cb) {
      const l = (_e, ev) => cb({ docked: !!(ev && ev.docked), closed: !!(ev && ev.closed) });
      ipcRenderer.on('browser-dock', l);
      return () => ipcRenderer.removeListener('browser-dock', l);
    },
  },
  /** Subscribe to MT5 bridge lines (JSON strings). Returns an unsubscribe function. */
  onMt5(cb) {
    const listener = (_e, line) => cb(String(line));
    ipcRenderer.on('mt5-bridge', listener);
    return () => ipcRenderer.removeListener('mt5-bridge', listener);
  },
  /** MT5 EA connection opened / closed ({connected, id}). Returns an unsubscribe function. */
  onMt5Conn(cb) {
    const listener = (_e, ev) => cb({ connected: !!(ev && ev.connected), id: Number(ev && ev.id) || 0 });
    ipcRenderer.on('mt5-conn', listener);
    return () => ipcRenderer.removeListener('mt5-conn', listener);
  },
  /** Writes one JSON command line to the active MT5 EA (main validates it). */
  mt5Send(line) {
    return ipcRenderer.invoke('mt5-send', String(line));
  },
  /** Petronous SSO: the main process holds the tokens; pages only see the status and the user's name / roles. */
  sso: {
    status: () => ipcRenderer.invoke('sso-status'),
    signIn: () => ipcRenderer.invoke('sso-sign-in'),
    enter: () => ipcRenderer.invoke('sso-enter'),
    user: () => ipcRenderer.invoke('sso-user'),
    signOut: () => ipcRenderer.invoke('sso-sign-out'),
  },
  /** Free trade archives (Binance Data Vision, Bybit) → exact footprint bars for backtests. */
  archive: {
    load: (req) => ipcRenderer.invoke('archive-load', req),
    onProgress(cb) {
      const listener = (_e, p) => cb(p);
      ipcRenderer.on('archive-progress', listener);
      return () => ipcRenderer.removeListener('archive-progress', listener);
    },
  },
  /** Extra crypto venues through CCXT (public trades, book, symbols, candles), run in the main process. */
  ccxt: {
    start: (req) => ipcRenderer.invoke('ccxt-start', req),
    stop: (req) => ipcRenderer.invoke('ccxt-stop', req),
    symbols: (req) => ipcRenderer.invoke('ccxt-symbols', req),
    ohlcv: (req) => ipcRenderer.invoke('ccxt-ohlcv', req),
    trades: (req) => ipcRenderer.invoke('ccxt-trades', req),
    onData(cb) {
      const listener = (_e, p) => cb(p);
      ipcRenderer.on('ccxt-data', listener);
      return () => ipcRenderer.removeListener('ccxt-data', listener);
    },
  },
  /** Durable file copy of whitelisted stores (templates): survives a crash / forced close. */
  store: {
    get: (key) => ipcRenderer.invoke('tm-store-get', String(key)),
    set: (key, value) => ipcRenderer.invoke('tm-store-set', String(key), String(value)),
  },
  /** MT5 listener status (listening, connections, active EA, last message time, last hello). */
  mt5Status() {
    return ipcRenderer.invoke('mt5-status');
  },
  /** Tools → Bridges one-click setup (each call is a user button click). */
  bridges: {
    detect: () => ipcRenderer.invoke('bridge-detect'),
    installMt5: (id) => ipcRenderer.invoke('bridge-mt5-install', String(id)),
    compileMt5: (id) => ipcRenderer.invoke('bridge-mt5-compile', String(id)),
    launchMt5: (id) => ipcRenderer.invoke('bridge-mt5-launch', String(id)),
    revealMt5: (id) => ipcRenderer.invoke('bridge-mt5-reveal', String(id)),
    mt5Accounts: () => ipcRenderer.invoke('mt5-accounts-list'),
    // Feed API keys (Finnhub / Alpaca), encrypted with the OS keychain in the main process.
    secretGet: (name) => ipcRenderer.invoke('secret-get', String(name)),
    secretSet: (name, value) => ipcRenderer.invoke('secret-set', String(name), String(value ?? '')),
    mt5Login: (req) => ipcRenderer.invoke('mt5-account-login', req),
    mt5Forget: (login, server) => ipcRenderer.invoke('mt5-account-forget', String(login), String(server)),
    installNt8: () => ipcRenderer.invoke('bridge-nt8-install'),
    installAtas: () => ipcRenderer.invoke('bridge-atas-install'),
  },
  /** Feed the local DTC server. kind: 'symbol' | 'trades' | 'book'. Fire-and-forget. */
  dtcPublish(kind, data) {
    if (kind === 'symbol' || kind === 'trades' || kind === 'book') ipcRenderer.send('dtc-publish', { kind, data });
  },
  /** This week's economic calendar JSON (fetched by the main process). */
  calendar() {
    return ipcRenderer.invoke('calendar');
  },
  /** Nasdaq economic calendar (with actual values) for one `date=` query, YYYY-MM-DD: the raw JSON text. */
  nasdaqCalendarDay(date) {
    return ipcRenderer.invoke('nasdaq-calendar-day', String(date));
  },
  /** Option tab: Nasdaq US options chain {assetclass, body} for SYMBOL, expirations from..to (YYYY-MM-DD). */
  nasdaqOptions(symbol, from, to) {
    return ipcRenderer.invoke('nasdaq-options', String(symbol), String(from), String(to));
  },
  /** Option tab: Nasdaq daily price history {assetclass, body}. */
  nasdaqHistory(symbol, from, to) {
    return ipcRenderer.invoke('nasdaq-history', String(symbol), String(from), String(to));
  },
  /** Cboe / Yahoo options chain or daily history: {source, body}. */
  optionsFeed(source, kind, symbol, from, to) {
    return ipcRenderer.invoke('options-feed', String(source), String(kind), String(symbol), String(from ?? ''), String(to ?? ''));
  },
  /** GS Quant risk sidecar (Tools → Risk): metrics for daily close series (JSON text) and status. */
  gsquant: {
    risk: (payload) => ipcRenderer.invoke('gsquant-risk', payload),
    status: () => ipcRenderer.invoke('gsquant-status'),
  },
  /** OpenBB sidecar: yfinance options chain (JSON text) and status. */
  openbb: {
    options: (symbol) => ipcRenderer.invoke('openbb-options', String(symbol)),
    status: () => ipcRenderer.invoke('openbb-status'),
  },
  /** Continuous disk recorder (Documents\TradeMax\recordings). */
  recorder: {
    open: (symbol, header) => ipcRenderer.invoke('rec-open', String(symbol), header),
    append: (lines) => ipcRenderer.send('rec-append', lines),
    close: () => ipcRenderer.invoke('rec-close'),
    list: () => ipcRenderer.invoke('rec-list'),
    read: (id) => ipcRenderer.invoke('rec-read', String(id)),
    remove: (id) => ipcRenderer.invoke('rec-delete', String(id)),
    reveal: () => ipcRenderer.invoke('rec-reveal'),
  },
  /** Opens a tradingview.com chart URL or the ninjatrader.com / metatrader5.com site in the user's browser (other URLs are refused). */
  openExternal(url) {
    return ipcRenderer.invoke('open-external', String(url));
  },
  /** TradingView alerts → trade signals (tvSignalHook.cjs): config, status, passphrase on request, signal events. */
  tvSignals: {
    getConfig: () => ipcRenderer.invoke('tvsig-config-get'),
    setConfig: (p) => ipcRenderer.invoke('tvsig-config-set', { enabled: p?.enabled, port: p?.port === undefined ? undefined : Number(p.port), restrictToTvIps: p?.restrictToTvIps, rotatePassphrase: !!p?.rotatePassphrase }),
    status: () => ipcRenderer.invoke('tvsig-status'),
    revealPassphrase: () => ipcRenderer.invoke('tvsig-reveal'),
    onSignal(cb) {
      const l = (_e, s) => cb(s);
      ipcRenderer.on('tv-signal', l);
      return () => ipcRenderer.removeListener('tv-signal', l);
    },
    onAudit(cb) {
      const l = (_e, a) => cb(a);
      ipcRenderer.on('tv-webhook-audit', l);
      return () => ipcRenderer.removeListener('tv-webhook-audit', l);
    },
  },
  /** TradingView alert webhook listener (127.0.0.1). */
  tvWebhook: {
    configure: (cfg) => ipcRenderer.invoke('tv-webhook-config', { enabled: !!cfg?.enabled, port: Number(cfg?.port), secret: String(cfg?.secret ?? '') }),
    status: () => ipcRenderer.invoke('tv-webhook-status'),
    test: () => ipcRenderer.invoke('tv-webhook-test'),
    onAlert(cb) {
      const listener = (_e, alert) => cb(alert);
      ipcRenderer.on('tv-alert', listener);
      return () => ipcRenderer.removeListener('tv-alert', listener);
    },
  },
  /**
   * Tools → Connections: broker / data-vendor connections run in the main process. The renderer gets bytes by
   * connection id and non-secret settings; stored secrets are never readable from here.
   */
  vendor: {
    open: (id, vendor, channel, opts) => ipcRenderer.invoke('vendor-open', String(id), String(vendor), String(channel), opts && opts.path ? { path: String(opts.path) } : {}),
    write: (id, data) => ipcRenderer.send('vendor-write', String(id), typeof data === 'string' ? data : data instanceof Uint8Array ? data : String(data)),
    close: (id) => ipcRenderer.send('vendor-close', String(id)),
    request: (vendor, p) => ipcRenderer.invoke('vendor-request', String(vendor), String(p)),
    /** Direct broker-API request (signed / authenticated in the main process; secrets never come back). */
    brokerRequest: (broker, req) => ipcRenderer.invoke('vendor-broker-request', String(broker), req && typeof req === 'object' ? JSON.parse(JSON.stringify(req)) : {}),
    // Web version only: the signed-in user's OWN broker account (server/userBroker.ts), separate paper / live keys.
    userBroker: {
      settings: (broker) => ipcRenderer.invoke('user-broker-settings', String(broker)),
      save: (broker, patch) => ipcRenderer.invoke('user-broker-save', String(broker), patch && typeof patch === 'object' ? JSON.parse(JSON.stringify(patch)) : {}),
      request: (broker, req) => ipcRenderer.invoke('user-broker-request', String(broker), req && typeof req === 'object' ? JSON.parse(JSON.stringify(req)) : {}),
    },
    getConfig: () => ipcRenderer.invoke('vendor-config-get'),
    saveConfig: (vendor, patch) => ipcRenderer.invoke('vendor-config-save', String(vendor), patch && typeof patch === 'object' ? { ...patch } : {}),
    onData(cb) {
      const listener = (_e, m) => cb(String(m && m.id), m && m.data);
      ipcRenderer.on('vendor-data', listener);
      return () => ipcRenderer.removeListener('vendor-data', listener);
    },
    onState(cb) {
      const listener = (_e, m) => cb(String(m && m.id), m && m.state, m && m.detail);
      ipcRenderer.on('vendor-state', listener);
      return () => ipcRenderer.removeListener('vendor-state', listener);
    },
  },
  /** Number of connected DTC clients. */
  dtcStatus() {
    return ipcRenderer.invoke('dtc-status');
  },
  /** Public market-data GET for allow-listed exchange hosts without CORS (Bitfinex, BitMEX, Phemex, WhiteBIT). */
  publicGet(url) {
    return ipcRenderer.invoke('public-get', String(url));
  },
  /** A prop firm's official rules page as plain text (firm domains only; see electron/propRules.cjs). */
  propRulesGet(url) {
    return ipcRenderer.invoke('prop-rules-get', String(url));
  },
});

/** Kumo AI (NVIDIA-hosted model). The API key goes in and never comes back out: status only says whether one is set. */
contextBridge.exposeInMainWorld('trademaxAi', {
  status: () => ipcRenderer.invoke('ai-status'),
  setKey: (key) => ipcRenderer.invoke('ai-set-key', String(key ?? '')),
  setModel: (id) => ipcRenderer.invoke('ai-set-model', String(id ?? '')),
  models: () => ipcRenderer.invoke('ai-models'),
  forecast: (req) => ipcRenderer.invoke('ai-forecast', { system: String(req?.system ?? ''), user: String(req?.user ?? ''), maxTokens: Number(req?.maxTokens) || undefined }),
  /** NVIDIA kumo-relational prediction (request built from market data; returns { result } or { error }). */
  kumo: (payload) => ipcRenderer.invoke('ai-kumo', JSON.parse(JSON.stringify(payload ?? {}))),
});

/** Tools → Notifications: Telegram / WhatsApp. Credentials go in and never come back out (status = configured + masked hint). */
contextBridge.exposeInMainWorld('trademaxNotify', {
  status: () => ipcRenderer.invoke('notify-status'),
  set: (channel, value) => ipcRenderer.invoke('notify-set', String(channel ?? ''), value == null ? null : JSON.parse(JSON.stringify(value))),
  telegramChats: (token) => ipcRenderer.invoke('notify-tg-chats', String(token ?? '')),
  send: (p) => ipcRenderer.invoke('notify-send', { channel: String(p?.channel ?? ''), text: String(p?.text ?? ''), caption: String(p?.caption ?? ''), image: p?.image ? String(p.image) : undefined, key: p?.key ? String(p.key).slice(0, 500) : undefined }),
});

/** Tools → Network: Secure DNS setting and the exchange reachability / region check. */
contextBridge.exposeInMainWorld('trademaxNet', {
  get: () => ipcRenderer.invoke('net-get'),
  set: (cfg) => ipcRenderer.invoke('net-set', { mode: String(cfg?.mode ?? ''), servers: Array.isArray(cfg?.servers) ? cfg.servers.map(String) : undefined, dontAsk: cfg?.dontAsk }),
  probe: (urls) => ipcRenderer.invoke('net-probe', Array.isArray(urls) ? urls.map(String) : []),
});
