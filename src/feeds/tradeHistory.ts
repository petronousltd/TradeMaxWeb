import { CcxtFeed, ccxtHasTrades, ccxtRecentTrades } from './ccxtFeed';
import { FootprintBar, Side, Trade } from '../core/types';
import { MarketFeed } from './feed';
import { BinanceFuturesFeed } from './binance';
import { BybitLinearFeed } from './bybit';
import { BitstampFeed } from './bitstamp';
import { DerivFeed, DERIV_PUBLIC_WS } from './deriv';
import { BitgetFeed, CoinbaseFeed, DeribitFeed, deribitInverse, HyperliquidFeed, KrakenFuturesFeed, OKX_CTVAL, OkxFeed } from './exchanges';
import { TickRule } from './sideRules';
import { TradingViewPresetFeed } from './tradingview';
import { BitfinexFeed, BitmexFeed, parseBitfinexTrade, parseBitmexTrade, parsePhemexTrade, parseWhitebitTrade, PhemexFeed, WhitebitFeed } from './moreCrypto';
import { publicFetch } from './publicRest';
import { wsRequest } from './history';
import { fetchVestTrades, VestFeed } from './vest';

/**
 * Trade-level history backfill. Candle backfill (history.ts) gives approximate footprints only; this
 * pulls the venue's REAL recent prints (aggressor-tagged) so the recent bars can be rebuilt exactly by
 * replaying them through the normal per-trade pipeline (see OrderflowApp.finishBackfill).
 *
 * Every parser below produces trades in the SAME units and side convention as the venue's live feed
 * class (base-unit size, `side` = aggressor):
 *  - Binance USD-M  GET /fapi/v1/aggTrades (1000/page, weight 20)  · `m` buyer-is-maker ⇒ sell
 *  - OKX swap       GET /api/v5/market/history-trades type=1 (100/page, ~10 req/s) · sz contracts × ctVal
 *  - Coinbase       GET /products/{id}/trades (1000/page, ~10 req/s) · `side` is the MAKER side ⇒ inverted
 *  - Bitstamp       GET /api/v2/transactions/{pair}/?time=hour|day (one call; second timestamps) · type 1 ⇒ sell
 *  - Bybit linear   GET /v5/market/recent-trade (last 1000 only) · `side` is the taker side
 *  - Kraken Futures GET /api/history/v2/market/{sym}/executions · takerOrder.direction (no CORS header: browser blocks it)
 *  - Deribit        public/get_last_trades_by_instrument_and_time over the JSON-RPC WebSocket (REST lacks CORS)
 *                   · inverse perps: amount USD / price
 *  - Deriv          ticks_history (5000/request) · size 1, tick-rule side (as the live feed)
 *  - Bitfinex       GET /v2/trades/{sym}/hist (10 000/page, sort=-1, paged by `end`; full archive, ~15 req/min public)
 *                   · amount sign = taker side; REST lacks CORS → publicFetch (desktop main process / dev proxy)
 *  - BitMEX         GET /api/v1/trade (1000/page, reverse=true, offset `start` within [startTime, endTime]; full archive,
 *                   30 req/min unauthenticated) · `side` = taker, homeNotional = base · publicFetch (no CORS)
 *  - Phemex         the `trade_p` subscription snapshot (last 1000 prints; REST /md/v2/trade gives only 100) · side = taker
 *  - WhiteBIT       `trades_request` over the public socket (newest ≤ 1000 prints; it pages only forward) · type = taker
 *  - Vest Markets   GET /v3/trades?symbol=&limit=1000 (the last 1000 prints only, no paging) · `side` = taker
 *  - Hyperliquid (and Energy / TradingView presets resolving to it): `recentTrades` returns only the last
 *    ~10 prints and there is no public trade-history endpoint, so it has NO trade history (bars stay approx).
 *
 * Fetching pages newest → oldest and only keeping the contiguous run from "now" backwards, so a deadline,
 * budget or failed page never leaves a hole in the middle.
 */

export interface TradeHistoryOptions {
  /** Hard cap on returned trades (newest kept). Default 150 000. */
  maxTrades?: number;
  signal?: AbortSignal;
  /** fraction 0..1 of the target (time window or trade cap, whichever is closer), trades so far. */
  onProgress?: (fraction: number, trades: number) => void;
  /** Stop paging after this long and keep the contiguous part already fetched. Default 25 s. */
  deadlineMs?: number;
  /** Give up when the venue has not answered the first page within this long. Default 8 s. */
  firstResponseMs?: number;
  /** Test hooks. */
  fetch?: typeof fetch;
  rpc?: (url: string, signal: AbortSignal) => RpcClient;
}

const M = 60_000;
const H = 60 * M;
export const TRADE_HISTORY_DEFAULTS = { windowMs: 4 * H, maxTrades: 150_000, deadlineMs: 12_000 }; // the live chart waits for this, so keep it short

/** Internal trade with the venue's id (dedupe) and a sort key for prints sharing a millisecond. */
export interface HTrade extends Trade {
  id: string;
  seq: number;
}

// ───────────────────────────────────── Parsers (pure) ─────────────────────────────────────

const side = (buy: boolean): Side => (buy ? 'buy' : 'sell');
const ok = (t: HTrade) => Number.isFinite(t.ts) && Number.isFinite(t.price) && t.size > 0;

/** Binance aggTrades → trades (`m` = buyer is maker ⇒ aggressor sold). */
export function parseBinanceAggTrades(rows: Array<Record<string, unknown>>): HTrade[] {
  return rows
    .map((d) => ({ ts: Number(d.T), price: Number(d.p), size: Number(d.q), side: side(!d.m), id: String(d.a), seq: Number(d.a) }))
    .filter(ok);
}

