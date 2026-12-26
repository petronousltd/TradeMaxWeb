// Extra crypto venues through CCXT (MIT, github.com/ccxt/ccxt): public trades (with the taker side), order book,
// symbol lists and OHLCV for exchanges TradeMax has no native feed for. CCXT's REST calls are CORS-blocked in a
// page, so everything runs here in the main process and only plain arrays reach the renderer:
//   ccxt-start {sid, exchange, symbol}  → 'ccxt-data' events {sid, k:'trades', t:[[ts, price, size, ±1]]}
//                                                             {sid, k:'book', ts, bids:[[p, s]], asks:[[p, s]]}
//                                                             {sid, k:'market', symbol, tick, spot}
//                                                             {sid, k:'status', s, d}
//   ccxt-stop {sid} · ccxt-symbols {exchange} · ccxt-ohlcv {exchange, symbol, tfMs, limit}
//   ccxt-trades {exchange, symbol, since, maxTrades, deadlineMs} → recent real trades, newest page first, walked back
//     with CCXT's `until` while the venue supports it (contiguous: it stops at the first page that does not go back)
// Public endpoints only — no keys, no orders. Contract markets report sizes in contracts: every size and volume is
// multiplied by the market's contractSize so the feed speaks base units like the native feeds. Inverse contracts
// (market.inverse: BitMEX XBTUSD, coin-margined swaps) have a contractSize in QUOTE units (e.g. 100 USD), so their
// contracts × contractSize is USD and is divided by the price to get coins.

/** Exchanges evaluated live for real trade sides + WebSocket trades and book (docs/research/CCXT_Exchange_Evaluation.md). */
const VENUES = {
  gate: ['BTC/USDT:USDT', 'BTC/USDT'],
  mexc: ['BTC/USDT:USDT', 'BTC/USDT'],
  htx: ['BTC/USDT:USDT', 'BTC/USDT'],
  kucoin: ['BTC/USDT'],
  kucoinfutures: ['BTC/USDT:USDT'],
  cryptocom: ['BTC/USD:USD', 'BTC/USDT'],
  bingx: ['BTC/USDT:USDT', 'BTC/USDT'],
  dydx: ['BTC/USD:USDC', 'BTC/USDC:USDC'],
  lighter: ['BTC/USDC:USDC'],
  aster: ['BTC/USDT:USDT'],
  apex: ['BTC/USDT:USDT'],
  backpack: ['BTC/USDC:USDC', 'BTC/USDC'],
  upbit: ['BTC/KRW', 'BTC/USDT'],
  bithumb: ['BTC/KRW'],
  coinone: ['BTC/KRW'],
  coincheck: ['BTC/JPY'],
  bitvavo: ['BTC/EUR'],
  gemini: ['BTC/USD', 'BTC/USDC:USDC'],
  // Kraken spot, for its fiat currency pairs (real exchange trades on forex pairs); the symbol list shows only those.
  kraken: ['EUR/USD'],
};
const FIAT = new Set(['USD', 'EUR', 'GBP', 'JPY', 'CHF', 'CAD', 'AUD', 'NZD', 'SGD', 'HKD', 'MXN', 'BRL', 'ZAR', 'TRY', 'PLN', 'SEK', 'NOK', 'DKK']);
/** Venues added for forex: their symbol list is limited to fiat/fiat pairs. */
const FX_ONLY = new Set(['kraken']);
/** Load only the market types TradeMax streams (Gate's full list — options, dated futures — takes ~20 s). */
const OPTIONS = {
  gate: { fetchMarkets: { types: ['spot', 'swap'] } },
  htx: { fetchMarkets: { types: { spot: true, linear: true, inverse: false } } },
};
// ── DNS ──
// CCXT runs on Node, which always asks the operating system's DNS — Tools → Network → Secure DNS only configures
// Chromium's resolver. Some networks answer "not found" for exchange domains (e.g. api.kraken.com), so when the
// system lookup fails, the name is resolved again through Chromium (DNS-over-HTTPS when Secure DNS is on). The
// connection still goes directly to the exchange: no proxy, no VPN.
const dns = require('node:dns');
/** Set by registerCcxt in the desktop app (Electron's net.resolveHost). */
let chromeResolve;
const DNS_FAIL = /ENOTFOUND|EAI_AGAIN|EAI_NONAME|getaddrinfo/i;
function lookup(hostname, options, cb) {
  if (typeof options === 'function') {
    cb = options;
    options = {};
  }
  dns.lookup(hostname, options, (err, address, family) => {
    if (!err || !chromeResolve || !DNS_FAIL.test(err.code || err.message || '')) return cb(err, address, family);
    chromeResolve(hostname).then(
      (r) => {
        const list = (r && r.endpoints ? r.endpoints : []).filter((e) => e.address).map((e) => ({ address: e.address, family: e.family === 'ipv6' ? 6 : 4 }));
        const want = options && options.family ? list.filter((e) => e.family === options.family) : list;
        if (!want.length) return cb(err);
        if (options && options.all) cb(null, want);
        else cb(null, want[0].address, want[0].family);
      },
      () => cb(err),
    );
  });
}
/** Error text, with the way out when the network's DNS cannot find the exchange. */
function errText(e) {
  const msg = String((e && e.message) || e);
  return DNS_FAIL.test(msg)
    ? `${msg.slice(0, 120)} — this network's DNS cannot find the exchange. Turn on Secure DNS in Tools → Network (DNS-over-HTTPS; direct connection, no proxy).`
    : msg;
}

