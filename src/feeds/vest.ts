/**
 * Vest Markets (next.vestmarkets.com) — public market data for every Vest perpetual: US stocks, gold / oil
 * (GC-PERP, CL-PERP, BZ-PERP …), forex (EUR-USD-PERP …) and crypto (BTC-PERP …). No login, no key.
 *  - Live: wss://ws.hz.vestmarkets.com/ws, {method:'SUBSCRIBE', params:['SYM@trades_batch','SYM@depth'], id}
 *    · trades_batch: [{id, price, qty, side ('buy' | 'sell' = taker side), time}] · depth: top-20 snapshots
 *    {bids:[[px, qty]], asks:[[px, qty]]} (verified 2026-11-09).
 *  - REST https://api-gateway.hz.vestmarkets.com: /v3/exchangeInfo (markets, ticks), /v3/ticker/24hr (volume),
 *    /v3/ticker/latest (mark price), /v3/trades?symbol=&limit=1000 (the last 1000 prints only — no start time).
 *  - No candle endpoint: history = candles built from the last 1000 trades (minutes to a few hours by market).
 * This is the API Vest's own web app uses; it is not documented ("API documentation — coming soon") and may change.
 * Market data only — nothing here can trade.
 */
import type { Side, Trade } from '../core/types';
import { ExchangeFeed } from './exchanges';
import { publicFetch } from './publicRest';
import { IS_WEB } from '../web/flags';

/** Vest REST sends no CORS header: the web build goes through its server (desktop and dev: unchanged). */
const vestFetch: typeof fetch = (...a) => (IS_WEB ? publicFetch(String(a[0]), a[1]) : fetch(...a));

export const VEST_REST = 'https://api-gateway.hz.vestmarkets.com';
export const VEST_WS = 'wss://ws.hz.vestmarkets.com/ws';
export const VEST_TRADES_MAX = 1000;

type Json = Record<string, unknown>;
const n = (v: unknown) => {
  const x = typeof v === 'number' ? v : Number(v);
  return Number.isFinite(x) ? x : NaN;
};

export interface VestTrade extends Trade {
  id: string;
}

/** /v3/trades rows and trades_batch items → trades (side = taker), oldest first. */
export function parseVestTrades(rows: readonly unknown[]): VestTrade[] {
  const out: VestTrade[] = [];
  for (const r of rows as Json[]) {
    const ts = n(r.time);
    const price = n(r.price);
    const size = n(r.qty);
    if (!Number.isFinite(ts) || !Number.isFinite(price) || !(size > 0)) continue;
    out.push({ id: String(r.id ?? `${ts}:${price}:${size}`), ts, price, size, side: (r.side === 'sell' ? 'sell' : 'buy') as Side });
  }
  return out.sort((a, b) => a.ts - b.ts);
}

export interface VestMarket {
  symbol: string;
  name: string;
  /** Vest asset class: 'stock' (incl. commodities), 'forex', 'crypto'. */
  asset: string;
  /** Vest's tags: commodity, index, etf, stock, dat. */
  categories: string[];
  /** Vest's short display name: NQ (NDX-USD-PERP), ES (SPX-USD-PERP), GC, QQQ, AAPL, BTC, EUR. */
  display: string;
  tick: number;
  base: string;
  trading: boolean;
  /** Logo URL (TradingView-style: …/palantir--big.svg) — the company name when there is no better one. */
  logo?: string;
  /** Maximum leverage and maintenance margin %: Vest's funded-account margin (stocks 5×, gold 25×, FX 100×) when given. */
  maxLev?: number;
  mmPct?: number;
}

/** /v3/exchangeInfo → markets. */
export function parseVestExchangeInfo(body: unknown): VestMarket[] {
  const rows = ((body as Json)?.symbols as Json[] | undefined) ?? [];
  return rows
    .filter((r) => typeof r.symbol === 'string')
    .map((r) => {
      const cats = Array.isArray(r.categories) ? (r.categories as string[]) : [];
      return {
        symbol: String(r.symbol),
        name: String(r.displayName ?? r.symbol),
        asset: String(r.asset ?? ''),
        categories: cats,
        display: String(r.displaySymbol ?? r.symbol).replace(/(-USD)?-PERP$/, ''),
        tick: n(r.minTickSize ?? r.defaultTickSize ?? (Array.isArray(r.tickSizes) ? r.tickSizes[0] : undefined)),
        base: String(r.base ?? r.symbol).replace(/-USD$/, ''),
        trading: r.tradingStatus === undefined || r.tradingStatus === 'TRADING',
        ...(typeof r.imageUrl === 'string' ? { logo: r.imageUrl } : {}),
        ...vestLimits(r),
      };
    });
}

