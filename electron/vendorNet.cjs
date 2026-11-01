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
//   Every connection goes only to that vendor's configured endpoint / local gateway.
// - Secret placeholders written by the renderer ({{token}}, {{login}}, {{password}}) are filled in here, only on
//   that vendor's own connection. Nothing in this module logs; errors returned to the renderer never contain secrets.
const net = require('node:net');
const http = require('node:http');
const https = require('node:https');
const fs = require('node:fs');
const path = require('node:path');
const { connectWebSocket } = require('./wsClient.cjs');
const { fillRithmicLogin } = require('./rithmicLogin.cjs');
const tls = require('node:tls');
const { fillFixLogon } = require('./fixLogon.cjs');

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
for (const k of DX_PRESETS) SCHEMA[k] = { fields: { endpoint: k === 'dxfeed' ? 'wss://demo.dxfeed.com/dxlink-ws' : '', orderSource: '' }, secrets: ['token'] };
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
  switch (name) {
    case 'host':
      if (v === '' && FIX_VENUES.includes(vendor)) return true;
      return typeof v === 'string' && /^[A-Za-z0-9.\-:]{1,253}$/.test(v);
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

/** The vendor's own domains (plus loopback for local tests); other hosts are allowed but drop stored secrets. */
const TRUSTED_HOSTS = {
  rithmic: /(^|\.)rithmic\.com$/i,
  exante: /(^|\.)exante\.eu$/i,
  dxfeed: /(^|\.)dxfeed\.com$/i,
  lmax: /(^|\.)lmax\.com$/i,
  cboefx: /(^|\.)cboe\.com$/i,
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
  return true;
}

/**
 * @param {{ file: string, safeStorage?: { isEncryptionAvailable(): boolean, encryptString(s: string): Buffer, decryptString(b: Buffer): string },
 *           send: (channel: string, payload: unknown) => void, maxConnections?: number }} opts
 */
function createVendorNet(opts) {
  const { file, safeStorage, send } = opts;
  const maxConns = opts.maxConnections || 32;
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
  function sealSecret(s) {
    if (encOk()) return { enc: safeStorage.encryptString(s).toString('base64') };
    return { plain: Buffer.from(s, 'utf8').toString('base64') }; // obfuscated only: no OS encryption available
  }
  function openSecret(x) {
    if (!x) return undefined;
    try {
      if (x.enc) return safeStorage.decryptString(Buffer.from(x.enc, 'base64'));
      if (x.plain) return Buffer.from(x.plain, 'base64').toString('utf8');
    } catch {
      return undefined;
    }
    return undefined;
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
    // Moving a secret-bearing endpoint to a host outside the vendor's own domains wipes the stored secrets (unless new
    // ones come in this same save): a page that rewrites the endpoint can never make the main process send the
    // user's existing password / token to another server.
    for (const k of ['gateway', 'endpoint', 'baseUrl', 'host']) {
      if (!(k in patch) || !(k in sc.fields)) continue;
      if (k === 'host' && !FIX_VENUES.includes(vendor)) continue;
      const next = String(patch[k] ?? '').trim();
      if (next === String(fields[k] ?? sc.fields[k] ?? '') || !next || trustedEndpoint(vendor, k === 'host' ? `tls://${next}` : next)) continue;
      const brings = sc.secrets.some((s) => typeof patch[s] === 'string' && patch[s] !== '');
      if (!brings) for (const s of sc.secrets) delete secrets[s];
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

  function openTcp(id, vendor, host, port, binary) {
    const sock = net.connect({ host, port });
    sock.setNoDelay(true);
    if (!binary) sock.setEncoding('utf8');
    const c = { vendor, kind: 'tcp', sock, closed: false };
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

  function openWs(id, vendor) {
    const url = vendor === 'rithmic' ? entry(vendor).fields.gateway : entry(vendor).fields.endpoint;
    if (!url) return { ok: false, error: vendor === 'rithmic' ? 'no Rithmic gateway configured (Tools → Connections)' : 'no dxLink endpoint configured (Tools → Connections)' };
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
        return openTcp(id, vendor, '127.0.0.1', port, false);
      }
      if (DX_PRESETS.includes(vendor) && channel === 'ws') return openWs(id, vendor);
      if (vendor === 'rithmic' && (channel === 'ws' || channel === 'hist')) return openWs(id, vendor);
      if (vendor === 'exante' && channel === 'stream') return openExanteStream(id, String((o && o.path) || ''));
      if (FIX_VENUES.includes(vendor) && channel === 'fix') return openFix(id, vendor);
      if (BROKERS[vendor] && BROKERS[vendor].ws) return openBrokerWs(id, vendor, channel);
    } catch (e) {
      conns.delete(id);
      return { ok: false, error: e && e.code ? e.code : 'cannot open connection' };
    }
    return { ok: false, error: 'unsupported channel' };
  }

  const PLACEHOLDERS = { iqfeed: ['login', 'password'], 'dxfeed': ['token'] };
  /** Fills {{secret}} placeholders for this vendor only (JSON-escaped for dxLink frames). */
  function fill(vendor, text) {
    const allowed = PLACEHOLDERS[DX_PRESETS.includes(vendor) ? 'dxfeed' : vendor] || [];
    return text.replace(/\{\{([a-zA-Z]+)\}\}/g, (m, name) => {
      if (!allowed.includes(name)) return m;
      const s = secret(vendor, name);
      if (s === undefined) return '';
      return DX_PRESETS.includes(vendor) ? JSON.stringify(s).slice(1, -1) : s;
    });
  }

  function write(id, d) {
    const c = conns.get(id);
    if (!c || c.closed) return false;
    if (c.kind === 'tcp') {
      if (typeof d === 'string') c.sock.write(fill(c.vendor, d), 'utf8');
      else if (d && typeof d === 'object' && typeof d.length === 'number' && d.length <= 1_000_000) c.sock.write(Buffer.from(d));
      else return false;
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
      const out = fillRithmicLogin(Buffer.from(d), { user: secret('rithmic', 'user'), password: secret('rithmic', 'password') });
      return out ? c.ws.sendBinary(out) : false;
    }
    if (c.kind === 'ws' && BROKERS[c.vendor] && typeof d === 'string' && d.length <= 1_000_000) {
      const bm = BROKERS[c.vendor];
      return c.ws.send(bm.fillWs ? bm.fillWs(d, brokerCtx(c.vendor)) : d);
    }
    if (c.kind === 'ws' && typeof d === 'string' && d.length <= 1_000_000) return c.ws.send(fill(c.vendor, d));
    return false;
  }

  function close(id) {
    const c = conns.get(id);
    if (!c) return;
    c.closed = true;
    conns.delete(id);
    try {
      if (c.kind === 'tcp' || c.kind === 'fix') c.sock.destroy();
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

  return { view, save, open, write, close, closeAll, request, brokerRequest, connectionCount: () => conns.size };
}

module.exports = { createVendorNet, SCHEMA, DX_PRESETS, BROKERS, FIX_VENUES };
