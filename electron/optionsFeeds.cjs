'use strict';
/**
 * Extra real-data US options feeds for the Option tab (main process / web server; the page cannot call these hosts
 * directly — CORS, browser-only headers, Yahoo's session crumb). Fixed hosts, validated symbols and dates, size caps.
 *
 *  Cboe  cdn.cboe.com/api/global/delayed_quotes/options/<SYM>.json — every listed series of a stock / ETF, and index
 *        options (SPX/SPXW, NDX/NDXP, RUT/RUTW, XSP, DJX, OEX as _SPX …) with bid/ask/sizes, volume, OI, IV and
 *        Greeks; 15-min delayed. History: …/charts/historical/<SYM>.json (daily OHLCV since listing).
 *        Verified Dec 2026: 200 for SPY, QQQ, AAPL, BRK.B, _SPX, _NDX, _RUT; S3 403 for unknown symbols.
 *  Yahoo query2.finance.yahoo.com/v7/finance/options/<SYM>?date=<epoch> — one expiry per call, needs the session
 *        cookie from fc.yahoo.com plus /v1/test/getcrumb. History: /v8/finance/chart/<SYM>?range=2y&interval=1d.
 *
 * Real-time feeds with the user's own keys (stored encrypted by vendorNet.cjs; read here through credentials(), never
 * sent to the page). Their chains are re-packed into one shape {spot, asOf, realtime, note, rows:[{occ, bid, ask, last,
 * volume, oi}]} and their history into the Cboe shape {data:[{date, open, high, low, close, volume}]}:
 *  Tradier  api.tradier.com (sandbox.tradier.com = delayed) /v1/markets/quotes, /options/expirations, /options/chains,
 *           /history — Bearer token. Real-time quotes with a Tradier brokerage account.
 *  Polygon  api.polygon.io (Massive) /v3/snapshot/options/<SYM|I:SPX> (paged via next_url on the same host),
 *           /v2/aggs — Bearer key. Real-time on the Options Advanced plan, else 15-min delayed.
 *  Alpaca   data.alpaca.markets /v1beta1/options/snapshots/<SYM>?feed=opra (OPRA subscription; falls back to the free
 *           "indicative" feed), /v2/stocks/<SYM>/snapshot + /bars (IEX); open interest from the trading API
 *           /v2/options/contracts. No index options on Alpaca.
 *  Schwab   api.schwabapi.com /marketdata/v1/chains (one call, every expiry in the window), /pricehistory — OAuth: app
 *           key + secret, one browser authorisation (redirect URL pasted in Settings) → 7-day refresh token. Real-time
 *           for Schwab clients. Indices as $SPX.
 *  tastytrade api.tastyworks.com /option-chains/<SYM>/nested + /market-data/by-type (100 symbols per call) — OAuth
 *           client secret + personal refresh token. Real-time for account holders; history from Cboe.
 *
 * Each call returns { source, body } with JSON text; parsing is in src/options/chain.ts.
 */

const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0 Safari/537.36';
const CBOE_HEADERS = { 'User-Agent': UA, Accept: 'application/json', Referer: 'https://www.cboe.com/', Origin: 'https://www.cboe.com' };

/** Cash-settled indices with listed options (Cboe prefixes them with "_", Yahoo with "^"). */
const INDEXES = new Set(['SPX', 'NDX', 'RUT', 'XSP', 'DJX', 'OEX', 'XEO', 'MRUT', 'XND']);
const SYMBOL_RE = /^[A-Z][A-Z.]{0,5}$/;
const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;

function cleanSymbol(s) {
  const sym = String(s ?? '').trim().toUpperCase().replace(/^[_^$]/, '');
  if (!SYMBOL_RE.test(sym)) throw new Error('bad ticker');
  return sym;
}

async function getText(url, f, { headers, label, maxBytes, timeout = 30_000 }) {
  const go = () => f(url, { headers, redirect: 'follow', signal: AbortSignal.timeout(timeout) });
  let r;
  try {
    r = await go();
  } catch {
    // One retry for a cold connection that fails before any response.
    await new Promise((res) => setTimeout(res, 400));
    r = await go();
  }
  if (r.status === 429) throw new Error(`${label}: rate-limited on this network (HTTP 429)`);
  if (r.status === 403 || r.status === 404) throw new Error(`${label}: no data for this symbol`);
  if (!r.ok) throw new Error(`${label}: HTTP ${r.status}`);
  const body = await r.text();
  if (body.length > maxBytes) throw new Error(`${label}: response too large`);
  if (/^\s*</.test(body)) throw new Error(`${label}: unexpected HTML answer`);
  return body;
}