const make = (id, Cls) => {
  // REST: undici agent with our lookup; WebSocket: `lookup` is passed through to Node's https request.
  const ex = new Cls({ enableRateLimit: true, timeout: 20_000, options: { ...(OPTIONS[id] || {}), ws: { options: { lookup } } } });
  const base = ex.getDispatcherOptions.bind(ex);
  ex.getDispatcherOptions = (plain = false) => {
    const o = base(plain);
    if (plain) o.connect = { ...(o.connect || {}), lookup };
    return o;
  };
  return ex;
};
const TF = { 60e3: '1m', 180e3: '3m', 300e3: '5m', 900e3: '15m', 1800e3: '30m', 3600e3: '1h', 7200e3: '2h', 14400e3: '4h', 21600e3: '6h', 43200e3: '12h', 86400e3: '1d' };
const BOOK_LEVELS = 200;
/** Book depth to request where the venue's default is shallow (Kraken: 10 a side). */
const BOOK_LIMIT = { kraken: 100 };
const BOOK_MIN_GAP_MS = 100;

let ccxtLib;
/** CCXT's ESM build: its CommonJS build require()s ESM-only dependencies, which Electron's Node 20 cannot load. */
const lib = async () => (ccxtLib ??= await import('ccxt').then((m) => m.default ?? m));
const rest = new Map();
const subs = new Map();
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function restFor(id) {
  let ex = rest.get(id);
  if (!ex) rest.set(id, (ex = make(id, (await lib())[id])));
  return ex;
}

/** CCXT unified symbol for what the user typed: exact, case-folded, exchange id, or compact BASEQUOTE (perp first). */
function resolveSymbol(markets, raw) {
  const s = String(raw || '').trim();
  if (markets[s]) return s;
  const up = s.toUpperCase();
  if (markets[up]) return up;
  const list = Object.values(markets).filter((m) => m.active !== false && (m.spot || m.swap));
  const byId = list.find((m) => String(m.id).toUpperCase() === up);
  if (byId) return byId.symbol;
  const compact = up.replace(/[^A-Z0-9]/g, '');
  const hits = list.filter((m) => `${m.base}${m.quote}`.toUpperCase() === compact || `${m.base}${m.settle ?? m.quote}`.toUpperCase() === compact);
  hits.sort((a, b) => Number(!!b.swap) - Number(!!a.swap));
  return hits[0]?.symbol;
}

async function marketFor(id, raw) {
  const ex = await restFor(id);
  const markets = await ex.loadMarkets();
  const symbol = raw ? resolveSymbol(markets, raw) : VENUES[id].find((s) => markets[s] && markets[s].active !== false);
  if (!symbol) throw new Error(`${ex.name} has no market "${raw}"`);
  return { ex, symbol, market: markets[symbol] };
}

