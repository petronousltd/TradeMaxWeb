/**
 * Strategy Lab universe loader. Free public data only: Hyperliquid's info endpoint (main dex for crypto,
 * HIP-3 "xyz" dex for commodities, indices, FX, bonds and US stocks). No keys.
 *
 * Output is a timestamp-aligned panel: closes[t][j], log returns rets[t][j] (return from bar t−1 to t,
 * row 0 is zeros) and optionally funding[t][j] (sum of hourly funding rates paid by longs over (t−1, t]).
 * Young listings and gaps are handled here: assets with too few bars are dropped with a reason, short
 * gaps are forward-filled, and a very young asset that would cut the common history is dropped too.
 */

export type AssetClass = 'commodity' | 'energy' | 'index' | 'fx' | 'bond' | 'vol' | 'crypto' | 'stock';
export type Interval = '1h' | '4h' | '1d';

export interface UniverseAsset {
  coin: string;
  label: string;
  cls: AssetClass;
  sector?: string;
}

export interface UniversePreset {
  id: string;
  name: string;
  assets: UniverseAsset[];
  note?: string;
}

const xyz = (sym: string, label: string, cls: AssetClass, sector?: string): UniverseAsset => ({ coin: `xyz:${sym}`, label, cls, sector });
const cr = (sym: string): UniverseAsset => ({ coin: sym, label: sym, cls: 'crypto' });

export const UNIVERSES: UniversePreset[] = [
  {
    id: 'multi',
    name: 'Multi-asset (commodities, indices, FX, bonds, crypto)',
    assets: [
      xyz('GOLD', 'Gold', 'commodity'),
      xyz('SILVER', 'Silver', 'commodity'),
      xyz('COPPER', 'Copper', 'commodity'),
      xyz('CL', 'WTI', 'energy'),
      xyz('BRENTOIL', 'Brent', 'energy'),
      xyz('NATGAS', 'Nat gas', 'energy'),
      xyz('CORN', 'Corn', 'commodity'),
      xyz('WHEAT', 'Wheat', 'commodity'),
      xyz('SP500', 'S&P 500', 'index'),
      xyz('JP225', 'Nikkei 225', 'index'),
      xyz('KR200', 'KOSPI 200', 'index'),
      xyz('NIFTY', 'Nifty 50', 'index'),
      xyz('DXY', 'Dollar index', 'fx'),
      xyz('EUR', 'EUR', 'fx'),
      xyz('JPY', 'JPY', 'fx'),
      xyz('GBP', 'GBP', 'fx'),
      xyz('TLT', 'US 20y+ bonds (TLT)', 'bond'),
      cr('BTC'),
      cr('ETH'),
      cr('SOL'),
    ],
  },
  {
    id: 'crypto',
    name: 'Crypto majors',
    assets: ['BTC', 'ETH', 'SOL', 'XRP', 'BNB', 'DOGE', 'ADA', 'AVAX', 'LINK', 'LTC', 'DOT', 'SUI', 'HYPE', 'BCH'].map(cr),
  },
  {
    id: 'energy',
    name: 'Energy',
    assets: [
      xyz('CL', 'WTI', 'energy'),
      xyz('BRENTOIL', 'Brent', 'energy'),
      xyz('NATGAS', 'Henry Hub gas', 'energy'),
      xyz('TTF', 'TTF gas', 'energy'),
      xyz('HO', 'Heating oil', 'energy'),
      xyz('XLE', 'XLE ETF', 'stock', 'Energy'),
      xyz('CVX', 'Chevron', 'stock', 'Energy'),
    ],
  },
  {
    id: 'stocks',
    name: 'US mega-cap stocks',
    assets: [
      xyz('AAPL', 'Apple', 'stock', 'Tech hardware'),
      xyz('MSFT', 'Microsoft', 'stock', 'Software'),
      xyz('ORCL', 'Oracle', 'stock', 'Software'),
      xyz('PLTR', 'Palantir', 'stock', 'Software'),
      xyz('NVDA', 'Nvidia', 'stock', 'Semis'),
      xyz('AVGO', 'Broadcom', 'stock', 'Semis'),
      xyz('AMD', 'AMD', 'stock', 'Semis'),
      xyz('MU', 'Micron', 'stock', 'Semis'),
      xyz('INTC', 'Intel', 'stock', 'Semis'),
      xyz('GOOGL', 'Alphabet', 'stock', 'Communication'),
      xyz('META', 'Meta', 'stock', 'Communication'),
      xyz('NFLX', 'Netflix', 'stock', 'Communication'),
      xyz('AMZN', 'Amazon', 'stock', 'Consumer'),
      xyz('TSLA', 'Tesla', 'stock', 'Consumer'),
      xyz('COST', 'Costco', 'stock', 'Consumer'),
      xyz('LLY', 'Eli Lilly', 'stock', 'Healthcare'),
      xyz('CVX', 'Chevron', 'stock', 'Energy'),
      xyz('XLE', 'XLE ETF', 'stock', 'Energy'),
    ],
  },
  {
    id: 'fx',
    name: 'FX (perp proxies)',
    note: 'xyz FX perps are synthetic: funding is a proxy for carry, not the true rate differential.',
    assets: [xyz('EUR', 'EUR', 'fx'), xyz('JPY', 'JPY', 'fx'), xyz('GBP', 'GBP', 'fx'), xyz('DXY', 'Dollar index', 'fx'), xyz('KRW', 'KRW', 'fx')],
  },
];

