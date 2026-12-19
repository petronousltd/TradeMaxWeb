import { FootprintBar, LevelVolume, PriceGrid, Trade } from './types';
import { barAfter, barBefore, isCalendarTf, tfBucketStart } from './timeframes';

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
/**
 * The app replaced its aggregator but the chart is the same series: older history was prepended or gaps filled (the
 * newest bar object is carried over). A new symbol, feed or timeframe builds fresh bars, so this is false then.
 * Per-trade consumers keep what they measured instead of starting over on every history page.
 */
export function sameSeries(prev: FootprintAggregator | undefined, next: FootprintAggregator | undefined): boolean {
  const last = prev?.last;
  if (!prev || !next || !last || prev.timeframeMs !== next.timeframeMs || prev.grid.rowSize !== next.grid.rowSize) return false;
  for (let i = next.bars.length - 1; i >= 0 && i >= next.bars.length - 50; i--) if (next.bars[i] === last) return true;
  return false;
}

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

  /**
   * Time bars only: empty time slots up to this long (from the end of one bar to the start of the next) are filled
   * with flat zero-volume bars at the previous close, so a quiet minute shows as a flat candle instead of a hole.
   * 0 = leave gaps (backtests, scanners). Longer gaps (sessions closed, weekends) always stay gaps.
   */
  fillGapMs = 0;

  get last(): FootprintBar | undefined {
    return this.bars[this.bars.length - 1];
  }

  /**
   * Start of the bar a print at `ts` belongs to. Time bars: its time bucket — also during a history replay, where the
   * bars already reach the present and older prints fill older bars (`last` is then the newest bar, not the print's).
   * Range / tick / volume bars: the last bar. Undefined before the first bar.
   */
  barStartOf(ts: number): number | undefined {
    const last = this.last;
    if (!last) return undefined;
    if (this.spec) return last.start;
    const s = tfBucketStart(ts, this.timeframeMs);
    return s < last.start ? s : last.start;
  }

  private push(bar: FootprintBar): void {
    this.bars.push(bar);
    if (this.bars.length > this.maxBars) this.bars.shift();
  }

  /** Flat bars for the empty slots between the last bar and `start` (exclusive), when the gap is short enough. */
  private padTo(start: number): void {
    const tf = this.timeframeMs;
    const last = this.last;
    if (this.spec || !(this.fillGapMs > 0) || !last || start - barAfter(last.start, tf) > this.fillGapMs) return;
    // Seconds bars: never more placeholders than the bars kept (a quiet hour at 1s = 3600 slots).
    const from = Math.max(barAfter(last.start, tf), isCalendarTf(tf) ? tfBucketStart(start - this.maxBars * tf, tf) : start - this.maxBars * tf);
    for (let s = from; s < start; s = barAfter(s, tf)) this.push(emptyBar(s, last.close));
  }

  /**
   * The clock reached `now` with no print yet: open the bar(s) up to now as flat bars at the last close, so the new
   * candle appears on time in a quiet market (the first print then sets its open / high / low). `closed` = the bar
   * that just completed when it had trades (its close fires on time, not at the next print).
   */
  rollTo(now: number): { rolled: boolean; closed?: FootprintBar } {
    const tf = this.timeframeMs;
    const last = this.last;
    if (this.spec || !(this.fillGapMs > 0) || !last) return { rolled: false };
    const start = tfBucketStart(now, tf);
    if (start <= last.start || start - barAfter(last.start, tf) > this.fillGapMs) return { rolled: false };
    this.padTo(start);
    this.push(emptyBar(start, this.last!.close));
    return { rolled: true, closed: isEmptyBar(last) ? undefined : last };
  }

  /** Fills the short gaps already in `bars` (history), keeping at most `maxBars`. */
  fillGaps(): void {
    if (this.spec || !(this.fillGapMs > 0) || this.bars.length < 2) return;
    const filled = fillBarGaps(this.bars, this.timeframeMs, this.fillGapMs, this.maxBars);
    if (filled.length === this.bars.length && filled[0] === this.bars[0]) return;
    this.bars.length = 0;
    this.bars.push(...filled);
  }

  /** Current non-time threshold (0 while the automatic size is still being measured). */
  get barSize(): number {
    return this.size;
  }

  add(t: Trade): FootprintUpdate {
    if (this.spec) return this.addNonTime(t, this.spec);
    const start = tfBucketStart(t.ts, this.timeframeMs);
    let bar = this.last;
    let isNewBar = false;
    let closed: FootprintBar | undefined;

    if (!bar || start > bar.start) {
      // A flat placeholder (quiet slot / clock roll) never reports a close: the real bar before it already did.
      closed = bar && !isEmptyBar(bar) ? bar : undefined;
      this.padTo(start);
      bar = newBar(start, t.price);
      this.push(bar);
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

/** A bar with no prints yet (a fresh bar, or a flat placeholder for a quiet slot). */
export function isEmptyBar(bar: FootprintBar): boolean {
  return bar.trades === 0 && bar.volume === 0 && bar.levels.size === 0;
}

/** Flat zero-volume placeholder at `price` for a time slot with no prints. */
export function emptyBar(start: number, price: number): FootprintBar {
  return newBar(start, price);
}

/**
 * Time bars with the short gaps filled: every missing `tfMs` slot whose gap (end of one bar → start of the next)
 * is ≤ `maxGapMs` gets a flat zero-volume bar at the previous close. Longer gaps (closed sessions) are kept.
 */
export function fillBarGaps(bars: readonly FootprintBar[], tfMs: number, maxGapMs: number, maxOut = Infinity): FootprintBar[] {
  if (!(tfMs > 0) || !(maxGapMs > 0) || bars.length < 2) return bars.slice(-maxOut);
  // Newest first, stopping at `maxOut` bars (seconds bars: a long quiet spell must not build thousands of
  // placeholders that are dropped right after).
  const rev: FootprintBar[] = [bars[bars.length - 1]];
  for (let i = bars.length - 2; i >= 0 && rev.length < maxOut; i--) {
    const b = bars[i];
    const next = rev[rev.length - 1];
    if (next.start - barAfter(b.start, tfMs) <= maxGapMs)
      for (let s = barBefore(next.start, tfMs); s > b.start && rev.length < maxOut; s = barBefore(s, tfMs)) rev.push(emptyBar(s, b.close));
    if (rev.length < maxOut) rev.push(b);
  }
  return rev.reverse();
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

/** OHLC of the venue's own candle for one time slot. */
export interface CandleOhlc {
  start: number;
  open: number;
  high: number;
  low: number;
  close: number;
}

/**
 * Trade-built bars checked against the venue's own candles (thin markets: a few prints a day leave flat placeholder
 * bars and jumps while the venue's candles keep moving). Per matching slot:
 *  - a bar with no prints takes the candle's open / high / low / close (it stays print-less: volume 0);
 *  - a bar with prints takes the candle's open and close and the wider high / low (the prints stay inside it).
 * Candles starting at or after `formingFrom` are still forming: a bar with prints takes only their open and extremes
 * (its close stays the latest print). `printBars` false =
 * bars with prints are left exactly as their prints built them (a liquid market: only print-less slots are filled).
 * Returns the number of bars changed.
 */
export function reconcileBars(bars: FootprintBar[], candles: readonly CandleOhlc[], formingFrom = Infinity, printBars = true): number {
  if (!bars.length || !candles.length) return 0;
  const byStart = new Map<number, CandleOhlc>();
  for (const c of candles)
    if ([c.open, c.high, c.low, c.close].every(Number.isFinite) && c.high >= c.low && c.high > 0) byStart.set(c.start, c);
  let changed = 0;
  for (const b of bars) {
    const c = byStart.get(b.start);
    if (!c) continue;
    const before = `${b.open}|${b.high}|${b.low}|${b.close}`;
    if (isEmptyBar(b)) {
      b.open = c.open;
      b.high = c.high;
      b.low = c.low;
      b.close = c.close;
    } else if (printBars) {
      // A forming candle's open and extremes so far are final; its close is not (the bar's latest print stays).
      const forming = c.start >= formingFrom;
      b.open = c.open;
      if (!forming) b.close = c.close;
      b.high = Math.max(b.high, c.high, c.open, b.close);
      b.low = Math.min(b.low, c.low, c.open, b.close);
    }
    if (`${b.open}|${b.high}|${b.low}|${b.close}` !== before) changed++;
  }
  return changed;
}

export function applyTrade(bar: FootprintBar, t: Trade, grid: PriceGrid): void {
  // First print of a FLAT placeholder: the bar opens at this print, like any new bar. A print-less bar that already
  // holds the venue's candle (reconcileBars) keeps its open and range: the print only extends it.
  if (isEmptyBar(bar) && bar.high === bar.low) bar.open = bar.high = bar.low = bar.close = t.price;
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