/** OKX history-trades (sizes in contracts; multiply by ctVal like OkxFeed). */
export function parseOkxTrades(rows: Array<Record<string, unknown>>, ctVal: number): HTrade[] {
  return rows
    .map((t) => ({ ts: Number(t.ts), price: Number(t.px), size: Number(t.sz) * ctVal, side: side(t.side === 'buy'), id: String(t.tradeId), seq: Number(t.tradeId) }))
    .filter(ok);
}

/**
 * OKX REST returns one row per FILL, while the live `trades` channel pushes one print per taker order per
 * price (sizes summed, `count` fills). Merging consecutive fills with the same ms / price / side
 * reproduces the live prints, so print-size statistics (Big Prints σ) match live. Input sorted ascending.
 */
export function aggregateOkxFills(trades: HTrade[]): HTrade[] {
  const out: HTrade[] = [];
  for (const t of trades) {
    const last = out[out.length - 1];
    if (last && last.ts === t.ts && last.price === t.price && last.side === t.side) last.size += t.size;
    else out.push({ ...t });
  }
  return out;
}

/** Coinbase Exchange trades: `side` is the MAKER side (as on the Advanced Trade socket) ⇒ aggressor is the opposite. */
export function parseCoinbaseTrades(rows: Array<Record<string, unknown>>): HTrade[] {
  return rows
    .map((t) => ({
      ts: Date.parse(String(t.time)),
      price: Number(t.price),
      size: Number(t.size),
      side: side(String(t.side).toLowerCase() !== 'buy'),
      id: String(t.trade_id),
      seq: Number(t.trade_id),
    }))
    .filter(ok);
}

/** Bitstamp transactions: `type` 0 buy / 1 sell = aggressor (same field as live_trades); `date` is in seconds. */
export function parseBitstampTransactions(rows: Array<Record<string, unknown>>): HTrade[] {
  return rows
    .map((t) => ({ ts: Number(t.date) * 1000, price: Number(t.price), size: Number(t.amount), side: side(Number(t.type) !== 1), id: String(t.tid), seq: Number(t.tid) }))
    .filter(ok);
}

/** Bybit recent-trade (newest first; `side` = taker). */
export function parseBybitRecent(rows: Array<Record<string, unknown>>): HTrade[] {
  const n = rows.length;
  return rows
    .map((t, i) => ({ ts: Number(t.time), price: Number(t.price), size: Number(t.size), side: side(t.side === 'Buy'), id: String(t.execId), seq: n - i }))
    .filter(ok);
}

/** Kraken Futures market executions (taker = takerOrder.direction). */
export function parseKrakenExecutions(elements: Array<Record<string, unknown>>): HTrade[] {
  const n = elements.length;
  const out: HTrade[] = [];
  elements.forEach((el, i) => {
    const ex = ((el.event as Record<string, unknown> | undefined)?.Execution as Record<string, unknown> | undefined)?.execution as Record<string, unknown> | undefined;
    if (!ex) return;
    const taker = ex.takerOrder as Record<string, unknown> | undefined;
    const t = { ts: Number(ex.timestamp ?? el.timestamp), price: Number(ex.price), size: Number(ex.quantity), side: side(String(taker?.direction).toLowerCase() === 'buy'), id: String(ex.uid ?? el.uid), seq: n - i };
    if (ok(t)) out.push(t);
  });
  return out;
}

/** Deribit trades (`direction` = taker; inverse perps convert USD amount to coins like DeribitFeed). */
export function parseDeribitTrades(rows: Array<Record<string, unknown>>, instrument: string): HTrade[] {
  const inverse = deribitInverse(instrument);
  return rows
    .map((t) => {
      const price = Number(t.price);
      const amount = Number(t.amount);
      return { ts: Number(t.timestamp), price, size: inverse ? amount / price : amount, side: side(t.direction === 'buy'), id: String(t.trade_id), seq: Number(t.trade_seq ?? 0) };
    })
    .filter(ok);
}

/** Deriv tick history → trades exactly as DerivFeed emits them (size 1, tick-rule side, oldest first). */
export function derivTicksToTrades(ticks: Array<{ ts: number; price: number }>): HTrade[] {
  const rule = new TickRule();
  const sorted = [...ticks].sort((a, b) => a.ts - b.ts);
  const out: HTrade[] = [];
  let last = -Infinity;
  for (const t of sorted) {
    if (!(t.ts > last) || !Number.isFinite(t.price)) continue; // DerivFeed emits strictly newer ticks only
    last = t.ts;
    out.push({ ts: t.ts, price: t.price, size: 1, side: rule.classify(t.price), id: String(t.ts), seq: t.ts });
  }
  return out;
}

/** Bitfinex /trades/hist rows [ID, MTS, AMOUNT, PRICE] (amount sign = taker side, as BitfinexFeed). */
export function parseBitfinexTrades(rows: unknown[][]): HTrade[] {
  return rows
    .map((r) => {
      const t = parseBitfinexTrade(r);
      return { ts: t.ts, price: t.price, size: t.size, side: t.side, id: String(t.id), seq: t.id };
    })
    .filter(ok);
}

/** BitMEX /trade rows, newest first from `offset` (reverse=true). Units as BitmexFeed (homeNotional = base). */
export function parseBitmexTrades(rows: Array<Record<string, unknown>>, symbol: string, offset = 0): HTrade[] {
  return rows
    .map((d, i) => {
      const t = parseBitmexTrade(d, undefined, symbol);
      return { ts: t.ts, price: t.price, size: t.size, side: t.side, id: t.id, seq: -(offset + i) };
    })
    .filter(ok);
}

/** Phemex `trades_p` rows (newest first, no trade id: position-based ids within one snapshot). */
export function parsePhemexTrades(rows: unknown[][]): HTrade[] {
  const n = rows.length;
  return rows
    .map((r, i) => {
      const t = parsePhemexTrade(r);
      return { ...t, id: `${String(r[0])}:${n - i}`, seq: n - i };
    })
    .filter(ok);
}

