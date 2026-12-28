import { BookLevel, BookSnapshot, FootprintBar, PriceGrid, Side, Trade } from '../core/types';
import { applyTrade, newBar } from '../core/footprint';
import { Candle, candleToBar, resample } from './history';
import { futuresTick } from './futuresSpecs';
import { DAY, isCalendarTf, tfBucketStart, tfDivides } from '../core/timeframes';

/**
 * TradeMax bridge protocol v2 (NinjaTrader 8 indicator ↔ TradeMax, MetaTrader 5 EA ↔ TradeMax, ATAS indicator ↔ TradeMax).
 * Pure parsing / encoding / state, shared by NinjaTraderBridgeFeed, ApexBridgeFeed, Mt5BridgeFeed and AtasBridgeFeed.
 *
 * v1 (still accepted): {t:'trade',ts,p,s,side} and {t:'book',ts,bids,asks}; no hello, no history.
 *
 * v2, bridge → TradeMax (one JSON object per WebSocket frame / per line):
 *   {t:'hello', v:2, src:'nt8'|'mt5'|'atas', symbol, tickSize, pointValue?, tickValue?, contractSize?, digits?, point?,
 *    exchange?, mode?:'trade'|'quote', hbMs?, orders?:{allowed:boolean}, clusters?:boolean} → always followed by history
 *   {t:'hticks', d:[[ts, price, size, side(1 buy | -1 sell), flags?], …]}          (chunks, ascending)
 *   {t:'hbars', tf:<candle ms, 0 = irregular>, stamp:'open'|'close', d:[[t,o,h,l,c,v], …]}
 *   {t:'hclusters', tf:<candle ms, 0 = irregular>, stamp:'open'|'close',            (optional, ATAS bridge)
 *    d:[[t,o,h,l,c,v, [[price, bid, ask, between?], …], maxDelta?, minDelta?, trades?], …]}
 *      exact footprint candles: per price, bid = aggressive sells, ask = aggressive buys, between = volume with no
 *      aggressor (split half/half, so delta = Σ ask − bid). hticks sent with hclusters are the trades AFTER the
 *      last cluster (the forming candle); they are added on top of the cluster bars. Bridges/apps that do not
 *      know hclusters ignore it (unknown messages are dropped).
 *   {t:'history-end', ticks?, bars?, clusters?}
 *   {t:'ping', ts} / {t:'pong', id?, ts?}
 *   execution events: order-ack, order-reject, fill, position, account (see ExecEvent)
 * TradeMax → bridge: {t:'resync'} {t:'ping',id} {t:'accounts'} and the order commands (see BridgeCommand).
 * All timestamps are UTC epoch milliseconds (the MT5 EA converts from broker server time).
 */

export interface BridgeHello {
  v: number;
  src: string;
  symbol: string;
  tickSize?: number;
  pointValue?: number;
  tickValue?: number;
  contractSize?: number;
  digits?: number;
  point?: number;
  mode?: 'trade' | 'quote';
  hbMs?: number;
  ordersAllowed: boolean;
  /** Accounts announced in the hello (names / ids), if any. */
  accounts?: string[];
  /** Exchange / venue of the instrument (ATAS). */
  exchange?: string;
  /** The bridge sends exact footprint history (hclusters). */
  clusters?: boolean;
}

/** One exact footprint candle from `hclusters`. */
export interface BridgeCluster {
  /** Candle time as sent (open or close stamp, see the history's clusterStamp). */
  t: number;
  o: number;
  h: number;
  l: number;
  c: number;
  v: number;
  /** [price, bid (aggressive sells), ask (aggressive buys), between (no aggressor)]. */
  levels: Array<[number, number, number, number]>;
  maxDelta?: number;
  minDelta?: number;
  trades?: number;
}

export interface BridgeCandle {
  /** Candle time as sent (open or close stamp, see `stamp`). */
  t: number;
  o: number;
  h: number;
  l: number;
  c: number;
  v: number;
}

export interface BridgeHistory {
  trades: Trade[];
  candles: BridgeCandle[];
  /** Candle length in ms (0 = irregular bars such as range/renko). */
  candleTfMs: number;
  stamp: 'open' | 'close';
  /** Exact footprint candles (hclusters); empty for bridges that do not send them. */
  clusters: BridgeCluster[];
  /** Cluster candle length in ms (0 = irregular: tick / range / volume charts). */
  clusterTfMs: number;
  clusterStamp: 'open' | 'close';
  /** True when history-end did not arrive and the timeout closed the history. */
  partial?: boolean;
}