/** Builds a custom universe from "BTC, xyz:GOLD, ..." text. */
export function customUniverse(text: string): UniversePreset {
  const coins = [...new Set(text.split(/[\s,;]+/).map((s) => s.trim()).filter(Boolean))];
  const known = new Map(UNIVERSES.flatMap((u) => u.assets).map((a) => [a.coin, a] as const));
  return {
    id: 'custom',
    name: 'Custom',
    assets: coins.map((c) => known.get(c) ?? { coin: c, label: c.replace(/^xyz:/, ''), cls: c.startsWith('xyz:') ? 'stock' : 'crypto' }),
  };
}

export interface Candle {
  t: number;
  c: number;
}

export interface FundingPoint {
  time: number;
  rate: number;
}

export interface Aligned {
  interval: Interval;
  periodsPerYear: number;
  times: number[];
  assets: string[];
  labels: string[];
  cls: AssetClass[];
  sectors: Array<string | undefined>;
  closes: number[][];
  rets: number[][];
  funding?: number[][];
  /** First row whose funding window is covered by loaded history (rows before it read as 0). */
  fundingFrom?: number;
  /** Per asset: funding history actually loaded (carry strategies skip assets without it). */
  fundingOk?: boolean[];
}

export const INTERVAL_MS: Record<Interval, number> = { '1h': 3_600_000, '4h': 14_400_000, '1d': 86_400_000 };
export const PERIODS_PER_YEAR: Record<Interval, number> = { '1h': 24 * 365, '4h': 6 * 365, '1d': 365 };

export interface Dropped {
  coin: string;
  reason: string;
}

export interface AlignOptions {
  minBars: number;
  /** Max consecutive missing bars to forward-fill. */
  maxGap?: number;
  /** Drop an asset whose late start would cut the common history below this share of the median length. */
  youngCut?: number;
}

/**
 * Aligns per-asset candle lists on timestamps. Returns null when fewer than 2 assets survive or the
 * common history is shorter than `minBars`.
 */
