import { oiRegime, OiRegime } from '../core/institutional';

/**
 * Market scanner over Binance USDⓈ-M perpetuals (free public REST, CORS-enabled).
 * Endpoints verified live (2026-10-29):
 *   GET /fapi/v1/ticker/24hr                      all symbols, weight 40 (includes dated futures like BTCUSDT_261225 → filtered)
 *   GET /fapi/v1/premiumIndex                     all symbols, weight 10 (includes delisted symbols → joined on live tickers)
 *   GET /fapi/v1/fundingInfo                      only symbols whose funding interval ≠ 8h (e.g. 4h)
 *   GET /futures/data/openInterestHist?period=5m  per symbol, [{sumOpenInterest, sumOpenInterestValue, timestamp}]
 *   GET /fapi/v1/klines?interval=5m               per symbol, [openTime, o, h, l, c, baseVol, closeTime, quoteVol, …] (last bar is open)
 */

export const BINANCE_FAPI = 'https://fapi.binance.com';

/** One kline as returned by /fapi/v1/klines (strings for prices/volumes). */
export type RawKline = [number, string, string, string, string, string, number, string, ...unknown[]];

export interface RawTicker24h {
  symbol: string;
  lastPrice: string;
  priceChangePercent: string;
  quoteVolume: string;
  closeTime: number;
}

export interface RawPremiumIndex {
  symbol: string;
  markPrice: string;
  lastFundingRate: string;
}

export interface RawFundingInfo {
  symbol: string;
  fundingIntervalHours: number;
}

export interface RawOiHist {
  sumOpenInterest: string;
  sumOpenInterestValue: string;
  timestamp: number;
}

export interface ScanRow {
  symbol: string;
  last: number;
  change24hPct: number;
  quoteVolume: number;
  /** Last 1h quote volume ÷ average hourly quote volume of the last 24h (1 = normal). */
  relVolume?: number;
  fundingAnnualPct?: number;
  oiChange1hPct?: number;
  oiChange4hPct?: number;
  /** Price change over the last hour (from 5m closes), %. */
  priceChange1hPct?: number;
  /** (last − 24h VWAP) ÷ 24h VWAP, %. */
  vwapDistPct?: number;
  /** Price-vs-OI regime over the last hour. */
  oiRegime?: OiRegime;
}

export interface ScanOptions {
  /** How many symbols (by 24h quote volume) get the per-symbol OI + kline detail. Default 20. */
  topN?: number;
  /** Only symbols quoted in this asset. Default 'USDT'. */
  quote?: string;
  /** Skip symbols below this 24h quote volume. */
  minQuoteVolume?: number;
  /** Parallel per-symbol requests, capped at 10. Default 6. */
  concurrency?: number;
  /** Pause after each per-symbol request, ms. Default 60. */
  delayMs?: number;
  /** Injected fetch (tests / Electron proxy). Defaults to global fetch. */
  fetch?: typeof fetch;
  base?: string;
  signal?: AbortSignal;
  onProgress?: (done: number, total: number) => void;
}

export interface ScanResult {
  at: number;
  rows: ScanRow[];
  errors: string[];
}

/** Concurrency limiter: at most `max` (≤ 10) tasks in flight; each slot waits `delayMs` after a task before taking the next. */
export function createLimiter(max: number, delayMs = 0): <T>(task: () => Promise<T>) => Promise<T> {
  const cap = Math.max(1, Math.min(10, Math.floor(max)));
  let active = 0;
  const queue: Array<() => void> = [];
  const next = () => {
    if (active >= cap) return;
    const go = queue.shift();
    if (go) go();
  };
  return <T>(task: () => Promise<T>) =>
    new Promise<T>((resolve, reject) => {
      queue.push(() => {
        active++;
        task()
          .then(resolve, reject)
          .finally(() => {
            const release = () => {
              active--;
              next();
            };
            if (delayMs > 0) setTimeout(release, delayMs);
            else release();
          });
      });
      next();
    });
}

/** Drops klines whose close time (index 6) is still ahead of `now` — the forming bar would skew "last hour" stats. */
export function closedKlines(k: RawKline[], now = Date.now()): RawKline[] {
  return k.filter((b) => !(Number(b[6]) > now));
}

/** Funding interval of `symbol` from /fapi/v1/fundingInfo (which lists only non-8h symbols); 8h otherwise. */
export function fundingIntervalOf(info: readonly RawFundingInfo[], symbol: string): number {
  const h = info.find((f) => f.symbol === symbol)?.fundingIntervalHours;
  return h && h > 0 ? h : 8;
}