// ───────────────────────────────── Execution (v2) ─────────────────────────────────

export type OrderType = 'market' | 'limit' | 'stop';
export interface OrderCommand {
  t: 'order';
  id: string;
  account: string;
  symbol: string;
  side: Side;
  qty: number;
  type: OrderType;
  price?: number;
  sl?: number;
  tp?: number;
  tif: 'day' | 'gtc';
  tag: string;
}
export interface ModifyCommand {
  t: 'modify';
  id: string;
  account: string;
  sl?: number;
  tp?: number;
  price?: number;
}
export interface CancelCommand {
  t: 'cancel';
  id: string;
  account: string;
}
export interface FlattenCommand {
  t: 'flatten';
  account?: string;
  /** Omitted = every symbol on the account (kill switch). */
  symbol?: string;
}
export type BridgeCommand = OrderCommand | ModifyCommand | CancelCommand | FlattenCommand | { t: 'resync' } | { t: 'ping'; id: number } | { t: 'accounts' };

export interface AccountInfo {
  id: string;
  name: string;
  balance?: number;
  equity?: number;
  realized?: number;
  unrealized?: number;
  currency?: string;
  /** Bridge accepts order commands (its "Allow order commands" switch is on and trading is permitted). */
  ordersAllowed: boolean;
  /** Why orders are not allowed (Algo Trading off, switch off…). */
  reason?: string;
  /** Demo / simulation account (NT8 Sim*, MT5 demo); undefined = unknown. */
  demo?: boolean;
}

export type ExecEvent =
  | { t: 'order-ack'; id: string; account?: string; status: string; brokerId?: string }
  | { t: 'order-reject'; id: string; account?: string; reason: string }
  | { t: 'fill'; id: string; account: string; symbol: string; side: Side; qty: number; price: number; ts: number; role: 'entry' | 'sl' | 'tp' | 'exit' }
  | { t: 'position'; account: string; symbol: string; qty: number; avg: number; upnl?: number }
  | { t: 'account'; account: AccountInfo };

const isNum = (x: unknown): x is number => typeof x === 'number' && Number.isFinite(x);
const optNum = (x: unknown): number | undefined => (isNum(x) ? x : undefined);
const str = (x: unknown): string | undefined => (typeof x === 'string' ? x : typeof x === 'number' ? String(x) : undefined);
const sideOf = (x: unknown): Side | undefined => (x === 'buy' || x === 1 ? 'buy' : x === 'sell' || x === -1 ? 'sell' : undefined);

/** Parses a v2 hello; undefined if the message is not a usable hello. */
export function parseHello(m: unknown): BridgeHello | undefined {
  const o = m as Record<string, unknown> | null;
  if (!o || o.t !== 'hello') return undefined;
  const symbol = str(o.symbol)?.trim();
  if (!symbol) return undefined;
  const orders = o.orders as { allowed?: unknown } | undefined;
  const mode = o.mode === 'quote' ? 'quote' : o.mode === 'trade' ? 'trade' : undefined;
  return {
    v: optNum(o.v) ?? 2,
    src: str(o.src) ?? '',
    symbol,
    tickSize: optNum(o.tickSize) && (o.tickSize as number) > 0 ? (o.tickSize as number) : undefined,
    pointValue: optNum(o.pointValue) && (o.pointValue as number) > 0 ? (o.pointValue as number) : undefined,
    tickValue: optNum(o.tickValue) && (o.tickValue as number) > 0 ? (o.tickValue as number) : undefined,
    contractSize: optNum(o.contractSize),
    digits: optNum(o.digits),
    point: optNum(o.point) && (o.point as number) > 0 ? (o.point as number) : undefined,
    mode,
    hbMs: optNum(o.hbMs),
    ordersAllowed: !!orders && orders.allowed === true,
    accounts: Array.isArray(o.accounts) ? (o.accounts as unknown[]).map(str).filter((s): s is string => !!s) : undefined,
    exchange: str(o.exchange) || undefined,
    clusters: o.clusters === true ? true : undefined,
  };
}

const round10 = (x: number) => Number(x.toPrecision(10));

/** Footprint row size the hello implies: tick size → known futures tick → MT5 point. */
export function rowSizeFromHello(h: BridgeHello): number | undefined {
  if (h.tickSize && h.tickSize > 0) return round10(h.tickSize);
  const ft = futuresTick(h.symbol);
  if (ft) return ft;
  return h.point && h.point > 0 ? round10(h.point) : undefined;
}

