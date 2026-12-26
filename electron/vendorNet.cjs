// Native broker / data-vendor connections (Tools → Connections) for the TradeMax desktop app.
//
// - Stores the user's connection settings in the app's userData folder (vendor-connections.json). Secrets (dxFeed
//   token, IQFeed login / password, Exante application id / access key) are encrypted with Electron safeStorage
//   (Windows DPAPI) when available and are NEVER returned to the renderer — the renderer only sees "set" flags.
// - Opens the network connections on behalf of the renderer (contextIsolation stays on, raw sockets only here):
//     ib      TCP to the configured TWS / IB Gateway host:port
//     iqfeed  TCP to 127.0.0.1 IQConnect ports (Level 1 5009, Level 2 9200, history 9100, admin 9300)
//     dxfeed* WebSocket to the configured dxLink endpoint (wss://, or ws:// on loopback)
//     rithmic WebSocket (binary protobuf) to the configured R | Protocol API gateway; the user / password are
//             written into RequestLogin here (rithmicLogin.cjs), never by the renderer
//     exante  HTTPS GET streams / requests to the configured base URL with HTTP Basic auth (app id : access key)
//     databento TCP to <dataset>.lsg.databento.com:13000 (Live API); the CRAM login is answered here with the stored
//             key (databentoLive.cjs) and the renderer sees the DBN stream only after it succeeded; Historical API
//             POSTs to hist.databento.com with Basic auth (key : '')
//     lse     London Strategic Edge: WebSocket to wss://data-ws / london-ws.londonstrategicedge.com — the auth frame
//             with the stored key is sent here on open, the renderer may only send subscribe / unsubscribe / ping;
//             REST GETs to https://download.londonstrategicedge.com/v3/… with the X-API-Key header (fixed hosts)
//   Every connection goes only to that vendor's configured endpoint / local gateway.
// - Secret placeholders written by the renderer ({{token}}, {{login}}, {{password}}) are filled in here, only on
//   that vendor's own connection. Nothing in this module logs; errors returned to the renderer never contain secrets.
const net = require('node:net');
const http = require('node:http');
const https = require('node:https');
const fs = require('node:fs');
const path = require('node:path');
const { connectWebSocket } = require('./wsClient.cjs');
const { fillRithmicLogin, rithmicLoginInfra, RITHMIC_IN_USE } = require('./rithmicLogin.cjs');
const tls = require('node:tls');
const { fillFixLogon } = require('./fixLogon.cjs');
const databento = require('./databentoLive.cjs');

const DX_PRESETS = ['dxfeed', 'dxfeed:dfprime', 'dxfeed:dprimevu', 'dxfeed:ttp'];

/**
 * Direct broker-API trading modules (electron/brokers/<id>.cjs). Each exports:
 *   id, schema: { fields: {name: default}, secrets: [names] },
 *   validField?(name, value) → boolean | undefined   (undefined = use the generic rules),
 *   buildRequest(req, ctx) → { url, method, headers, body? }   — req = { method, path, query?, body? } from the
 *       renderer; the module checks the path against its allow-list, adds auth / signature from ctx.secret(name),
 *       and throws Error('…') to refuse,
 *   ws?(channel, ctx) → { url, open?: string[] }   — WebSocket for a channel; `open` frames are sent first
 *       (e.g. an authorize message carrying the token, built here so the secret never reaches the renderer),
 *   fillWs?(text, ctx) → string   — optional placeholder filling for later text frames.
 * ctx = { fields, secret(name) }. Missing module files are skipped.
 */
const BROKER_IDS = ['deriv', 'binance-usdm', 'bybit', 'oanda', 'alpaca'];
const BROKERS = {};
for (const id of BROKER_IDS) {
  try {
    BROKERS[id] = require(`./brokers/${id}.cjs`);
  } catch (e) {
    if (!e || e.code !== 'MODULE_NOT_FOUND') throw e;
  }
}

/** Per vendor: plain fields (with defaults and validators) and secret names. */
const SCHEMA = {
  ib: {
    fields: { host: '127.0.0.1', port: 7497, clientId: 17 },
    secrets: [],
  },
  iqfeed: {
    fields: { productId: '', l1Port: 5009, l2Port: 9200, histPort: 9100, adminPort: 9300 },
    secrets: ['login', 'password'],
  },
  exante: {
    fields: { baseUrl: 'https://api-live.exante.eu' },
    secrets: ['appId', 'accessKey'],
  },
  rithmic: {
    fields: { connName: '', gateway: 'wss://rituz00100.rithmic.com:443', systemName: 'Rithmic Test', appName: 'TradeMax', appVersion: '1.0', aggregatedQuotes: true, timeoutMs: 10000 },
    secrets: ['user', 'password'],
  },
  // Databento: Live API (raw TCP, CRAM — the key is hashed with the gateway's challenge here, never sent) and the
  // Historical API (HTTPS Basic auth, key as user). liveHost '' = <dataset>.lsg.databento.com; histBase pinned to
  // databento.com (or loopback for local tests).
  databento: {
    fields: { dataset: 'GLBX.MDP3', depth: 'mbp-10', liveHost: '', livePort: 13000, histBase: 'https://hist.databento.com', histBars: 600, histTradeMinutes: 30 },
    secrets: ['apiKey'],
  },
  // London Strategic Edge (londonstrategicedge.com): fixed hosts (no endpoint field, so the key can only go to LSE).
  lse: {
    fields: { histDays: 5 },
    secrets: ['apiKey'],
  },
  // Real-time US options for the Option tab (electron/optionsFeeds.cjs; REST only, keys used in the main process):
  // Tradier (api.tradier.com — real-time with a brokerage account; sandbox.tradier.com is delayed) and Polygon / Massive
  // (api.polygon.io — real-time on the Options Advanced plan). Alpaca reuses the broker entry (keyId / secretKey).
  tradier: {
    fields: { environment: 'live' },
    secrets: ['token'],
  },
  polygon: {
    fields: {},
    secrets: ['apiKey'],
  },
  // Schwab Trader API (api.schwabapi.com): app key + secret from developer.schwab.com; authUrl = the redirect URL the
  // user pastes after authorising in their own browser (exchanged once for refreshToken, then cleared). Refresh tokens
  // last 7 days. callback must match the app's registered callback URL.
  schwab: {
    fields: { callback: 'https://127.0.0.1', authorizedAt: 0 },
    secrets: ['appKey', 'appSecret', 'refreshToken', 'authUrl'],
  },
  // tastytrade open API (api.tastyworks.com): OAuth client secret + personal-grant refresh token (no password stored).
  tastytrade: {
    fields: {},
    secrets: ['clientSecret', 'refreshToken'],
  },
};
/**
 * Institutional FX venues over FIX market-data sessions (src/feeds/venue: LMAX FIX 4.4, Cboe FX BookFeed FIX 4.2).
 * Host / port / CompIDs come from the venue's onboarding (they differ per client and per environment), so there are
 * no hard-coded production hosts. EBS and LSEG publish no public live-feed spec; their history files are imported
 * instead (src/feeds/venue/venueFile.ts).
 * TLS on by default; plain TCP only for a cross-connect / VPN host the user enters or loopback (local simulator).
 */