export function alignCandles(
  series: Array<{ asset: UniverseAsset; candles: Candle[] }>,
  interval: Interval,
  opts: AlignOptions,
): { data: Aligned | null; dropped: Dropped[] } {
  const maxGap = opts.maxGap ?? 3;
  const youngCut = opts.youngCut ?? 0.6;
  const dropped: Dropped[] = [];
  let kept = series
    .map((s) => ({ ...s, candles: [...s.candles].filter((k) => Number.isFinite(k.t) && k.c > 0).sort((a, b) => a.t - b.t) }))
    .filter((s) => {
      if (s.candles.length >= opts.minBars) return true;
      dropped.push({ coin: s.asset.coin, reason: s.candles.length ? `only ${s.candles.length} bars (< ${opts.minBars})` : 'no data' });
      return false;
    });

  // Drop the youngest listings while they shorten the common window far below the typical history.
  for (;;) {
    if (kept.length <= 2) break;
    const lens = kept.map((s) => s.candles.length).sort((a, b) => a - b);
    const median = lens[Math.floor(lens.length / 2)];
    const youngest = kept.reduce((a, b) => (b.candles[0].t > a.candles[0].t ? b : a));
    if (youngest.candles.length >= youngCut * median) break;
    dropped.push({ coin: youngest.asset.coin, reason: `young listing (${youngest.candles.length} bars) would cut common history` });
    kept = kept.filter((s) => s !== youngest);
  }
  if (kept.length < 2) return { data: null, dropped };

  const start = Math.max(...kept.map((s) => s.candles[0].t));
  const end = Math.min(...kept.map((s) => s.candles[s.candles.length - 1].t));
  const allT = [...new Set(kept.flatMap((s) => s.candles.map((k) => k.t)))].filter((t) => t >= start && t <= end).sort((a, b) => a - b);
  const cols = kept.map((s) => {
    const m = new Map(s.candles.map((k) => [k.t, k.c] as const));
    const out: number[] = [];
    let last = NaN;
    let gap = 0;
    for (const t of allT) {
      const v = m.get(t);
      if (v !== undefined) (last = v), (gap = 0), out.push(v);
      else if (++gap <= maxGap && Number.isFinite(last)) out.push(last);
      else out.push(NaN);
    }
    return out;
  });
  const rows: number[] = [];
  allT.forEach((_, i) => {
    if (cols.every((c) => Number.isFinite(c[i]))) rows.push(i);
  });
  if (rows.length < opts.minBars) {
    for (const s of kept) dropped.push({ coin: s.asset.coin, reason: `common aligned history only ${rows.length} bars` });
    return { data: null, dropped };
  }
  const times = rows.map((i) => allT[i]);
  const closes = rows.map((i) => cols.map((c) => c[i]));
  return {
    data: {
      interval,
      periodsPerYear: PERIODS_PER_YEAR[interval],
      times,
      assets: kept.map((s) => s.asset.coin),
      labels: kept.map((s) => s.asset.label),
      cls: kept.map((s) => s.asset.cls),
      sectors: kept.map((s) => s.asset.sector),
      closes,
      rets: logReturnPanel(closes),
    },
    dropped,
  };
}

export function logReturnPanel(closes: readonly number[][]): number[][] {
  return closes.map((row, t) => (t === 0 ? row.map(() => 0) : row.map((c, j) => Math.log(c / closes[t - 1][j]))));
}

/**
 * Sums funding rates into bars. times[] are candle OPEN times, so row t's return runs from
 * close[t−1] to close[t]: funding[t][j] covers (times[t−1]+I, times[t]+I]. Missing → 0.
 */
export function alignFunding(times: readonly number[], points: ReadonlyArray<FundingPoint[] | undefined>, intervalMs: number): number[][] {
  const out = times.map(() => points.map(() => 0));
  points.forEach((pts, j) => {
    if (!pts) return;
    const sorted = [...pts].sort((a, b) => a.time - b.time);
    let t = 0;
    for (const p of sorted) {
      while (t < times.length && times[t] + intervalMs < p.time) t++;
      if (t >= times.length) break;
      if (t === 0) continue; // before the first bar's close
      out[t][j] += p.rate;
    }
  });
  return out;
}

/** Sub-panel of rows [from, to). */
export function sliceAligned(d: Aligned, from: number, to: number): Aligned {
  const r = <T>(a: T[]) => a.slice(from, to);
  const rets = r(d.rets);
  if (rets.length) rets[0] = rets[0].map(() => 0);
  const fundingFrom = d.fundingFrom === undefined ? undefined : Math.max(0, d.fundingFrom - from);
  return { ...d, times: r(d.times), closes: r(d.closes), rets, funding: d.funding ? r(d.funding) : undefined, fundingFrom };
}