/** Currency per 1.0 price move per contract/lot: explicit pointValue, else tickValue ÷ tickSize. */
export function pointValueFromHello(h: BridgeHello): number | undefined {
  if (h.pointValue && h.pointValue > 0) return round10(h.pointValue);
  const tick = h.tickSize ?? h.point;
  if (h.tickValue && h.tickValue > 0 && tick && tick > 0) return round10(h.tickValue / tick);
  return undefined;
}

/** Placeholder labels a bridge feed starts with before the bridge has said which instrument it streams. */
export const BRIDGE_PLACEHOLDER = new Set(['NT8', 'MT5', 'ATAS', '']);

/**
 * Does a hello require a clean feed restart? Yes when the bridge instrument differs from the feed's symbol
 * (first hello after a placeholder, NT8 instrument switch, EA moved to another chart) or when the row size is
 * on auto and the bridge tick size differs from the grid's row size.
 */
export function bridgeNeedsRestart(cur: { symbol: string; rowSize: number; autoRow: boolean }, h: BridgeHello): { restart: boolean; reason?: string } {
  if (cur.symbol !== h.symbol)
    return { restart: true, reason: BRIDGE_PLACEHOLDER.has(cur.symbol) ? `bridge instrument ${h.symbol}` : `instrument changed ${cur.symbol} → ${h.symbol}` };
  const row = rowSizeFromHello(h);
  if (cur.autoRow && row && Math.abs(row - cur.rowSize) > 1e-12) return { restart: true, reason: `tick size ${row} (row ${cur.rowSize})` };
  return { restart: false };
}

/** Parses one history tick row [ts, p, s, side, flags?]. */
export function parseHistTick(r: unknown): Trade | undefined {
  if (!Array.isArray(r) || r.length < 4) return undefined;
  const [ts, p, s, sd] = r;
  const side = sideOf(sd);
  if (!isNum(ts) || !isNum(p) || !isNum(s) || !side || s <= 0 || p <= 0) return undefined;
  return { ts, price: p, size: s, side };
}

export function parseHistBar(r: unknown): BridgeCandle | undefined {
  if (!Array.isArray(r) || r.length < 6) return undefined;
  const [t, o, h, l, c, v] = r;
  if (![t, o, h, l, c, v].every(isNum) || h < l || v < 0) return undefined;
  return { t, o, h, l, c, v };
}

/** Parses one hclusters row [t,o,h,l,c,v,[[price,bid,ask,between?],…],maxDelta?,minDelta?,trades?]. */
export function parseHistCluster(r: unknown): BridgeCluster | undefined {
  if (!Array.isArray(r) || r.length < 7) return undefined;
  const base = parseHistBar(r);
  if (!base || !Array.isArray(r[6])) return undefined;
  const levels: BridgeCluster['levels'] = [];
  for (const l of r[6] as unknown[]) {
    if (!Array.isArray(l) || !isNum(l[0]) || l[0] <= 0) continue;
    const bid = isNum(l[1]) && l[1] > 0 ? l[1] : 0;
    const ask = isNum(l[2]) && l[2] > 0 ? l[2] : 0;
    const btw = isNum(l[3]) && l[3] > 0 ? l[3] : 0;
    if (bid + ask + btw > 0) levels.push([l[0], bid, ask, btw]);
  }
  return { ...base, levels, maxDelta: optNum(r[7]), minDelta: optNum(r[8]), trades: optNum(r[9]) };
}

function parseLevels(x: unknown): BookLevel[] {
  if (!Array.isArray(x)) return [];
  const out: BookLevel[] = [];
  for (const l of x) if (Array.isArray(l) && isNum(l[0]) && isNum(l[1])) out.push([l[0], l[1]]);
  return out;
}

/** v1/v2 live trade frame. */
export function parseTrade(m: unknown): Trade | undefined {
  const o = m as Record<string, unknown> | null;
  if (!o || o.t !== 'trade' || !isNum(o.ts) || !isNum(o.p) || !isNum(o.s)) return undefined;
  return { ts: o.ts, price: o.p, size: o.s, side: o.side === 'buy' ? 'buy' : 'sell' };
}

export function parseBook(m: unknown): BookSnapshot | undefined {
  const o = m as Record<string, unknown> | null;
  if (!o || o.t !== 'book' || !isNum(o.ts)) return undefined;
  return { ts: o.ts, bids: parseLevels(o.bids), asks: parseLevels(o.asks) };
}