/** Vest's leverage cap = 1 ÷ the initial margin ratio (the funded-account one when listed, as Vest's app shows:
 *  GC 0.04 → 25×, stocks 0.20 → 5×, FX 0.01 → 100×); maintenance margin = the listed maint ÷ init share of it. */
function vestLimits(r: Json): { maxLev?: number; mmPct?: number } {
  const init = n(r.initMarginRatio), maint = n(r.maintMarginRatio), funded = n(r.fundedInitMarginRatio);
  const im = Number.isFinite(funded) && funded > 0 ? funded : init;
  if (!(Number.isFinite(im) && im > 0)) return {};
  const share = Number.isFinite(maint) && Number.isFinite(init) && init > 0 ? maint / init : 0.5;
  return { maxLev: Math.max(1, Math.round(1 / im)), mmPct: im * share * 100 };
}

/** Picker group, as Vest's own tabs: Stocks, Forex, Crypto, Commodities, Indices, ETFs (DATs such as MSTR → Stocks). */
export function vestGroup(m: Pick<VestMarket, 'asset' | 'categories'>): string {
  const c = m.categories ?? [];
  if (c.includes('commodity')) return 'commodities';
  if (c.includes('index')) return 'indices';
  if (c.includes('etf')) return 'etfs';
  if (m.asset === 'forex') return 'forex';
  if (m.asset === 'crypto') return 'crypto';
  return 'stocks';
}

/** Vest perps quoted as BASE-PERP (commodities, crypto); everything else is BASE-USD-PERP. */
const VEST_PLAIN = new Set(['GC', 'CL', 'BZ', 'SI', 'NG', 'PL', 'HG', 'BTC', 'ETH', 'SOL', 'XRP', 'HYPE']);
/** Vest's display names that differ from the listed symbol. */
const VEST_ALIAS: Record<string, string> = { NQ: 'NDX-USD-PERP', ES: 'SPX-USD-PERP' };

/** Any way of typing a Vest market → its listed symbol: nq → NDX-USD-PERP, es → SPX-USD-PERP, gc → GC-PERP, qqq → QQQ-USD-PERP. */
export function vestSymbol(raw: string): string {
  const s = raw.trim().toUpperCase().replace(/\s+/g, '').replace(/\/USD$/, '');
  const base = s.replace(/(-USD)?-PERP$/, '').replace(/-USD$/, '');
  if (VEST_ALIAS[base]) return VEST_ALIAS[base];
  if (/-PERP$/.test(s) && !/^(NQ|ES)-PERP$/.test(s)) return s;
  return VEST_PLAIN.has(base) ? `${base}-PERP` : `${base}-USD-PERP`;
}

/** /v3/ticker/24hr or /v3/ticker/latest → symbol → numbers. */
export function parseVestTickers(body: unknown): Map<string, { quoteVolume?: number; mark?: number }> {
  const out = new Map<string, { quoteVolume?: number; mark?: number }>();
  for (const t of (((body as Json)?.tickers as Json[] | undefined) ?? [])) {
    if (typeof t.symbol !== 'string') continue;
    const qv = n(t.quoteVolume);
    const mk = n(t.markPrice);
    out.set(t.symbol, { quoteVolume: Number.isFinite(qv) ? qv : undefined, mark: Number.isFinite(mk) ? mk : undefined });
  }
  return out;
}

/** Candles of `intervalMs` from trades (ascending), with taker-buy volume and the trade count. */
export function vestCandles(trades: readonly Trade[], intervalMs: number): Array<{ t: number; o: number; h: number; l: number; c: number; v: number; buy: number; trades: number }> {
  const out: Array<{ t: number; o: number; h: number; l: number; c: number; v: number; buy: number; trades: number }> = [];
  for (const tr of [...trades].sort((a, b) => a.ts - b.ts)) {
    const t = Math.floor(tr.ts / intervalMs) * intervalMs;
    const k = out[out.length - 1];
    if (!k || k.t !== t) out.push({ t, o: tr.price, h: tr.price, l: tr.price, c: tr.price, v: tr.size, buy: tr.side === 'buy' ? tr.size : 0, trades: 1 });
    else {
      k.h = Math.max(k.h, tr.price);
      k.l = Math.min(k.l, tr.price);
      k.c = tr.price;
      k.v += tr.size;
      if (tr.side === 'buy') k.buy += tr.size;
      k.trades++;
    }
  }
  return out;
}

