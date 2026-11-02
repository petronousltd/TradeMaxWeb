/**
 * Print Pro — dollar-delta footprint data model (pure; drawn by src/ui/printProLayer.ts).
 *
 * Built from the app's footprint bars (the same aggregation the chart, history backfill and replay use, so live and
 * history always match). Rows are re-bucketed to `rowTicks` grid rows with integer row math; dollars are summed per
 * original tick row (units × that row's price), so `bid$`, `ask$` and `delta$` are exact to the tick.
 *   bid = sell aggressor (hit the bid) · ask = buy aggressor (lifted the offer) · Δ = Ask − Bid
 */
import type { FootprintBar, PriceGrid } from '../core/types';

export interface PrintRow {
  /** Bucket index (grid row / rowTicks, floored). */
  row: number;
  /** Bucket centre price. */
  price: number;
  /** Lowest / highest price of the bucket (for the tooltip and loupe). */
  lo: number;
  hi: number;
  bidU: number;
  askU: number;
  bid$: number;
  ask$: number;
  delta$: number;
  deltaU: number;
  vol$: number;
}

export interface PrintBar {
  start: number;
  open: number;
  high: number;
  low: number;
  close: number;
  /** Rows from the highest price to the lowest. */
  rows: PrintRow[];
  totalDelta$: number;
  totalVol$: number;
  /** Row index (in `rows`) with the largest vol$ (point of control), −1 without volume. */
  poc: number;
  /** Row index (in `rows`) with the largest |delta$|, −1 without volume. */
  maxAbs: number;
  /** Candle-history bar: no real per-price buy / sell split. */
  approx: boolean;
}

/** Buckets one footprint bar at `rowTicks` grid rows per Print Pro row. */
export function buildPrintBar(b: FootprintBar, grid: PriceGrid, rowTicks = 1): PrintBar {
  const k = Math.max(1, Math.round(rowTicks));
  const byRow = new Map<number, PrintRow>();
  for (const [r, lv] of b.levels) {
    const m = Math.floor(r / k);
    let x = byRow.get(m);
    if (!x) {
      const lo = grid.price(m * k);
      const hi = grid.price(m * k + k - 1);
      x = { row: m, price: (lo + hi) / 2, lo, hi, bidU: 0, askU: 0, bid$: 0, ask$: 0, delta$: 0, deltaU: 0, vol$: 0 };
      byRow.set(m, x);
    }
    const p = grid.price(r);
    x.bidU += lv.bid;
    x.askU += lv.ask;
    x.bid$ += lv.bid * p;
    x.ask$ += lv.ask * p;
  }
  const rows = [...byRow.values()].sort((a, b) => b.row - a.row);
  let totalDelta$ = 0;
  let totalVol$ = 0;
  let poc = -1;
  let maxAbs = -1;
  rows.forEach((x, i) => {
    x.delta$ = x.ask$ - x.bid$;
    x.deltaU = x.askU - x.bidU;
    x.vol$ = x.ask$ + x.bid$;
    totalDelta$ += x.delta$;
    totalVol$ += x.vol$;
    if (x.vol$ > 0 && (poc < 0 || x.vol$ > rows[poc].vol$)) poc = i;
    if (x.vol$ > 0 && (maxAbs < 0 || Math.abs(x.delta$) > Math.abs(rows[maxAbs].delta$))) maxAbs = i;
  });
  return { start: b.start, open: b.open, high: b.high, low: b.low, close: b.close, rows, totalDelta$, totalVol$, poc, maxAbs, approx: !!b.approx };
}

/** Compact signed label: -21k, -4.0M, +139k, -875, +37, -2.5k, +5.1k (no sign with `signed = false`). */
export function fmtCompact(x: number, signed = true): string {
  if (!Number.isFinite(x)) return '—';
  const a = Math.abs(x);
  const s = signed ? (x > 0 ? '+' : x < 0 ? '-' : '') : x < 0 ? '-' : '';
  let body: string;
  if (a < 1000) body = String(Math.round(a));
  else if (a < 10_000) body = `${(a / 1000).toFixed(1)}k`;
  else if (a < 999_500) body = `${Math.round(a / 1000)}k`;
  else if (a < 9_995_000) body = `${(a / 1e6).toFixed(1)}M`;
  else if (a < 999_500_000) body = `${Math.round(a / 1e6)}M`;
  else body = `${(a / 1e9).toFixed(1)}B`;
  return body === '0' ? '0' : s + body;
}

/** "500k", "1M", "2.5M", "750000" → dollars (undefined when unreadable). */
export function parseThreshold(s: string): number | undefined {
  const m = /^\s*\$?\s*([0-9]*\.?[0-9]+)\s*([kKmMbB]?)\s*$/.exec(s);
  if (!m) return undefined;
  const mult = m[2] ? ({ k: 1e3, m: 1e6, b: 1e9 } as Record<string, number>)[m[2].toLowerCase()] : 1;
  const v = Number(m[1]) * mult;
  return v > 0 ? v : undefined;
}

export type PrintMode = 'classic' | 'delta' | 'volume';

/** The value a big print is judged on: |delta$| (Classic / Delta) or vol$ (Volume). */
export const bigValue = (r: PrintRow, mode: PrintMode): number => (mode === 'volume' ? r.vol$ : Math.abs(r.delta$));

/** Classic-mode diagonal imbalance per row index: ask[i] ≥ ratio × bid[i+1 below] (buy) and vice versa (sell). */
export function diagonalImbalance(rows: readonly PrintRow[], ratio = 3): Array<'buy' | 'sell' | undefined> {
  // rows are high → low: the row below row i is i + 1.
  return rows.map((r, i) => {
    const below = rows[i + 1];
    const above = rows[i - 1];
    if (below && below.row === r.row - 1 && r.askU > 0 && r.askU >= ratio * Math.max(below.bidU, 1e-12)) return 'buy';
    if (above && above.row === r.row + 1 && r.bidU > 0 && r.bidU >= ratio * Math.max(above.askU, 1e-12)) return 'sell';
    return undefined;
  });
}

/** Loupe row step: about range / 16 rows, a multiple of the grid row (at least one grid row). */
export function autoLoupeTicks(b: Pick<PrintBar, 'high' | 'low'>, grid: PriceGrid, rows = 16): number {
  const range = Math.max(grid.rowSize, b.high - b.low);
  return Math.max(1, Math.round(range / rows / grid.rowSize));
}

/** Time elapsed in a bar as mm:ss (the loupe header). */
export function barClock(ms: number): string {
  const s = Math.max(0, Math.floor(ms / 1000));
  return `${String(Math.floor(s / 60)).padStart(2, '0')}:${String(s % 60).padStart(2, '0')}`;
}
