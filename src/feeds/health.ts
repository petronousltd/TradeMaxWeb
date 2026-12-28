import { Trade } from '../core/types';
import { FeedStatus, MarketFeed } from './feed';
import { ATAS_PRESETS, atasPresetSetup } from './atasPresets';
import { VENDOR_KINDS } from './vendors';
import { VENUE_PROFILES } from './venue/venueProfiles';

/**
 * Feed health checks usable in the browser/Electron renderer and in Node (scripts/feedHealth.ts).
 * `checkFeed` runs a feed for a while and measures what actually arrives; `probeHost` is a quick
 * "can this machine reach that host at all" test used to flag venues blocked on the current network.
 * Nothing here works around a block — it only reports it.
 */

export type FeedGroup = 'offline' | 'crypto' | 'energy' | 'composite' | 'deriv' | 'stocks' | 'local' | 'broker' | 'data-vendor' | 'fx-venue';

export interface FeedCatalogEntry {
  kind: string;
  label: string;
  group: FeedGroup;
  /** Which user-supplied credentials the feed needs (free registration). */
  needsKey?: 'finnhub' | 'alpaca';
  /** Delivers order-book depth. */
  depth: boolean;
  notes: string;
  /** Hosts the feed connects to (for probeHost). Empty = offline/local. */
  hosts: string[];
  /** true: the feed works if ANY host is reachable (composites); default: needs all. */
  anyHost?: boolean;
  /** Runs without a local bridge / user file, so it can be live-checked. */
  checkable: boolean;
}

