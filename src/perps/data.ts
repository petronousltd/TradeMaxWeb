/**
 * Perps phase 1 market data (read-only, public endpoints, no keys):
 *   Hyperliquid  POST https://api.hyperliquid.xyz/info {type:'metaAndAssetCtxs'} → markets (max leverage, mark, oracle,
 *                funding / h, 24 h notional, open interest); {type:'l2Book', coin} → order book for the depth check.
 *   Independent spot prices for the oracle check (docs/perps/DESIGN.md §6), one request per exchange for all coins:
 *                Binance (data-api.binance.vision) /api/v3/ticker/price · Gate /api/v4/spot/tickers · HTX /market/tickers ·
 *                Bybit /v5/market/tickers?category=spot · OKX /api/v5/market/tickers?instType=SPOT. USDT pairs, read as USD.
 * A blocked or failing exchange just drops out (fewer independent prices → the oracle check says so).
 */
import { publicFetch } from '../feeds/publicRest';
import { perpBase, type BookLevel, type PerpMarket, type SpotQuote } from './eligibility';

export const HL_INFO = 'https://api.hyperliquid.xyz/info';
type FetchFn = (url: string, init?: RequestInit) => Promise<Response>;
const num = (x: unknown) => (typeof x === 'number' ? x : typeof x === 'string' && x !== '' ? Number(x) : NaN);

async function json<T>(f: FetchFn, url: string, init?: RequestInit, ms = 20_000): Promise<T> {
  const r = await f(url, { ...init, signal: AbortSignal.timeout(ms) });
  if (!r.ok) throw new Error(`HTTP ${r.status}`);
  return (await r.json()) as T;
}
const hl = <T>(f: FetchFn, body: unknown) => json<T>(f, HL_INFO, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });

type Meta = [{ universe: Array<{ name: string; maxLeverage?: number; isDelisted?: boolean }> }, Array<Record<string, string | null | string[]>>];

export function parseMarkets(raw: Meta): PerpMarket[] {
  const [meta, ctxs] = raw;
  return meta.universe.map((u, i) => {
    const c = ctxs[i] ?? {};
    const mark = num(c.markPx);
    return {
      name: u.name,
      maxLeverage: u.maxLeverage ?? 0,
      delisted: !!u.isDelisted,
      markPx: mark,
      oraclePx: num(c.oraclePx),
      fundingH: num(c.funding),
      dayVolUsd: num(c.dayNtlVlm),
      oiUsd: num(c.openInterest) * mark,
      prevDayPx: num(c.prevDayPx),
    };
  });
}

export async function fetchMarkets(f: FetchFn = fetch): Promise<PerpMarket[]> {
  return parseMarkets(await hl<Meta>(f, { type: 'metaAndAssetCtxs' }));
}

export async function fetchBook(coin: string, f: FetchFn = fetch): Promise<{ bids: BookLevel[]; asks: BookLevel[] }> {
  const r = await hl<{ levels: [Array<{ px: string; sz: string }>, Array<{ px: string; sz: string }>] }>(f, { type: 'l2Book', coin });
  const side = (l: Array<{ px: string; sz: string }>) => l.map((x) => ({ px: num(x.px), sz: num(x.sz) })).filter((x) => x.px > 0 && x.sz > 0);
  return { bids: side(r.levels?.[0] ?? []), asks: side(r.levels?.[1] ?? []) };
}

/** base symbol (e.g. 'PEPE') → USD price, per exchange. */
export type SpotTable = Map<string, number>;

export function parseBinance(rows: Array<{ symbol: string; price: string }>): SpotTable {
  const t: SpotTable = new Map();
  for (const r of rows) if (r.symbol.endsWith('USDT')) t.set(r.symbol.slice(0, -4), num(r.price));
  return t;
}
export function parseBybit(j: { result?: { list?: Array<{ symbol: string; lastPrice: string }> } }): SpotTable {
  const t: SpotTable = new Map();
  for (const r of j.result?.list ?? []) if (r.symbol.endsWith('USDT')) t.set(r.symbol.slice(0, -4), num(r.lastPrice));
  return t;
}
export function parseOkx(j: { data?: Array<{ instId: string; last: string }> }): SpotTable {
  const t: SpotTable = new Map();
  for (const r of j.data ?? []) if (r.instId.endsWith('-USDT')) t.set(r.instId.slice(0, -5), num(r.last));
  return t;
}