function parseAccount(o: Record<string, unknown>): AccountInfo | undefined {
  const a = (o.account && typeof o.account === 'object' ? o.account : o) as Record<string, unknown>;
  const id = str(a.id) ?? str(a.name);
  if (!id) return undefined;
  return {
    id,
    name: str(a.name) ?? id,
    balance: optNum(a.balance),
    equity: optNum(a.equity),
    realized: optNum(a.rpnl ?? a.realized),
    unrealized: optNum(a.upnl ?? a.unrealized),
    currency: str(a.currency),
    ordersAllowed: a.allowOrders === true || a.ordersAllowed === true,
    reason: str(a.reason),
    demo: typeof a.demo === 'boolean' ? a.demo : undefined,
  };
}

/** Bridge → TradeMax execution event; undefined if malformed. */
export function parseExecEvent(m: unknown): ExecEvent | undefined {
  const o = m as Record<string, unknown> | null;
  if (!o || typeof o.t !== 'string') return undefined;
  switch (o.t) {
    case 'order-ack': {
      const id = str(o.id);
      return id ? { t: 'order-ack', id, account: str(o.account), status: str(o.status) ?? 'accepted', brokerId: str(o.brokerId) } : undefined;
    }
    case 'order-reject': {
      const id = str(o.id);
      return id !== undefined ? { t: 'order-reject', id, account: str(o.account), reason: str(o.reason) ?? 'rejected' } : undefined;
    }
    case 'fill': {
      const id = str(o.id) ?? '';
      const side = sideOf(o.side);
      const account = str(o.account);
      const symbol = str(o.symbol);
      if (!side || !account || !symbol || !isNum(o.qty) || !isNum(o.price) || o.qty <= 0) return undefined;
      const role = o.role === 'sl' || o.role === 'tp' || o.role === 'exit' ? o.role : 'entry';
      return { t: 'fill', id, account, symbol, side, qty: o.qty, price: o.price, ts: optNum(o.ts) ?? Date.now(), role };
    }
    case 'position': {
      const account = str(o.account);
      const symbol = str(o.symbol);
      if (!account || !symbol || !isNum(o.qty)) return undefined;
      return { t: 'position', account, symbol, qty: o.qty, avg: optNum(o.avg) ?? 0, upnl: optNum(o.upnl) };
    }
    case 'account': {
      const a = parseAccount(o);
      return a ? { t: 'account', account: a } : undefined;
    }
    default:
      return undefined;
  }
}

/** Validates and serializes a TradeMax → bridge command. Throws on an invalid order. */
export function encodeCommand(c: BridgeCommand): string {
  if (c.t === 'order') {
    if (!c.id || !c.account || !c.symbol) throw new Error('order needs id, account and symbol');
    if (c.side !== 'buy' && c.side !== 'sell') throw new Error('order side must be buy or sell');
    if (!(isNum(c.qty) && c.qty > 0)) throw new Error('order qty must be > 0');
    if (c.type !== 'market' && c.type !== 'limit' && c.type !== 'stop') throw new Error('order type must be market, limit or stop');
    if (c.type !== 'market' && !(isNum(c.price) && c.price > 0)) throw new Error(`${c.type} order needs a price`);
    for (const k of ['sl', 'tp'] as const) if (c[k] !== undefined && !(isNum(c[k]) && (c[k] as number) > 0)) throw new Error(`invalid ${k}`);
    if (c.tif !== 'day' && c.tif !== 'gtc') throw new Error('tif must be day or gtc');
  } else if (c.t === 'modify') {
    if (!c.id || !c.account) throw new Error('modify needs id and account');
    for (const k of ['sl', 'tp', 'price'] as const) if (c[k] !== undefined && !(isNum(c[k]) && (c[k] as number) > 0)) throw new Error(`invalid ${k}`);
  } else if (c.t === 'cancel') {
    if (!c.id || !c.account) throw new Error('cancel needs id and account');
  }
  return JSON.stringify(c);
}

// ───────────────────────────────── Session / history ─────────────────────────────────

export type BridgeOut =
  | { k: 'trade'; trade: Trade }
  | { k: 'book'; book: BookSnapshot }
  | { k: 'hello'; hello: BridgeHello; previous?: BridgeHello }
  | { k: 'history-end'; history: BridgeHistory }
  | { k: 'exec'; ev: ExecEvent }
  | { k: 'ping' }
  | { k: 'pong'; id?: number };

/** Upper bound on history ticks kept (memory guard). */
export const MAX_HISTORY_TICKS = 2_000_000;