/**
 * Bitget USDT-futures fills-history rows ({tradeId, price, size, side: 'Buy'|'Sell' = taker side, ts}), newest first.
 * https://www.bitget.com/api-doc/contract/market/Get-Fills-History
 */
export function parseBitgetTrades(rows: Array<Record<string, unknown>>): HTrade[] {
  const n = rows.length;
  return rows
    .map((d, i) => {
      const id = String(d.tradeId ?? '');
      const ts = Number(d.ts);
      // Newest first: position orders same-millisecond fills (seq = ts would leave ties unordered), as Bybit/Kraken.
      return { id, seq: n - i, ts, price: Number(d.price), size: Number(d.size), side: side(String(d.side).toLowerCase() === 'buy') };
    })
    .filter((t) => t.id !== '' && ok(t));
}

/** WhiteBIT trades ({id, time, price, amount, type}) as WhitebitFeed emits them. */
export function parseWhitebitTrades(rows: Array<Record<string, unknown>>): HTrade[] {
  return rows
    .map((d) => {
      const t = parseWhitebitTrade(d);
      return { ts: t.ts, price: t.price, size: t.size, side: t.side, id: String(t.id), seq: t.id };
    })
    .filter(ok);
}

/** Dedupes by venue id and sorts by time (ties: venue sequence). */
export function normalizeTrades(trades: HTrade[]): HTrade[] {
  const seen = new Set<string>();
  const out: HTrade[] = [];
  for (const t of trades) {
    if (seen.has(t.id)) continue;
    seen.add(t.id);
    out.push(t);
  }
  out.sort((a, b) => a.ts - b.ts || a.seq - b.seq);
  return out;
}

const strip = (t: HTrade): Trade => ({ ts: t.ts, price: t.price, size: t.size, side: t.side });

// ───────────────────────────────────── Merge / plan (pure) ─────────────────────────────────────

/**
 * Live trades buffered while history was loading → the ones NOT already in `hist`.
 * `resolutionMs` is the venue's history timestamp granularity (Bitstamp REST reports whole seconds, so a
 * live print at 12:00:00.731 is the same trade as a history print at 12:00:00.000).
 * Rule: history is authoritative up to its last time bucket; live prints in earlier buckets are dropped,
 * prints in later buckets are kept, and in the shared last bucket each live print is matched (and consumed)
 * against a history print with the same price/size/side — unmatched ones are new.
 */
export function liveAfterHistory(hist: readonly Trade[], live: readonly Trade[], resolutionMs = 1): Trade[] {
  const keep = liveFilter(hist, resolutionMs);
  return live.filter(keep);
}

/** Stateful form of liveAfterHistory for a buffer consumed in chunks: call once per live trade, in order. */
export function liveFilter(hist: readonly Trade[], resolutionMs = 1): (t: Trade) => boolean {
  if (!hist.length) return () => true;
  const r = Math.max(1, resolutionMs);
  const bucket = (ts: number) => Math.floor(ts / r);
  const lastB = bucket(hist[hist.length - 1].ts);
  const key = (t: Trade) => `${t.price}|${t.size}|${t.side}`;
  const pool = new Map<string, number>();
  for (let i = hist.length - 1; i >= 0 && bucket(hist[i].ts) === lastB; i--) pool.set(key(hist[i]), (pool.get(key(hist[i])) ?? 0) + 1);
  return (t) => {
    const b = bucket(t.ts);
    if (b < lastB) return false;
    if (b === lastB) {
      const k = key(t);
      const n = pool.get(k) ?? 0;
      if (n > 0) {
        pool.set(k, n - 1);
        return false;
      }
    }
    return true;
  };
}

export interface ReplayPlan {
  /** Candle bars that stay approximate (strictly before `exactFrom`). */
  approx: FootprintBar[];
  /** Historical trades to replay (ts ≥ exactFrom), ascending. */
  trades: Trade[];
  /** First bar start rebuilt from real trades; undefined = no usable trade history. */
  exactFrom?: number;
}

/**
 * Splits history into approximate candle bars and exactly-rebuilt bars. The bar containing the first
 * backfilled trade is only partly covered, so exact bars start at the next bar boundary (or at the first
 * trade when it sits exactly on one); trades before that are dropped and that bar keeps its candle.
 */
export function planReplay(candles: readonly FootprintBar[], trades: readonly Trade[], tfMs: number): ReplayPlan {
  if (!trades.length) return { approx: [...candles], trades: [] };
  const first = trades[0].ts;
  const exactFrom = Math.ceil(first / tfMs) * tfMs;
  let i = 0;
  while (i < trades.length && trades[i].ts < exactFrom) i++;
  if (i >= trades.length) return { approx: [...candles], trades: [] };
  return { approx: candles.filter((b) => b.start < exactFrom), trades: trades.slice(i), exactFrom };
}

// ───────────────────────────────────── Venue routing ─────────────────────────────────────

type Kind = 'binance' | 'okx' | 'coinbase' | 'bitstamp' | 'bybit' | 'kraken' | 'deribit' | 'deriv' | 'bitfinex' | 'bitmex' | 'phemex' | 'whitebit' | 'bitget' | 'ccxt' | 'vest';

function unwrap(feed: MarketFeed): MarketFeed {
  return feed instanceof TradingViewPresetFeed ? unwrap(feed.inner) : feed;
}