export const FEED_CATALOG: FeedCatalogEntry[] = [
  { kind: 'synthetic', label: 'Synthetic demo (offline)', group: 'offline', depth: true, notes: 'Simulated market with planted order-flow events; not real data.', hosts: [], checkable: true },
  { kind: 'csv', label: 'CSV replay (your data)', group: 'offline', depth: false, notes: 'Replays your own ts,price,size,side file.', hosts: [], checkable: false },
  {
    kind: 'venue-file',
    label: 'Venue history file (your data)',
    group: 'offline',
    depth: true,
    notes:
      'Cboe DataShop FX ITCH (order-level book, tks_) and trades with aggressor side (trd_), CME DataMine EBS Level 2 (100 ms book slices + paid / given deals) and tick files, or any CSV with named columns (LMAX history, other vendors) — replayed with that venue’s own book.',
    hosts: [],
    checkable: false,
  },
  { kind: 'binance', label: 'Binance USD-M futures', group: 'crypto', depth: true, notes: 'aggTrade (m = buyer maker) + local book from REST snapshot + diffs.', hosts: ['fstream.binance.com', 'fapi.binance.com'], checkable: true },
  { kind: 'bybit', label: 'Bybit linear', group: 'crypto', depth: true, notes: 'publicTrade (S = taker side) + orderbook.200.', hosts: ['stream.bybit.com'], checkable: true },
  { kind: 'okx', label: 'OKX perpetual', group: 'crypto', depth: true, notes: 'trades + books (400 lv); contracts × ctVal → coins.', hosts: ['ws.okx.com'], checkable: true },
  { kind: 'bitget', label: 'Bitget USDT-M', group: 'crypto', depth: true, notes: 'trade + books (full depth).', hosts: ['ws.bitget.com'], checkable: true },
  { kind: 'coinbase', label: 'Coinbase spot (US)', group: 'crypto', depth: true, notes: 'market_trades side is the MAKER side → inverted; level2.', hosts: ['advanced-trade-ws.coinbase.com'], checkable: true },
  { kind: 'kraken', label: 'Kraken Futures', group: 'crypto', depth: true, notes: 'trade + book (snapshot + deltas).', hosts: ['futures.kraken.com'], checkable: true },
  { kind: 'deribit', label: 'Deribit perpetual', group: 'crypto', depth: true, notes: 'trades/book 100ms; BTC/ETH perp amounts are USD → coins.', hosts: ['www.deribit.com'], checkable: true },
  { kind: 'hyperliquid', label: 'Hyperliquid', group: 'crypto', depth: true, notes: 'trades (B/A = taker) + l2Book top-20 snapshots.', hosts: ['api.hyperliquid.xyz'], checkable: true },
  { kind: 'breakout', label: 'Breakout Prop (all 74 markets, prices via Hyperliquid)', group: 'crypto', depth: true, notes: "Breakout Terminal symbols (66 crypto + XYZ100, S&P500, GOLD, SILVER, CL, BRENTOIL, NATGAS, COPPER) with its leverage / size limits; live trades + book from the matching Hyperliquid market (xyz dex for RWAs). Proxy prices: Breakout's own feed is private.", hosts: ['api.hyperliquid.xyz'], checkable: true },
  { kind: 'vest', label: 'Vest Markets (stocks, gold, oil, FX, crypto perps)', group: 'energy', depth: true, notes: 'All Vest perps: trades_batch (side = taker) + top-20 depth snapshots over wss://ws.hz.vestmarkets.com; history = the last 1000 trades only (no candle endpoint). Undocumented public API.', hosts: ['ws.hz.vestmarkets.com', 'api-gateway.hz.vestmarkets.com'], checkable: true },
  { kind: 'energy', label: 'Oil & Gas (Hyperliquid HIP-3)', group: 'energy', depth: true, notes: 'WTI, Brent, natural gas, TTF, heating oil perps on the xyz market: real taker trades + l2Book; oracle-tracked proxy of the futures.', hosts: ['api.hyperliquid.xyz'], checkable: true },
  { kind: 'bitfinex', label: 'Bitfinex', group: 'crypto', depth: true, notes: 'trades (amount sign = taker side) + P0 book with CRC32 checksum; spot tBTCUSD or perps tBTCF0:USTF0.', hosts: ['api-pub.bitfinex.com'], checkable: true },
  { kind: 'phemex', label: 'Phemex USDT-M', group: 'crypto', depth: true, notes: 'unscaled trades_p (side = taker) + full orderbook_p with sequence check.', hosts: ['ws.phemex.com'], checkable: true },
  { kind: 'whitebit', label: 'WhiteBIT', group: 'crypto', depth: true, notes: 'trades (type = taker) + depth with update-id chain; spot BTC_USDT or perps BTC_PERP.', hosts: ['api.whitebit.com'], checkable: true },
  { kind: 'bitstamp', label: 'Bitstamp spot', group: 'crypto', depth: true, notes: 'live_trades (type 0 buy / 1 sell aggressor) + order_book top-100.', hosts: ['ws.bitstamp.net'], checkable: true },
  {
    kind: 'multi-open',
    label: 'Multi-exchange BTC (Deribit+Hyperliquid+Bitstamp)',
    group: 'composite',
    depth: true,
    notes: 'Merged trades and books from venues reachable on most networks.',
    hosts: ['www.deribit.com', 'api.hyperliquid.xyz', 'ws.bitstamp.net'],
    anyHost: true,
    checkable: true,
  },
  {
    kind: 'multi',
    label: 'Multi-exchange BTC (Binance+Bybit+OKX+Coinbase)',
    group: 'composite',
    depth: true,
    notes: 'Merged trades and books; live if any venue is live.',
    hosts: ['fstream.binance.com', 'stream.bybit.com', 'ws.okx.com', 'advanced-trade-ws.coinbase.com'],
    anyHost: true,
    checkable: true,
  },
  { kind: 'spread', label: 'Spread BTC − 20×ETH (Binance)', group: 'composite', depth: false, notes: 'Synthetic spread from two Binance legs.', hosts: ['fstream.binance.com', 'fapi.binance.com'], checkable: true },
  {
    kind: 'deriv',
    label: 'Deriv — forex, indices, synthetics (free)',
    group: 'deriv',
    depth: false,
    notes: 'Quote ticks only: size = 1 tick, side = tick rule. Footprint/delta are TICK-based approximations.',
    hosts: ['api.derivws.com'],
    checkable: true,
  },
  {
    kind: 'weltrade',
    label: 'Weltrade — forex, metals, indices, crypto, stocks, SyntX (free)',
    group: 'deriv',
    depth: false,
    notes: 'Broker bid/ask quote ticks (weltradecharts.com): size = 1 tick, side = tick rule; candles are bid candles. History is rate-limited (paced queue).',
    // The socket listens on 9443 only: probing the host on 443 times out and wrongly marked Weltrade "blocked".
    hosts: ['wss://ws.weltradecharts.com:9443/', 'weltradecharts.com', 'calc.sharewt.com'],
    checkable: true,
  },
  { kind: 'finnhub', label: 'Finnhub — US stocks / forex (free key)', group: 'stocks', needsKey: 'finnhub', depth: false, notes: 'Trades with volume; side = tick rule (estimate). No depth.', hosts: ['ws.finnhub.io'], checkable: true },
  { kind: 'oanda', label: 'OANDA — forex / CFDs (your v20 token)', group: 'stocks', depth: true, notes: 'v20 pricing polled every second (quotes → estimated prints, side = quote rule) + M1 candle history; trading through the same token. Desktop app.', hosts: [], checkable: false },
  { kind: 'alpaca', label: 'Alpaca — US stocks (IEX), crypto, options (free key)', group: 'stocks', needsKey: 'alpaca', depth: true, notes: 'Stocks: IEX trades + quotes, side = quote rule, top of book, IEX ≈ 2–3% of US volume. Crypto (BTC/USD…): exchange taker side + full book (no key: 2 s REST). Options (OCC symbol): 3 s snapshots.', hosts: ['stream.data.alpaca.markets'], checkable: true },
  {
    kind: 'tradingview',
    label: 'TradingView symbol (→ free Hyperliquid market)',
    group: 'composite',
    depth: true,
    notes: 'TradingView has no public data API: "EXCHANGE:SYMBOL" resolves to Hyperliquid (crypto perps, or the xyz dex for oil, metals, indices, FX and US stocks) or OKX. Webhook alerts: Tools → TradingView alert webhooks.',
    hosts: ['api.hyperliquid.xyz'],
    checkable: true,
  },
  { kind: 'ninja', label: 'NinjaTrader 8 bridge', group: 'local', depth: true, notes: 'Your licensed data via the local NT8 add-on (127.0.0.1).', hosts: [], checkable: false },
  { kind: 'apex', label: 'Apex (via NinjaTrader bridge — Rithmic/Tradovate data from your NT8)', group: 'local', depth: true, notes: 'NinjaTrader bridge preset for Apex Trader Funding accounts; CME tick row sizes. No Rithmic/Tradovate login in TradeMax.', hosts: [], checkable: false },
  {
    kind: 'atas',
    label: 'ATAS bridge — Rithmic/CQG/crypto data from your ATAS',
    group: 'local',
    depth: true,
    notes: 'Your licensed data via the TradeMax Bridge indicator in ATAS (127.0.0.1:8768): real aggressor side per trade, depth and exact footprint history. Data only.',
    hosts: [],
    checkable: false,
  },
  { kind: 'mt5', label: 'MetaTrader 5 bridge (desktop app)', group: 'local', depth: true, notes: 'Your broker data via the MT5 EA (desktop app only).', hosts: [], checkable: false },
  { kind: 'dxfeed-bridge', label: 'dxFeed bridge — direct from your dxFeed login (no ATAS)', group: 'local', depth: false, notes: 'Live trades from your own dxFeed login via the standalone .NET bridge (bridges/dxfeed, desktop app only); no ATAS in between.', hosts: [], checkable: false },
  // ATAS-routed licensed connections: the same ATAS bridge feed, labelled by the connection to pick in ATAS.
  ...ATAS_PRESETS.map((p): FeedCatalogEntry => ({ kind: p.kind, label: p.label, group: 'local', depth: true, notes: `ATAS bridge (127.0.0.1:8768) with the ${p.connection} connection in ATAS. ${atasPresetSetup(p)}`, hosts: [], checkable: false })),
  // Native broker / data-vendor connectors with the user's own account (Tools → Connections; desktop app).
  ...VENDOR_KINDS.map((v): FeedCatalogEntry => ({ kind: v.kind, label: v.label, group: v.group, depth: true, notes: v.notes, hosts: [], checkable: false })),
  // Institutional FX venues over FIX (src/feeds/venue; Tools → Connections; desktop app).
  ...VENUE_PROFILES.map((p): FeedCatalogEntry => ({ kind: p.kind, label: p.label, group: 'fx-venue', depth: true, notes: p.notes, hosts: [], checkable: false })),
  {
    kind: 'fx-multivenue',
    label: 'FX multi-venue (LMAX + Cboe FX)',
    group: 'fx-venue',
    depth: true,
    notes: 'Every configured FX venue for one pair: trades from all venues (each tagged with its venue and side source) feed the footprint; the DOM / heatmap show one venue’s own book at a time, and the venue-liquidity window compares the books side by side (never merged into one fake consolidated book).',
    hosts: [],
    checkable: false,
  },
];

