// OANDA v20 REST API — main-process broker module (see the BROKER_IDS contract in ../vendorNet.cjs).
//
// Docs: https://developer.oanda.com/rest-live-v20/introduction/ , development-guide/ (hosts, rate limits:
// 120 requests/s per IP), authentication/ ("Authorization: Bearer <token>").
//   REST     practice https://api-fxpractice.oanda.com   live https://api-fxtrade.oanda.com
//   stream   practice https://stream-fxpractice.oanda.com live https://stream-fxtrade.oanda.com (not used: the
//            vendor transport has no generic HTTP-stream channel, so the renderer polls /pricing and
//            /transactions/sinceid over brokerRequest instead — well inside the documented rate limit)
//
// Settings: fields { environment: 'practice' | 'live', accountId }, secret { token } (personal access token).
// The account id is a plain field on purpose: it is not a credential (useless without the token), the renderer needs
// it to build /v3/accounts/{accountID}/… paths and to label fills / positions, and buildRequest() refuses any path
// whose account id is not the configured one — so a renderer bug cannot touch another account under the same token.
// The token is only ever written into the Authorization header here; error messages never contain it.

const ENVIRONMENTS = {
  practice: { rest: 'https://api-fxpractice.oanda.com', stream: 'https://stream-fxpractice.oanda.com' },
  live: { rest: 'https://api-fxtrade.oanda.com', stream: 'https://stream-fxtrade.oanda.com' },
};

const id = 'oanda';
const schema = { fields: { environment: 'practice', accountId: '' }, secrets: ['token'] };

/** OANDA v20 account ids look like 101-004-1234567-001. */
const ACCOUNT_RE = /^\d{3}-\d{3}-\d{1,12}-\d{3}$/;
const INSTR = '[A-Z0-9]{1,16}_[A-Z0-9]{1,16}';
/** OrderSpecifier / TradeSpecifier: numeric id or "@" + client id. */
const SPEC = '(?:\\d{1,20}|@[A-Za-z0-9_.\\-]{1,128})';

/** [path below /v3/accounts/{accountID} (regex source), allowed methods]. '' = the account itself. */
const ACCOUNT_ROUTES = [
  ['/summary', ['GET']],
  ['/instruments', ['GET']],
  ['/changes', ['GET']],
  ['/orders', ['GET', 'POST']],
  ['/pendingOrders', ['GET']],
  [`/orders/${SPEC}`, ['GET', 'PUT']],
  [`/orders/${SPEC}/cancel`, ['PUT']],
  ['/trades', ['GET']],
  ['/openTrades', ['GET']],
  [`/trades/${SPEC}`, ['GET']],
  [`/trades/${SPEC}/close`, ['PUT']],
  [`/trades/${SPEC}/orders`, ['PUT']],
  ['/openPositions', ['GET']],
  [`/positions/${INSTR}`, ['GET']],
  [`/positions/${INSTR}/close`, ['PUT']],
  ['/transactions', ['GET']],
  ['/transactions/sinceid', ['GET']],
  ['/transactions/idrange', ['GET']],
  ['/transactions/\\d{1,20}', ['GET']],
  ['/pricing', ['GET']],
  [`/instruments/${INSTR}/candles`, ['GET']],
].map(([p, m]) => [new RegExp(`^/v3/accounts/([^/]+)${p}$`), m]);
const GLOBAL_ROUTES = [[new RegExp(`^/v3/instruments/${INSTR}/candles$`), ['GET']]];

function validField(name, v) {
  if (name === 'environment') return v === 'practice' || v === 'live';
  if (name === 'accountId') return v === '' || (typeof v === 'string' && ACCOUNT_RE.test(v));
  return undefined;
}

function baseUrl(fields) {
  const env = ENVIRONMENTS[fields && fields.environment] || ENVIRONMENTS.practice;
  return env.rest;
}

function buildQuery(q) {
  if (q === undefined || q === null) return '';
  if (typeof q !== 'object' || Array.isArray(q)) throw new Error('OANDA: invalid query');
  const sp = new URLSearchParams();
  for (const [k, v] of Object.entries(q)) {
    if (!/^[A-Za-z]{1,40}$/.test(k)) throw new Error(`OANDA: invalid query parameter ${k.slice(0, 40)}`);
    if (!['string', 'number', 'boolean'].includes(typeof v)) throw new Error(`OANDA: invalid value for ${k}`);
    const s = String(v);
    if (s.length > 2000 || /[\r\n\0]/.test(s)) throw new Error(`OANDA: invalid value for ${k}`);
    sp.append(k, s);
  }
  const s = sp.toString();
  return s ? `?${s}` : '';
}

/**
 * req = { method, path, query?, body? } from the renderer → { url, method, headers, body? }.
 * Throws (refuses) when the token / account id is missing, the method / path is not allow-listed, or the path names
 * another account.
 */
function buildRequest(req, ctx) {
  const fields = (ctx && ctx.fields) || {};
  const token = ctx && typeof ctx.secret === 'function' ? ctx.secret('token') : undefined;
  if (!token) throw new Error('OANDA access token not set (Tools → Connections → OANDA)');
  const accountId = typeof fields.accountId === 'string' ? fields.accountId : '';
  if (!ACCOUNT_RE.test(accountId)) throw new Error('OANDA account id not set (Tools → Connections → OANDA, e.g. 101-004-1234567-001)');
  const method = String((req && req.method) || 'GET').toUpperCase();
  const path = String((req && req.path) || '');
  if (path.length > 300 || path.includes('..') || path.includes('?') || path.includes('#')) throw new Error('OANDA: path not allowed');
  let ok = false;
  for (const [re, methods] of ACCOUNT_ROUTES) {
    const m = re.exec(path);
    if (!m) continue;
    if (m[1] !== accountId) throw new Error('OANDA: path names a different account than the configured one');
    if (!methods.includes(method)) throw new Error(`OANDA: ${method} not allowed on this path`);
    ok = true;
    break;
  }
  if (!ok)
    for (const [re, methods] of GLOBAL_ROUTES)
      if (re.test(path)) {
        if (!methods.includes(method)) throw new Error(`OANDA: ${method} not allowed on this path`);
        ok = true;
        break;
      }
  if (!ok) throw new Error('OANDA: path not allowed');
  const headers = { Authorization: `Bearer ${token}`, Accept: 'application/json', 'Accept-Datetime-Format': 'RFC3339' };
  const out = { url: `${baseUrl(fields)}${path}${buildQuery(req.query)}`, method, headers };
  if (req.body !== undefined && req.body !== null) {
    if (method === 'GET' || method === 'DELETE') throw new Error('OANDA: no body allowed on GET / DELETE');
    if (typeof req.body !== 'object') throw new Error('OANDA: body must be a JSON object');
    out.body = JSON.stringify(req.body);
    headers['Content-Type'] = 'application/json';
  }
  return out;
}

module.exports = { id, schema, validField, buildRequest, ENVIRONMENTS, ACCOUNT_RE };