const contractSize = (m) => (m && m.contract && Number(m.contractSize) > 0 ? Number(m.contractSize) : 1);
/** Inverse contract: sizes × contractSize are quote currency (USD), not coins. */
const isInverse = (m) => !!(m && m.contract && m.inverse);

/** CCXT trade → [ts, price, base size, +1 buy / -1 sell] (undefined without a side or price). */
function wireTrade(t, cs, inverse = false) {
  const side = t.side === 'buy' ? 1 : t.side === 'sell' ? -1 : 0;
  const price = Number(t.price);
  const size = (Number(t.amount) * cs) / (inverse ? price : 1);
  if (!side || !(price > 0) || !(size > 0) || !(t.timestamp > 0)) return undefined;
  return [t.timestamp, price, size, side];
}

function wireBook(b, cs, inverse = false) {
  const side = (rows) => rows.slice(0, BOOK_LEVELS).map((r) => [Number(r[0]), (Number(r[1]) * cs) / (inverse ? Number(r[0]) : 1)]);
  return { ts: b.timestamp || Date.now(), bids: side(b.bids || []), asks: side(b.asks || []) };
}

/** OHLCV rows of `nativeMs` → candles of tfMs (base-unit volume; inverse: USD volume / typical price, approximate). */
function aggregateOhlcv(rows, tfMs, cs, inverse = false) {
  const out = [];
  for (const k of rows) {
    const t = Math.floor(k[0] / tfMs) * tfMs;
    const v = (Number(k[5]) * cs) / (inverse ? (Number(k[2]) + Number(k[3]) + Number(k[4])) / 3 : 1);
    const last = out[out.length - 1];
    if (last && last.t === t) {
      last.h = Math.max(last.h, k[2]);
      last.l = Math.min(last.l, k[3]);
      last.c = k[4];
      last.v += v;
    } else out.push({ t, o: k[1], h: k[2], l: k[3], c: k[4], v });
  }
  return out;
}

/** Candles of tfMs: the exchange's own timeframe, or the largest supported one that divides it, aggregated. */
async function ohlcv(id, raw, tfMs, limit) {
  const { ex, symbol, market } = await marketFor(id, raw);
  const has = ex.timeframes || TF;
  const native = Object.keys(TF)
    .map(Number)
    .sort((a, b) => b - a)
    .find((ms) => ms <= tfMs && tfMs % ms === 0 && has[TF[ms]] !== undefined);
  if (!native) throw new Error(`${ex.name} has no candles for this timeframe`);
  const want = Math.min(1000, Math.ceil((limit * tfMs) / native));
  let rows;
  try {
    rows = await ex.fetchOHLCV(symbol, TF[native], undefined, want);
  } catch (e) {
    if (want <= 200) throw e;
    rows = await ex.fetchOHLCV(symbol, TF[native], undefined, 200);
  }
  // Kraken serves only its last 720 candles: older ones come from the local FX archive.
  if (id === 'kraken' && fxDir) rows = mergeRows(readArchive(symbol, TF[native]), rows).slice(-Math.max(want, rows.length));
  return { symbol, candles: aggregateOhlcv(rows, tfMs, contractSize(market), isInverse(market)) };
}

