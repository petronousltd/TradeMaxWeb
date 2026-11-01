// Deriv trading connection (main process side) for src/exec/brokers/deriv.ts. Contract: see the comment above
// BROKER_IDS in ../vendorNet.cjs.
//
// Two ways to get an authenticated Deriv WebSocket (field `api`):
//
//   'v1' (default) — the API documented at https://developers.deriv.com (api.deriv.com now redirects there):
//       GET  {baseUrl}/trading/v1/options/accounts               → { data: [{ account_id, balance, currency, account_type, status }] }
//       POST {baseUrl}/trading/v1/options/accounts/{id}/otp      → { data: { url: 'wss://…/trading/v1/options/ws/{demo|real}?otp=…' } }
//     Both with `Authorization: Bearer <token>` and, for a Personal Access Token, `Deriv-App-ID: <appId>`
//     (developers.deriv.com/llms/authentication.md, /llms/get-accounts.md, /llms/websocket.md). The renderer then
//     opens channel `otp:<that url>`; the OTP URL is already scoped to the account, no auth message is sent on it.
//     The renderer sees the one-time URL (it has to carry it from the REST answer to the socket), never the token.
//
//   'legacy' — the old v3 endpoint `wss://ws.derivws.com/websockets/v3?app_id=…` with an `authorize` frame carrying the
//     API token as the first frame (channel 'trade'). Its docs are gone (api.deriv.com → developers.deriv.com) and the
//     endpoint returned HTTP 520 when the market-data feed tested it on 2026-10-29; kept for accounts that still work there.
//
// The token is only read here (ctx.secret('token')) and is never logged or put into an error message.

const DEFAULT_BASE = 'https://api.derivws.com';

const isLoopbackHost = (h) => h === '127.0.0.1' || h === 'localhost' || h === '::1' || h === '[::1]';
const isDerivHost = (h, domains) => domains.some((d) => h === d || h.endsWith(`.${d}`));

function parseUrl(v) {
  try {
    return new URL(v);
  } catch {
    return undefined;
  }
}

function validField(name, v) {
  switch (name) {
    case 'api':
      return v === 'v1' || v === 'legacy';
    case 'appId':
      // Legacy app ids are numeric (1089 …); the format of developers.deriv.com app ids is not documented, so allow
      // a short token-safe string. The legacy channel additionally requires digits.
      return typeof v === 'string' && /^[A-Za-z0-9_-]{1,64}$/.test(v);
    case 'accountId':
      return typeof v === 'string' && /^[A-Za-z0-9_-]{0,64}$/.test(v);
    case 'multiplier':
      return Number.isInteger(v) && v >= 1 && v <= 10000;
    case 'endpoint': {
      const u = parseUrl(v);
      if (!u || u.username || u.password || u.search || u.hash) return false;
      if (u.protocol === 'ws:') return isLoopbackHost(u.hostname);
      return u.protocol === 'wss:' && isDerivHost(u.hostname, ['derivws.com', 'binaryws.com']);
    }
    case 'baseUrl': {
      const u = parseUrl(v);
      if (!u || u.username || u.password || u.search || u.hash || (u.pathname !== '/' && u.pathname !== '')) return false;
      if (u.protocol === 'http:') return isLoopbackHost(u.hostname);
      return u.protocol === 'https:' && (isDerivHost(u.hostname, ['derivws.com']) || isLoopbackHost(u.hostname));
    }
    default:
      return undefined;
  }
}

function token(ctx) {
  const t = ctx.secret('token');
  if (!t) throw new Error('Deriv API token not set (Tools → Connections)');
  return t;
}

const baseOf = (ctx) => String(ctx.fields.baseUrl || DEFAULT_BASE).replace(/\/+$/, '');

const ACCOUNTS_PATH = '/trading/v1/options/accounts';
const OTP_PATH = /^\/trading\/v1\/options\/accounts\/[A-Za-z0-9_-]{1,64}\/otp$/;

/** REST (api 'v1' only): the account list and the OTP for one account. Everything else is refused. */
function buildRequest(req, ctx) {
  if (ctx.fields.api === 'legacy') throw new Error('Deriv (legacy API) uses the websocket only');
  const method = String(req.method || '');
  const p = String(req.path || '');
  const ok = (method === 'GET' && p === ACCOUNTS_PATH) || (method === 'POST' && OTP_PATH.test(p));
  if (!ok) throw new Error('Deriv: request not allowed');
  if (req.query && Object.keys(req.query).length) throw new Error('Deriv: request not allowed');
  const headers = { Accept: 'application/json', Authorization: `Bearer ${token(ctx)}` };
  if (ctx.fields.appId) headers['Deriv-App-ID'] = String(ctx.fields.appId);
  if (method === 'POST') headers['Content-Type'] = 'application/json';
  return { url: `${baseOf(ctx)}${p}`, method, headers };
}

/** OTP URL from POST …/otp, checked against the configured API host and the documented demo / real gateways. */
function otpUrl(raw, ctx) {
  const u = parseUrl(raw);
  const base = parseUrl(baseOf(ctx));
  const bad = new Error('Deriv: invalid one-time websocket URL');
  if (!u || !base || u.username || u.password || u.hash) throw bad;
  const secure = u.protocol === 'wss:' || (u.protocol === 'ws:' && isLoopbackHost(u.hostname));
  if (!secure || u.hostname !== base.hostname) throw bad;
  if (!/^\/trading\/v1\/options\/ws\/(demo|real)$/.test(u.pathname)) throw bad;
  const keys = [...u.searchParams.keys()];
  if (keys.length !== 1 || keys[0] !== 'otp' || !/^[A-Za-z0-9._~+/=-]{1,1024}$/.test(u.searchParams.get('otp') || '')) throw bad;
  return u.toString();
}

function ws(channel, ctx) {
  const ch = String(channel);
  if (ch.startsWith('otp:')) return { url: otpUrl(ch.slice(4), ctx) };
  if (ch === 'trade') {
    const appId = String(ctx.fields.appId || '');
    if (!/^[0-9]{1,10}$/.test(appId)) throw new Error('Deriv legacy API needs a numeric app_id (Tools → Connections)');
    const endpoint = String(ctx.fields.endpoint || '');
    if (!validField('endpoint', endpoint)) throw new Error('Deriv: invalid websocket endpoint');
    const t = token(ctx);
    return { url: `${endpoint}?app_id=${encodeURIComponent(appId)}`, open: [JSON.stringify({ authorize: t, req_id: 1 })] };
  }
  throw new Error('Deriv: unknown channel');
}

module.exports = {
  id: 'deriv',
  schema: {
    fields: { api: 'v1', appId: '1089', baseUrl: DEFAULT_BASE, endpoint: 'wss://ws.derivws.com/websockets/v3', accountId: '', multiplier: 100 },
    secrets: ['token'],
  },
  validField,
  buildRequest,
  ws,
};
