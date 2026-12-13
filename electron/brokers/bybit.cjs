// Bybit v5 broker module (linear USDT perpetuals) for electron/vendorNet.cjs (see the contract above BROKER_IDS).
//
// Signs requests in the main process so the API key / secret never reach the renderer. Written from the official
// docs (https://bybit-exchange.github.io/docs/v5/guide#authentication):
//   headers X-BAPI-API-KEY, X-BAPI-TIMESTAMP (ms), X-BAPI-RECV-WINDOW, X-BAPI-SIGN
//   X-BAPI-SIGN = lowercase hex HMAC-SHA256(secret, timestamp + apiKey + recvWindow + (GET: queryString | POST: jsonBody))
// The exact query string / JSON body that is signed is the one sent. Public /v5/market/* endpoints go unsigned.
// Base URLs: https://api.bybit.com / https://api.bytick.com (live), https://api-testnet.bybit.com (testnet),
// https://api-demo.bybit.com (demo trading), the regional hosts below, and http(s) loopback for local tests.
// Nothing here logs; thrown errors never contain a secret.
const crypto = require('node:crypto');

const id = 'bybit';
const schema = { fields: { baseUrl: 'https://api.bybit.com', recvWindow: 5000 }, secrets: ['apiKey', 'apiSecret'] };

// Regional mainnet hosts (accounts registered with that Bybit entity must use theirs), from the same guide page
// (checked 2026-12-13): Turkey, Kazakhstan, Georgia, UAE, EEA, Indonesia, Japan, Hong Kong.
// Their regional testnets are left out: src/exec/brokers/bybit.ts would label them as real-money accounts.
const REGIONAL_HOSTS = ['api.bybit.tr', 'api.bybit.kz', 'api.bybitgeorgia.ge', 'api.bybit.ae', 'api.bybit.eu', 'api.bybit.id', 'api.manepa.jp', 'api.spark-fintech.com'];
const HOSTS = ['api.bybit.com', 'api.bytick.com', 'api-testnet.bybit.com', 'api-demo.bybit.com', ...REGIONAL_HOSTS];
const isLoopbackHost = (h) => h === '127.0.0.1' || h === 'localhost' || h === '::1' || h === '[::1]';

/** path → { method, auth } */
const ALLOW = {
  '/v5/order/create': { method: 'POST', auth: true },
  '/v5/order/amend': { method: 'POST', auth: true },
  '/v5/order/cancel': { method: 'POST', auth: true },
  '/v5/order/cancel-all': { method: 'POST', auth: true },
  '/v5/order/realtime': { method: 'GET', auth: true },
  // Read-only: finds an order by orderLinkId after a send whose outcome is unknown (timeout / 5xx).
  '/v5/order/history': { method: 'GET', auth: true },
  '/v5/position/list': { method: 'GET', auth: true },
  '/v5/position/trading-stop': { method: 'POST', auth: true },
  '/v5/execution/list': { method: 'GET', auth: true },
  '/v5/account/wallet-balance': { method: 'GET', auth: true },
  '/v5/market/instruments-info': { method: 'GET', auth: false },
};

function validField(name, v) {
  if (name === 'baseUrl') {
    try {
      const u = new URL(v);
      if (u.username || u.password || (u.pathname !== '/' && u.pathname !== '') || u.search || u.hash) return false;
      if (u.protocol === 'https:') return HOSTS.includes(u.hostname) || isLoopbackHost(u.hostname);
      return u.protocol === 'http:' && isLoopbackHost(u.hostname);
    } catch {
      return false;
    }
  }
  if (name === 'recvWindow') return Number.isInteger(v) && v >= 1000 && v <= 60000;
  return undefined;
}

const KEY_RE = /^[A-Za-z][A-Za-z0-9]{0,40}$/;

function queryString(q) {
  const parts = [];
  for (const [k, v] of Object.entries(q || {})) {
    if (!KEY_RE.test(k)) throw new Error(`bad parameter name ${k}`);
    if (typeof v !== 'string' && typeof v !== 'number' && typeof v !== 'boolean') throw new Error(`bad parameter ${k}`);
    const s = String(v);
    if (s.length > 2000) throw new Error(`parameter ${k} too long`);
    parts.push(`${encodeURIComponent(k)}=${encodeURIComponent(s)}`);
  }
  return parts.join('&');
}

/** HMAC-SHA256 lowercase hex (exported for tests). */
const sign = (secret, payload) => crypto.createHmac('sha256', secret).update(payload).digest('hex');

function buildRequest(req, ctx) {
  const method = String(req.method || 'GET').toUpperCase();
  const p = String(req.path || '');
  const rule = Object.prototype.hasOwnProperty.call(ALLOW, p) ? ALLOW[p] : undefined;
  if (!rule) throw new Error(`path not allowed: ${p.slice(0, 80)}`);
  if (rule.method !== method) throw new Error(`method ${method} not allowed on ${p}`);
  const base = String(ctx.fields.baseUrl || schema.fields.baseUrl);
  if (validField('baseUrl', base) !== true) throw new Error('invalid base URL');
  let payload = '';
  let body;
  let qs = '';
  if (method === 'GET') {
    qs = queryString(req.query);
    payload = qs;
  } else {
    const b = req.body === undefined ? {} : req.body;
    if (!b || typeof b !== 'object' || Array.isArray(b)) throw new Error('body must be a JSON object');
    body = JSON.stringify(b);
    if (body.length > 100_000) throw new Error('body too large');
    payload = body;
  }
  const headers = {};
  if (body !== undefined) headers['Content-Type'] = 'application/json';
  if (rule.auth) {
    const key = ctx.secret('apiKey');
    if (!key) throw new Error('Bybit API key not set (Tools → Connections)');
    const secret = ctx.secret('apiSecret');
    if (!secret) throw new Error('Bybit API secret not set (Tools → Connections)');
    const rw = String(Number(ctx.fields.recvWindow) || schema.fields.recvWindow);
    const ts = String(typeof ctx.now === 'function' ? ctx.now() : Date.now());
    headers['X-BAPI-API-KEY'] = key;
    headers['X-BAPI-TIMESTAMP'] = ts;
    headers['X-BAPI-RECV-WINDOW'] = rw;
    headers['X-BAPI-SIGN'] = sign(secret, ts + key + rw + payload);
  }
  const url = `${base.replace(/\/$/, '')}${p}${qs ? `?${qs}` : ''}`;
  return body === undefined ? { url, method, headers } : { url, method, headers, body };
}

module.exports = { id, schema, validField, buildRequest, sign, ALLOW, HOSTS };