// ── Cboe ────────────────────────────────────────────────────────────────────

const cboeKey = (sym) => (INDEXES.has(sym) ? `_${sym}` : sym);

async function cboeOptionChain(symbol, f = fetch) {
  const sym = cleanSymbol(symbol);
  const body = await getText(`https://cdn.cboe.com/api/global/delayed_quotes/options/${encodeURIComponent(cboeKey(sym))}.json`, f, {
    headers: CBOE_HEADERS,
    label: 'Cboe options',
    maxBytes: 48 * 1024 * 1024,
    timeout: 45_000,
  });
  return { source: 'cboe', body };
}

async function cboeHistory(symbol, f = fetch) {
  const sym = cleanSymbol(symbol);
  const body = await getText(`https://cdn.cboe.com/api/global/delayed_quotes/charts/historical/${encodeURIComponent(cboeKey(sym))}.json`, f, {
    headers: CBOE_HEADERS,
    label: 'Cboe history',
    maxBytes: 8 * 1024 * 1024,
  });
  // Trim to the last ~800 sessions: the page only needs a year or two for realized vol.
  try {
    const j = JSON.parse(body);
    if (Array.isArray(j.data)) j.data = j.data.slice(-800);
    return { source: 'cboe', body: JSON.stringify(j) };
  } catch {
    throw new Error('Cboe history: bad JSON');
  }
}

// ── Yahoo ───────────────────────────────────────────────────────────────────

let yahooSession; // { cookie, crumb, at }

async function yahooAuth(f, fresh = false) {
  if (!fresh && yahooSession && Date.now() - yahooSession.at < 30 * 60_000) return yahooSession;
  const r = await f('https://fc.yahoo.com/', { headers: { 'User-Agent': UA }, redirect: 'manual', signal: AbortSignal.timeout(15_000) });
  const raw = typeof r.headers.getSetCookie === 'function' ? r.headers.getSetCookie() : [r.headers.get('set-cookie') ?? ''];
  const cookie = raw
    .map((c) => String(c).split(';')[0])
    .filter((c) => /^[A-Za-z0-9_]+=/.test(c))
    .join('; ');
  if (!cookie) throw new Error('Yahoo: no session cookie');
  const c = await f('https://query2.finance.yahoo.com/v1/test/getcrumb', { headers: { 'User-Agent': UA, Cookie: cookie }, signal: AbortSignal.timeout(15_000) });
  const crumb = (await c.text()).trim();
  if (!c.ok || !crumb || crumb.length > 40 || /[<\s]/.test(crumb)) throw new Error('Yahoo: no session crumb');
  yahooSession = { cookie, crumb, at: Date.now() };
  return yahooSession;
}

async function yahooJson(path, f) {
  for (let attempt = 0; attempt < 2; attempt++) {
    const s = await yahooAuth(f, attempt > 0);
    const sep = path.includes('?') ? '&' : '?';
    const r = await f(`https://query2.finance.yahoo.com${path}${sep}crumb=${encodeURIComponent(s.crumb)}`, {
      headers: { 'User-Agent': UA, Cookie: s.cookie, Accept: 'application/json' },
      signal: AbortSignal.timeout(30_000),
    });
    if (r.status === 401 || r.status === 403) continue; // stale crumb: re-auth once
    if (r.status === 429) throw new Error('Yahoo: rate-limited on this network (HTTP 429)');
    if (!r.ok) throw new Error(`Yahoo: HTTP ${r.status}`);
    const t = await r.text();
    if (t.length > 8 * 1024 * 1024) throw new Error('Yahoo: response too large');
    return JSON.parse(t);
  }
  throw new Error('Yahoo: not authorized');
}

const yahooKey = (sym) => (INDEXES.has(sym) ? `^${sym}` : sym.replace('.', '-'));