/** Candle intervals Vest's chart API serves (≈500 bars each, newest first; no paging further back). */
export const VEST_KLINE_INTERVALS: Record<number, string> = {
  60_000: '1m',
  180_000: '3m',
  300_000: '5m',
  900_000: '15m',
  1_800_000: '30m',
  3_600_000: '1h',
  7_200_000: '2h',
  14_400_000: '4h',
  86_400_000: '1d',
};

/** /v2/klines rows [openTime, o, h, l, c, volume, closeTime, …] → candles, oldest first (bad rows dropped). */
export function parseVestKlines(body: unknown): Array<{ t: number; o: number; h: number; l: number; c: number; v: number }> {
  const rows = ((body as Json)?.data as unknown[][] | undefined) ?? [];
  return rows
    .map((k) => ({ t: n(k[0]), o: n(k[1]), h: n(k[2]), l: n(k[3]), c: n(k[4]), v: Math.max(0, n(k[5]) || 0) }))
    .filter((k) => Number.isFinite(k.t) && Number.isFinite(k.o) && Number.isFinite(k.c) && k.h >= k.l)
    .sort((a, b) => a.t - b.t);
}

/** Vest's own chart candles (the history its web chart shows): ≈500 bars of `intervalMs`. */
export async function fetchVestKlines(symbol: string, intervalMs: number, signal?: AbortSignal, fetchFn: typeof fetch = vestFetch) {
  const iv = VEST_KLINE_INTERVALS[intervalMs];
  if (!iv) throw new Error(`Vest has no ${intervalMs / 60_000}-minute candles`);
  const r = await fetchFn(`${VEST_REST}/v2/klines?symbol=${encodeURIComponent(symbol)}&interval=${iv}`, { signal });
  if (!r.ok) throw new Error(`Vest candles HTTP ${r.status}`);
  return parseVestKlines(await r.json());
}

/** The last ≤ 1000 prints of a market (REST; no older trade history — older bars come from fetchVestKlines). */
export async function fetchVestTrades(symbol: string, signal?: AbortSignal, fetchFn: typeof fetch = vestFetch): Promise<VestTrade[]> {
  const r = await fetchFn(`${VEST_REST}/v3/trades?symbol=${encodeURIComponent(symbol)}&limit=${VEST_TRADES_MAX}`, { signal });
  if (!r.ok) throw new Error(`Vest trades HTTP ${r.status}`);
  return parseVestTrades((await r.json()) as unknown[]);
}

const DEDUPE_MAX = 3000;

/** Live trades (taker side) + top-20 book snapshots for one Vest market. */
export class VestFeed extends ExchangeFeed {
  readonly name: string = 'Vest Markets';
  /** Trade ids already emitted: a resubscribe can repeat the latest batch. */
  private readonly seen = new Set<string>();
  /** Stocks / forex go quiet outside market hours: only a long silence means a dead socket. */
  protected idleMs: number | undefined = 5 * 60_000;
  constructor(
    readonly symbol = 'GC-PERP',
    readonly rowSizeHint = 0.1,
  ) {
    super();
  }
  protected url(): string {
    return VEST_WS;
  }
  protected subscribe(ws: WebSocket): void {
    ws.send(JSON.stringify({ method: 'SUBSCRIBE', params: [`${this.symbol}@trades_batch`, `${this.symbol}@depth`], id: 1 }));
  }
  protected handle(msg: unknown): void {
    const m = msg as { channel?: string; data?: unknown; tsMs?: number; subscription_outcomes?: Array<{ requested: string; status: string; reason?: string }> };
    const bad = m.subscription_outcomes?.find((o) => o.status !== 'registered');
    if (bad) {
      this.emitStatus('error', `Vest: ${bad.requested} ${bad.reason ?? bad.status} — check the symbol (e.g. GC-PERP, AAPL-USD-PERP)`);
      return;
    }
    if (!m.channel) return;
    if (m.channel === `${this.symbol}@trades_batch`) {
      for (const t of parseVestTrades(Array.isArray(m.data) ? m.data : [])) {
        if (this.seen.has(t.id)) continue;
        this.seen.add(t.id);
        if (this.seen.size > DEDUPE_MAX) this.seen.delete(this.seen.values().next().value as string);
        this.trade(t.ts, t.price, t.size, t.side);
      }
    } else if (m.channel.startsWith(`${this.symbol}@depth`)) {
      const d = m.data as { bids?: unknown[][]; asks?: unknown[][] } | undefined;
      if (!d) return;
      this.book.clear();
      for (const [p, q] of d.bids ?? []) this.book.set('bid', n(p), n(q));
      for (const [p, q] of d.asks ?? []) this.book.set('ask', n(p), n(q));
      this.flushBook(m.tsMs ?? Date.now());
    }
  }
}