export const catalogEntry = (kind: string) => FEED_CATALOG.find((e) => e.kind === kind);

// ── probeHost ───────────────────────────────────────────────────────────────

export interface HostProbe {
  host: string;
  ok: boolean;
  ms: number;
  /** Node error code when available (ENOTFOUND = DNS did not resolve, ECONNREFUSED, TIMEOUT …). */
  code?: string;
  error?: string;
}

const isBrowser = typeof window !== 'undefined' && typeof document !== 'undefined';

/**
 * Quick reachability check: an HTTPS request to the host (ws/wss URLs are mapped to http/https).
 * Any HTTP response — even 4xx/5xx or an opaque no-cors response — counts as reachable; a network
 * failure (DNS, refused, TLS) or timeout counts as unreachable. In a browser the exact cause is hidden;
 * in Node the error code (e.g. ENOTFOUND) is reported.
 */
export async function probeHost(urlOrHost: string, timeoutMs = 5000): Promise<HostProbe> {
  let url = /^[a-z]+:\/\//i.test(urlOrHost) ? urlOrHost : `https://${urlOrHost}/`;
  url = url.replace(/^ws:/i, 'http:').replace(/^wss:/i, 'https:');
  const host = new URL(url).host;
  const t0 = Date.now();
  const ctl = new AbortController();
  const timer = setTimeout(() => ctl.abort(), timeoutMs);
  try {
    await fetch(url, { method: 'HEAD', cache: 'no-store', signal: ctl.signal, ...(isBrowser ? { mode: 'no-cors' as RequestMode } : {}) });
    return { host, ok: true, ms: Date.now() - t0 };
  } catch (e) {
    const err = e as { name?: string; message?: string; cause?: { code?: string; message?: string } };
    const code = ctl.signal.aborted ? 'TIMEOUT' : err.cause?.code;
    return { host, ok: false, ms: Date.now() - t0, code, error: err.cause?.message ?? err.message ?? String(e) };
  } finally {
    clearTimeout(timer);
  }
}

