import type { FootprintBar, LevelVolume } from '../core/types';

/**
 * Bar replay engine (pure, no DOM): intrabar reconstruction so a replayed bar FORMS the way it traded instead of
 * popping in whole, plus a paper account for practising trades during replay.
 *
 * TradeMax keeps footprint bars, not the raw prints, so the path inside a bar is reconstructed from what the bar
 * knows: open → the extreme nearer the open → the other extreme → close (the same convention TradingView uses when it
 * has no lower-timeframe data), walked one price row at a time. Every row's real bid/ask volume is revealed as the
 * path passes through it, so volume, delta, max/min delta and the footprint cells all build up during the bar, and
 * the final step is the bar itself — exactly what was recorded.
 */

export interface IntrabarPlan {
  bar: FootprintBar;
  rowSize: number;
  /** Row visited at each step (the first is the open's row). */
  rows: number[];
  /** Volume revealed at each step: [row, bid, ask]. */
  steps: Array<Array<[number, number, number]>>;
}

const rowOf = (price: number, rowSize: number) => {
  const q = price / rowSize;
  return Math.round(q + Math.abs(q) * 1e-12);
};

function walk(out: number[], from: number, to: number): void {
  const d = to > from ? 1 : -1;
  for (let r = from + d; d > 0 ? r <= to : r >= to; r += d) out.push(r);
}

/** Rows the price visits inside `bar`, one row per step: open → nearer extreme → other extreme → close. */
export function intrabarRows(bar: FootprintBar, rowSize: number): number[] {
  const o = rowOf(bar.open, rowSize);
  const h = rowOf(bar.high, rowSize);
  const l = rowOf(bar.low, rowSize);
  const c = rowOf(bar.close, rowSize);
  // Nearer extreme first; a tie goes the candle's way (a bullish bar dips first, a bearish one pops first).
  const lowFirst = o - l < h - o || (o - l === h - o && bar.close >= bar.open);
  const [x1, x2] = lowFirst ? [l, h] : [h, l];
  const rows = [o];
  walk(rows, o, x1);
  walk(rows, x1, x2);
  walk(rows, x2, c);
  return rows;
}

/** Splits the bar's per-row volume over the steps that visit each row. */
export function planIntrabar(bar: FootprintBar, rowSize: number): IntrabarPlan {
  const rows = rowSize > 0 ? intrabarRows(bar, rowSize) : [0];
  const visits = new Map<number, number[]>();
  rows.forEach((r, i) => {
    const v = visits.get(r);
    if (v) v.push(i);
    else visits.set(r, [i]);
  });
  const steps: IntrabarPlan['steps'] = rows.map(() => []);
  for (const [row, lv] of bar.levels) {
    // A row the path never touches (inconsistent source data): its volume arrives with the close.
    const at = visits.get(row) ?? [rows.length - 1];
    for (const i of at) steps[i].push([row, lv.bid / at.length, lv.ask / at.length]);
  }
  return { bar, rowSize, rows, steps };
}

/** Number of reveal steps for an "update every" choice: 1 = whole bars, 0 = every price row (tick by tick). */
export function stepCount(plan: IntrabarPlan, perBar: number): number {
  const n = plan.rows.length;
  return perBar <= 0 ? n : Math.max(1, Math.min(n, Math.round(perBar)));
}

/**
 * The bar as it stood after sub-step `k` of `total` (1-based; k ≥ total = the finished bar itself, unchanged).
 * Volume / trade count / delta are the real bar's, revealed in path order.
 */
export function partialBar(plan: IntrabarPlan, k: number, total: number): FootprintBar {
  const bar = plan.bar;
  const n = plan.rows.length;
  if (k >= total || n <= 1) return bar;
  const upto = Math.max(1, Math.min(n, Math.ceil((n * Math.max(1, k)) / Math.max(1, total))));
  if (upto >= n) return bar;
  const levels = new Map<number, LevelVolume>();
  let hi = -Infinity;
  let lo = Infinity;
  let vol = 0;
  let delta = 0;
  let maxDelta = 0;
  let minDelta = 0;
  for (let i = 0; i < upto; i++) {
    const r = plan.rows[i];
    if (r > hi) hi = r;
    if (r < lo) lo = r;
    for (const [row, bid, ask] of plan.steps[i]) {
      const lv = levels.get(row);
      if (lv) {
        lv.bid += bid;
        lv.ask += ask;
      } else levels.set(row, { bid, ask });
      vol += bid + ask;
      delta += ask - bid;
    }
    if (delta > maxDelta) maxDelta = delta;
    if (delta < minDelta) minDelta = delta;
  }
  const scale = 10 ** decimals(plan.rowSize);
  // Same rounding as PriceGrid.price: no 0.1 + 0.2 noise.
  const px = (r: number) => Math.round(r * plan.rowSize * scale) / scale;
  const totalVol = bar.volume || 1;
  return {
    start: bar.start,
    open: bar.open,
    // Exact extremes once the walk reached them (the row grid can round the real high / low).
    high: hi >= rowOf(bar.high, plan.rowSize) ? bar.high : px(hi),
    low: lo <= rowOf(bar.low, plan.rowSize) ? bar.low : px(lo),
    close: px(plan.rows[upto - 1]),
    volume: vol,
    delta,
    maxDelta,
    minDelta,
    trades: Math.round((bar.trades * vol) / totalVol),
    levels,
    ...(bar.approx ? { approx: true } : {}),
    ...(bar.deltaRangeEstimated ? { deltaRangeEstimated: true } : {}),
  };
}

function decimals(step: number): number {
  let d = 0;
  while (d < 10 && Math.abs(step * 10 ** d - Math.round(step * 10 ** d)) > 1e-9 * 10 ** d) d++;
  return d;
}

