import { FootprintBar, LevelVolume, PriceGrid, Trade } from './types';

export interface FootprintUpdate {
  bar: FootprintBar;
  index: number;
  /** The trade opened a new bar; `closed` is the bar that just completed. */
  isNewBar: boolean;
  closed?: FootprintBar;
}

/**
 * Non-time bars, closed by activity instead of the clock (the "information-driven bars" idea): a bar ends after
 *  - tick:      `size` trades,
 *  - volume:    `size` base units traded,
 *  - dollar:    `size` of notional (price × size) traded,
 *  - imbalance: |bar delta| (signed aggressor volume) reaching `size`.
 * `size` 0 = automatic: the first bars are `minutes` time bars while the average activity per minute is measured
 * (≥ 3 minutes of trades); then `size` = that average × `minutes`, so bars last about `minutes` on average.
 */
export type BarKind = 'tick' | 'volume' | 'dollar' | 'imbalance';
export interface BarSpec {
  kind: BarKind;
  size: number;
  /** Target average bar length for the automatic size (and the calibration time bars), minutes. */
  minutes: number;
}

const CALIBRATE_MS = 3 * 60_000;

/** One trade's contribution to a bar's threshold measure. */
export function barMeasure(kind: BarKind, t: Trade): number {
  return kind === 'tick' ? 1 : kind === 'volume' ? t.size : kind === 'dollar' ? t.size * t.price : t.side === 'buy' ? t.size : -t.size;
}

/** Short label: "500T", "≈1m vol", "250 vol", "$2.5M", "Δ120". */
export function barSpecLabel(s: BarSpec): string {
  const n = (v: number) => (v >= 1e9 ? `${+(v / 1e9).toPrecision(3)}B` : v >= 1e6 ? `${+(v / 1e6).toPrecision(3)}M` : v >= 1e3 ? `${+(v / 1e3).toPrecision(3)}k` : `${+v.toPrecision(3)}`);
  if (!(s.size > 0)) return `≈${s.minutes}m ${s.kind === 'imbalance' ? 'imb' : s.kind === 'dollar' ? '$' : s.kind === 'tick' ? 'tick' : 'vol'}`;
  return s.kind === 'tick' ? `${n(s.size)}T` : s.kind === 'volume' ? `${n(s.size)} vol` : s.kind === 'dollar' ? `$${n(s.size)}` : `Δ${n(s.size)}`;
}

/** Tf select value "bars:<kind>:<size>:<minutes>" → spec (undefined for a plain time frame). */
export function parseBarSpec(v: string): BarSpec | undefined {
  const m = /^bars:(tick|volume|dollar|imbalance):([\d.]+):([\d.]+)$/.exec(v);
  return m ? { kind: m[1] as BarKind, size: Number(m[2]), minutes: Math.max(1, Number(m[3])) } : undefined;
}

/**
 * Builds footprint (cluster) bars from a trade stream — time bars, or non-time bars when a BarSpec is given.
 * Every trade is bucketed into a price row and credited to the bid or ask side by aggressor.
 */
export class FootprintAggregator {
  readonly bars: FootprintBar[] = [];
  /** Non-time bars: running threshold measure of the forming bar, and the calibration state for size 0. */
  private acc = 0;
  private calib?: { from: number; total: number };
  private size = 0;

  constructor(
    readonly grid: PriceGrid,
    readonly timeframeMs: number,
    /** Bars kept in memory; older bars are dropped (ring-buffer behaviour). */
    readonly maxBars = 2000,
    readonly spec?: BarSpec,
  ) {
    this.size = spec?.size ?? 0;
  }

  get last(): FootprintBar | undefined {
    return this.bars[this.bars.length - 1];
  }

  /** Current non-time threshold (0 while the automatic size is still being measured). */
  get barSize(): number {
    return this.size;
  }

  add(t: Trade): FootprintUpdate {
    if (this.spec) return this.addNonTime(t, this.spec);
    const start = Math.floor(t.ts / this.timeframeMs) * this.timeframeMs;
    let bar = this.last;
    let isNewBar = false;
    let closed: FootprintBar | undefined;

    if (!bar || start > bar.start) {
      closed = bar;
      bar = newBar(start, t.price);
      this.bars.push(bar);
      if (this.bars.length > this.maxBars) this.bars.shift();
      isNewBar = true;
    } else if (start < bar.start) {
      // Late print for an older bar: credit it to that bar if we still hold it.
      const old = this.bars.find((b) => b.start === start);
      if (old) applyTrade(old, t, this.grid);
      return { bar: this.last!, index: this.bars.length - 1, isNewBar: false };
    }

    applyTrade(bar, t, this.grid);
    return { bar, index: this.bars.length - 1, isNewBar, closed };
  }