function kindOf(feed: MarketFeed): Kind | undefined {
  const f = unwrap(feed);
  if (f instanceof HyperliquidFeed) return undefined; // incl. EnergyFeed: no public trade history
  if (f instanceof BinanceFuturesFeed) return 'binance';
  if (f instanceof OkxFeed) return 'okx';
  if (f instanceof CoinbaseFeed) return 'coinbase';
  if (f instanceof BitstampFeed) return 'bitstamp';
  if (f instanceof BybitLinearFeed) return 'bybit';
  if (f instanceof KrakenFuturesFeed) return 'kraken';
  if (f instanceof DeribitFeed) return 'deribit';
  if (f instanceof DerivFeed) return 'deriv';
  if (f instanceof BitfinexFeed) return 'bitfinex';
  if (f instanceof BitmexFeed) return 'bitmex';
  if (f instanceof PhemexFeed) return 'phemex';
  if (f instanceof WhitebitFeed) return 'whitebit';
  if (f instanceof BitgetFeed) return 'bitget';
  if (f instanceof VestFeed) return 'vest';
  // CCXT venues: recent trades through the desktop main process.
  if (f instanceof CcxtFeed && ccxtHasTrades()) return 'ccxt';
  return undefined;
}

/** True if the feed's venue publishes recent trades we can backfill. */
export function hasTradeHistory(feed: MarketFeed): boolean {
  return kindOf(feed) !== undefined;
}

/** Timestamp granularity of the venue's trade history (for boundary dedupe with live prints). */
export function tradeTimeResolutionMs(feed: MarketFeed): number {
  const k = kindOf(feed);
  return k === 'bitstamp' || k === 'deriv' ? 1000 : 1;
}

// ───────────────────────────────────── Fetch plumbing ─────────────────────────────────────

class FatalHttp extends Error {}

interface Ctx {
  since: number;
  until: number;
  maxTrades: number;
  signal: AbortSignal;
  outer: AbortSignal;
  fetch: typeof fetch;
  /** Fetch for the no-CORS public REST hosts (publicRest.ts); the test hook replaces both. */
  pub: typeof fetch;
  rpc: (url: string, signal: AbortSignal) => RpcClient;
  expired(): boolean;
  progress(trades: number, oldestTs: number): void;
}

function sleep(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal.aborted) return reject(new Error('aborted'));
    const t = setTimeout(() => {
      signal.removeEventListener('abort', on);
      resolve();
    }, ms);
    const on = () => {
      clearTimeout(t);
      reject(new Error('aborted'));
    };
    signal.addEventListener('abort', on, { once: true });
  });
}

/** Spaces request starts at least `gapMs` apart (shared by concurrent workers). */
class Pacer {
  private next = 0;
  constructor(private readonly gapMs: number) {}
  async wait(signal: AbortSignal): Promise<void> {
    const now = Date.now();
    const at = Math.max(now, this.next);
    this.next = at + this.gapMs;
    if (at > now) await sleep(at - now, signal);
  }
  slowDown(ms: number): void {
    this.next = Math.max(this.next, Date.now() + ms);
  }
}

/** GET/POST JSON with retry on 429 / 5xx / OKX 50011 (Retry-After or exponential backoff). */
async function getJson<T>(c: Ctx, url: string, init?: RequestInit): Promise<{ json: T; headers: Headers }> {
  for (let attempt = 0; ; attempt++) {
    if (c.signal.aborted) throw new Error('aborted');
    let r: Response;
    try {
      r = await c.fetch(url, { ...init, signal: c.signal });
    } catch (e) {
      // "Failed to fetch": a dropped connection, or a rate-limit reply sent without CORS headers (Bitstamp under
      // quick repeat requests) — the browser cannot tell them apart. Two short back-off retries, then give up.
      if (c.signal.aborted || attempt >= 2) throw e;
      await sleep(1200 * (attempt + 1), c.signal);
      continue;
    }
    if (r.status === 418 || r.status === 403 || r.status === 451) throw new FatalHttp(`HTTP ${r.status}`); // banned / blocked: never hammer
    let retry = r.status === 429 || r.status >= 500;
    let json: unknown;
    if (!retry) {
      if (!r.ok) throw new Error(`HTTP ${r.status}`);
      json = await r.json();
      retry = (json as { code?: unknown } | null)?.code === '50011'; // OKX "Too Many Requests" in the body
    }
    if (!retry) return { json: json as T, headers: r.headers };
    if (attempt >= 3) throw new Error(`rate limited (HTTP ${r.status})`);
    const ra = Number(r.headers.get('retry-after'));
    await sleep(ra > 0 ? Math.min(10_000, ra * 1000) : 400 * 2 ** attempt, c.signal);
  }
}

const minTs = (p: HTrade[]) => p.reduce((m, t) => Math.min(m, t.ts), Infinity);

/**
 * Pages over sequential trade ids, newest first. `newest()` returns the latest page; `page(k, first)`
 * returns the k-th older page (computed from the first page's ids, so pages can be fetched concurrently).
 * Keeps only the contiguous run of completed pages from the newest one.
 */
async function pagedById(
  c: Ctx,
  o: { conc: number; gapMs: number; maxPages: number; pacer?: Pacer; newest(): Promise<HTrade[]>; page(k: number, first: HTrade[]): Promise<HTrade[]> },
): Promise<HTrade[]> {
  const pacer = o.pacer ?? new Pacer(o.gapMs);
  await pacer.wait(c.signal);
  const first = await o.newest();
  if (!first.length) return [];
  const pages: Array<HTrade[] | undefined> = [first];
  let next = 1;
  let stop = false;
  const contiguous = () => {
    let n = 0;
    let oldest = Infinity;
    for (let k = 0; k < pages.length && pages[k]; k++) {
      n += pages[k]!.length;
      oldest = Math.min(oldest, minTs(pages[k]!));
    }
    return { n, oldest };
  };
  const report = () => {
    const s = contiguous();
    c.progress(s.n, s.oldest);
    return s;
  };
  if (minTs(first) < c.since) stop = true;
  report();
  const worker = async () => {
    while (!stop && !c.expired()) {
      const s = contiguous();
      if (next >= o.maxPages || s.n + (next - pages.filter(Boolean).length) * first.length >= c.maxTrades) break;
      const k = next++;
      try {
        await pacer.wait(c.signal);
        const p = await o.page(k, first);
        pages[k] = p;
        if (!p.length || minTs(p) < c.since) stop = true;
        report();
      } catch (e) {
        if (c.outer.aborted) throw e;
        stop = true; // failed / deadline: keep the contiguous prefix
      }
    }
  };
  await Promise.all(Array.from({ length: o.conc }, worker));
  const out: HTrade[] = [];
  for (let k = 0; k < pages.length && pages[k]; k++) out.push(...pages[k]!);
  return out;
}

