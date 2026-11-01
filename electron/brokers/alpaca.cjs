// Alpaca Trading API v2 — main-process broker module (see the BROKER_IDS contract in ../vendorNet.cjs).
//
// Docs: https://docs.alpaca.markets/reference (getaccount-1, postorder, getallorders-1, getorderbyclientorderid,
// patchorderbyorderid-1, deleteopenposition-1, deleteallopenpositions-1, getaccountactivitiesbyactivitytype-1).
//   paper https://paper-api.alpaca.markets      live https://api.alpaca.markets
//   auth  headers APCA-API-KEY-ID / APCA-API-SECRET-KEY
//
// Settings: field { environment: 'paper' | 'live' }, secrets { keyId, secretKey }. The keys are only ever written into
// the two auth headers here; error messages never contain them.

const BASES = { paper: 'https://paper-api.alpaca.markets', live: 'https://api.alpaca.markets' };

const id = 'alpaca';
const schema = { fields: { environment: 'paper' }, secrets: ['keyId', 'secretKey'] };

const UUID = '[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}';
const SYMBOL = '[A-Za-z0-9.]{1,20}';

/** [path regex, allowed methods]. */
const ROUTES = [
  ['/v2/account', ['GET']],
  ['/v2/orders', ['GET', 'POST', 'DELETE']],
  [`/v2/orders/${UUID}`, ['GET', 'PATCH', 'DELETE']],
  ['/v2/orders:by_client_order_id', ['GET']],
  ['/v2/positions', ['GET', 'DELETE']],
  [`/v2/positions/${SYMBOL}`, ['GET', 'DELETE']],
  ['/v2/account/activities/FILL', ['GET']],
].map(([p, m]) => [new RegExp(`^${p}$`), m]);

function validField(name, v) {
  if (name === 'environment') return v === 'paper' || v === 'live';
  return undefined;
}

function buildQuery(q) {
  if (q === undefined || q === null) return '';
  if (typeof q !== 'object' || Array.isArray(q)) throw new Error('Alpaca: invalid query');
  const sp = new URLSearchParams();
  for (const [k, v] of Object.entries(q)) {
    if (!/^[A-Za-z_]{1,40}$/.test(k)) throw new Error(`Alpaca: invalid query parameter ${k.slice(0, 40)}`);
    if (!['string', 'number', 'boolean'].includes(typeof v)) throw new Error(`Alpaca: invalid value for ${k}`);
    const s = String(v);
    if (s.length > 2000 || /[\r\n\0]/.test(s)) throw new Error(`Alpaca: invalid value for ${k}`);
    sp.append(k, s);
  }
  const s = sp.toString();
  return s ? `?${s}` : '';
}

/** req = { method, path, query?, body? } → { url, method, headers, body? }; throws to refuse. */
function buildRequest(req, ctx) {
  const fields = (ctx && ctx.fields) || {};
  const sec = (n) => (ctx && typeof ctx.secret === 'function' ? ctx.secret(n) : undefined);
  const keyId = sec('keyId');
  const secretKey = sec('secretKey');
  if (!keyId || !secretKey) throw new Error('Alpaca API key id / secret key not set (Tools → Connections → Alpaca)');
  const method = String((req && req.method) || 'GET').toUpperCase();
  const path = String((req && req.path) || '');
  if (path.length > 200 || path.includes('..') || path.includes('?') || path.includes('#')) throw new Error('Alpaca: path not allowed');
  const route = ROUTES.find(([re]) => re.test(path));
  if (!route) throw new Error('Alpaca: path not allowed');
  if (!route[1].includes(method)) throw new Error(`Alpaca: ${method} not allowed on this path`);
  const base = BASES[fields.environment] || BASES.paper;
  const headers = { 'APCA-API-KEY-ID': keyId, 'APCA-API-SECRET-KEY': secretKey, Accept: 'application/json' };
  const out = { url: `${base}${path}${buildQuery(req.query)}`, method, headers };
  if (req.body !== undefined && req.body !== null) {
    if (method === 'GET' || method === 'DELETE') throw new Error('Alpaca: no body allowed on GET / DELETE');
    if (typeof req.body !== 'object') throw new Error('Alpaca: body must be a JSON object');
    out.body = JSON.stringify(req.body);
    headers['Content-Type'] = 'application/json';
  }
  return out;
}

module.exports = { id, schema, validField, buildRequest, BASES };