/**
 * Message state machine of one bridge connection. A v2 hello opens a history; hticks/hbars accumulate until
 * history-end (or `forceEnd()`), which yields the history sorted by time. History chunks outside a hello are
 * ignored (stale frames from a resync), live trades/books pass straight through. v1 bridges never send a hello,
 * so their trades and books simply pass through.
 */
export class BridgeSession {
  hello?: BridgeHello;
  private hist?: BridgeHistory;

  get inHistory(): boolean {
    return this.hist !== undefined;
  }

  handle(m: unknown): BridgeOut[] {
    const o = m as { t?: unknown } | null;
    if (!o || typeof o.t !== 'string') return [];
    switch (o.t) {
      case 'trade': {
        const t = parseTrade(m);
        return t ? [{ k: 'trade', trade: t }] : [];
      }
      case 'book': {
        const b = parseBook(m);
        return b ? [{ k: 'book', book: b }] : [];
      }
      case 'hello': {
        const h = parseHello(m);
        if (!h) return [];
        const previous = this.hello;
        this.hello = h;
        this.hist = { trades: [], candles: [], candleTfMs: 0, stamp: 'open', clusters: [], clusterTfMs: 0, clusterStamp: 'open' };
        return [{ k: 'hello', hello: h, previous }];
      }
      case 'hclusters': {
        const x = m as { d?: unknown; tf?: unknown; stamp?: unknown };
        if (!this.hist || !Array.isArray(x.d)) return [];
        if (isNum(x.tf) && x.tf >= 0) this.hist.clusterTfMs = x.tf;
        this.hist.clusterStamp = x.stamp === 'close' ? 'close' : 'open';
        for (const r of x.d) {
          const c = parseHistCluster(r);
          if (c) this.hist.clusters.push(c);
        }
        return [];
      }
      case 'hticks': {
        const d = (m as { d?: unknown }).d;
        if (!this.hist || !Array.isArray(d)) return [];
        for (const r of d) {
          if (this.hist.trades.length >= MAX_HISTORY_TICKS) break;
          const t = parseHistTick(r);
          if (t) this.hist.trades.push(t);
        }
        return [];
      }
      case 'hbars': {
        const x = m as { d?: unknown; tf?: unknown; stamp?: unknown };
        if (!this.hist || !Array.isArray(x.d)) return [];
        if (isNum(x.tf) && x.tf >= 0) this.hist.candleTfMs = x.tf;
        this.hist.stamp = x.stamp === 'close' ? 'close' : 'open';
        for (const r of x.d) {
          const c = parseHistBar(r);
          if (c) this.hist.candles.push(c);
        }
        return [];
      }
      case 'history-end':
        return this.end(false);
      case 'ping':
        return [{ k: 'ping' }];
      case 'pong':
        return [{ k: 'pong', id: optNum((m as { id?: unknown }).id) }];
      default: {
        const ev = parseExecEvent(m);
        return ev ? [{ k: 'exec', ev }] : [];
      }
    }
  }

  /** Closes an open history (timeout / disconnect) with what has arrived so far. */
  forceEnd(): BridgeOut[] {
    return this.end(true);
  }

  /** Drops an open history without delivering it (connection lost). */
  reset(): void {
    this.hist = undefined;
  }

  private end(partial: boolean): BridgeOut[] {
    const h = this.hist;
    if (!h) return [];
    this.hist = undefined;
    // Stable time sort (chunks are normally ascending already).
    if (h.trades.some((t, i) => i > 0 && t.ts < h.trades[i - 1].ts)) h.trades = h.trades.map((t, i) => ({ t, i })).sort((a, b) => a.t.ts - b.t.ts || a.i - b.i).map((x) => x.t);
    h.candles.sort((a, b) => a.t - b.t);
    h.clusters.sort((a, b) => a.t - b.t);
    if (partial) h.partial = true;
    return [{ k: 'history-end', history: h }];
  }
}

/** Bridge candles → approximate footprint bars in the app's timeframe (open-stamped, resampled). */
export function bridgeCandlesToBars(h: Pick<BridgeHistory, 'candles' | 'candleTfMs' | 'stamp'>, tfMs: number, grid: PriceGrid): FootprintBar[] {
  if (!h.candles.length) return [];
  const shift = h.stamp === 'close' && h.candleTfMs > 0 ? h.candleTfMs : 0;
  const ks: Candle[] = h.candles.map((c) => ({ t: c.t - shift, o: c.o, h: c.h, l: c.l, c: c.c, v: c.v })).sort((a, b) => a.t - b.t);
  return resample(ks, tfMs, h.candleTfMs).map((k) => candleToBar(k, grid));
}