const FIX_VENUES = ['lmax', 'cboefx'];
for (const k of FIX_VENUES)
  SCHEMA[k] = { fields: { host: '', port: 443, tls: true, senderCompId: '', targetCompId: '', senderSubId: '', targetSubId: '', heartBtInt: 30, depth: 10, instruments: '' }, secrets: ['username', 'password'] };
/**
 * Vendors whose connection is a raw socket the renderer writes arbitrary bytes into and reads replies from (IB API,
 * IQConnect, FIX). Fine on the user's own PC; the web server refuses them (they would be a TCP relay into its network).
 */
const RAW_SOCKET_VENDORS = ['ib', 'iqfeed', ...FIX_VENUES];
for (const k of DX_PRESETS) SCHEMA[k] ={ fields: { endpoint: k === 'dxfeed' ? 'wss://demo.dxfeed.com/dxlink-ws' : '', orderSource: '' }, secrets: ['token'] };
for (const [id, m] of Object.entries(BROKERS)) SCHEMA[id] = { fields: { ...m.schema.fields }, secrets: [...m.schema.secrets] };

const isLoopbackHost = (h) => h === '127.0.0.1' || h === 'localhost' || h === '::1' || h === '[::1]';
const portOk = (v) => Number.isInteger(v) && v >= 1 && v <= 65535;

function validField(vendor, name, v) {
  const bm = BROKERS[vendor];
  if (bm && bm.validField) {
    const r = bm.validField(name, v);
    if (r !== undefined) return r;
  }
  if (bm && name === 'baseUrl') {
    try {
      const u = new URL(v);
      return (u.protocol === 'https:' || (u.protocol === 'http:' && isLoopbackHost(u.hostname))) && !u.username && !u.password;
    } catch {
      return false;
    }
  }
  if (vendor === 'tradier' && name === 'environment') return v === 'live' || v === 'sandbox';
  if (vendor === 'schwab' && name === 'callback') {
    try {
      const u = new URL(v);
      return (u.protocol === 'https:' || (u.protocol === 'http:' && isLoopbackHost(u.hostname))) && !u.username && !u.password;
    } catch {
      return false;
    }
  }
  if (vendor === 'schwab' && name === 'authorizedAt') return Number.isFinite(v) && v >= 0;
  if (vendor === 'lse') return name === 'histDays' && Number.isInteger(v) && v >= 0 && v <= 30;
  if (vendor === 'databento') {
    switch (name) {
      case 'dataset':
        return typeof v === 'string' && /^[A-Z0-9]{2,12}\.[A-Z0-9]{2,12}$/.test(v);
      case 'depth':
        return v === 'mbp-10' || v === 'mbp-1' || v === 'none';
      case 'liveHost':
        return v === '' || (typeof v === 'string' && /^[A-Za-z0-9.\-]{1,253}$/.test(v) && (isLoopbackHost(v) || /(^|\.)databento\.com$/i.test(v)));
      case 'livePort':
        return portOk(v);
      case 'histBase':
        try {
          const u = new URL(v);
          return ((u.protocol === 'https:' && /(^|\.)databento\.com$/i.test(u.hostname)) || (u.protocol === 'http:' && isLoopbackHost(u.hostname))) && (u.pathname === '/' || u.pathname === '') && !u.username && !u.password;
        } catch {
          return false;
        }
      case 'histBars':
        return Number.isInteger(v) && v >= 0 && v <= 5000;
      case 'histTradeMinutes':
        return Number.isInteger(v) && v >= 0 && v <= 240;
      default:
        return false;
    }
  }
  switch (name) {
    case 'host':
      if (v === '' && FIX_VENUES.includes(vendor)) return true;
      if (typeof v !== 'string' || !/^[A-Za-z0-9.\-:]{1,253}$/.test(v)) return false;
      // TWS / IB Gateway runs on this PC or the local network; never an internet host (no TCP relay for a page).
      return vendor === 'ib' ? isPrivateHost(v) : true;
    case 'tls':
      return typeof v === 'boolean';
    case 'senderCompId':
    case 'targetCompId':
    case 'senderSubId':
    case 'targetSubId':
      return typeof v === 'string' && /^[A-Za-z0-9_.\-]{0,64}$/.test(v);
    case 'instruments':
      return typeof v === 'string' && /^[A-Za-z0-9/=,;. _-]{0,4000}$/.test(v);
    case 'heartBtInt':
      return Number.isInteger(v) && v >= 5 && v <= 120;
    case 'depth':
      return Number.isInteger(v) && v >= 0 && v <= 100;
    case 'port':
    case 'l1Port':
    case 'l2Port':
    case 'histPort':
    case 'adminPort':
      return portOk(v);
    case 'clientId':
      return Number.isInteger(v) && v >= 0 && v <= 2147483647;
    case 'productId':
      return typeof v === 'string' && /^[A-Za-z0-9_\-]{0,64}$/.test(v);
    case 'orderSource':
      return typeof v === 'string' && /^[A-Za-z0-9_\-]{0,32}$/.test(v);
    case 'connName':
      return typeof v === 'string' && /^[^<>\u0000-\u001f]{0,64}$/.test(v);
    case 'aggregatedQuotes':
      return typeof v === 'boolean';
    case 'timeoutMs':
      return Number.isInteger(v) && v >= 2000 && v <= 60000;
    case 'systemName':
    case 'appName':
    case 'appVersion':
      return typeof v === 'string' && /^[A-Za-z0-9 _.:-]{1,64}$/.test(v);
    case 'gateway':
    case 'endpoint':
      if (v === '') return name === 'endpoint';
      try {
        const u = new URL(v);
        return u.protocol === 'wss:' || (u.protocol === 'ws:' && isLoopbackHost(u.hostname));
      } catch {
        return false;
      }
    case 'baseUrl':
      try {
        const u = new URL(v);
        return (u.protocol === 'https:' || (u.protocol === 'http:' && isLoopbackHost(u.hostname))) && (u.pathname === '/' || u.pathname === '') && !u.username && !u.password;
      } catch {
        return false;
      }
    default:
      return false;
  }
}