/** Every expiry up to `toDate` (max 40), fetched 4 at a time. */
async function yahooOptionChain(symbol, fromDate, toDate, f = fetch) {
  const sym = cleanSymbol(symbol);
  if (!DATE_RE.test(String(fromDate)) || !DATE_RE.test(String(toDate))) throw new Error('bad option-chain dates');
  const key = encodeURIComponent(yahooKey(sym));
  const first = await yahooJson(`/v7/finance/options/${key}`, f);
  const res = first?.optionChain?.result?.[0];
  if (!res || !Array.isArray(res.expirationDates) || !res.expirationDates.length) throw new Error(`Yahoo has no listed options for ${sym}`);
  const lo = Date.parse(`${fromDate}T00:00:00Z`) / 1000;
  const hi = Date.parse(`${toDate}T23:59:59Z`) / 1000;
  const dates = res.expirationDates.filter((d) => Number.isFinite(d) && d >= lo && d <= hi).slice(0, 40);
  const chains = [];
  if (res.options?.[0] && dates.includes(res.options[0].expirationDate)) chains.push(res.options[0]);
  const todo = dates.filter((d) => !chains.some((c) => c.expirationDate === d));
  for (let i = 0; i < todo.length; i += 4) {
    const part = await Promise.all(
      todo.slice(i, i + 4).map((d) =>
        yahooJson(`/v7/finance/options/${key}?date=${d}`, f).then(
          (j) => j?.optionChain?.result?.[0]?.options?.[0],
          () => undefined,
        ),
      ),
    );
    for (const p of part) if (p) chains.push(p);
  }
  return { source: 'yahoo', body: JSON.stringify({ quote: res.quote ?? {}, chains }) };
}

async function yahooHistory(symbol, f = fetch) {
  const sym = cleanSymbol(symbol);
  const j = await yahooJson(`/v8/finance/chart/${encodeURIComponent(yahooKey(sym))}?range=2y&interval=1d`, f);
  return { source: 'yahoo', body: JSON.stringify(j) };
}

// ── Keyed real-time feeds ───────────────────────────────────────────────────

const arr = (x) => (Array.isArray(x) ? x : x == null ? [] : [x]);
const numOr = (v) => (typeof v === 'number' && Number.isFinite(v) ? v : typeof v === 'string' && v.trim() !== '' && Number.isFinite(Number(v)) ? Number(v) : undefined);
const pos = (v) => {
  const n = numOr(v);
  return n !== undefined && n > 0 ? n : undefined;
};

async function getJson(url, f, headers, label, maxBytes = 16 * 1024 * 1024) {
  let r;
  try {
    r = await f(url, { headers: { Accept: 'application/json', 'User-Agent': 'TradeMax', ...headers }, redirect: 'error', signal: AbortSignal.timeout(30_000) });
  } catch (e) {
    throw new Error(`${label}: network error`);
  }
  if (r.status === 401) throw new Error(`${label}: key rejected (HTTP 401) — check it in Option → Settings`);
  if (r.status === 403) {
    const e = new Error(`${label}: not included in your plan (HTTP 403)`);
    e.code = 403;
    throw e;
  }
  if (r.status === 429) throw new Error(`${label}: rate limit reached (HTTP 429)`);
  if (!r.ok) throw new Error(`${label}: HTTP ${r.status}`);
  const t = await r.text();
  if (t.length > maxBytes) throw new Error(`${label}: response too large`);
  try {
    return JSON.parse(t);
  } catch {
    throw new Error(`${label}: bad JSON`);
  }
}

function needKey(creds, vendor, name, label) {
  const c = creds && creds(vendor);
  if (!c || !c.has(name)) throw new Error(`${label}: add your key in Option → Settings → Data feeds`);
  return c;
}

const histBody = (rows) => JSON.stringify({ data: rows });
const dayOf = (ms) => new Date(ms).toISOString().slice(0, 10);