/** Can clusters of `clusterTfMs` be merged into app bars of `tfMs` without splitting a candle? */
export function clustersExactFor(clusterTfMs: number, tfMs: number): boolean {
  return tfDivides(clusterTfMs, tfMs);
}

/**
 * Exact footprint bars from hclusters, in the app timeframe. Clusters merge into the bar their open time falls in;
 * levels are summed per grid row (bid / ask exact, "between" split half/half), delta = Σ ask − bid. maxDelta /
 * minDelta are exact when every merged cluster has them (running prefix + each candle's own extremes), otherwise
 * estimated from the final delta and flagged `deltaRangeEstimated`. Bars are approx (≈) when the cluster
 * timeframe does not divide the app timeframe (irregular tick/range charts or a larger chart timeframe): the
 * per-price data is still real, but the bar boundaries are not. A cluster without levels falls back to the
 * candle estimate.
 */
export function bridgeClustersToBars(
  h: Pick<BridgeHistory, 'clusters' | 'clusterTfMs' | 'clusterStamp'>,
  tfMs: number,
  grid: PriceGrid,
): FootprintBar[] {
  if (!h.clusters.length) return [];
  const shift = h.clusterStamp === 'close' && h.clusterTfMs > 0 ? h.clusterTfMs : 0;
  const exact = clustersExactFor(h.clusterTfMs, tfMs);
  const out: FootprintBar[] = [];
  let ranged = true; // every merged cluster carried maxDelta/minDelta
  const finish = (b: FootprintBar | undefined) => {
    if (!b) return;
    if (!ranged) {
      b.maxDelta = Math.max(0, b.delta, b.maxDelta);
      b.minDelta = Math.min(0, b.delta, b.minDelta);
      b.deltaRangeEstimated = true;
    }
    if (!exact) b.approx = true;
  };
  const sorted = [...h.clusters].sort((a, b) => a.t - b.t);
  for (const c of sorted) {
    const open = c.t - shift;
    // 1W / 1M: by the cluster's midpoint, so a broker-time daily cluster lands in its UTC week / month.
    const start = isCalendarTf(tfMs) ? tfBucketStart(open + Math.min(h.clusterTfMs, DAY) / 2, tfMs) : Math.floor(open / tfMs) * tfMs;
    let bar = out[out.length - 1];
    if (!bar || bar.start !== start) {
      finish(bar);
      ranged = true;
      bar = { ...newBar(start, c.o), high: c.h, low: c.l };
      out.push(bar);
    } else {
      bar.high = Math.max(bar.high, c.h);
      bar.low = Math.min(bar.low, c.l);
    }
    bar.close = c.c;
    if (!c.levels.length) {
      // No cluster data for this candle: candle estimate, and the whole bar is no longer exact.
      const est = candleToBar({ t: start, o: c.o, h: c.h, l: c.l, c: c.c, v: c.v }, grid);
      for (const [row, l] of est.levels) {
        const cur = bar.levels.get(row) ?? { bid: 0, ask: 0 };
        cur.bid += l.bid;
        cur.ask += l.ask;
        bar.levels.set(row, cur);
      }
      bar.maxDelta = Math.max(bar.maxDelta, bar.delta + est.maxDelta);
      bar.minDelta = Math.min(bar.minDelta, bar.delta + est.minDelta);
      bar.delta += est.delta;
      bar.volume += c.v;
      bar.approx = true;
      continue;
    }
    let d = 0;
    let v = 0;
    for (const [price, bid, ask, btw] of c.levels) {
      const row = grid.row(price);
      const cur = bar.levels.get(row) ?? { bid: 0, ask: 0 };
      cur.bid += bid + btw / 2;
      cur.ask += ask + btw / 2;
      bar.levels.set(row, cur);
      d += ask - bid;
      v += bid + ask + btw;
    }
    if (c.maxDelta !== undefined && c.minDelta !== undefined) {
      bar.maxDelta = Math.max(bar.maxDelta, bar.delta + c.maxDelta);
      bar.minDelta = Math.min(bar.minDelta, bar.delta + c.minDelta);
    } else ranged = false;
    bar.delta += d;
    bar.volume += v;
    bar.trades += c.trades ?? 0;
  }
  finish(out[out.length - 1]);
  // Running extremes can never be inside the final delta / zero.
  for (const b of out) {
    b.maxDelta = Math.max(b.maxDelta, b.delta, 0);
    b.minDelta = Math.min(b.minDelta, b.delta, 0);
  }
  return out;
}