// ── Kraken FX candle archive ─────────────────────────────────────────────────
// Kraken's OHLC endpoint returns only the last 720 candles of a timeframe, so forex history on Kraken stays short.
// The desktop app saves those candles every 6 hours into userData/fx-archive/<PAIR>_<tf>.json ({ rows: [[t,o,h,l,c,v]] },
// t in ms), so the history grows day by day; charts and later studies read the merged archive.
const FX_PAIRS = ['EUR/USD', 'GBP/USD', 'USD/JPY', 'USD/CHF', 'USD/CAD', 'AUD/USD', 'EUR/GBP', 'EUR/JPY', 'EUR/CHF', 'EUR/CAD', 'EUR/AUD', 'AUD/JPY'];
const FX_TFS = ['5m', '15m', '1h', '4h'];
let fxDir;
let fxTimer;
const archiveFile = (pair, tf) => require('node:path').join(fxDir, `${pair.replace('/', '')}_${tf}.json`);
function readArchive(pair, tf) {
  try {
    return JSON.parse(require('node:fs').readFileSync(archiveFile(pair, tf), 'utf8')).rows || [];
  } catch {
    return [];
  }
}
/** Rows by open time; the newer source wins for the same candle (the last one may have been still forming). */
function mergeRows(older, newer) {
  const m = new Map();
  for (const r of older) m.set(r[0], r);
  for (const r of newer) m.set(r[0], r);
  return [...m.values()].sort((a, b) => a[0] - b[0]);
}
async function archiveFx() {
  const fs = require('node:fs');
  const ex = await restFor('kraken');
  for (const pair of FX_PAIRS)
    for (const tf of FX_TFS) {
      try {
        const rows = await ex.fetchOHLCV(pair, tf, undefined, 720);
        if (!rows.length) continue;
        const merged = mergeRows(readArchive(pair, tf), rows.slice(0, -1)); // the last candle is still forming
        const f = archiveFile(pair, tf);
        fs.writeFileSync(`${f}.tmp`, JSON.stringify({ pair, tf, rows: merged }));
        fs.renameSync(`${f}.tmp`, f);
      } catch {
        /* offline / rate limited: next round */
      }
    }
}
/** Starts the archive: first save a minute after start, then every 6 hours. */
function startFxArchive(dir) {
  fxDir = dir;
  require('node:fs').mkdirSync(dir, { recursive: true });
  clearInterval(fxTimer);
  setTimeout(() => void archiveFx(), 60_000);
  fxTimer = setInterval(() => void archiveFx(), 6 * 3_600_000);
}

async function symbols(id) {
  const ex = await restFor(id);
  const markets = await ex.loadMarkets();
  let tickers = {};
  try {
    tickers = await Promise.race([ex.fetchTickers(), sleep(15_000).then(() => ({}))]);
  } catch {
    /* list without volumes */
  }
  const out = [];
  for (const m of Object.values(markets)) {
    if (m.active === false || !(m.spot || m.swap)) continue;
    if (FX_ONLY.has(id) && !(FIAT.has(m.base) && FIAT.has(m.quote))) continue;
    const t = tickers[m.symbol] || {};
    const last = Number(t.last) || undefined;
    // Inverse contracts × contractSize are already quote currency.
    const qv = Number(t.quoteVolume) || (last && Number(t.baseVolume) ? (isInverse(m) ? 1 : last) * Number(t.baseVolume) * contractSize(m) : undefined);
    out.push({ symbol: m.symbol, base: m.base, quote: m.quote, last, quoteVolume: qv, market: m.swap ? 'perp' : 'spot' });
  }
  return out;
}

/** Recent public trades in [since, now] as [ts, price, base size, ±1, id], oldest first, contiguous to now. */
async function recentTrades(id, raw, since, maxTrades, deadlineMs) {
  const end = Date.now() + Math.min(Math.max(deadlineMs, 1000), 20_000);
  // The chart parks live prints while it waits, so loading the market list counts against the deadline too.
  const mf = await Promise.race([marketFor(id, raw), sleep(end - Date.now()).then(() => null)]);
  if (!mf) return [];
  const { ex, symbol, market } = mf;
  const cs = contractSize(market);
  const inv = isInverse(market);
  const out = [];
  const seen = new Set();
  let until;
  for (let page = 0; page < 200 && Date.now() < end && out.length < maxTrades; page++) {
    let rows;
    try {
      // Hard per-page timeout: the client's own rate-limit waits must not stretch past the deadline.
      const left = end - Date.now();
      rows = await Promise.race([ex.fetchTrades(symbol, undefined, 1000, until === undefined ? {} : { until }), sleep(Math.max(left, 500)).then(() => null)]);
    } catch (e) {
      if (page === 0) throw e;
      break; // the venue rejects paging back (e.g. `until` unsupported): keep the contiguous part
    }
    if (!rows) break;
    // Keep the boundary millisecond (<=): a 1000-trade page can end in the middle of one, and `< until` dropped the
    // rest of that millisecond's trades. Trade ids de-duplicate the overlap; a page with nothing new ends paging.
    const older = (until === undefined ? rows : rows.filter((t) => t.timestamp <= until)).filter((t) => !seen.has(String(t.id ?? `${t.timestamp}:${t.price}:${t.amount}`)));
    if (!older.length) break; // the venue does not page back (or nothing older): keep what is contiguous
    for (const t of older) {
      const id = String(t.id ?? `${t.timestamp}:${t.price}:${t.amount}`);
      seen.add(id);
      const w = wireTrade(t, cs, inv);
      if (w) out.push([...w, id]);
    }
    const oldest = Math.min(...older.map((t) => t.timestamp));
    if (oldest <= since) break;
    until = oldest;
  }
  return out.filter((t) => t[0] >= since).sort((a, b) => a[0] - b[0]).slice(-maxTrades);
}