/**
 * Relative volume from 5m klines (oldest first, closed bars — see closedKlines):
 * rv = Σ quoteVol(last 12 bars) ÷ (Σ quoteVol(last 288 bars) ÷ 24). Needs ≥ 24 bars; uses what is there up to 288.
 */
export function relVolumeFromKlines(k: RawKline[], barsPerHour = 12): number | undefined {
  if (k.length < barsPerHour * 2) return undefined;
  const day = k.slice(-barsPerHour * 24);
  const total = day.reduce((s, b) => s + Number(b[7]), 0);
  const avgHourly = total / (day.length / barsPerHour);
  const lastHour = day.slice(-barsPerHour).reduce((s, b) => s + Number(b[7]), 0);
  return avgHourly > 0 ? lastHour / avgHourly : undefined;
}

/** Rolling VWAP from klines: Σ typical × baseVol ÷ Σ baseVol, typical = (high + low + close) / 3. */
export function vwapFromKlines(k: RawKline[]): number | undefined {
  let pv = 0;
  let v = 0;
  for (const b of k) {
    const vol = Number(b[5]);
    pv += ((Number(b[2]) + Number(b[3]) + Number(b[4])) / 3) * vol;
    v += vol;
  }
  return v > 0 ? pv / v : undefined;
}

/** Fractional change of the last value vs the value `bars` bars earlier (oldest first): last / x[n−1−bars] − 1. */
export function changeOver(values: number[], bars: number): number | undefined {
  if (values.length <= bars) return undefined;
  const last = values[values.length - 1];
  const prev = values[values.length - 1 - bars];
  return prev > 0 ? last / prev - 1 : undefined;
}

/** Annualised funding, %: rate × (24 / intervalHours) × 365 × 100. */
export function annualiseFunding(rate: number, intervalHours = 8): number {
  return rate * (24 / intervalHours) * 365 * 100;
}

/**
 * Fills the per-symbol columns from OI history (5m, oldest first) and 5m klines:
 * OI change 1h/4h = 12/48 bars back, price change 1h = close vs close 12 bars back, regime = oiRegime(Δprice, ΔOI) over 1h.
 */
export function enrichRow(row: ScanRow, oi: RawOiHist[] | undefined, klines: RawKline[] | undefined, now = Date.now()): ScanRow {
  const out = { ...row };
  const k = klines && closedKlines(klines, now);
  if (oi) {
    const v = oi.map((x) => Number(x.sumOpenInterest));
    const c1 = changeOver(v, 12);
    const c4 = changeOver(v, 48);
    if (c1 !== undefined) out.oiChange1hPct = c1 * 100;
    if (c4 !== undefined) out.oiChange4hPct = c4 * 100;
  }
  if (k && k.length) {
    out.relVolume = relVolumeFromKlines(k);
    const vwap = vwapFromKlines(k.slice(-288));
    if (vwap) out.vwapDistPct = ((out.last - vwap) / vwap) * 100;
    const dp = changeOver(k.map((b) => Number(b[4])), 12);
    if (dp !== undefined) out.priceChange1hPct = dp * 100;
  }
  if (out.priceChange1hPct !== undefined && out.oiChange1hPct !== undefined)
    out.oiRegime = oiRegime(out.priceChange1hPct / 100, out.oiChange1hPct / 100);
  return out;
}

/**
 * Builds base rows from the all-symbol ticker + premium index: perpetuals only (no `_` delivery suffix),
 * quoted in `quote`, with a ticker updated within 1h of the freshest one (drops delisted symbols), sorted by quote volume.
 */
export function baseRows(
  tickers: RawTicker24h[],
  premium: RawPremiumIndex[],
  funding: RawFundingInfo[] = [],
  quote = 'USDT',
  minQuoteVolume = 0,
): ScanRow[] {
  const prem = new Map(premium.map((p) => [p.symbol, p]));
  const interval = new Map(funding.map((f) => [f.symbol, f.fundingIntervalHours]));
  const freshest = tickers.reduce((m, t) => Math.max(m, t.closeTime), 0);
  const rows: ScanRow[] = [];
  for (const t of tickers) {
    if (t.symbol.includes('_') || !t.symbol.endsWith(quote)) continue;
    if (freshest - t.closeTime > 3_600_000) continue;
    const p = prem.get(t.symbol);
    if (!p) continue;
    const quoteVolume = Number(t.quoteVolume);
    if (quoteVolume < minQuoteVolume) continue;
    rows.push({
      symbol: t.symbol,
      last: Number(t.lastPrice),
      change24hPct: Number(t.priceChangePercent),
      quoteVolume,
      fundingAnnualPct: annualiseFunding(Number(p.lastFundingRate), interval.get(t.symbol) ?? 8),
    });
  }
  return rows.sort((a, b) => b.quoteVolume - a.quoteVolume);
}