// Tradier
async function tradierFeed(kind, sym, fromDate, toDate, f, creds) {
  const c = needKey(creds, 'tradier', 'token', 'Tradier');
  const sandbox = c.fields.environment === 'sandbox';
  const base = sandbox ? 'https://sandbox.tradier.com' : 'https://api.tradier.com';
  const H = { Authorization: `Bearer ${c.secret('token')}` };
  const s = encodeURIComponent(sym);
  if (kind === 'history') {
    const j = await getJson(`${base}/v1/markets/history?symbol=${s}&interval=daily&start=${fromDate}&end=${toDate}`, f, H, 'Tradier history');
    return { source: 'tradier', body: histBody(arr(j?.history?.day)) };
  }
  const q = await getJson(`${base}/v1/markets/quotes?symbols=${s}`, f, H, 'Tradier quote');
  const quote = arr(q?.quotes?.quote)[0];
  if (!quote) throw new Error(`Tradier has no quote for ${sym}`);
  const ex = await getJson(`${base}/v1/markets/options/expirations?symbol=${s}&includeAllRoots=true`, f, H, 'Tradier expirations');
  const dates = arr(ex?.expirations?.date).filter((d) => DATE_RE.test(String(d)) && d >= fromDate && d <= toDate).slice(0, 40);
  if (!dates.length) throw new Error(`Tradier has no listed options for ${sym}`);
  const rows = [];
  for (let i = 0; i < dates.length; i += 4) {
    const parts = await Promise.all(dates.slice(i, i + 4).map((d) => getJson(`${base}/v1/markets/options/chains?symbol=${s}&expiration=${d}&greeks=false`, f, H, 'Tradier chain')));
    for (const p of parts)
      for (const o of arr(p?.options?.option))
        rows.push({ occ: String(o.symbol ?? ''), bid: numOr(o.bid), ask: numOr(o.ask), last: pos(o.last), volume: numOr(o.volume) ?? 0, oi: numOr(o.open_interest) ?? 0 });
  }
  const spot = pos(quote.last) ?? pos(quote.close) ?? pos(quote.prevclose);
  return {
    source: 'tradier',
    body: JSON.stringify({ spot, asOf: numOr(quote.trade_date) ?? Date.now(), realtime: !sandbox, note: sandbox ? 'Tradier sandbox (delayed)' : 'Tradier (real-time with a brokerage account)', rows }),
  };
}

// Polygon / Massive
async function polygonFeed(kind, sym, fromDate, toDate, f, creds) {
  const c = needKey(creds, 'polygon', 'apiKey', 'Polygon');
  const H = { Authorization: `Bearer ${c.secret('apiKey')}` };
  const und = INDEXES.has(sym) ? `I:${sym}` : sym;
  const base = 'https://api.polygon.io';
  if (kind === 'history') {
    const j = await getJson(`${base}/v2/aggs/ticker/${encodeURIComponent(und)}/range/1/day/${fromDate}/${toDate}?adjusted=true&sort=asc&limit=1000`, f, H, 'Polygon history');
    return { source: 'polygon', body: histBody(arr(j?.results).map((b) => ({ date: dayOf(b.t), open: b.o, high: b.h, low: b.l, close: b.c, volume: b.v }))) };
  }
  let url = `${base}/v3/snapshot/options/${encodeURIComponent(und)}?expiration_date.gte=${fromDate}&expiration_date.lte=${toDate}&limit=250`;
  const rows = [];
  let spot;
  let asOf;
  let delayed = false;
  for (let page = 0; url && page < 80; page++) {
    const j = await getJson(url, f, H, 'Polygon options');
    for (const o of arr(j?.results)) {
      const occ = String(o?.details?.ticker ?? '').replace(/^O:/, '');
      const lq = o.last_quote || {};
      if (lq.timeframe === 'DELAYED') delayed = true;
      rows.push({ occ, bid: numOr(lq.bid), ask: numOr(lq.ask), last: pos(o.last_trade?.price), volume: numOr(o.day?.volume) ?? 0, oi: numOr(o.open_interest) ?? 0 });
      const u = o.underlying_asset || {};
      if (spot === undefined && pos(u.price)) {
        spot = pos(u.price);
        if (numOr(u.last_updated)) asOf = Math.round(numOr(u.last_updated) / 1e6);
      }
    }
    const next = typeof j?.next_url === 'string' ? j.next_url : '';
    url = next && new URL(next).hostname === 'api.polygon.io' ? next : '';
  }
  if (!rows.length) throw new Error(`Polygon has no listed options for ${sym} (or not in your plan)`);
  if (spot === undefined) {
    const p = await getJson(`${base}/v2/aggs/ticker/${encodeURIComponent(und)}/prev?adjusted=true`, f, H, 'Polygon price').catch(() => undefined);
    spot = pos(arr(p?.results)[0]?.c);
  }
  return { source: 'polygon', body: JSON.stringify({ spot, asOf: asOf ?? Date.now(), realtime: !delayed, note: delayed ? 'Polygon (15-min delayed on this plan)' : 'Polygon (real-time)', rows }) };
}