  private full = false;
  private minuteDelta = new Map<number, number>();

  private addNonTime(t: Trade, spec: BarSpec): FootprintUpdate {
    let bar = this.last;
    let isNewBar = false;
    let closed: FootprintBar | undefined;
    const open = (start: number) => {
      closed = bar;
      // Starts stay strictly increasing (several fast bars can open in the same millisecond).
      bar = newBar(bar ? Math.max(start, bar.start + 1) : start, t.price);
      this.bars.push(bar);
      if (this.bars.length > this.maxBars) this.bars.shift();
      isNewBar = true;
      this.acc = 0;
      this.full = false;
    };
    if (!(this.size > 0)) {
      // Calibrating: `minutes` time bars while the average activity is measured.
      const tf = spec.minutes * 60_000;
      const c = (this.calib ??= { from: t.ts, total: 0 });
      const start = Math.floor(t.ts / tf) * tf;
      if (!bar || start > bar.start) open(start);
      const m = barMeasure(spec.kind, t);
      c.total += Math.abs(m);
      const minute = Math.floor(t.ts / 60_000);
      this.minuteDelta.set(minute, (this.minuteDelta.get(minute) ?? 0) + m);
      this.acc += m;
      if (t.ts - c.from >= CALIBRATE_MS) {
        const mins = (t.ts - c.from) / 60_000;
        if (spec.kind === 'imbalance') {
          // Net order flow grows like a random walk: mean |1-minute delta| × √minutes.
          const d = [...this.minuteDelta.values()];
          this.size = (d.reduce((a, x) => a + Math.abs(x), 0) / Math.max(1, d.length)) * Math.sqrt(spec.minutes);
        } else this.size = (c.total / mins) * spec.minutes;
        this.minuteDelta.clear();
        if (!(this.size > 0)) this.calib = undefined;
      }
    } else {
      if (!bar || this.full) open(t.ts);
      this.acc += barMeasure(spec.kind, t);
    }
    applyTrade(bar!, t, this.grid);
    if (this.size > 0 && (spec.kind === 'imbalance' ? Math.abs(this.acc) : this.acc) >= this.size) this.full = true;
    return { bar: bar!, index: this.bars.length - 1, isNewBar, closed };
  }
}

export function newBar(start: number, price: number): FootprintBar {
  return {
    start,
    open: price,
    high: price,
    low: price,
    close: price,
    volume: 0,
    delta: 0,
    maxDelta: 0,
    minDelta: 0,
    trades: 0,
    levels: new Map(),
  };
}

/**
 * Timestamp of the newest print credited to each bar (kept beside the bar so the shared FootprintBar type is
 * unchanged): a late print credited to an older bar must not overwrite that bar's close.
 */
const lastPrintTs = new WeakMap<FootprintBar, number>();

export function applyTrade(bar: FootprintBar, t: Trade, grid: PriceGrid): void {
  const row = grid.row(t.price);
  let lvl = bar.levels.get(row);
  if (!lvl) {
    lvl = { bid: 0, ask: 0 };
    bar.levels.set(row, lvl);
  }
  if (t.side === 'buy') {
    lvl.ask += t.size;
    bar.delta += t.size;
  } else {
    lvl.bid += t.size;
    bar.delta -= t.size;
  }
  bar.volume += t.size;
  bar.trades++;
  bar.high = Math.max(bar.high, t.price);
  bar.low = Math.min(bar.low, t.price);
  const prev = lastPrintTs.get(bar);
  if (prev === undefined || !(t.ts < prev)) {
    bar.close = t.price;
    lastPrintTs.set(bar, t.ts);
  }
  bar.maxDelta = Math.max(bar.maxDelta, bar.delta);
  bar.minDelta = Math.min(bar.minDelta, bar.delta);
}

/** Row with the most total volume (ties → lower price). */
export function barPoc(bar: FootprintBar): number | undefined {
  let best: number | undefined;
  let bestVol = -1;
  for (const [row, l] of bar.levels) {
    const v = l.bid + l.ask;
    if (v > bestVol || (v === bestVol && best !== undefined && row < best)) {
      best = row;
      bestVol = v;
    }
  }
  return best;
}

/** Levels sorted by row ascending. */
export function sortedLevels(bar: FootprintBar): Array<[number, LevelVolume]> {
  return [...bar.levels.entries()].sort((a, b) => a[0] - b[0]);
}