/**
 * Bridge history → bars for the app backfill. Without clusters: the candle estimate (hbars) and the ticks for an
 * exact replay. With clusters: candles older than the first cluster stay approximate, cluster bars are exact, and
 * the ticks after the last cluster (the forming candle) are added on top of the cluster bars here — so the
 * returned trade list is empty and the replay does not cut the merged bar at the first tick.
 */
export function bridgeHistoryToBars(hist: BridgeHistory, tfMs: number, grid: PriceGrid): { bars: FootprintBar[]; trades: Trade[]; clusterBars: number } {
  const candleBars = bridgeCandlesToBars(hist, tfMs, grid);
  if (!hist.clusters.length) return { bars: candleBars, trades: hist.trades, clusterBars: 0 };
  const cl = bridgeClustersToBars(hist, tfMs, grid);
  const firstStart = cl[0].start;
  const bars = [...candleBars.filter((b) => b.start < firstStart), ...cl];
  const last = hist.clusters[hist.clusters.length - 1];
  const shift = hist.clusterStamp === 'close' && hist.clusterTfMs > 0 ? hist.clusterTfMs : 0;
  // Ticks are only meant for what follows the last cluster; anything older is already in the clusters.
  const cutoff = hist.clusterTfMs > 0 ? last.t - shift + hist.clusterTfMs : last.t - shift + 1;
  for (const t of hist.trades) {
    if (t.ts < cutoff) continue;
    const start = tfBucketStart(t.ts, tfMs);
    let bar = bars[bars.length - 1];
    if (!bar || start > bar.start) {
      bar = newBar(start, t.price);
      bars.push(bar);
    } else if (start < bar.start) {
      const old = bars.find((b) => b.start === start);
      if (old) applyTrade(old, t, grid);
      continue;
    }
    applyTrade(bar, t, grid);
  }
  return { bars, trades: [], clusterBars: cl.length };
}

// ───────────────────────────────── Link (per feed) ─────────────────────────────────

export interface BridgeHistoryEvents {
  hello(h: BridgeHello, previous?: BridgeHello): void;
  historyEnd(h: BridgeHistory): void;
}

/**
 * The bridge side of a feed: session state, connection health, history timeout, exec-event fan-out and the
 * command channel back to the bridge. Owned by the feed (NT8 WebSocket client or MT5 IPC subscriber).
 */
export class BridgeLink {
  readonly session = new BridgeSession();
  connected = false;
  lastMsgAt = 0;
  lastDataAt = 0;
  /** Last error/disconnect detail. */
  detail = '';
  /** Web version: this broker link trades the signed-in user's OWN account (server/userBroker.ts), not shared keys. */
  ownAccount = false;
  readonly accounts = new Map<string, AccountInfo>();
  /** Last position reported per account|symbol since the connection opened, dropped by a later fill (then out of date). */
  readonly positions = new Map<string, Extract<ExecEvent, { t: 'position' }>>();
  private readonly helloCbs: Array<(h: BridgeHello, prev?: BridgeHello) => void> = [];
  private readonly histCbs: Array<(h: BridgeHistory) => void> = [];
  private readonly execCbs: Array<(e: ExecEvent) => void> = [];
  private readonly connCbs: Array<(c: boolean) => void> = [];
  private histTimer?: ReturnType<typeof setTimeout>;
  private pingSeq = 0;
  private readonly pings = new Map<number, (rtt: number | undefined) => void>();

  constructor(
    /** 'broker' = a direct broker-API connection attached to a market-data feed (src/exec/brokers): no hello / history. */
    readonly kind: 'nt8' | 'mt5' | 'atas' | 'dxfeed' | 'vendor' | 'broker',
    private sender: (line: string) => boolean,
    private readonly opts: { historyTimeoutMs?: number; now?: () => number } = {},
  ) {}

  get hello(): BridgeHello | undefined {
    return this.session.hello;
  }
  get version(): number {
    return this.session.hello?.v ?? (this.lastMsgAt ? 1 : 0);
  }
  private now(): number {
    return this.opts.now?.() ?? Date.now();
  }