/** Probes every host of a catalog entry. `reachable` honours `anyHost` (composites). */
export async function probeKind(kind: string, timeoutMs = 5000): Promise<{ kind: string; reachable: boolean; probes: HostProbe[] }> {
  const e = catalogEntry(kind);
  if (!e || !e.hosts.length) return { kind, reachable: true, probes: [] };
  const probes = await Promise.all(e.hosts.map((h) => probeHost(h, timeoutMs)));
  const reachable = e.anyHost ? probes.some((p) => p.ok) : probes.every((p) => p.ok);
  return { kind, reachable, probes };
}

// ── checkFeed ───────────────────────────────────────────────────────────────

export type HealthVerdict = 'OK' | 'NO DATA' | 'DNS-BLOCKED' | 'NEEDS KEY' | 'ERROR';

export interface FeedHealth {
  name: string;
  symbol: string;
  ms: number;
  verdict: HealthVerdict;
  /** Distinct consecutive statuses with time offset from start (ms). */
  statuses: Array<{ t: number; s: FeedStatus; detail?: string }>;
  trades: number;
  books: number;
  tradesPerSec: number;
  booksPerSec: number;
  firstTrade?: Trade;
  lastPrice?: number;
  /** Trade-count share by aggressor side. */
  buyShare?: number;
  /**
   * Aggressor sanity when a book exists. Each print is compared with the latest book whose EXCHANGE
   * timestamp precedes it (arrival order is skewed by 100 ms batching): buy aggressors should print
   * at/above the ask (`buyAtAsk`) and rarely at/below the bid (`buyAtBid`); mirrored for sells.
   * Throttled books make 100% impossible; a correct feed shows buyAtAsk ≫ buyAtBid and sellAtBid ≫ sellAtAsk.
   */
  aggressor?: { buysChecked: number; buyAtAsk: number; buyAtBid: number; sellsChecked: number; sellAtBid: number; sellAtAsk: number };
  /**
   * Share of non-zero-tick prints whose reported side agrees with the tick rule (uptick = buy). Independent
   * of book staleness; a correctly labelled exchange side typically scores well above 50%, an inverted one
   * well below. Meaningless for feeds whose side IS the tick rule (Deriv, Finnhub → 100%).
   */
  tickAgreement?: number;
  errors: string[];
  probes?: HostProbe[];
  note?: string;
}