/**
 * Splits [since, until] into short time slices; `conc` workers take the NEWEST unclaimed slice and page it
 * backwards by timestamp, so the work stays concentrated at the recent end. Assembled newest → oldest,
 * stopping after the first incomplete slice (no holes).
 */
async function pagedByWindow(
  c: Ctx,
  o: { sliceMs: number; conc: number; gapMs: number; page(start: number, end: number, worker: number): Promise<{ trades: HTrade[]; more: boolean }> },
): Promise<HTrade[]> {
  const n = Math.max(1, Math.ceil((c.until - c.since) / o.sliceMs));
  const pacer = new Pacer(o.gapMs);
  const wins = Array.from({ length: n }, (_, i) => ({ start: Math.max(c.since, c.until - (i + 1) * o.sliceMs), end: c.until - i * o.sliceMs, trades: [] as HTrade[], done: false, oldest: c.until - i * o.sliceMs }));
  const report = () => {
    let n = 0;
    let oldest = c.until;
    for (const w of wins) {
      n += w.trades.length;
      oldest = w.oldest;
      if (!w.done) break;
    }
    c.progress(n, oldest);
    return n;
  };
  const enough = (i: number) => {
    let n = 0;
    for (let j = 0; j < i; j++) n += wins[j].trades.length;
    return n >= c.maxTrades;
  };
  let nextWin = 0;
  let failed = false;
  const worker = async (wk: number) => {
    while (!failed && !c.expired() && nextWin < n && !enough(nextWin)) {
      const ok = await run(nextWin++, wk);
      if (!ok) failed = true; // a slice failed: older slices could never be joined contiguously
    }
  };
  const run = async (i: number, wk: number): Promise<boolean> => {
    const w = wins[i];
    let end = w.end;
    const seen = new Set<string>();
    try {
      while (!c.expired() && !enough(i)) {
        await pacer.wait(c.signal);
        const r = await o.page(w.start, end, wk);
        let oldest = end;
        for (const t of r.trades) {
          if (t.ts < w.start || t.ts > w.end || seen.has(t.id)) continue;
          seen.add(t.id);
          w.trades.push(t);
          oldest = Math.min(oldest, t.ts);
        }
        w.oldest = oldest;
        if (!r.more || !r.trades.length) {
          w.done = true;
          w.oldest = w.start;
          break;
        }
        end = oldest < end ? oldest : end - 1; // same-millisecond page: step past it
        report();
      }
    } catch (e) {
      if (c.outer.aborted) throw e;
      if (i === 0 && !w.trades.length) throw e; // nothing at all: let the caller fall back
      report();
      return false;
    }
    report();
    return w.done;
  };
  await Promise.all(Array.from({ length: o.conc }, (_, wk) => worker(wk)));
  const out: HTrade[] = [];
  for (const w of wins) {
    out.push(...w.trades);
    if (!w.done) break;
  }
  return out;
}

// ───────────────────────────────────── JSON-RPC WebSocket ─────────────────────────────────────

export interface RpcClient {
  /** Sends `payload` with `payload[idKey] = <unique id>`; resolves with the whole reply. */
  call(payload: Record<string, unknown>, idKey: string): Promise<Record<string, unknown>>;
  close(): void;
}

/** One WebSocket, many concurrent requests matched by id (Deribit `id`, Deriv `req_id`). */
export function openRpc(url: string, signal: AbortSignal, timeoutMs = 15_000): RpcClient {
  const ws = new WebSocket(url);
  let nextId = 100;
  let failed: Error | undefined;
  const queue: string[] = [];
  const pending = new Map<number, { resolve: (m: Record<string, unknown>) => void; reject: (e: Error) => void; timer: ReturnType<typeof setTimeout> }>();
  const failAll = (e: Error) => {
    failed ??= e;
    for (const p of pending.values()) {
      clearTimeout(p.timer);
      p.reject(e);
    }
    pending.clear();
  };
  const onAbort = () => {
    failAll(new Error('aborted'));
    try {
      ws.close();
    } catch {
      /* closed */
    }
  };
  signal.addEventListener('abort', onAbort, { once: true });
  ws.onopen = () => {
    for (const q of queue.splice(0)) ws.send(q);
  };
  ws.onerror = () => failAll(new Error('socket error'));
  ws.onclose = () => failAll(new Error('socket closed'));
  ws.onmessage = (e) => {
    let m: Record<string, unknown>;
    try {
      m = JSON.parse(String(e.data)) as Record<string, unknown>;
    } catch {
      return;
    }
    const id = Number(m.id ?? m.req_id);
    const p = pending.get(id);
    if (!p) return;
    pending.delete(id);
    clearTimeout(p.timer);
    const err = m.error as { message?: string } | undefined;
    if (err) p.reject(new Error(err.message ?? 'request failed'));
    else p.resolve(m);
  };
  return {
    call(payload, idKey) {
      if (failed) return Promise.reject(failed);
      const id = nextId++;
      const msg = JSON.stringify({ ...payload, [idKey]: id });
      return new Promise((resolve, reject) => {
        const timer = setTimeout(() => {
          pending.delete(id);
          reject(new Error('timeout'));
        }, timeoutMs);
        pending.set(id, { resolve, reject, timer });
        if (ws.readyState === WebSocket.OPEN) ws.send(msg);
        else queue.push(msg);
      });
    },
    close() {
      signal.removeEventListener('abort', onAbort);
      failAll(new Error('closed'));
      try {
        ws.close();
      } catch {
        /* closed */
      }
    },
  };
}