/** Index of the bar that contains `ts` (the last bar starting at or before it); -1 before the first bar. */
export function barIndexAtTs(bars: readonly { start: number }[], ts: number): number {
  let lo = 0;
  let hi = bars.length - 1;
  if (hi < 0 || bars[0].start > ts) return -1;
  while (lo < hi) {
    const m = (lo + hi + 1) >> 1;
    if (bars[m].start <= ts) lo = m;
    else hi = m - 1;
  }
  return lo;
}

/**
 * Bars visible during replay: everything up to `index`, with the forming bar swapped for its partial state.
 * Live (index undefined) = all bars, unchanged.
 */
export function revealedBars<T extends FootprintBar>(all: readonly T[], index: number | undefined, partial?: FootprintBar): T[] {
  if (index === undefined || !all.length) return all as T[];
  const n = Math.max(1, Math.min(all.length, index + 1));
  const out = all.slice(0, n);
  if (partial && out[n - 1].start === partial.start) out[n - 1] = partial as T;
  return out;
}

// ─────────────────────────────── Replay view of the bar store ───────────────────────────────

const RAW = Symbol.for('trademax.replay.raw');
type WithRaw = Record<symbol, unknown>;

/** The real bar store behind a replay view (the object itself when it is not a view). */
export function rawFp<T>(fp: T): T {
  return ((fp as unknown as WithRaw | undefined)?.[RAW] as T | undefined) ?? fp;
}

export function isReplayView(fp: unknown): boolean {
  return !!fp && (fp as WithRaw)[RAW] !== undefined;
}

/**
 * A replay view of a bar store, put in place of `app.fp` while bar replay runs: everything that READS `.bars` /
 * `.last` — the chart, every indicator, overlays, scanners of the chart symbol, derived VWAP / CVD / profiles —
 * sees only the replayed bars (the forming one as far as it has formed). Everything else goes to the real store:
 * methods run on it (live trades keep building bars underneath), properties are read from and written to it.
 */
export function replayView<T extends { bars: FootprintBar[] }>(fp: T, view: (real: FootprintBar[]) => FootprintBar[]): T {
  return new Proxy(fp, {
    get(t, p) {
      if (p === RAW) return t;
      if (p === 'bars') return view(t.bars);
      if (p === 'last') {
        const v = view(t.bars);
        return v[v.length - 1];
      }
      const v = Reflect.get(t, p, t) as unknown;
      return typeof v === 'function' ? (v as (...a: unknown[]) => unknown).bind(t) : v;
    },
    set(t, p, v) {
      return Reflect.set(t, p, v, t);
    },
  });
}

// ─────────────────────────────── Replay paper account ───────────────────────────────

export interface ReplayFill {
  ts: number;
  side: 'buy' | 'sell';
  qty: number;
  price: number;
  /** Realised P&L of this fill (closing part only), in account currency. */
  pnl: number;
}

/**
 * Practice account for replay: market orders fill at the replay price, positions net (a sell against a long
 * closes it first, the rest opens a short). P&L = price move × quantity × point value. Never touches a broker.
 */
export class ReplayAccount {
  qty = 0;
  avg = 0;
  realized = 0;
  fills: ReplayFill[] = [];
  wins = 0;
  losses = 0;

  constructor(public pointValue = 1) {}

  order(side: 'buy' | 'sell', qty: number, price: number, ts: number): ReplayFill | undefined {
    if (!(qty > 0) || !Number.isFinite(price)) return undefined;
    const signed = side === 'buy' ? qty : -qty;
    let pnl = 0;
    if (this.qty !== 0 && Math.sign(signed) !== Math.sign(this.qty)) {
      const closing = Math.min(Math.abs(signed), Math.abs(this.qty));
      pnl = (price - this.avg) * closing * Math.sign(this.qty) * this.pointValue;
      this.realized += pnl;
      if (pnl > 0) this.wins++;
      else if (pnl < 0) this.losses++;
      const rest = this.qty + signed;
      if (rest === 0) this.avg = 0;
      else if (Math.sign(rest) !== Math.sign(this.qty)) this.avg = price; // flipped: the remainder opened here
      this.qty = rest;
    } else {
      const next = this.qty + signed;
      this.avg = (this.avg * Math.abs(this.qty) + price * Math.abs(signed)) / Math.abs(next);
      this.qty = next;
    }
    const fill: ReplayFill = { ts, side, qty, price, pnl };
    this.fills.push(fill);
    return fill;
  }

  flatten(price: number, ts: number): ReplayFill | undefined {
    if (this.qty === 0) return undefined;
    return this.order(this.qty > 0 ? 'sell' : 'buy', Math.abs(this.qty), price, ts);
  }

  unrealized(price: number): number {
    return this.qty === 0 || !Number.isFinite(price) ? 0 : (price - this.avg) * this.qty * this.pointValue;
  }

  reset(): void {
    this.qty = 0;
    this.avg = 0;
    this.realized = 0;
    this.fills = [];
    this.wins = 0;
    this.losses = 0;
  }
}

/** Replay speeds (updates per second), TradingView's set. */
export const REPLAY_SPEEDS: Array<[number, string]> = [
  [0.1, '0.1×'],
  [0.3, '0.3×'],
  [0.5, '0.5×'],
  [1, '1×'],
  [3, '3×'],
  [5, '5×'],
  [7, '7×'],
  [10, '10×'],
];

/** "Update every": reveal steps per bar (0 = every price row, i.e. tick by tick). */
export const REPLAY_UPDATES: Array<[number, string]> = [
  [1, 'Whole bar'],
  [2, '½ bar'],
  [4, '¼ bar'],
  [10, '1/10 bar'],
  [0, 'Tick by tick'],
];