function stop(sid) {
  const s = subs.get(sid);
  if (!s) return;
  s.stopped = true;
  subs.delete(sid);
  if (s.pro) s.pro.close().catch(() => undefined);
}

function start(sid, id, raw, send) {
  stop(sid);
  const s = { stopped: false, pro: undefined };
  subs.set(sid, s);
  const status = (st, d) => !s.stopped && send({ sid, k: 'status', s: st, d });
  let live = false;
  void (async () => {
    let m;
    let c;
    try {
      c = await lib();
      m = await marketFor(id, raw);
    } catch (e) {
      return status('error', errText(e));
    }
    if (s.stopped) return;
    s.pro = make(id, c.pro[id]);
    // Reuse the REST instance's markets: loading them twice doubles the start-up wait (Gate ~10 s each).
    try {
      s.pro.setMarkets(m.ex.markets, m.ex.currencies);
    } catch {
      /* the socket client loads its own */
    }
    const cs = contractSize(m.market);
    const inv = isInverse(m.market);
    send({ sid, k: 'market', symbol: m.symbol, tick: Number(m.market.precision && m.market.precision.price) || undefined, spot: !!m.market.spot });
    const loop = async (what, once) => {
      let fails = 0;
      while (!s.stopped) {
        try {
          await once();
          fails = 0;
          if (!live) {
            live = true;
            status('live', `${s.pro.name} via CCXT · ${m.symbol}`);
          }
        } catch (e) {
          if (s.stopped) return;
          const msg = errText(e).slice(0, 300);
          // A venue without this stream: trades are essential, a missing book only loses the DOM.
          if (e instanceof c.NotSupported || e instanceof c.BadSymbol) return status(what === 'trades' ? 'error' : 'live', `${what}: ${msg}`);
          fails++;
          live = false;
          status('reconnecting', `${what}: ${msg}`);
          await sleep(Math.min(30_000, 1000 * 2 ** Math.min(fails, 5)) * (0.75 + Math.random() / 2));
        }
      }
    };
    void loop('trades', async () => {
      const trades = await s.pro.watchTrades(m.symbol);
      const t = [];
      for (const x of trades) {
        const w = wireTrade(x, cs, inv);
        if (w) t.push(w);
      }
      if (t.length && !s.stopped) send({ sid, k: 'trades', t });
    });
    let lastBook = 0;
    void loop('book', async () => {
      const b = await s.pro.watchOrderBook(m.symbol, BOOK_LIMIT[id]);
      const now = Date.now();
      if (now - lastBook < BOOK_MIN_GAP_MS || s.stopped) return;
      lastBook = now;
      send({ sid, k: 'book', ...wireBook(b, cs, inv) });
    });
  })();
}