// ───────────────────────────────────── Venue fetchers ─────────────────────────────────────

async function binance(c: Ctx, symbol: string): Promise<HTrade[]> {
  const base = `https://fapi.binance.com/fapi/v1/aggTrades?symbol=${encodeURIComponent(symbol)}&limit=1000`;
  const pacer = new Pacer(300);
  const get = async (url: string) => {
    const { json, headers } = await getJson<Array<Record<string, unknown>>>(c, url);
    // aggTrades costs weight 20 of 2400/min: back off well before the limit (a 429 streak gets the IP banned).
    const used = Number(headers.get('x-mbx-used-weight-1m'));
    if (used > 1500) pacer.slowDown(used > 2000 ? 20_000 : 5_000);
    return parseBinanceAggTrades(json);
  };
  return pagedById(c, {
    conc: 3,
    gapMs: 300,
    pacer,
    maxPages: 120,
    newest: () => get(base),
    page: (k, first) => {
      const oldestId = Math.min(...first.map((t) => t.seq));
      return get(`${base}&fromId=${oldestId - k * 1000}`).then((p) => p.filter((t) => t.seq < oldestId - (k - 1) * 1000));
    },
  });
}

async function okxCtVal(c: Ctx, feed: OkxFeed): Promise<number> {
  if (feed.contractValue) return feed.contractValue;
  try {
    // Same lookup as OkxFeed.prepare(); the first-response timer bounds a stalled DNS.
    const { json } = await getJson<{ data?: Array<{ ctVal: string }> }>(c, `https://www.okx.com/api/v5/public/instruments?instType=SWAP&instId=${encodeURIComponent(feed.symbol)}`);
    const v = Number(json.data?.[0]?.ctVal);
    if (v > 0) return v;
  } catch (e) {
    if (c.outer.aborted) throw e;
  }
  return feed.contractValue ?? OKX_CTVAL[feed.symbol.split('-')[0]] ?? 1;
}

async function okx(c: Ctx, feed: OkxFeed): Promise<HTrade[]> {
  const ct = await okxCtVal(c, feed);
  const base = `https://www.okx.com/api/v5/market/history-trades?instId=${encodeURIComponent(feed.symbol)}&type=1&limit=100`;
  const get = async (url: string) => parseOkxTrades((await getJson<{ data?: Array<Record<string, unknown>> }>(c, url)).json.data ?? [], ct);
  return pagedById(c, {
    conc: 4,
    gapMs: 125, // limit is 20 requests / 2 s per IP
    maxPages: 220,
    newest: () => get(base),
    page: (k, first) => get(`${base}&after=${Math.min(...first.map((t) => t.seq)) - (k - 1) * 100}`),
  });
}

async function coinbase(c: Ctx, product: string): Promise<HTrade[]> {
  const base = `https://api.exchange.coinbase.com/products/${encodeURIComponent(product)}/trades?limit=1000`;
  const get = async (url: string) => parseCoinbaseTrades((await getJson<Array<Record<string, unknown>>>(c, url)).json);
  return pagedById(c, {
    conc: 3,
    gapMs: 150, // public limit ~10 req/s
    maxPages: 160,
    newest: () => get(base),
    page: (k, first) => get(`${base}&after=${Math.min(...first.map((t) => t.seq)) - (k - 1) * 1000}`),
  });
}

async function bitstamp(c: Ctx, pair: string): Promise<HTrade[]> {
  const time = c.until - c.since <= H ? 'hour' : 'day';
  const { json } = await getJson<Array<Record<string, unknown>>>(c, `https://www.bitstamp.net/api/v2/transactions/${encodeURIComponent(pair)}/?time=${time}`);
  const t = parseBitstampTransactions(json);
  c.progress(t.length, minTs(t));
  return t;
}

async function bybit(c: Ctx, symbol: string): Promise<HTrade[]> {
  const { json } = await getJson<{ result?: { list?: Array<Record<string, unknown>> } }>(c, `https://api.bybit.com/v5/market/recent-trade?category=linear&symbol=${encodeURIComponent(symbol)}&limit=1000`);
  const t = parseBybitRecent(json.result?.list ?? []);
  c.progress(t.length, minTs(t));
  return t;
}

async function vest(c: Ctx, symbol: string): Promise<HTrade[]> {
  const t = (await fetchVestTrades(symbol, c.signal, c.fetch as typeof fetch)).map((x, i) => ({ ...x, seq: i }));
  c.progress(t.length, minTs(t));
  return t;
}

async function kraken(c0: Ctx, symbol: string): Promise<HTrade[]> {
  // No CORS header on the history API (empty Access-Control-Allow-Origin): through the desktop / dev proxy.
  const c: Ctx = { ...c0, fetch: c0.pub };
  const out: HTrade[] = [];
  let token: string | undefined;
  const pacer = new Pacer(250);
  for (let page = 0; page < 150 && !c.expired() && out.length < c.maxTrades; page++) {
    await pacer.wait(c.signal);
    const url = `https://futures.kraken.com/api/history/v2/market/${encodeURIComponent(symbol)}/executions?sort=desc&count=1000&since=${c.since}&before=${c.until}${token ? `&continuation_token=${encodeURIComponent(token)}` : ''}`;
    let json: { elements?: Array<Record<string, unknown>>; continuationToken?: string };
    try {
      json = (await getJson<typeof json>(c, url)).json;
    } catch (e) {
      if (page === 0 || c.outer.aborted) throw e;
      break;
    }
    const p = parseKrakenExecutions(json.elements ?? []);
    out.push(...p);
    c.progress(out.length, minTs(out));
    token = json.continuationToken;
    if (!token || !p.length || minTs(p) < c.since) break;
  }
  return out;
}