// Alpaca
async function alpacaFeed(kind, sym, fromDate, toDate, f, creds) {
  const c = needKey(creds, 'alpaca', 'keyId', 'Alpaca');
  if (!c.has('secretKey')) throw new Error('Alpaca: add your secret key in Option → Settings → Data feeds');
  if (INDEXES.has(sym)) throw new Error('Alpaca has no index options — pick Cboe, Tradier or Polygon for ' + sym);
  const H = { 'APCA-API-KEY-ID': c.secret('keyId'), 'APCA-API-SECRET-KEY': c.secret('secretKey') };
  const data = 'https://data.alpaca.markets';
  const s = encodeURIComponent(sym);
  if (kind === 'history') {
    const j = await getJson(`${data}/v2/stocks/${s}/bars?timeframe=1Day&start=${fromDate}&end=${toDate}&limit=1000&feed=iex&adjustment=all`, f, H, 'Alpaca history');
    return { source: 'alpaca', body: histBody(arr(j?.bars).map((b) => ({ date: String(b.t).slice(0, 10), open: b.o, high: b.h, low: b.l, close: b.c, volume: b.v }))) };
  }
  const snapAll = async (feed) => {
    const out = {};
    let token = '';
    for (let page = 0; page < 40; page++) {
      const j = await getJson(`${data}/v1beta1/options/snapshots/${s}?feed=${feed}&limit=1000&expiration_date_gte=${fromDate}&expiration_date_lte=${toDate}${token ? `&page_token=${encodeURIComponent(token)}` : ''}`, f, H, 'Alpaca options');
      Object.assign(out, j?.snapshots || {});
      token = typeof j?.next_page_token === 'string' ? j.next_page_token : '';
      if (!token) break;
    }
    return out;
  };
  let feed = 'opra';
  let snaps;
  try {
    snaps = await snapAll('opra');
  } catch (e) {
    if (e && e.code !== 403) throw e;
    feed = 'indicative';
    snaps = await snapAll('indicative');
  }
  // Open interest is not in the snapshots: the trading API's contract list carries it (best effort).
  const oi = new Map();
  try {
    const tbase = c.fields.environment === 'live' ? 'https://api.alpaca.markets' : 'https://paper-api.alpaca.markets';
    let token = '';
    for (let page = 0; page < 20; page++) {
      const j = await getJson(`${tbase}/v2/options/contracts?underlying_symbols=${s}&expiration_date_gte=${fromDate}&expiration_date_lte=${toDate}&limit=10000${token ? `&page_token=${encodeURIComponent(token)}` : ''}`, f, H, 'Alpaca contracts');
      for (const k of arr(j?.option_contracts)) if (k && k.symbol) oi.set(String(k.symbol), numOr(k.open_interest) ?? 0);
      token = typeof j?.next_page_token === 'string' ? j.next_page_token : '';
      if (!token) break;
    }
  } catch {
    /* OI stays 0 */
  }
  const rows = Object.entries(snaps).map(([occ, v]) => ({ occ, bid: numOr(v?.latestQuote?.bp), ask: numOr(v?.latestQuote?.ap), last: pos(v?.latestTrade?.p), volume: numOr(v?.dailyBar?.v) ?? 0, oi: oi.get(occ) ?? 0 }));
  if (!rows.length) throw new Error(`Alpaca has no listed options for ${sym}`);
  const st = await getJson(`${data}/v2/stocks/${s}/snapshot?feed=iex`, f, H, 'Alpaca price').catch(() => undefined);
  const spot = pos(st?.latestTrade?.p) ?? pos(st?.dailyBar?.c) ?? pos(st?.prevDailyBar?.c);
  const asOf = st?.latestTrade?.t ? Date.parse(st.latestTrade.t) : Date.now();
  return {
    source: 'alpaca',
    body: JSON.stringify({ spot, asOf, realtime: feed === 'opra', note: feed === 'opra' ? 'Alpaca OPRA (real-time)' : 'Alpaca indicative (free; not the OPRA NBBO)', rows }),
  };
}