/**
 * This PC or a private network: "localhost" or an IP literal (net.isIP) in loopback, RFC 1918, link-local (not the
 * cloud metadata address 169.254.169.254) or IPv6 ULA / link-local. Host NAMES never pass (a name like
 * "10.evil.example" or "x.local" can resolve anywhere).
 */
function isPrivateHost(h) {
  let x = String(h).replace(/^\[|\]$/g, '').toLowerCase();
  if (x === 'localhost') return true;
  const v = net.isIP(x);
  if (v === 6) {
    const m = /^::ffff:(\d+\.\d+\.\d+\.\d+)$/.exec(x); // IPv4-mapped
    if (!m) return x === '::1' || /^f[cd][0-9a-f]{2}:/.test(x) || /^fe[89ab][0-9a-f]:/.test(x);
    x = m[1];
  } else if (v !== 4) return false;
  const [a, b] = x.split('.').map(Number);
  if (x === '169.254.169.254') return false;
  return a === 127 || a === 10 || (a === 192 && b === 168) || (a === 172 && b >= 16 && b <= 31) || (a === 169 && b === 254);
}

/** The vendor's own domains (plus loopback for local tests); other hosts are allowed but drop stored secrets. */
const TRUSTED_HOSTS = {
  rithmic: /(^|\.)rithmic\.com$/i,
  exante: /(^|\.)exante\.eu$/i,
  dxfeed: /(^|\.)dxfeed\.com$/i,
  lmax: /(^|\.)lmax\.com$/i,
  cboefx: /(^|\.)cboe\.com$/i,
  databento: /(^|\.)databento\.com$/i,
};
function trustedEndpoint(vendor, url) {
  let host;
  try {
    host = new URL(url).hostname;
  } catch {
    return false;
  }
  if (isLoopbackHost(host)) return true;
  const re = TRUSTED_HOSTS[DX_PRESETS.includes(vendor) ? 'dxfeed' : vendor];
  return re ? re.test(host) : true; // broker modules pin their hosts themselves
}

function validSecret(vendor, name, v) {
  if (typeof v !== 'string' || v.length === 0 || v.length > 4096) return false;
  if (/[\r\n\0]/.test(v)) return false;
  if (vendor === 'iqfeed' && /,/.test(v)) return false; // IQFeed fields are comma-separated
  if (FIX_VENUES.includes(vendor) && (/[\u0000-\u001f\u007f]/.test(v) || /[^ -ÿ]/.test(v))) return false; // FIX: no SOH / control chars, latin-1
  if (vendor === 'exante' && name === 'appId' && v.includes(':')) return false; // Basic auth user part
  if (vendor === 'databento' && !/^[A-Za-z0-9_\-]{8,128}$/.test(v)) return false; // db-… keys; also Basic auth user part
  if (vendor === 'lse' && !/^[A-Za-z0-9_\-.]{8,256}$/.test(v)) return false; // X-API-Key header / auth frame
  if ((vendor === 'tradier' || vendor === 'polygon') && !/^[A-Za-z0-9_\-.]{8,256}$/.test(v)) return false; // header / query token
  if (vendor === 'schwab' && (name === 'appKey' || name === 'appSecret') && v.includes(':')) return false; // Basic auth parts
  return true;
}

/** Page → LSE: only {"action":"subscribe"|"unsubscribe","symbol":…} or {"action":"ping"}, re-serialised. */
function lseClientFrame(d) {
  if (typeof d !== 'string' || d.length > 400) return undefined;
  let j;
  try {
    j = JSON.parse(d);
  } catch {
    return undefined;
  }
  if (!j || typeof j !== 'object' || Array.isArray(j)) return undefined;
  if (j.action === 'ping' && Object.keys(j).length === 1) return JSON.stringify({ action: 'ping' });
  if ((j.action === 'subscribe' || j.action === 'unsubscribe') && Object.keys(j).length === 2 && typeof j.symbol === 'string' && /^[A-Za-z0-9._\/:\- ]{1,48}$/.test(j.symbol))
    return JSON.stringify({ action: j.action, symbol: j.symbol });
  return undefined;
}

/**
 * @param {{ file: string, safeStorage?: { isEncryptionAvailable(): boolean, encryptString(s: string): Buffer, decryptString(b: Buffer): string },
 *           send: (channel: string, payload: unknown) => void, maxConnections?: number }} opts
 */