async function deribit(c: Ctx, instrument: string): Promise<HTrade[]> {
  // One connection answers its requests roughly in sequence, so parallel slices get parallel sockets.
  const SOCKETS = 3;
  const rpcs = Array.from({ length: SOCKETS }, () => c.rpc('wss://www.deribit.com/ws/api/v2', c.signal));
  try {
    return await pagedByWindow(c, {
      sliceMs: 10 * M,
      conc: 6,
      gapMs: 60, // public credits refill ~20 requests/s
      page: async (start, end, wk) => {
        const m = await rpcs[wk % SOCKETS].call(
          { jsonrpc: '2.0', method: 'public/get_last_trades_by_instrument_and_time', params: { instrument_name: instrument, start_timestamp: start, end_timestamp: end, count: 1000, sorting: 'desc' } },
          'id',
        );
        const r = m.result as { trades?: Array<Record<string, unknown>>; has_more?: boolean } | undefined;
        return { trades: parseDeribitTrades(r?.trades ?? [], instrument), more: !!r?.has_more };
      },
    });
  } finally {
    for (const r of rpcs) r.close();
  }
}

async function deriv(c: Ctx, symbol: string): Promise<HTrade[]> {
  const rpc = c.rpc(DERIV_PUBLIC_WS, c.signal);
  const ticks: Array<{ ts: number; price: number }> = [];
  try {
    let end: number | 'latest' = 'latest';
    // The public gateway answers at most ~1000 ticks per request whatever `count` says: page by `end`.
    for (let page = 0; page < 30 && !c.expired(); page++) {
      const m = await rpc.call({ ticks_history: symbol, style: 'ticks', count: 5000, end, start: Math.floor(c.since / 1000) }, 'req_id');
      const h = m.history as { prices?: number[]; times?: number[] } | undefined;
      const n = Math.min(h?.prices?.length ?? 0, h?.times?.length ?? 0);
      if (!n) break;
      let oldest = Infinity;
      for (let i = 0; i < n; i++) {
        const ts = Number(h!.times![i]) * 1000;
        ticks.push({ ts, price: Number(h!.prices![i]) });
        oldest = Math.min(oldest, ts);
      }
      c.progress(ticks.length, oldest);
      if (oldest <= c.since || ticks.length >= c.maxTrades) break;
      end = Math.floor(oldest / 1000) - 1;
    }
  } catch (e) {
    if (c.outer.aborted || !ticks.length) throw e;
  } finally {
    rpc.close();
  }
  return derivTicksToTrades(ticks);
}

async function bitfinex(c: Ctx, symbol: string): Promise<HTrade[]> {
  const pc: Ctx = { ...c, fetch: c.pub };
  const out: HTrade[] = [];
  const pacer = new Pacer(1000);
  let end = c.until;
  for (let page = 0; page < 40 && !c.expired() && out.length < c.maxTrades; page++) {
    await pacer.wait(c.signal);
    let rows: unknown[][];
    try {
      rows = (await getJson<unknown[][]>(pc, `https://api-pub.bitfinex.com/v2/trades/${encodeURIComponent(symbol)}/hist?limit=10000&sort=-1&start=${c.since}&end=${end}`)).json;
    } catch (e) {
      if (page === 0 || c.outer.aborted) throw e;
      break;
    }
    const p = parseBitfinexTrades(Array.isArray(rows) ? rows : []);
    out.push(...p);
    c.progress(out.length, minTs(out));
    if (p.length < 10_000) break;
    const oldest = minTs(p);
    end = oldest < end ? oldest : end - 1; // `end` is inclusive: overlap is deduped by id
  }
  return out;
}

async function bitmex(c: Ctx, symbol: string): Promise<HTrade[]> {
  const pc: Ctx = { ...c, fetch: c.pub };
  const iso = (ms: number) => new Date(ms).toISOString();
  const base = `https://www.bitmex.com/api/v1/trade?symbol=${encodeURIComponent(symbol)}&count=1000&reverse=true&startTime=${iso(c.since)}&endTime=${iso(c.until)}`;
  const get = async (k: number) => parseBitmexTrades((await getJson<Array<Record<string, unknown>>>(pc, `${base}&start=${k * 1000}`)).json, symbol, k * 1000);
  return pagedById(c, {
    conc: 1,
    gapMs: 2100, // 30 requests / min without an API key
    maxPages: 150,
    newest: () => get(0),
    page: (k) => get(k),
  });
}

async function phemex(c: Ctx, symbol: string): Promise<HTrade[]> {
  const rows = await wsRequest<unknown[][]>(
    'wss://ws.phemex.com',
    { id: 9, method: 'trade_p.subscribe', params: [symbol] },
    (m) => {
      const x = m as { trades_p?: unknown[][]; type?: string; symbol?: string };
      return x.type === 'snapshot' && x.symbol === symbol && Array.isArray(x.trades_p) ? x.trades_p : undefined;
    },
    c.signal,
  );
  const t = parsePhemexTrades(rows);
  c.progress(t.length, minTs(t));
  return t;
}

/**
 * Bitget USDT-futures: GET /api/v2/mix/market/fills-history (public, CORS-enabled, ≤ 1000 trades per call, newest
 * first, startTime / endTime window ≤ 7 days). One page is only ~30–60 s of BTC, and the limit is 10 requests / s per
 * IP, so within the history deadline this covers roughly the last hour of a busy contract; older bars stay
 * candle-estimated.
 */