/**
 * Scans all USDⓈ-M perpetuals: 3 bulk calls, then OI history (49 × 5m) and klines (288 closed × 5m) for the top-N by
 * quote volume through a limiter (≤ 10 in flight). Rows outside the top-N keep only the bulk columns.
 * Per-symbol failures are collected in `errors`, never thrown.
 */
export async function scanMarkets(opts: ScanOptions = {}): Promise<ScanResult> {
  const f = opts.fetch ?? fetch;
  const base = opts.base ?? BINANCE_FAPI;
  const errors: string[] = [];
  const get = async <T>(path: string): Promise<T> => {
    const r = await f(`${base}${path}`, { signal: opts.signal });
    if (!r.ok) throw new Error(`${r.status} ${path.split('?')[0]}`);
    return (await r.json()) as T;
  };
  const [tickers, premium, funding] = await Promise.all([
    get<RawTicker24h[]>('/fapi/v1/ticker/24hr'),
    get<RawPremiumIndex[]>('/fapi/v1/premiumIndex'),
    get<RawFundingInfo[]>('/fapi/v1/fundingInfo').catch((e) => {
      errors.push(`fundingInfo: ${String(e)}`);
      return [] as RawFundingInfo[];
    }),
  ]);
  const rows = baseRows(tickers, premium, funding, opts.quote ?? 'USDT', opts.minQuoteVolume ?? 0);
  const top = rows.slice(0, opts.topN ?? 20);
  const limit = createLimiter(opts.concurrency ?? 6, opts.delayMs ?? 60);
  let done = 0;
  await Promise.all(
    top.map(async (row, i) => {
      const s = row.symbol;
      const [oi, k] = await Promise.all([
        limit(() => get<RawOiHist[]>(`/futures/data/openInterestHist?symbol=${s}&period=5m&limit=49`)).catch((e) => {
          errors.push(`${s} OI: ${String(e)}`);
          return undefined;
        }),
        // 289: the last bar is still forming and gets dropped, leaving a full day of closed bars.
        limit(() => get<RawKline[]>(`/fapi/v1/klines?symbol=${s}&interval=5m&limit=289`)).catch((e) => {
          errors.push(`${s} klines: ${String(e)}`);
          return undefined;
        }),
      ]);
      rows[i] = enrichRow(row, oi, k);
      opts.onProgress?.(++done, top.length);
    }),
  );
  return { at: Date.now(), rows, errors };
}

export type ScanSortKey = Exclude<keyof ScanRow, 'oiRegime'>;

/** Returns a new array sorted by `key`; undefined values always sink to the bottom. Strings compare alphabetically. */
export function sortRows(rows: ScanRow[], key: ScanSortKey, dir: 'asc' | 'desc' = 'desc'): ScanRow[] {
  const sign = dir === 'asc' ? 1 : -1;
  return [...rows].sort((a, b) => {
    const x = a[key];
    const y = b[key];
    if (x === undefined) return y === undefined ? 0 : 1;
    if (y === undefined) return -1;
    if (typeof x === 'string' && typeof y === 'string') return x.localeCompare(y) * sign;
    return ((x as number) - (y as number)) * sign;
  });
}

export interface ScanFilter {
  /** Case-insensitive substring of the symbol. */
  search?: string;
  minQuoteVolume?: number;
  minRelVolume?: number;
  /** |annualised funding| ≥ this, %. */
  minAbsFundingAnnualPct?: number;
  /** |OI change 1h| ≥ this, %. */
  minAbsOiChange1hPct?: number;
  /** |VWAP distance| ≥ this, %. */
  minAbsVwapDistPct?: number;
  regimes?: OiRegime[];
}

/** Keeps rows that pass every set criterion. A threshold on a missing column excludes the row. */
export function filterRows(rows: ScanRow[], f: ScanFilter): ScanRow[] {
  const atLeast = (v: number | undefined, min: number | undefined) => min === undefined || (v !== undefined && Math.abs(v) >= min);
  const q = f.search?.trim().toUpperCase();
  return rows.filter(
    (r) =>
      (!q || r.symbol.includes(q)) &&
      atLeast(r.quoteVolume, f.minQuoteVolume) &&
      atLeast(r.relVolume, f.minRelVolume) &&
      atLeast(r.fundingAnnualPct, f.minAbsFundingAnnualPct) &&
      atLeast(r.oiChange1hPct, f.minAbsOiChange1hPct) &&
      atLeast(r.vwapDistPct, f.minAbsVwapDistPct) &&
      (!f.regimes || (r.oiRegime !== undefined && f.regimes.includes(r.oiRegime))),
  );
}