// ── OAuth brokers: Schwab and tastytrade ────────────────────────────────────
// Access tokens are short-lived (Schwab 30 min, tastytrade 15 min): cached in memory per refresh token, never stored.
const tokenCache = new Map();
const cacheKey = (vendor, s) => vendor + ':' + require('crypto').createHash('sha256').update(String(s)).digest('hex').slice(0, 16);

async function postToken(url, f, headers, body, label) {
  let r;
  try {
    r = await f(url, { method: 'POST', headers: { Accept: 'application/json', 'User-Agent': 'TradeMax', ...headers }, body, redirect: 'error', signal: AbortSignal.timeout(30_000) });
  } catch {
    throw new Error(`${label}: network error`);
  }
  const t = await r.text();
  let j;
  try {
    j = JSON.parse(t);
  } catch {
    j = undefined;
  }
  if (!r.ok || !j || typeof j.access_token !== 'string') {
    const why = j && (j.error_description || j.error || (j.error && j.error.message));
    const e = new Error(`${label}: sign-in refused (HTTP ${r.status}${why ? ` — ${String(why).slice(0, 120)}` : ''})`);
    e.code = r.status;
    throw e;
  }
  return j;
}

/** The `code` of a pasted Schwab redirect URL (https://127.0.0.1/?code=…%40&session=…), or the bare code. */
function schwabCode(pasted) {
  const s = String(pasted || '').trim();
  try {
    const u = new URL(s);
    const c = u.searchParams.get('code');
    if (c) return c;
  } catch {
    /* not a URL */
  }
  return s.includes('code=') ? decodeURIComponent(s.split('code=')[1].split('&')[0]) : s;
}

// Schwab Trader API (developer.schwab.com): app key + secret; the user authorises once in their own browser and pastes
// the redirect URL back (Option → Settings); the code is exchanged here for a 7-day refresh token, stored encrypted.
const SCHWAB = 'https://api.schwabapi.com';
async function schwabAccess(c, f) {
  if (!c.has('appKey') || !c.has('appSecret')) throw new Error('Schwab: add your app key and secret in Option → Settings → Data feeds');
  const basic = 'Basic ' + Buffer.from(`${c.secret('appKey')}:${c.secret('appSecret')}`).toString('base64');
  const form = { Authorization: basic, 'Content-Type': 'application/x-www-form-urlencoded' };
  if (c.has('authUrl')) {
    const code = schwabCode(c.secret('authUrl'));
    const redirect = String(c.fields.callback || 'https://127.0.0.1');
    const j = await postToken(`${SCHWAB}/v1/oauth/token`, f, form, new URLSearchParams({ grant_type: 'authorization_code', code, redirect_uri: redirect }).toString(), 'Schwab authorisation');
    if (typeof j.refresh_token !== 'string') throw new Error('Schwab authorisation: no refresh token returned');
    if (c.update) await c.update({ refreshToken: j.refresh_token, authUrl: null, authorizedAt: Date.now() });
    tokenCache.set(cacheKey('schwab', j.refresh_token), { token: j.access_token, exp: Date.now() + (Number(j.expires_in) || 1800) * 1000 - 60_000 });
    return j.access_token;
  }
  if (!c.has('refreshToken')) throw new Error('Schwab: authorise TradeMax once in Option → Settings → Data feeds (paste the redirect URL)');
  const refresh = c.secret('refreshToken');
  const k = cacheKey('schwab', refresh);
  const hit = tokenCache.get(k);
  if (hit && hit.exp > Date.now()) return hit.token;
  let j;
  try {
    j = await postToken(`${SCHWAB}/v1/oauth/token`, f, form, new URLSearchParams({ grant_type: 'refresh_token', refresh_token: refresh }).toString(), 'Schwab');
  } catch (e) {
    if (e && (e.code === 400 || e.code === 401)) throw new Error('Schwab: sign-in expired (refresh tokens last 7 days) — authorise again in Option → Settings → Data feeds');
    throw e;
  }
  if (typeof j.refresh_token === 'string' && j.refresh_token !== refresh && c.update) await c.update({ refreshToken: j.refresh_token });
  tokenCache.set(k, { token: j.access_token, exp: Date.now() + (Number(j.expires_in) || 1800) * 1000 - 60_000 });
  return j.access_token;
}