function createVendorNet(opts) {
  const { file, safeStorage, send } = opts;
  const maxConns = opts.maxConnections || 32;
  /**
   * TradeMax's own listeners (MT5 bridge, DTC, webhooks, SSO callback). A vendor connection to one of them on this
   * PC is refused: otherwise a page could aim a credential-bearing connection at the app itself and read it back.
   */
  const reservedPorts = typeof opts.reservedPorts === 'function' ? opts.reservedPorts : () => [];
  const selfTarget = (host, port) => isLoopbackHost(String(host).replace(/^\[|\]$/g, '').toLowerCase()) && reservedPorts().includes(Number(port));
  const urlSelfTarget = (url) => {
    try {
      const u = new URL(url);
      return selfTarget(u.hostname, u.port || (u.protocol === 'https:' || u.protocol === 'wss:' ? 443 : 80));
    } catch {
      return false;
    }
  };
  const SELF = 'that address is one of TradeMax’s own ports — use the vendor’s endpoint';
  const conns = new Map();
  let store = load();

  function load() {
    try {
      const j = JSON.parse(fs.readFileSync(file, 'utf8'));
      return j && typeof j === 'object' && j.vendors ? j : { v: 1, vendors: {} };
    } catch {
      return { v: 1, vendors: {} };
    }
  }
  function persist() {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    const tmp = `${file}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(store, null, 1), { mode: 0o600 });
    fs.renameSync(tmp, file);
  }
  const encOk = () => {
    try {
      return !!(safeStorage && safeStorage.isEncryptionAvailable());
    } catch {
      return false;
    }
  };
  // Without OS encryption a secret is kept for this session only (in memory), never written to disk in a readable form.
  const sessionSecrets = new Map();
  let sessionSeq = 0;
  function sealSecret(s) {
    if (encOk()) return { enc: safeStorage.encryptString(s).toString('base64') };
    const ref = `s${++sessionSeq}`;
    sessionSecrets.set(ref, s);
    return { session: ref };
  }
  function openSecret(x) {
    if (!x) return undefined;
    try {
      if (x.enc) return safeStorage.decryptString(Buffer.from(x.enc, 'base64'));
      if (x.session) return sessionSecrets.get(x.session);
      if (x.plain) return Buffer.from(x.plain, 'base64').toString('utf8'); // written by older versions
    } catch {
      return undefined;
    }
    return undefined;
  }
  // Secrets written in the clear by older versions are re-sealed once OS encryption is available.
  if (encOk()) {
    let moved = false;
    for (const e of Object.values(store.vendors || {})) {
      for (const [k, x] of Object.entries((e && e.secrets) || {})) {
        if (!x || !x.plain || x.enc) continue;
        const s = openSecret(x);
        if (s) {
          e.secrets[k] = sealSecret(s);
          moved = true;
        }
      }
    }
    if (moved) {
      try {
        persist();
      } catch {
        /* retried on the next start */
      }
    }
  }
  function entry(vendor) {
    const sc = SCHEMA[vendor];
    const e = store.vendors[vendor] || {};
    return { fields: { ...sc.fields, ...(e.fields || {}) }, secrets: e.secrets || {} };
  }
  function secret(vendor, name) {
    return openSecret(entry(vendor).secrets[name]);
  }

  /** Renderer view: plain fields + has<Secret> flags; secrets themselves are never included. */
  function view() {
    const out = { _secretsEncrypted: encOk() };
    for (const vendor of Object.keys(SCHEMA)) {
      const e = entry(vendor);
      const v = { ...e.fields };
      for (const s of SCHEMA[vendor].secrets) v[`has${s[0].toUpperCase()}${s.slice(1)}`] = !!e.secrets[s];
      out[vendor] = v;
    }
    return out;
  }

  /** patch: plain fields to set; secrets: non-empty string = set, null = clear, ''/undefined = keep. */
  function save(vendor, patch) {
    const sc = SCHEMA[vendor];
    if (!sc || !patch || typeof patch !== 'object') return { ok: false, error: 'unknown connection' };
    const cur = store.vendors[vendor] || { fields: {}, secrets: {} };
    const fields = { ...(cur.fields || {}) };
    const secrets = { ...(cur.secrets || {}) };
    // Moving a secret-bearing endpoint to a host outside the vendor's own domains wipes every stored secret that is
    // not re-entered in this same save: a page that rewrites the endpoint (even together with one new secret) can
    // never make the main process send the user's existing password / token to another server.
    for (const k of ['gateway', 'endpoint', 'baseUrl', 'host']) {
      if (!(k in patch) || !(k in sc.fields)) continue;
      if (k === 'host' && !FIX_VENUES.includes(vendor)) continue;
      const next = String(patch[k] ?? '').trim();
      if (next === String(fields[k] ?? sc.fields[k] ?? '') || !next || trustedEndpoint(vendor, k === 'host' ? `tls://${next}` : next)) continue;
      for (const s of sc.secrets) if (!(typeof patch[s] === 'string' && patch[s] !== '')) delete secrets[s];
    }
    for (const [k, v] of Object.entries(patch)) {
      if (k in sc.fields) {
        const val = typeof sc.fields[k] === 'number' ? Number(v) : typeof sc.fields[k] === 'boolean' ? v === true : String(v ?? '').trim();
        if (!validField(vendor, k, val)) return { ok: false, error: `invalid ${k}` };
        fields[k] = val;
      } else if (sc.secrets.includes(k)) {
        if (v === null) delete secrets[k];
        else if (v === '' || v === undefined) continue;
        else if (!validSecret(vendor, k, String(v))) return { ok: false, error: `invalid ${k}` };
        else secrets[k] = sealSecret(String(v));
      } else return { ok: false, error: `unknown field ${k}` };
    }
    // FIX logins travel in the clear without TLS: only allowed on this PC or a private network (cross-connect / VPN).
    if (FIX_VENUES.includes(vendor) && fields.tls === false && fields.host && !isPrivateHost(fields.host))
      return { ok: false, error: 'TLS can only be off for a host on this PC or your private network (cross-connect / VPN)' };
    store.vendors[vendor] = { fields, secrets };
    try {
      persist();
    } catch (e) {
      return { ok: false, error: `cannot save: ${e && e.code ? e.code : 'write failed'}` };
    }
    return { ok: true, config: view() };
  }

  // ── connections ──
  const state = (id, s, detail) => send('vendor-state', { id, state: s, detail });
  const data = (id, d) => send('vendor-data', { id, data: d });

  function openTcp(id, vendor, host, port, binary, channel) {
    if (selfTarget(host, port)) return { ok: false, error: SELF };
    const sock = net.connect({ host, port });
    sock.setNoDelay(true);
    if (!binary) sock.setEncoding('utf8');
    const c = { vendor, kind: 'tcp', sock, closed: false, channel };
    conns.set(id, c);
    let opened = false;
    sock.setTimeout(10000, () => {
      if (!opened) sock.destroy(new Error('connect timeout'));
    });
    sock.on('connect', () => {
      opened = true;
      sock.setTimeout(0);
      state(id, 'open');
    });
    sock.on('data', (d) => data(id, binary ? new Uint8Array(d.buffer, d.byteOffset, d.length) : d));
    sock.on('error', (e) => {
      if (c.closed) return;
      c.closed = true;
      conns.delete(id);
      state(id, 'error', `${e && e.code ? e.code : 'socket error'} ${host}:${port}`);
    });
    sock.on('close', () => {
      if (c.closed) return;
      c.closed = true;
      conns.delete(id);
      state(id, 'closed');
    });
    return { ok: true };
  }

  /** FIX session socket: TLS (default) or plain TCP; text in / out as latin-1. */
  function openFix(id, vendor) {
    const f = entry(vendor).fields;
    if (!f.host) return { ok: false, error: 'no host configured (Tools → Connections)' };
    if (!portOk(f.port)) return { ok: false, error: 'invalid port' };
    if (!f.senderCompId || !f.targetCompId) return { ok: false, error: 'SenderCompID / TargetCompID not set (Tools → Connections)' };
    if (selfTarget(f.host, f.port)) return { ok: false, error: SELF };
    if (!f.tls && !isPrivateHost(f.host)) return { ok: false, error: 'TLS is required for an internet host' };
    const sock = f.tls ? tls.connect({ host: f.host, port: f.port, servername: /^[\d.]+$|:/.test(f.host) ? undefined : f.host }) : net.connect({ host: f.host, port: f.port });
    sock.setNoDelay(true);
    sock.setEncoding('latin1');
    const c = { vendor, kind: 'fix', sock, closed: false };
    conns.set(id, c);
    let opened = false;
    sock.setTimeout(15000, () => {
      if (!opened) sock.destroy(new Error('connect timeout'));
    });
    sock.on(f.tls ? 'secureConnect' : 'connect', () => {
      opened = true;
      sock.setTimeout(0);
      state(id, 'open');
    });
    sock.on('data', (d) => data(id, d));
    sock.on('error', (e) => {
      if (c.closed) return;
      c.closed = true;
      conns.delete(id);
      state(id, 'error', `${e && e.code ? e.code : 'socket error'} ${f.host}:${f.port}`);
    });
    sock.on('close', () => {
      if (c.closed) return;
      c.closed = true;
      conns.delete(id);
      state(id, 'closed');
    });
    return { ok: true };
  }

  /**
   * Databento Live: TCP to the dataset's gateway; the CRAM login is done here with the stored key. The renderer sees
   * 'open' only after the gateway accepted the login, then gets the DBN bytes; it may only write subscription /
   * start_session lines (databentoLive.validClientLine).
   */
  function openDatabento(id) {
    const f = entry('databento').fields;
    const key = secret('databento', 'apiKey');
    if (!key) return { ok: false, error: 'Databento API key not set (Tools → Connections → Databento)' };
    const host = f.liveHost || databento.gatewayHost(f.dataset);
    const port = f.livePort || databento.DEFAULT_PORT;
    if (selfTarget(host, port)) return { ok: false, error: SELF };
    const sock = net.connect({ host, port });
    sock.setNoDelay(true);
    const c = { vendor: 'databento', kind: 'databento', sock, closed: false, authed: false };
    conns.set(id, c);
    const end = (s, detail) => {
      if (c.closed) return;
      c.closed = true;
      conns.delete(id);
      try {
        sock.destroy();
      } catch {}
      state(id, s, detail);
    };
    const hs = databento.createHandshake({ key, dataset: f.dataset, client: 'TradeMax', write: (line) => sock.write(line, 'utf8') });
    sock.setTimeout(15000, () => {
      if (!c.authed) end('error', `Databento login timeout ${host}:${port}`);
    });
    sock.on('data', (d) => {
      if (c.closed) return;
      if (c.authed) return data(id, new Uint8Array(d.buffer, d.byteOffset, d.length));
      const r = hs.push(d);
      if (r.state === 'failed') return end('error', r.error);
      if (r.state === 'authed') {
        c.authed = true;
        sock.setTimeout(0);
        state(id, 'open');
        if (r.rest.length) data(id, new Uint8Array(r.rest.buffer, r.rest.byteOffset, r.rest.length));
      }
    });
    sock.on('error', (e) => end('error', `${e && e.code ? e.code : 'socket error'} ${host}:${port}`));
    sock.on('close', () => end(c.authed ? 'closed' : 'error', c.authed ? undefined : `Databento gateway closed the connection before login (${host}:${port})`));
    return { ok: true };
  }

  /**
   * One Databento Historical API call (HTTPS POST form, Basic auth = key as user, empty password). Only metadata
   * lookups and timeseries.get_range in JSON are allowed; the renderer passes `/v0/<endpoint>?<form>`.
   */
  const DB_HIST = /^\/v0\/(timeseries\.get_range|metadata\.list_datasets|metadata\.list_schemas)(\?[A-Za-z0-9_=&.%:\-]{0,1500})?$/;
  function databentoRequest(p) {
    return new Promise((resolve) => {
      if (typeof p !== 'string' || !DB_HIST.test(p)) return resolve({ status: 0, body: 'invalid Databento path' });
      const key = secret('databento', 'apiKey');
      if (!key) return resolve({ status: 0, body: 'Databento API key not set (Tools → Connections → Databento)' });
      const f = entry('databento').fields;
      if (urlSelfTarget(f.histBase)) return resolve({ status: 0, body: SELF });
      const base = new URL(f.histBase);
      const [route, form = ''] = p.split('?');
      if (route === '/v0/timeseries.get_range' && !/(^|&)encoding=json(&|$)/.test(form)) return resolve({ status: 0, body: 'JSON encoding required' });
      const lib = base.protocol === 'https:' ? https : http;
      const body = Buffer.from(form, 'utf8');
      const isGet = route !== '/v0/timeseries.get_range';
      const r = lib.request({
        protocol: base.protocol,
        hostname: base.hostname,
        port: base.port || (base.protocol === 'https:' ? 443 : 80),
        path: isGet ? p : route,
        method: isGet ? 'GET' : 'POST',
        headers: {
          Authorization: `Basic ${Buffer.from(`${key}:`, 'utf8').toString('base64')}`,
          Accept: 'application/json',
          'User-Agent': 'TradeMax',
          ...(isGet ? {} : { 'Content-Type': 'application/x-www-form-urlencoded', 'Content-Length': body.length }),
        },
        timeout: 30000,
      });
      r.on('timeout', () => r.destroy(new Error('timeout')));
      r.on('response', (res) => {
        const chunks = [];
        let size = 0;
        res.on('data', (d) => {
          size += d.length;
          if (size <= 40_000_000) chunks.push(d);
        });
        res.on('end', () => resolve({ status: res.statusCode || 0, body: Buffer.concat(chunks).toString('utf8').split(key).join('***') }));
        res.on('error', () => resolve({ status: res.statusCode || 0, body: '' }));
      });
      r.on('error', (er) => resolve({ status: 0, body: er && er.code ? er.code : 'network error' }));
      if (!isGet) r.write(body);
      r.end();
    });
  }

  // ── London Strategic Edge ──
  const LSE_WS = { ws: 'wss://data-ws.londonstrategicedge.com', stream: 'wss://london-ws.londonstrategicedge.com' };
  const LSE_REST = 'download.londonstrategicedge.com';
  const LSE_PATH = /^\/v3\/(export|preview|estimate|markets|pairs)(\?[A-Za-z0-9_=&.%:+\-]{0,1500})?$/;
  const redact = (text, key) => (key ? String(text).split(key).join('***') : String(text));
  function openLse(id, channel) {
    const key = secret('lse', 'apiKey');
    if (!key) return { ok: false, error: 'London Strategic Edge API key not set (Tools → Connections)' };
    const c = { vendor: 'lse', kind: 'ws', ws: undefined, closed: false };
    conns.set(id, c);
    let err = '';
    c.ws = connectWebSocket(LSE_WS[channel], {
      onOpen: () => {
        // The key goes in LSE's own auth frame, written here; the page never sees it.
        c.ws.send(JSON.stringify({ action: 'auth', api_key: key }));
        state(id, 'open');
      },
      onMessage: (m) => {
        if (typeof m === 'string' && m.length <= 2_000_000) data(id, redact(m, key));
      },
      onError: (e) => {
        err = e && (e.code || e.message) ? String(e.code || e.message) : 'websocket error';
      },
      onClose: (code) => {
        if (c.closed) return;
        c.closed = true;
        conns.delete(id);
        state(id, err ? 'error' : 'closed', err || `closed (${code})`);
      },
    });
    return { ok: true };
  }
  function lseRequest(p) {
    return new Promise((resolve) => {
      if (typeof p !== 'string' || !LSE_PATH.test(p) || /(^|[?&])(key|api_key|x-api-key)=/i.test(p)) return resolve({ status: 0, body: 'invalid London Strategic Edge path' });
      const key = secret('lse', 'apiKey');
      if (!key) return resolve({ status: 0, body: 'London Strategic Edge API key not set (Tools → Connections)' });
      // No redirects are followed (a redirect anywhere else must not carry the key).
      const r = https.request({ hostname: LSE_REST, port: 443, path: p, method: 'GET', headers: { 'X-API-Key': key, Accept: 'text/csv, application/json', 'User-Agent': 'TradeMax' }, timeout: 60000 });
      r.on('timeout', () => r.destroy(new Error('timeout')));
      r.on('response', (res) => {
        const chunks = [];
        let size = 0;
        res.on('data', (d) => {
          size += d.length;
          if (size <= 60_000_000) chunks.push(d);
        });
        res.on('end', () => resolve({ status: res.statusCode || 0, body: redact(Buffer.concat(chunks).toString('utf8'), key) }));
        res.on('error', () => resolve({ status: res.statusCode || 0, body: '' }));
      });
      r.on('error', (er) => resolve({ status: 0, body: er && er.code ? er.code : 'network error' }));
      r.end();
    });
  }

  function openWs(id, vendor) {
    const url = vendor === 'rithmic' ? entry(vendor).fields.gateway : entry(vendor).fields.endpoint;
    if (!url) return { ok: false, error: vendor === 'rithmic' ? 'no Rithmic gateway configured (Tools → Connections)' : 'no dxLink endpoint configured (Tools → Connections)' };
    if (urlSelfTarget(url)) return { ok: false, error: SELF };
    const c = { vendor, kind: 'ws', ws: undefined, closed: false };
    conns.set(id, c);
    let err = '';
    c.ws = connectWebSocket(url, {
      onOpen: () => state(id, 'open'),
      onMessage: (m) => data(id, typeof m === 'string' ? m : new Uint8Array(m)),
      onError: (e) => {
        err = e && (e.code || e.message) ? String(e.code || e.message) : 'websocket error';
      },
      onClose: (code) => {
        if (c.closed) return;
        c.closed = true;
        conns.delete(id);
        state(id, err ? 'error' : 'closed', err || `closed (${code})`);
      },
    });
    return { ok: true };
  }

  const brokerCtx = (vendor) => ({ fields: entry(vendor).fields, secret: (name) => secret(vendor, name) });

  function openBrokerWs(id, vendor, channel) {
    let spec;
    try {
      spec = BROKERS[vendor].ws(String(channel), brokerCtx(vendor));
    } catch (e) {
      return { ok: false, error: String((e && e.message) || e) };
    }
    if (!spec || !spec.url) return { ok: false, error: 'no websocket for this channel' };
    if (urlSelfTarget(spec.url)) return { ok: false, error: SELF };
    const c = { vendor, kind: 'ws', ws: undefined, closed: false };
    conns.set(id, c);
    let err = '';
    c.ws = connectWebSocket(spec.url, {
      onOpen: () => {
        for (const fr of spec.open || []) c.ws.send(fr);
        state(id, 'open');
      },
      onMessage: (m) => data(id, typeof m === 'string' ? m : new Uint8Array(m)),
      onError: (e) => {
        err = e && (e.code || e.message) ? String(e.code || e.message) : 'websocket error';
      },
      onClose: (code) => {
        if (c.closed) return;
        c.closed = true;
        conns.delete(id);
        state(id, err ? 'error' : 'closed', err || `closed (${code})`);
      },
    });
    return { ok: true };
  }

  /** One authenticated broker REST call; resolves { status, body } (status 0 = refused / network error). */
  function brokerRequest(vendor, req) {
    return new Promise((resolve) => {
      const bm = BROKERS[vendor];
      if (!bm) return resolve({ status: 0, body: 'unknown broker' });
      let spec;
      try {
        spec = bm.buildRequest(req && typeof req === 'object' ? req : {}, brokerCtx(vendor));
      } catch (e) {
        return resolve({ status: 0, body: String((e && e.message) || e) });
      }
      let u;
      try {
        u = new URL(spec.url);
      } catch {
        return resolve({ status: 0, body: 'bad url' });
      }
      if (urlSelfTarget(spec.url)) return resolve({ status: 0, body: SELF });
      const lib = u.protocol === 'https:' ? https : http;
      const r = lib.request({ protocol: u.protocol, hostname: u.hostname, port: u.port || (u.protocol === 'https:' ? 443 : 80), path: `${u.pathname}${u.search}`, method: spec.method, headers: { 'User-Agent': 'TradeMax', ...(spec.headers || {}) }, timeout: 20000 });
      r.on('timeout', () => r.destroy(new Error('timeout')));
      r.on('response', (res) => {
        const chunks = [];
        let size = 0;
        res.on('data', (d) => {
          size += d.length;
          if (size <= 10_000_000) chunks.push(d);
        });
        res.on('end', () => resolve({ status: res.statusCode || 0, body: Buffer.concat(chunks).toString('utf8') }));
        res.on('error', () => resolve({ status: res.statusCode || 0, body: '' }));
      });
      r.on('error', (er) => resolve({ status: 0, body: er && er.code ? er.code : 'network error' }));
      if (spec.body !== undefined) r.write(typeof spec.body === 'string' ? spec.body : JSON.stringify(spec.body));
      r.end();
    });
  }

  function exanteRequest(p, accept, onResponse, onError) {
    const e = entry('exante');
    const appId = secret('exante', 'appId');
    const key = secret('exante', 'accessKey');
    if (!appId || !key) {
      onError('Exante application id / access key not set (Tools → Connections)');
      return undefined;
    }
    const base = new URL(e.fields.baseUrl);
    if (urlSelfTarget(e.fields.baseUrl)) {
      onError(SELF);
      return undefined;
    }
    const lib = base.protocol === 'https:' ? https : http;
    const req = lib.request({
      protocol: base.protocol,
      hostname: base.hostname,
      port: base.port || (base.protocol === 'https:' ? 443 : 80),
      path: p,
      method: 'GET',
      headers: { Authorization: `Basic ${Buffer.from(`${appId}:${key}`, 'utf8').toString('base64')}`, Accept: accept, 'User-Agent': 'TradeMax' },
      timeout: 20000,
    });
    req.on('timeout', () => req.destroy(new Error('timeout')));
    req.on('response', onResponse);
    req.on('error', (er) => onError(er && er.code ? er.code : String(er && er.message)));
    req.end();
    return req;
  }

  const EXANTE_STREAM = /^\/md\/3\.0\/feed\/(trades\/)?[A-Za-z0-9._%,\-]{1,200}(\?level=(best_price|market_depth))?$/;
  const EXANTE_REQUEST = /^\/md\/3\.0\/(symbols|ohlc|ticks|accounts)(\/[A-Za-z0-9._%,\-]{1,200}){0,2}(\?[A-Za-z0-9_=&.%\-]{0,300})?$/;

  function openExanteStream(id, p) {
    if (!EXANTE_STREAM.test(p)) return { ok: false, error: 'invalid Exante stream path' };
    const c = { vendor: 'exante', kind: 'http', req: undefined, closed: false };
    conns.set(id, c);
    const end = (s, detail) => {
      if (c.closed) return;
      c.closed = true;
      conns.delete(id);
      state(id, s, detail);
    };
    c.req = exanteRequest(
      p,
      'application/x-json-stream',
      (res) => {
        if (res.statusCode !== 200) {
          res.resume();
          return end('error', `HTTP ${res.statusCode}`);
        }
        state(id, 'open');
        res.setEncoding('utf8');
        res.on('data', (d) => data(id, d));
        res.on('end', () => end('closed', 'stream ended'));
        res.on('error', (er) => end('error', er && er.code ? er.code : 'stream error'));
      },
      (msg) => end('error', msg),
    );
    if (!c.req) conns.delete(id);
    return c.req ? { ok: true } : { ok: false, error: 'Exante application id / access key not set (Tools → Connections)' };
  }

  function open(id, vendor, channel, o) {
    if (typeof id !== 'string' || !/^[A-Za-z0-9_\-]{1,64}$/.test(id) || conns.has(id)) return { ok: false, error: 'bad connection id' };
    if (!SCHEMA[vendor]) return { ok: false, error: 'unknown vendor' };
    if (conns.size >= maxConns) return { ok: false, error: 'too many vendor connections' };
    const f = entry(vendor).fields;
    try {
      if (vendor === 'ib' && channel === 'api') return openTcp(id, vendor, f.host, f.port, true);
      if (vendor === 'iqfeed') {
        const port = { l1: f.l1Port, l2: f.l2Port, hist: f.histPort, admin: f.adminPort }[channel];
        if (!port) return { ok: false, error: 'unknown IQFeed channel' };
        return openTcp(id, vendor, '127.0.0.1', port, false, channel);
      }
      if (DX_PRESETS.includes(vendor) && channel === 'ws') return openWs(id, vendor);
      if (vendor === 'rithmic' && (channel === 'ws' || channel === 'hist')) return openWs(id, vendor);
      if (vendor === 'exante' && channel === 'stream') return openExanteStream(id, String((o && o.path) || ''));
      if (FIX_VENUES.includes(vendor) && channel === 'fix') return openFix(id, vendor);
      if (vendor === 'databento' && channel === 'stream') return openDatabento(id);
      if (vendor === 'lse' && (channel === 'ws' || channel === 'stream')) return openLse(id, channel);
      if (BROKERS[vendor] && BROKERS[vendor].ws) return openBrokerWs(id, vendor, channel);
    } catch (e) {
      conns.delete(id);
      return { ok: false, error: e && e.code ? e.code : 'cannot open connection' };
    }
    return { ok: false, error: 'unsupported channel' };
  }

  /**
   * Fills {{secret}} placeholders — only inside that protocol's own login message, so a secret can never be placed
   * into arbitrary bytes and bounced back (e.g. via a port that echoes):
   *   IQFeed  admin channel, exactly the lines "S,SET LOGINID,{{login}}" / "S,SET PASSWORD,{{password}}"
   *   dxLink  a single AUTH frame {"type":"AUTH",…,"token":"{{token}}"} (JSON-escaped)
   * A write that carries a placeholder anywhere else is refused (undefined).
   */
  function fill(c, text) {
    if (!/\{\{[a-zA-Z]+\}\}/.test(text)) return text;
    if (c.vendor === 'iqfeed') {
      if (c.channel !== 'admin') return undefined;
      const lines = text.split('\n');
      for (const l of lines) if (/\{\{/.test(l) && !/^S,SET (LOGINID,\{\{login\}\}|PASSWORD,\{\{password\}\})\r?$/.test(l)) return undefined;
      const login = secret('iqfeed', 'login');
      const password = secret('iqfeed', 'password');
      // Replacer functions: a "$&", "$'" or "$$" in a password must stay literal (a replacement STRING expands them),
      // and each line only gets its own placeholder (a login containing "{{password}}" must never receive it).
      return lines
        .map((l) => (/^S,SET LOGINID,/.test(l) ? l.replace('{{login}}', () => login ?? '') : /^S,SET PASSWORD,/.test(l) ? l.replace('{{password}}', () => password ?? '') : l))
        .join('\n');
    }
    if (DX_PRESETS.includes(c.vendor)) {
      let j;
      try {
        j = JSON.parse(text);
      } catch {
        return undefined;
      }
      if (!j || j.type !== 'AUTH' || j.token !== '{{token}}' || text.split('{{').length !== 2) return undefined;
      j.token = secret(c.vendor, 'token') ?? '';
      return JSON.stringify(j);
    }
    return undefined;
  }

  function write(id, d) {
    const c = conns.get(id);
    if (!c || c.closed) return false;
    if (c.kind === 'tcp') {
      if (typeof d === 'string') {
        const out = fill(c, d);
        if (out === undefined) return false;
        c.sock.write(out, 'utf8');
      }
      else if (d && typeof d === 'object' && typeof d.length === 'number' && d.length <= 1_000_000) c.sock.write(Buffer.from(d));
      else return false;
      return true;
    }
    if (c.kind === 'databento') {
      // Subscription / start_session lines only, after the login; never a placeholder or an auth line.
      if (!c.authed || !databento.validClientLine(d)) return false;
      c.sock.write(d, 'utf8');
      return true;
    }
    if (c.kind === 'fix') {
      // Text FIX only; the stored username / password go into the Logon (35=A) 553 / 554 and nowhere else.
      const out = fillFixLogon(typeof d === 'string' ? d : undefined, { username: secret(c.vendor, 'username'), password: secret(c.vendor, 'password') });
      if (out === undefined) return false;
      c.sock.write(out, 'latin1');
      return true;
    }
    if (c.kind === 'ws' && c.vendor === 'rithmic') {
      // Binary protobuf only; the stored user / password go into RequestLogin (template 10) and nowhere else.
      if (!d || typeof d !== 'object' || typeof d.length !== 'number' || d.length > 1_000_000) return false;
      const buf = Buffer.from(d);
      // One session per login and plant: a second window / tab logging in would make Rithmic log the first out
      // ("logged in from elsewhere"), and two windows on auto-connect would keep doing it to each other.
      const infra = rithmicLoginInfra(buf);
      if (infra !== undefined) {
        for (const [oid, o] of conns)
          if (oid !== id && o.kind === 'ws' && o.vendor === 'rithmic' && !o.closed && o.rithmicInfra === infra) {
            close(id);
            state(id, 'error', RITHMIC_IN_USE);
            return false;
          }
      }
      const out = fillRithmicLogin(buf, { user: secret('rithmic', 'user'), password: secret('rithmic', 'password') });
      if (out && infra !== undefined) c.rithmicInfra = infra;
      return out ? c.ws.sendBinary(out) : false;
    }
    if (c.kind === 'ws' && c.vendor === 'lse') {
      const out = lseClientFrame(d);
      return out === undefined ? false : c.ws.send(out);
    }
    if (c.kind === 'ws' && BROKERS[c.vendor] && typeof d === 'string' && d.length <= 1_000_000) {
      const bm = BROKERS[c.vendor];
      return c.ws.send(bm.fillWs ? bm.fillWs(d, brokerCtx(c.vendor)) : d);
    }
    if (c.kind === 'ws' && typeof d === 'string' && d.length <= 1_000_000) {
      const out = fill(c, d);
      return out === undefined ? false : c.ws.send(out);
    }
    return false;
  }

  function close(id) {
    const c = conns.get(id);
    if (!c) return;
    c.closed = true;
    conns.delete(id);
    try {
      if (c.kind === 'tcp' || c.kind === 'fix' || c.kind === 'databento') c.sock.destroy();
      else if (c.kind === 'ws') c.ws.close();
      else if (c.kind === 'http' && c.req) c.req.destroy();
    } catch {}
  }

  function closeAll() {
    for (const id of [...conns.keys()]) close(id);
  }

  /** One authenticated Exante GET; resolves {status, body}. */
  function request(vendor, p) {
    return new Promise((resolve) => {
      if (vendor === 'databento') return resolve(databentoRequest(p));
      if (vendor === 'lse') return resolve(lseRequest(p));
      if (vendor !== 'exante') return resolve({ status: 0, body: 'unsupported vendor' });
      if (typeof p !== 'string' || !EXANTE_REQUEST.test(p)) return resolve({ status: 0, body: 'invalid Exante path' });
      exanteRequest(
        p,
        'application/json',
        (res) => {
          const chunks = [];
          let size = 0;
          res.on('data', (d) => {
            size += d.length;
            if (size <= 20_000_000) chunks.push(d);
          });
          res.on('end', () => resolve({ status: res.statusCode || 0, body: Buffer.concat(chunks).toString('utf8') }));
          res.on('error', () => resolve({ status: res.statusCode || 0, body: '' }));
        },
        (msg) => resolve({ status: 0, body: msg }),
      );
    });
  }

  /**
   * Main-process use only (never exposed over IPC): a vendor's plain fields and a secret reader, for modules that call
   * the vendor themselves (electron/optionsFeeds.cjs). Secrets stay in this process.
   */
  function credentials(vendor) {
    if (!SCHEMA[vendor]) return undefined;
    const e = entry(vendor);
    // update(): lets a feed store what an OAuth exchange returned (e.g. Schwab's refresh token) — same rules as save().
    return { fields: { ...e.fields }, has: (n) => !!e.secrets[n], secret: (n) => secret(vendor, n), update: async (patch) => save(vendor, patch) };
  }

  return { view, save, open, write, close, closeAll, request, brokerRequest, credentials, connectionCount: () => conns.size, isOpen: (id) => conns.has(id) };
}

module.exports = { lseClientFrame, createVendorNet, SCHEMA, DX_PRESETS, BROKERS, FIX_VENUES, RAW_SOCKET_VENDORS, isPrivateHost };