async function bitget(c: Ctx, symbol: string): Promise<HTrade[]> {
  const base = `https://api.bitget.com/api/v2/mix/market/fills-history?symbol=${encodeURIComponent(symbol)}&productType=USDT-FUTURES&limit=1000`;
  return pagedByWindow(c, {
    sliceMs: 5 * M,
    conc: 4,
    gapMs: 110, // 10 requests / s per IP
    page: async (start, end) => {
      const { json } = await getJson<{ code?: string; msg?: string; data?: Array<Record<string, unknown>> }>(c, `${base}&startTime=${start}&endTime=${end}`);
      if (json.code && json.code !== '00000') throw new FatalHttp(`bitget ${json.code} ${json.msg ?? ''}`);
      const trades = parseBitgetTrades(json.data ?? []);
      return { trades, more: trades.length >= 1000 };
    },
  });
}

/** CCXT venue: the main process pages recent trades back while the venue allows; see electron/ccxtFeeds.cjs. */
async function ccxtHistory(c: Ctx, feed: CcxtFeed, deadline: number): Promise<HTrade[]> {
  const rows = await ccxtRecentTrades(feed, c.since, c.maxTrades, Math.max(1000, deadline - Date.now() - 500));
  const t: HTrade[] = rows.map(([ts, price, size, sd, id], seq) => ({ ts, price, size, side: side(sd > 0), id, seq }));
  c.progress(t.length, minTs(t));
  return t.filter(ok);
}

async function whitebit(c: Ctx, market: string): Promise<HTrade[]> {
  const rpc = c.rpc('wss://api.whitebit.com/ws', c.signal);
  try {
    const m = await rpc.call({ method: 'trades_request', params: [market, 1000, 0] }, 'id');
    const t = parseWhitebitTrades((m.result as Array<Record<string, unknown>> | undefined) ?? []);
    c.progress(t.length, minTs(t));
    return t;
  } finally {
    rpc.close();
  }
}

/**
 * Fetches the venue's real trades in [sinceMs, untilMs] (ascending, deduped, venue units/side), newest
 * first so a deadline or the trade cap keeps the most recent contiguous run. Resolves [] when the venue
 * has no trade history; rejects when the first request fails or `signal` aborts.
 */
export async function fetchTradeHistory(feed: MarketFeed, sinceMs: number, untilMs: number, opts: TradeHistoryOptions = {}): Promise<Trade[]> {
  const kind = kindOf(feed);
  if (!kind) return [];
  const f = unwrap(feed);
  const outer = opts.signal ?? new AbortController().signal;
  const inner = new AbortController();
  const onOuter = () => inner.abort();
  outer.addEventListener('abort', onOuter, { once: true });
  const deadline = Date.now() + (opts.deadlineMs ?? TRADE_HISTORY_DEFAULTS.deadlineMs);
  const timer = setTimeout(() => inner.abort(), Math.max(0, deadline - Date.now()) + 2000); // in-flight pages get 2 s grace
  // A venue whose DNS stalls (instead of failing) must not hold the live chart for the whole deadline.
  let answered = false;
  const firstTimer = setTimeout(() => answered || inner.abort(), opts.firstResponseMs ?? 8000);
  const maxTrades = opts.maxTrades ?? TRADE_HISTORY_DEFAULTS.maxTrades;
  let lastFrac = -1;
  const c: Ctx = {
    since: sinceMs,
    until: untilMs,
    maxTrades,
    signal: inner.signal,
    outer,
    fetch: opts.fetch ?? ((...a) => fetch(...a)),
    pub: opts.fetch ?? ((input, init) => publicFetch(String(input), init)),
    rpc: opts.rpc ?? openRpc,
    expired: () => Date.now() >= deadline || inner.signal.aborted,
    progress: (n, oldest) => {
      answered = true;
      const span = Math.max(1, untilMs - sinceMs);
      const frac = Math.min(1, Math.max(n / maxTrades, Number.isFinite(oldest) ? (untilMs - oldest) / span : 0));
      if (frac - lastFrac >= 0.01 || frac === 1) {
        lastFrac = frac;
        opts.onProgress?.(frac, n);
      }
    },
  };
  if (outer.aborted) throw new Error('aborted');
  try {
    let raw: HTrade[];
    switch (kind) {
      case 'binance':
        raw = await binance(c, f.symbol);
        break;
      case 'okx':
        raw = await okx(c, f as OkxFeed);
        break;
      case 'coinbase':
        raw = await coinbase(c, f.symbol);
        break;
      case 'bitstamp':
        raw = await bitstamp(c, f.symbol);
        break;
      case 'bybit':
        raw = await bybit(c, f.symbol);
        break;
      case 'kraken':
        raw = await kraken(c, f.symbol);
        break;
      case 'deribit':
        raw = await deribit(c, f.symbol);
        break;
      case 'deriv':
        raw = await deriv(c, f.symbol);
        break;
      case 'bitfinex':
        raw = await bitfinex(c, f.symbol);
        break;
      case 'bitmex':
        raw = await bitmex(c, f.symbol);
        break;
      case 'phemex':
        raw = await phemex(c, f.symbol);
        break;
      case 'whitebit':
        raw = await whitebit(c, f.symbol);
        break;
      case 'bitget':
        raw = await bitget(c, f.symbol);
        break;
      case 'vest':
        raw = await vest(c, f.symbol);
        break;
      case 'ccxt':
        raw = await ccxtHistory(c, f as CcxtFeed, deadline);
        break;
    }
    if (outer.aborted) throw new Error('aborted');
    let trades = normalizeTrades(raw.filter((t) => t.ts >= sinceMs));
    if (kind === 'okx') trades = aggregateOkxFills(trades);
    return (trades.length > maxTrades ? trades.slice(trades.length - maxTrades) : trades).map(strip);
  } finally {
    clearTimeout(timer);
    clearTimeout(firstTimer);
    outer.removeEventListener('abort', onOuter);
  }
}