async function schwabFeed(kind, sym, fromDate, toDate, f, creds) {
  const c = needKey(creds, 'schwab', 'appKey', 'Schwab');
  const H = { Authorization: `Bearer ${await schwabAccess(c, f)}` };
  const s = encodeURIComponent(INDEXES.has(sym) ? `$${sym}` : sym);
  if (kind === 'history') {
    const j = await getJson(`${SCHWAB}/marketdata/v1/pricehistory?symbol=${s}&periodType=year&period=2&frequencyType=daily&frequency=1`, f, H, 'Schwab history');
    return { source: 'schwab', body: histBody(arr(j?.candles).map((b) => ({ date: dayOf(numOr(b.datetime) ?? 0), open: b.open, high: b.high, low: b.low, close: b.close, volume: b.volume }))) };
  }
  const j = await getJson(`${SCHWAB}/marketdata/v1/chains?symbol=${s}&contractType=ALL&strategy=SINGLE&range=ALL&includeUnderlyingQuote=true&fromDate=${fromDate}&toDate=${toDate}`, f, H, 'Schwab chain', 48 * 1024 * 1024);
  const rows = [];
  for (const m of [j?.callExpDateMap, j?.putExpDateMap])
    for (const byStrike of Object.values(m || {}))
      for (const list of Object.values(byStrike || {}))
        for (const o of arr(list)) {
          const occ = String(o?.symbol ?? '').replace(/\s+/g, '');
          if (occ) rows.push({ occ, bid: numOr(o.bid), ask: numOr(o.ask), last: pos(o.last), volume: numOr(o.totalVolume) ?? 0, oi: numOr(o.openInterest) ?? 0 });
        }
  if (!rows.length) throw new Error(`Schwab has no listed options for ${sym}`);
  const u = j?.underlying || {};
  const spot = pos(u.last) ?? pos(u.mark) ?? pos(j?.underlyingPrice) ?? pos(u.close);
  const delayed = !!(j?.isDelayed || u.delayed);
  return { source: 'schwab', body: JSON.stringify({ spot, asOf: numOr(u.quoteTime) ?? Date.now(), realtime: !delayed, note: delayed ? 'Schwab (delayed)' : 'Schwab (real-time)', rows }) };
}

// tastytrade open API (developer.tastytrade.com): OAuth client secret + personal-grant refresh token (no password).
const TASTY = 'https://api.tastyworks.com';
async function tastyAccess(c, f) {
  if (!c.has('clientSecret') || !c.has('refreshToken')) throw new Error('tastytrade: add your OAuth client secret and refresh token in Option → Settings → Data feeds');
  const refresh = c.secret('refreshToken');
  const k = cacheKey('tastytrade', refresh);
  const hit = tokenCache.get(k);
  if (hit && hit.exp > Date.now()) return hit.token;
  const j = await postToken(`${TASTY}/oauth/token`, f, { 'Content-Type': 'application/json' }, JSON.stringify({ grant_type: 'refresh_token', refresh_token: refresh, client_secret: c.secret('clientSecret') }), 'tastytrade');
  tokenCache.set(k, { token: j.access_token, exp: Date.now() + (Number(j.expires_in) || 900) * 1000 - 60_000 });
  return j.access_token;
}

