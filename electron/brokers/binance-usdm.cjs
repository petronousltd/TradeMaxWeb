// Binance USDⓈ-M futures broker module for electron/vendorNet.cjs (see the contract above BROKER_IDS there).
//
// Signs requests in the main process so the API key / secret never reach the renderer. Written from the official
// docs (https://developers.binance.com/docs/derivatives/usds-margined-futures/general-info):
//   - SIGNED (TRADE / USER_DATA) endpoints: HMAC-SHA256 (hex) of totalParams with the API secret, sent as the last
//     `signature` parameter; `timestamp` (ms) is mandatory, `recvWindow` optional (max 60000). Parameters of
//     POST / PUT / DELETE may be sent in the query string, which is what this module does (no body).
//   - X-MBX-APIKEY header carries the API key (also for the key-only USER_STREAM listenKey endpoints).
//   - Conditional orders (STOP_MARKET, TAKE_PROFIT_MARKET, …) moved to the Algo Service on 2025-12-09:
//     POST/DELETE/GET /fapi/v1/algoOrder, DELETE /fapi/v1/algoOpenOrders, GET /fapi/v1/openAlgoOrders.
// Base URLs: https://fapi.binance.com (live), https://demo-fapi.binance.com (testnet / demo trading; the legacy
// https://testnet.binancefuture.com is also accepted), and http(s) loopback for local tests.
// Nothing here logs; thrown errors never contain a secret.
const crypto = require('node:crypto');

const id = 'binance-usdm';
const schema = { fields: { baseUrl: 'https://fapi.binance.com', recvWindow: 5000 }, secrets: ['apiKey', 'apiSecret'] };

const HOSTS = ['fapi.binance.com', 'demo-fapi.binance.com', 'testnet.binancefuture.com'];
const isLoopbackHost = (h) => h === '127.0.0.1' || h === 'localhost' || h === '::1' || h === '[::1]';

/** path → { methods, auth: 'signed' | 'key' | 'none' } */
const ALLOW = {
  '/fapi/v1/order': { methods: ['GET', 'POST', 'PUT', 'DELETE'], auth: 'signed' },
  '/fapi/v1/algoOrder': { methods: ['GET', 'POST', 'DELETE'], auth: 'signed' },
  '/fapi/v1/algoOpenOrders': { methods: ['DELETE'], auth: 'signed' },
  '/fapi/v1/openAlgoOrders': { methods: ['GET'], auth: 'signed' },
  '/fapi/v1/allOpenOrders': { methods: ['DELETE'], auth: 'signed' },
  '/fapi/v1/openOrders': { methods: ['GET'], auth: 'signed' },
  '/fapi/v2/account': { methods: ['GET'], auth: 'signed' },
  '/fapi/v3/account': { methods: ['GET'], auth: 'signed' },
  '/fapi/v2/positionRisk': { methods: ['GET'], auth: 'signed' },
  '/fapi/v3/positionRisk': { methods: ['GET'], auth: 'signed' },
  '/fapi/v1/userTrades': { methods: ['GET'], auth: 'signed' },
  '/fapi/v1/leverage': { methods: ['POST'], auth: 'signed' },
  '/fapi/v1/exchangeInfo': { methods: ['GET'], auth: 'none' },
  '/fapi/v1/listenKey': { methods: ['POST', 'PUT', 'DELETE'], auth: 'key' },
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

function queryString(q) {
  const parts = [];
  for (const [k, v] of Object.entries(q || {})) {
    if (!/^[A-Za-z][A-Za-z0-9]{0,40}$/.test(k)) throw new Error(`bad parameter name ${k}`);
    if (k === 'signature' || k === 'timestamp' || k === 'recvWindow') continue; // set here only
    if (typeof v !== 'string' && typeof v !== 'number' && typeof v !== 'boolean') throw new Error(`bad parameter ${k}`);
    const s = String(v);
    if (s.length > 2000) throw new Error(`parameter ${k} too long`);
    parts.push(`${encodeURIComponent(k)}=${encodeURIComponent(s)}`);
  }
  return parts.join('&');
}

/** HMAC-SHA256 hex signature (exported for tests). */
const sign = (secret, payload) => crypto.createHmac('sha256', secret).update(payload).digest('hex');

function buildRequest(req, ctx) {
  const method = String(req.method || 'GET').toUpperCase();
  const p = String(req.path || '');
  const rule = Object.prototype.hasOwnProperty.call(ALLOW, p) ? ALLOW[p] : undefined;
  if (!rule) throw new Error(`path not allowed: ${p.slice(0, 80)}`);
  if (!rule.methods.includes(method)) throw new Error(`method ${method} not allowed on ${p}`);
  const base = String(ctx.fields.baseUrl || schema.fields.baseUrl);
  if (validField('baseUrl', base) !== true) throw new Error('invalid base URL');
  let qs = queryString(req.query);
  const headers = {};
  if (rule.auth !== 'none') {
    const key = ctx.secret('apiKey');
    if (!key) throw new Error('Binance API key not set (Tools → Connections)');
    headers['X-MBX-APIKEY'] = key;
  }
  if (rule.auth === 'signed') {
    const secret = ctx.secret('apiSecret');
    if (!secret) throw new Error('Binance API secret not set (Tools → Connections)');
    const rw = Number(ctx.fields.recvWindow) || schema.fields.recvWindow;
    const ts = typeof ctx.now === 'function' ? ctx.now() : Date.now();
    qs = `${qs ? `${qs}&` : ''}timestamp=${ts}&recvWindow=${rw}`;
    qs = `${qs}&signature=${sign(secret, qs)}`;
  }
  const url = `${base.replace(/\/$/, '')}${p}${qs ? `?${qs}` : ''}`;
  return { url, method, headers };
}

module.exports = { id, schema, validField, buildRequest, sign, ALLOW };