/** One asset's column. */
export const column = (m: readonly number[][], j: number): number[] => m.map((row) => row[j]);

// ── Network ──────────────────────────────────────────────────────────────────

export type FetchLike = (url: string, init?: RequestInit) => Promise<Response>;
const HL = 'https://api.hyperliquid.xyz/info';

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

async function hlInfo<T>(body: unknown, fetchFn: FetchLike, signal?: AbortSignal): Promise<T> {
  let wait = 1000;
  for (let attempt = 0; ; attempt++) {
    const r = await fetchFn(HL, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body), signal });
    if (r.status === 429 && attempt < 6) {
      await sleep(wait);
      wait *= 2;
      continue;
    }
    if (!r.ok) throw new Error(`Hyperliquid HTTP ${r.status}`);
    return (await r.json()) as T;
  }
}

interface CacheEntry {
  at: number;
  value: unknown;
}
const cache = new Map<string, CacheEntry>();
export const CACHE_TTL_MS = 10 * 60_000;

async function cached<T>(key: string, ttl: number, load: () => Promise<T>): Promise<T> {
  const hit = cache.get(key);
  if (hit && Date.now() - hit.at < ttl) return hit.value as T;
  const value = await load();
  cache.set(key, { at: Date.now(), value });
  return value;
}

export function clearQuantCache(): void {
  cache.clear();
}

export async function fetchCandles(coin: string, interval: Interval, bars: number, fetchFn: FetchLike = fetch, signal?: AbortSignal): Promise<Candle[]> {
  const n = Math.min(5000, bars);
  return cached(`c|${coin}|${interval}|${n}`, CACHE_TTL_MS, async () => {
    const endTime = Date.now();
    const startTime = endTime - INTERVAL_MS[interval] * n;
    const r = await hlInfo<Array<{ t: number; c: string }>>({ type: 'candleSnapshot', req: { coin, interval, startTime, endTime } }, fetchFn, signal);
    // The last candle is still forming: drop it so every bar is a completed close.
    const done = r.filter((k) => k.t + INTERVAL_MS[interval] <= endTime);
    return done.map((k) => ({ t: k.t, c: Number(k.c) }));
  });
}

/** Hourly funding history (paginated, 500 rows per call). */
export async function fetchFunding(coin: string, startTime: number, fetchFn: FetchLike = fetch, signal?: AbortSignal): Promise<FundingPoint[]> {
  const day = Math.floor(startTime / 86_400_000);
  return cached(`f|${coin}|${day}`, CACHE_TTL_MS, async () => {
    const out: FundingPoint[] = [];
    let from = startTime;
    for (let page = 0; page < 40; page++) {
      const r = await hlInfo<Array<{ fundingRate: string; time: number }>>({ type: 'fundingHistory', coin, startTime: from }, fetchFn, signal);
      for (const x of r) out.push({ time: x.time, rate: Number(x.fundingRate) });
      if (r.length < 500) break;
      from = r[r.length - 1].time + 1;
    }
    return out;
  });
}

export interface AssetCtx {
  coin: string;
  funding: number;
  markPx: number;
  openInterest: number;
  dayNtlVlm: number;
}

/** Current listings with funding / mark / OI / volume. dex 'xyz' for HIP-3 markets, '' for main crypto. */
export async function fetchContexts(dex: '' | 'xyz', fetchFn: FetchLike = fetch, signal?: AbortSignal): Promise<AssetCtx[]> {
  return cached(`ctx|${dex}`, 60_000, async () => {
    const body = dex ? { type: 'metaAndAssetCtxs', dex } : { type: 'metaAndAssetCtxs' };
    const [meta, ctxs] = await hlInfo<[{ universe: Array<{ name: string }> }, Array<Record<string, string>>]>(body, fetchFn, signal);
    return meta.universe.map((u, i) => ({
      coin: u.name,
      funding: Number(ctxs[i]?.funding ?? NaN),
      markPx: Number(ctxs[i]?.markPx ?? NaN),
      openInterest: Number(ctxs[i]?.openInterest ?? NaN),
      dayNtlVlm: Number(ctxs[i]?.dayNtlVlm ?? NaN),
    }));
  });
}