export interface CheckFeedOptions {
  /** Hosts to probe when no data arrived (classifies DNS blocks). Defaults to none. */
  hosts?: string[];
  /** Composite: reachable if any host is. */
  anyHost?: boolean;
}

/** Runs `feed` for `ms`, collecting metrics, then stops it. The feed instance should be fresh. */
export async function checkFeed(feed: MarketFeed, ms = 8000, opts: CheckFeedOptions = {}): Promise<FeedHealth> {
  const t0 = Date.now();
  const statuses: FeedHealth['statuses'] = [];
  const errors: string[] = [];
  let trades = 0;
  let books = 0;
  let buys = 0;
  let firstTrade: Trade | undefined;
  let lastPrice: number | undefined;
  const tops: Array<{ ts: number; bid: number; ask: number }> = [];
  const sample: Trade[] = [];
  let active = true;

  feed.onStatus((s, detail) => {
    if (!active) return;
    const last = statuses[statuses.length - 1];
    if (!last || last.s !== s || last.detail !== detail) statuses.push({ t: Date.now() - t0, s, detail });
    if (s === 'error' && detail && !errors.includes(detail)) errors.push(detail);
  });
  feed.onBook((b) => {
    if (!active) return;
    books++;
    if (b.bids.length && b.asks.length && tops.length < 50_000) tops.push({ ts: b.ts, bid: b.bids[0][0], ask: b.asks[0][0] });
  });
  feed.onTrade((t) => {
    if (!active) return;
    trades++;
    firstTrade ??= { ...t };
    lastPrice = t.price;
    if (t.side === 'buy') buys++;
    if (sample.length < 50_000) sample.push(t);
  });

  try {
    feed.start();
  } catch (e) {
    errors.push(`start threw: ${String(e)}`);
  }
  await new Promise((r) => setTimeout(r, ms));
  try {
    feed.stop();
  } catch {
    /* ignore */
  }
  active = false;

  const ag = aggressorStats(sample, tops);
  const tickAgreement = tickRuleAgreement(sample);
  const secs = ms / 1000;
  const h: FeedHealth = {
    name: feed.name,
    symbol: feed.symbol,
    ms,
    verdict: 'OK',
    statuses,
    trades,
    books,
    tradesPerSec: trades / secs,
    booksPerSec: books / secs,
    firstTrade,
    lastPrice,
    buyShare: trades ? buys / trades : undefined,
    aggressor: ag.buysChecked + ag.sellsChecked > 0 ? ag : undefined,
    tickAgreement,
    errors,
  };

  if (trades > 0) {
    h.verdict = 'OK';
    const a = h.aggressor;
    if (a && a.buysChecked >= 20 && a.sellsChecked >= 20 && a.buyAtBid > a.buyAtAsk && a.sellAtAsk > a.sellAtBid)
      h.note = 'aggressor side looks INVERTED (buys print at the bid, sells at the ask)';
  } else if (errors.some((e) => /api key|enter your/i.test(e)) && !statuses.some((s) => s.s === 'live')) {
    h.verdict = 'NEEDS KEY';
    h.note = errors.find((e) => /api key|enter your/i.test(e));
  } else {
    if (opts.hosts?.length) {
      h.probes = await Promise.all(opts.hosts.map((x) => probeHost(x)));
      const failed = h.probes.filter((p) => !p.ok);
      const blocked = opts.anyHost ? failed.length === h.probes.length : failed.length > 0;
      if (blocked && failed.some((p) => p.code === 'ENOTFOUND' || p.code === 'EAI_AGAIN')) {
        h.verdict = 'DNS-BLOCKED';
        h.note = `DNS does not resolve: ${failed.map((p) => p.host).join(', ')}`;
        return h;
      }
      if (blocked) {
        h.verdict = 'ERROR';
        h.note = `unreachable: ${failed.map((p) => `${p.host} (${p.code ?? p.error})`).join(', ')}`;
        return h;
      }
    }
    const everLive = statuses.some((s) => s.s === 'live');
    h.verdict = errors.length && !everLive ? 'ERROR' : everLive ? 'NO DATA' : errors.length ? 'ERROR' : 'NO DATA';
    if (h.verdict === 'NO DATA') h.note = books ? 'book updates but no trades in the window (quiet or closed market?)' : 'connected but nothing arrived (closed market, wrong symbol?)';
  }
  return h;
}