/** `maxFeeds`: in all; `maxPerOwner`: per user on the web server (pages carry their `owner` there). */
function registerCcxt(ipcMain, { send, fxArchiveDir, resolveHost, maxFeeds = 32, maxPerOwner = 32 }) {
  if (resolveHost) chromeResolve = resolveHost;
  if (fxArchiveDir) startFxArchive(fxArchiveDir);
  const ok = (id) => Object.prototype.hasOwnProperty.call(VENUES, id);
  /** Page → the feed ids it started. */
  const owned = new WeakMap();
  /** Feed id → the user whose page runs it. */
  const ownerOf = new Map();
  const openOf = (owner) => {
    for (const s of ownerOf.keys()) if (!subs.has(s)) ownerOf.delete(s);
    return [...ownerOf.values()].filter((o) => o === owner).length;
  };
  ipcMain.handle('ccxt-start', (_e, req) => {
    const id = String(req && req.exchange);
    const sid = String(req && req.sid);
    if (!ok(id) || !sid || sid.length > 64) return { error: 'Unknown CCXT exchange.' };
    // Each subscription is a live exchange connection: bound them so a runaway renderer cannot open hundreds.
    const owner = _e && _e.sender ? _e.sender.owner : undefined;
    if (!subs.has(sid) && owner !== undefined && openOf(owner) >= maxPerOwner) return { error: 'Too many CCXT feeds open — close some first.' };
    if (!subs.has(sid) && subs.size >= maxFeeds) return { error: owner === undefined ? 'Too many CCXT feeds open — close some first.' : 'The server has no free CCXT connection right now — try again in a few minutes.' };
    // Data goes back to the window that started the feed (several chart windows may run CCXT feeds at once).
    const wc = _e && _e.sender;
    if (subs.has(sid) && wc && !(owned.get(wc) && owned.get(wc).has(sid))) return { error: 'This feed id belongs to another window.' };
    const to = wc && typeof wc.send === 'function' ? (p) => !wc.isDestroyed() && wc.send('ccxt-data', p) : (p) => send('ccxt-data', p);
    start(sid, id, String(req.symbol ?? '').slice(0, 64), to);
    if (owner !== undefined) ownerOf.set(sid, owner);
    if (wc && typeof wc.on === 'function') {
      let set = owned.get(wc);
      if (!set) {
        // Once per page: when it reloads (it forgets its feeds) or closes, its feeds stop.
        const own = new Set();
        set = own;
        owned.set(wc, own);
        const end = () => {
          for (const s of own) stop(s);
          own.clear();
        };
        wc.on('destroyed', end);
        wc.on('did-start-loading', end);
      }
      set.add(sid);
    }
    return { ok: true };
  });
  ipcMain.handle('ccxt-stop', (_e, req) => {
    const own = _e && _e.sender ? owned.get(_e.sender) : undefined;
    if (_e && _e.sender && !(own && own.has(String(req && req.sid)))) return { ok: true };
    stop(String(req && req.sid));
    if (_e && _e.sender) owned.get(_e.sender)?.delete(String(req && req.sid));
    return { ok: true };
  });
  ipcMain.handle('ccxt-symbols', async (_e, req) => {
    const id = String(req && req.exchange);
    if (!ok(id)) return { error: 'Unknown CCXT exchange.' };
    try {
      return { symbols: await symbols(id) };
    } catch (e) {
      return { error: errText(e) };
    }
  });
  ipcMain.handle('ccxt-trades', async (_e, req) => {
    const id = String(req && req.exchange);
    const since = Number(req && req.since);
    const maxTrades = Math.min(Math.max(Math.round(Number(req && req.maxTrades)) || 0, 1), 200_000);
    if (!ok(id)) return { error: 'Unknown CCXT exchange.' };
    if (!(since > 0)) return { error: 'Bad start time.' };
    try {
      return { trades: await recentTrades(id, req.symbol, since, maxTrades, Number(req && req.deadlineMs) || 10_000) };
    } catch (e) {
      return { error: errText(e) };
    }
  });
  ipcMain.handle('ccxt-ohlcv', async (_e, req) => {
    const id = String(req && req.exchange);
    const tfMs = Number(req && req.tfMs);
    const limit = Math.round(Number(req && req.limit));
    if (!ok(id)) return { error: 'Unknown CCXT exchange.' };
    if (!(tfMs >= 60_000 && tfMs <= 86_400_000) || !(limit >= 1 && limit <= 5000)) return { error: 'Bad timeframe or count.' };
    try {
      return await ohlcv(id, req.symbol, tfMs, limit);
    } catch (e) {
      return { error: errText(e) };
    }
  });
}

const stopAll = () => {
  [...subs.keys()].forEach(stop);
  clearInterval(fxTimer);
};

module.exports = { registerCcxt, stopAll, lookup, errText, symbols, recentTrades, mergeRows, archiveFx, startFxArchive, resolveSymbol, wireTrade, wireBook, aggregateOhlcv, contractSize, isInverse, VENUES };