async function tastyFeed(kind, sym, fromDate, toDate, f, creds) {
  const c = needKey(creds, 'tastytrade', 'refreshToken', 'tastytrade');
  // tastytrade serves daily candles only over its DXLink stream: history comes from the free Cboe file.
  if (kind === 'history') return { source: 'tastytrade', body: (await cboeHistory(sym, f)).body };
  const H = { Authorization: `Bearer ${await tastyAccess(c, f)}`, 'User-Agent': 'TradeMax/1.0' };
  const isIdx = INDEXES.has(sym);
  const qu = await getJson(`${TASTY}/market-data/by-type?${isIdx ? 'index' : 'equity'}=${encodeURIComponent(sym)}`, f, H, 'tastytrade quote');
  const q = arr(qu?.data?.items)[0] || {};
  const spot = pos(q.last) ?? pos(q.mark) ?? pos(q.mid) ?? pos(q['prev-close']);
  if (!spot) throw new Error(`tastytrade has no quote for ${sym}`);
  const ch = await getJson(`${TASTY}/option-chains/${encodeURIComponent(sym)}/nested`, f, H, 'tastytrade chain');
  const syms = [];
  for (const it of arr(ch?.data?.items))
    for (const e of arr(it?.expirations)) {
      const d = String(e?.['expiration-date'] ?? '');
      if (!DATE_RE.test(d) || d < fromDate || d > toDate) continue;
      for (const k of arr(e?.strikes)) {
        const K = numOr(k?.['strike-price']);
        if (!(K > spot * 0.6 && K < spot * 1.6)) continue;
        for (const x of [k.call, k.put]) if (typeof x === 'string' && x) syms.push(x);
      }
    }
  if (!syms.length) throw new Error(`tastytrade has no listed options for ${sym} in this window`);
  const list = syms.slice(0, 6000);
  const rows = [];
  for (let i = 0; i < list.length; i += 400) {
    const batches = [];
    for (let b = i; b < Math.min(list.length, i + 400); b += 100)
      batches.push(getJson(`${TASTY}/market-data/by-type?${list.slice(b, b + 100).map((s) => `equity-option=${encodeURIComponent(s)}`).join('&')}`, f, H, 'tastytrade quotes'));
    for (const p of await Promise.all(batches))
      for (const o of arr(p?.data?.items)) {
        const occ = String(o?.symbol ?? '').replace(/\s+/g, '');
        if (occ) rows.push({ occ, bid: numOr(o.bid), ask: numOr(o.ask), last: pos(o.last), volume: numOr(o.volume) ?? 0, oi: numOr(o['open-interest']) ?? 0 });
      }
  }
  if (!rows.length) throw new Error('tastytrade returned no option quotes');
  const t = Date.parse(String(q['updated-at'] ?? ''));
  return { source: 'tastytrade', body: JSON.stringify({ spot, asOf: Number.isFinite(t) ? t : Date.now(), realtime: true, note: 'tastytrade (real-time for account holders)', rows }) };
}

// ── Dispatch ────────────────────────────────────────────────────────────────

const SOURCES = ['cboe', 'yahoo', 'tradier', 'polygon', 'alpaca', 'schwab', 'tastytrade'];

/**
 * kind 'chain' | 'history'. `creds(vendor)` = vendorNet.credentials (main process only) for the keyed feeds.
 */
async function optionsFeed(source, kind, symbol, fromDate, toDate, f = fetch, creds) {
  const src = String(source);
  if (!SOURCES.includes(src)) throw new Error('unknown options source');
  if (kind !== 'chain' && kind !== 'history') throw new Error('unknown options request');
  if (src === 'cboe') return kind === 'chain' ? cboeOptionChain(symbol, f) : cboeHistory(symbol, f);
  if (src === 'yahoo') return kind === 'chain' ? yahooOptionChain(symbol, fromDate, toDate, f) : yahooHistory(symbol, f);
  const sym = cleanSymbol(symbol);
  if (!DATE_RE.test(String(fromDate)) || !DATE_RE.test(String(toDate))) throw new Error('bad dates');
  if (src === 'tradier') return tradierFeed(kind, sym, fromDate, toDate, f, creds);
  if (src === 'polygon') return polygonFeed(kind, sym, fromDate, toDate, f, creds);
  if (src === 'schwab') return schwabFeed(kind, sym, fromDate, toDate, f, creds);
  if (src === 'tastytrade') return tastyFeed(kind, sym, fromDate, toDate, f, creds);
  return alpacaFeed(kind, sym, fromDate, toDate, f, creds);
}

module.exports = { schwabCode, optionsFeed, cboeOptionChain, cboeHistory, yahooOptionChain, yahooHistory, INDEXES, cleanSymbol, SOURCES };