/** Matches each trade to the latest book top with an earlier exchange timestamp. Pure; exported for tests. */
export function aggressorStats(trades: Trade[], tops: Array<{ ts: number; bid: number; ask: number }>): NonNullable<FeedHealth['aggressor']> {
  const ag = { buysChecked: 0, buyAtAsk: 0, buyAtBid: 0, sellsChecked: 0, sellAtBid: 0, sellAtAsk: 0 };
  const books = [...tops].sort((a, b) => a.ts - b.ts);
  let i = -1;
  for (const t of [...trades].sort((a, b) => a.ts - b.ts)) {
    while (i + 1 < books.length && books[i + 1].ts < t.ts) i++;
    if (i < 0) continue;
    const { bid, ask } = books[i];
    if (t.side === 'buy') {
      ag.buysChecked++;
      if (t.price >= ask) ag.buyAtAsk++;
      else if (t.price <= bid) ag.buyAtBid++;
    } else {
      ag.sellsChecked++;
      if (t.price <= bid) ag.sellAtBid++;
      else if (t.price >= ask) ag.sellAtAsk++;
    }
  }
  return ag;
}

/** Agreement between reported sides and the tick rule over prints whose price changed (arrival order). */
export function tickRuleAgreement(trades: Trade[]): number | undefined {
  let n = 0;
  let agree = 0;
  for (let i = 1; i < trades.length; i++) {
    const d = trades[i].price - trades[i - 1].price;
    if (d === 0) continue;
    n++;
    if ((d > 0) === (trades[i].side === 'buy')) agree++;
  }
  return n >= 10 ? agree / n : undefined;
}