export function parseGate(rows: Array<{ currency_pair: string; last: string }>): SpotTable {
  const t: SpotTable = new Map();
  for (const r of rows) if (r.currency_pair.endsWith('_USDT')) t.set(r.currency_pair.slice(0, -5), num(r.last));
  return t;
}
export function parseHtx(j: { data?: Array<{ symbol: string; close: number }> }): SpotTable {
  const t: SpotTable = new Map();
  for (const r of j.data ?? []) if (r.symbol.endsWith('usdt')) t.set(r.symbol.slice(0, -4).toUpperCase(), num(r.close));
  return t;
}

export interface SpotSources {
  tables: Array<{ source: string; at: number; table: SpotTable }>;
  failed: Array<{ source: string; error: string }>;
}

export async function fetchSpot(f: FetchFn = fetch, now: () => number = Date.now): Promise<SpotSources> {
  const jobs: Array<[string, () => Promise<SpotTable>]> = [
    // data-api.binance.vision = Binance's public market-data host (same prices; reachable where api.binance.com is blocked).
    ['Binance', async () => parseBinance(await json(f, 'https://data-api.binance.vision/api/v3/ticker/price'))],
    ['Gate', async () => parseGate(await json(f, 'https://api.gateio.ws/api/v4/spot/tickers'))],
    // HTX's bulk endpoint has no CORS header: through the app's /xrest proxy (src/feeds/publicRest.ts) when using real fetch.
    ['HTX', async () => parseHtx(await json(f === globalThis.fetch ? publicFetch : f, 'https://api.huobi.pro/market/tickers'))],
    ['Bybit', async () => parseBybit(await json(f, 'https://api.bybit.com/v5/market/tickers?category=spot'))],
    ['OKX', async () => parseOkx(await json(f, 'https://www.okx.com/api/v5/market/tickers?instType=SPOT'))],
  ];
  const out: SpotSources = { tables: [], failed: [] };
  await Promise.all(
    jobs.map(async ([source, run]) => {
      try {
        // One retry: a single dropped request should not cost the market an independent price.
        const table = await run().catch(() => run());
        out.tables.push({ source, at: now(), table });
      } catch (e) {
        out.failed.push({ source, error: String((e as Error)?.message ?? e) });
      }
    }),
  );
  return out;
}

/**
 * Independent quotes for one perp market, in the perp's unit (×1000 for k-markets). Exchanges list some 1000× tokens
 * under '1000PEPE' style names too: the plain name is tried first, then the 1000-prefixed one at its own unit.
 */
export function quotesFor(market: string, spot: SpotSources): SpotQuote[] {
  const { base, unit } = perpBase(market);
  const out: SpotQuote[] = [];
  for (const { source, at, table } of spot.tables) {
    const px = table.get(base);
    if (px && px > 0) out.push({ source, px: px * unit, at });
    else if (unit === 1000 && (table.get(`1000${base}`) ?? 0) > 0) out.push({ source, px: table.get(`1000${base}`)!, at });
  }
  return out;
}

/** Hourly candles, oldest → newest (Hyperliquid candleSnapshot). */
export async function fetchCandles(coin: string, hours = 96, f: FetchFn = fetch): Promise<import('./pumpWatch').Candle[]> {
  const endTime = Date.now();
  const r = await hl<Array<{ t: number; o: string; h: string; l: string; c: string; v: string }>>(f, { type: 'candleSnapshot', req: { coin, interval: '1h', startTime: endTime - hours * 3_600_000, endTime } });
  return (r ?? []).map((b) => ({ t: b.t, o: num(b.o), h: num(b.h), l: num(b.l), c: num(b.c), v: num(b.v) })).filter((b) => b.c > 0);
}