  onHello(cb: (h: BridgeHello, prev?: BridgeHello) => void): void {
    this.helloCbs.push(cb);
  }
  onHistory(cb: (h: BridgeHistory) => void): void {
    this.histCbs.push(cb);
  }
  onExec(cb: (e: ExecEvent) => void): () => void {
    this.execCbs.push(cb);
    return () => {
      const i = this.execCbs.indexOf(cb);
      if (i >= 0) this.execCbs.splice(i, 1);
    };
  }
  onConnection(cb: (c: boolean) => void): void {
    this.connCbs.push(cb);
  }

  setConnected(c: boolean, detail = ''): void {
    this.detail = detail;
    if (!c) {
      this.session.reset();
      this.positions.clear();
      clearTimeout(this.histTimer);
    }
    if (c === this.connected) return;
    this.connected = c;
    for (const cb of this.connCbs) cb(c);
  }

  /** Replaces the command channel (a broker-API connection taking over a data-only vendor feed's link). */
  setSender(sender: (line: string) => boolean): void {
    this.sender = sender;
  }

  /** Sends a command to the bridge; false if not connected or the command is invalid. */
  send(cmd: BridgeCommand): boolean {
    let line: string;
    try {
      line = encodeCommand(cmd);
    } catch {
      return false;
    }
    return this.sender(line);
  }

  /** Round trip time to the bridge (v2), or undefined after `timeoutMs`. */
  ping(timeoutMs = 3000): Promise<number | undefined> {
    const id = ++this.pingSeq;
    const t0 = this.now();
    return new Promise((resolve) => {
      if (!this.send({ t: 'ping', id })) return resolve(undefined);
      const timer = setTimeout(() => {
        this.pings.delete(id);
        resolve(undefined);
      }, timeoutMs);
      this.pings.set(id, (rtt) => {
        clearTimeout(timer);
        resolve(rtt === undefined ? undefined : this.now() - t0);
      });
    });
  }

  /** Processes one decoded message; returns the live trades/books for the feed to emit. */
  handle(m: unknown): Array<{ k: 'trade'; trade: Trade } | { k: 'book'; book: BookSnapshot }> {
    const now = this.now();
    this.lastMsgAt = now;
    if (!this.connected) this.setConnected(true);
    const out: Array<{ k: 'trade'; trade: Trade } | { k: 'book'; book: BookSnapshot }> = [];
    for (const o of this.session.handle(m)) {
      if (o.k === 'trade' || o.k === 'book') {
        this.lastDataAt = now;
        out.push(o);
      } else if (o.k === 'hello') {
        this.armHistoryTimer();
        for (const cb of this.helloCbs) cb(o.hello, o.previous);
      } else if (o.k === 'history-end') {
        clearTimeout(this.histTimer);
        this.lastDataAt = now;
        for (const cb of this.histCbs) cb(o.history);
      } else if (o.k === 'ping') {
        this.sender(JSON.stringify({ t: 'pong', ts: now }));
      } else if (o.k === 'pong') {
        const cb = o.id !== undefined ? this.pings.get(o.id) : undefined;
        if (cb && o.id !== undefined) {
          this.pings.delete(o.id);
          cb(0);
        }
      } else if (o.k === 'exec') {
        if (o.ev.t === 'account') this.accounts.set(o.ev.account.id, o.ev.account);
        else if (o.ev.t === 'position') this.positions.set(`${o.ev.account}|${o.ev.symbol}`, o.ev);
        else if (o.ev.t === 'fill') this.positions.delete(`${o.ev.account}|${o.ev.symbol}`);
        for (const cb of this.execCbs) cb(o.ev);
      }
    }
    // Only history frames extend the window: live trades/pings must not keep a lost history-end from timing out.
    const t = (m as { t?: unknown } | null)?.t;
    if (this.session.inHistory && (t === 'hticks' || t === 'hbars' || t === 'hclusters')) this.armHistoryTimer();
    return out;
  }

  /** History timeout: no history-end within the window after the last history frame → deliver what arrived. */
  private armHistoryTimer(): void {
    clearTimeout(this.histTimer);
    this.histTimer = setTimeout(() => {
      for (const o of this.session.forceEnd()) if (o.k === 'history-end') for (const cb of this.histCbs) cb(o.history);
    }, this.opts.historyTimeoutMs ?? 30_000);
  }
}

/** A feed backed by a TradeMax bridge (NT8 / Apex / MT5). */
export interface BridgeFeedLike {
  readonly bridge: BridgeLink;
}

export function isBridgeFeed(f: unknown): f is BridgeFeedLike {
  return !!f && typeof f === 'object' && (f as { bridge?: unknown }).bridge instanceof BridgeLink;
}