/** Runs `fn` over items with at most `limit` in flight. */
async function pool<T, R>(items: T[], limit: number, fn: (x: T) => Promise<R>): Promise<R[]> {
  const out = new Array<R>(items.length);
  let next = 0;
  await Promise.all(
    Array.from({ length: Math.min(limit, items.length) }, async () => {
      while (next < items.length) {
        const i = next++;
        out[i] = await fn(items[i]);
      }
    }),
  );
  return out;
}

export interface LoadOptions {
  universe: UniversePreset;
  interval: Interval;
  bars: number;
  minBars?: number;
  /** Also load funding history (needed by carry strategies and funding P&L). */
  withFunding?: boolean;
  /** Funding lookback cap in days (each 500 hourly rows is one request). */
  fundingDays?: number;
  fetchFn?: FetchLike;
  signal?: AbortSignal;
  onProgress?: (msg: string) => void;
}

export interface LoadResult {
  data: Aligned | null;
  dropped: Dropped[];
  errors: Array<{ coin: string; error: string }>;
  ctx: Map<string, AssetCtx>;
}

export async function loadUniverse(o: LoadOptions): Promise<LoadResult> {
  const fetchFn = o.fetchFn ?? ((u, i) => fetch(u, i));
  const errors: LoadResult['errors'] = [];
  let done = 0;
  const series = await pool(o.universe.assets, 4, async (asset) => {
    try {
      const candles = await fetchCandles(asset.coin, o.interval, o.bars, fetchFn, o.signal);
      o.onProgress?.(`Candles ${++done}/${o.universe.assets.length}: ${asset.coin}`);
      return { asset, candles };
    } catch (e) {
      if (o.signal?.aborted) throw e;
      errors.push({ coin: asset.coin, error: (e as Error).message });
      return { asset, candles: [] as Candle[] };
    }
  });
  const minBars = o.minBars ?? (o.interval === '1d' ? 60 : 120);
  const { data, dropped } = alignCandles(series, o.interval, { minBars });

  const ctx = new Map<string, AssetCtx>();
  const dexes = new Set(o.universe.assets.map((a) => (a.coin.startsWith('xyz:') ? 'xyz' : '') as '' | 'xyz'));
  for (const dex of dexes) {
    try {
      for (const c of await fetchContexts(dex, fetchFn, o.signal)) ctx.set(c.coin, c);
    } catch (e) {
      errors.push({ coin: dex || 'main dex', error: `contexts: ${(e as Error).message}` });
    }
  }

  if (data && o.withFunding) {
    const cap = Date.now() - (o.fundingDays ?? 180) * 86_400_000;
    const start = Math.max(data.times[0], cap);
    let f = 0;
    // Funding is paginated and weight-heavy on Hyperliquid's rate limiter, so fetch one asset at a time.
    const pts = await pool(data.assets, 1, async (coin) => {
      try {
        const r = await fetchFunding(coin, start, fetchFn, o.signal);
        o.onProgress?.(`Funding ${++f}/${data.assets.length}: ${coin}`);
        return r;
      } catch (e) {
        if (o.signal?.aborted) throw e;
        errors.push({ coin, error: `funding: ${(e as Error).message}` });
        return undefined;
      }
    });
    data.funding = alignFunding(data.times, pts, INTERVAL_MS[o.interval]);
    data.fundingOk = pts.map((x) => x !== undefined && x.length > 0);
    const k = data.times.findIndex((t) => t > start);
    data.fundingFrom = k < 0 ? data.times.length : k;
  }
  return { data, dropped, errors, ctx };
}
