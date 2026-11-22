/**
 * Stops Tracker: triggered stop orders → stop runs → decaying stop-pressure accumulators, stop pools and the optional
 * stop-hunt reversal signal. Pure, DOM-free, event driven (O(1) amortised per event). Used by
 * src/ui/stopsTrackerMount.ts, scripts/stopsTrackerStudy.ts and tests/stopsTracker.test.ts.
 *
 * Two sources:
 *  - MBO (market-by-order, e.g. a Databento `mbo` file of CME data): a trade is a TRIGGERED STOP when its aggressor
 *    order was never seen resting in the book AND it prints in the same matching event (or within `chainMs`) as an
 *    earlier trade by a different aggressor, on the same side, at or through that trade's price. An exchange stop
 *    flag on the record wins over the inference. A plain market order starts its own matching event, so it is the
 *    chain's initiator, never a stop.
 *  - Estimated (trades only, labelled EST): a burst of ≥ N same-side aggressive prints within 300 ms that sweeps
 *    ≥ 3 price levels and starts within 2 ticks of a recent swing / prior-session high or low it breaks.
 *
 * Limitation (shown in the app): a stop run shows that stop orders were triggered. It does not tell you whether
 * those stops were entries or exits.
 */

export type StopSide = 'BUY' | 'SELL';

/** One trade classified as stop-triggered (MBO) or part of an estimated burst. */
export interface StopTrade {
  ts: number;
  price: number;
  size: number;
  side: StopSide;
  /** Aggressor order id (MBO); stopsCount = distinct ids. */
  aggressor?: string;
}

export interface StopRun {
  id: number;
  side: StopSide;
  volume: number;
  /** Distinct triggered stop orders (MBO) or aggressive prints (EST). */
  stopsCount: number;
  /** First and last price of the run (for SELL priceFrom ≥ priceTo). */
  priceFrom: number;
  priceTo: number;
  /** Lowest / highest price traded by the run. */
  low: number;
  high: number;
  startTs: number;
  endTs: number;
  vwap: number;
  /** Distinct price levels the run executed on. */
  levels: number;
  /** Estimated from trades (no MBO). */
  est: boolean;
  /** EST: the level it broke. */
  swept?: number;
}

// ───────────────────────────── MBO classification ─────────────────────────────

export type MboAction = 'A' | 'M' | 'C' | 'R' | 'T' | 'F' | 'N';
export interface MboEvent {
  /** Exchange event time, ms (fractional allowed). */
  ts: number;
  /** Venue sequence number (0 = unknown: arrival order is used). */
  seq: number;
  action: MboAction;
  /** Trades: aggressor side (B = buy, A = sell, N = none). Book events: side of the resting order. */
  side: 'B' | 'A' | 'N';
  price: number;
  size: number;
  /** Venue order id ('' / '0' = not provided). */
  orderId: string;
  flags: number;
  /** Exchange stop / implied-stop flag on the trade when the feed exposes it. */
  stop?: boolean;
}

export interface MboOptions {
  /** Trades within this many ms of the previous trade of the same matching event belong to one chain. */
  chainMs: number;
  /** Out-of-order tolerance: events are released in sequence order once this many are buffered. */
  reorderWindow: number;
}
export const DEFAULT_MBO: MboOptions = { chainMs: 2, reorderWindow: 64 };

export interface MboStats {
  events: number;
  trades: number;
  stopTrades: number;
  /** Trades without an order id: cannot be classified from MBO. */
  noId: number;
  outOfOrder: number;
}

const noId = (id: string) => !id || id === '0';

/**
 * MBO stop classifier. Feed events with `push` (any order within `reorderWindow`); stop-triggered trades come out
 * through `onStop`. `flush()` releases the reorder buffer (end of file / replay).
 */
export class MboStopClassifier {
  readonly stats: MboStats = { events: 0, trades: 0, stopTrades: 0, noId: 0, outOfOrder: 0 };
  /** Resting orders seen in the book (Add / Modify, removed on Cancel / full Fill / Clear). */
  private readonly resting = new Map<string, number>();
  private buf: MboEvent[] = [];
  private lastSeq = -Infinity;
  private chain?: { lastTs: number; initiator: string; initSide: StopSide; prevPrice: number; refPrice: number };
  private lastTradePrice = NaN;

  constructor(
    private readonly onStop: (t: StopTrade) => void,
    private readonly opts: MboOptions = DEFAULT_MBO,
  ) {}

  push(e: MboEvent): void {
    this.stats.events++;
    if (!(e.seq > 0)) {
      this.process(e);
      return;
    }
    if (e.seq < this.lastSeq) {
      this.stats.outOfOrder++; // older than what was already released: too late to reorder
      return;
    }
    // Insert from the back (packets are nearly in order) → amortised O(1).
    let i = this.buf.length;
    while (i > 0 && this.buf[i - 1].seq > e.seq) i--;
    if (i < this.buf.length) this.stats.outOfOrder++;
    this.buf.splice(i, 0, e);
    while (this.buf.length > this.opts.reorderWindow) this.release();
  }

  flush(): void {
    while (this.buf.length) this.release();
    this.chain = undefined;
  }

  private release(): void {
    const e = this.buf.shift()!;
    this.lastSeq = e.seq;
    this.process(e);
  }

  private process(e: MboEvent): void {
    switch (e.action) {
      case 'A':
      case 'M':
        if (!noId(e.orderId)) this.resting.set(e.orderId, e.size);
        return;
      case 'C':
        this.resting.delete(e.orderId);
        return;
      case 'F': {
        const left = (this.resting.get(e.orderId) ?? 0) - e.size;
        if (left > 0) this.resting.set(e.orderId, left);
        else this.resting.delete(e.orderId);
        return;
      }
      case 'R':
        this.resting.clear();
        return;
      case 'T':
        this.trade(e);
        return;
      default:
        return;
    }
  }

  private trade(e: MboEvent): void {
    this.stats.trades++;
    const side: StopSide | undefined = e.side === 'B' ? 'BUY' : e.side === 'A' ? 'SELL' : undefined;
    if (!side || !(e.price > 0) || !(e.size > 0)) return;
    if (noId(e.orderId)) this.stats.noId++;
    const c = this.chain;
    if (!c || e.ts - c.lastTs > this.opts.chainMs) {
      // A new matching event: its first aggressor is the initiator (a market / limit order), never a stop —
      // unless the exchange flags it.
      this.chain = { lastTs: e.ts, initiator: e.orderId, initSide: side, prevPrice: e.price, refPrice: Number.isFinite(this.lastTradePrice) ? this.lastTradePrice : e.price };
      if (e.stop) this.emit(e, side);
      this.lastTradePrice = e.price;
      return;
    }
    c.lastTs = e.ts;
    let isStop = false;
    if (e.stop !== undefined) isStop = e.stop;
    else if (!noId(e.orderId) && e.orderId !== c.initiator && !this.resting.has(e.orderId)) {
      // Same direction as the move that elected it, at or through the previous trade's price.
      const down = c.initSide === 'SELL' || c.prevPrice < c.refPrice;
      const up = c.initSide === 'BUY' || c.prevPrice > c.refPrice;
      isStop = side === 'SELL' ? down && e.price <= c.prevPrice : up && e.price >= c.prevPrice;
    }
    c.prevPrice = e.price;
    this.lastTradePrice = e.price;
    if (isStop) this.emit(e, side);
  }

  private emit(e: MboEvent, side: StopSide): void {
    this.stats.stopTrades++;
    this.onStop({ ts: e.ts, price: e.price, size: e.size, side, aggressor: noId(e.orderId) ? undefined : e.orderId });
  }
}

// ───────────────────────────── Run grouping + filters ─────────────────────────────

export interface RunFilters {
  /** Same-side stop trades within this many ms of the run's FIRST trade … */
  maxWindowMs: number;
  /** … and within this many ticks (high − low) join the run. */
  maxRangeTicks: number;
  minVolume: number;
  minRangeTicks: number;
  minStopsCount: number;
  /** 0 = no maximum. */
  maxStopsCount: number;
  onlyMultiLevel: boolean;
}
export const DEFAULT_RUN_FILTERS: RunFilters = { maxWindowMs: 250, maxRangeTicks: 20, minVolume: 50, minRangeTicks: 0, minStopsCount: 2, maxStopsCount: 0, onlyMultiLevel: false };

export function passesFilters(r: StopRun, f: RunFilters, tick: number): boolean {
  const range = tick > 0 ? Math.round((r.high - r.low) / tick) : 0;
  return (
    r.volume >= f.minVolume &&
    range >= f.minRangeTicks &&
    r.stopsCount >= f.minStopsCount &&
    (f.maxStopsCount <= 0 || r.stopsCount <= f.maxStopsCount) &&
    (!f.onlyMultiLevel || r.levels > 1)
  );
}

interface OpenRun {
  run: StopRun;
  ids: Set<string>;
  prices: Set<number>;
  pv: number;
  passed: boolean;
}

/**
 * Groups stop trades into runs per side. `add` returns the run the trade joined and whether it passed the filters
 * for the FIRST time with this trade (→ one alert per run). Closed runs that pass (at close) are kept in `runs`.
 */
export class StopRunGrouper {
  readonly runs: StopRun[] = [];
  private open: Partial<Record<StopSide, OpenRun>> = {};
  private seq = 0;

  constructor(
    private f: RunFilters,
    private tick: number,
    private readonly est = false,
    private readonly maxRuns = 5000,
  ) {}

  /** Current filters (the estimated mode's window follows the feed's print rate). */
  get filters(): RunFilters {
    return this.f;
  }

  setFilters(f: RunFilters): void {
    this.f = f;
  }

  add(t: StopTrade, swept?: number): { run: StopRun; passedNow: boolean } {
    const o = this.open[t.side];
    const tick = this.tick > 0 ? this.tick : 1e-9;
    if (o && t.ts - o.run.startTs <= this.f.maxWindowMs && (Math.max(o.run.high, t.price) - Math.min(o.run.low, t.price)) / tick <= this.f.maxRangeTicks + 1e-9) {
      const r = o.run;
      r.volume += t.size;
      o.pv += t.price * t.size;
      r.vwap = o.pv / r.volume;
      r.priceTo = t.price;
      r.low = Math.min(r.low, t.price);
      r.high = Math.max(r.high, t.price);
      r.endTs = t.ts;
      o.ids.add(t.aggressor ?? `#${o.ids.size}`);
      o.prices.add(Math.round(t.price / tick));
      r.stopsCount = o.ids.size;
      r.levels = o.prices.size;
      const passedNow = !o.passed && passesFilters(r, this.f, this.tick);
      if (passedNow) o.passed = true;
      return { run: r, passedNow };
    }
    if (o) this.close(t.side);
    const run: StopRun = {
      id: ++this.seq,
      side: t.side,
      volume: t.size,
      stopsCount: 1,
      priceFrom: t.price,
      priceTo: t.price,
      low: t.price,
      high: t.price,
      startTs: t.ts,
      endTs: t.ts,
      vwap: t.price,
      levels: 1,
      est: this.est,
      swept,
    };
    const n: OpenRun = { run, ids: new Set([t.aggressor ?? '#0']), prices: new Set([Math.round(t.price / tick)]), pv: t.price * t.size, passed: false };
    this.open[t.side] = n;
    n.passed = passesFilters(run, this.f, this.tick);
    return { run, passedNow: n.passed };
  }

  /** Closes runs whose window has elapsed by `now` (call on every trade / timer). */
  expire(now: number): void {
    for (const s of ['BUY', 'SELL'] as const) {
      const o = this.open[s];
      if (o && now - o.run.startTs > this.f.maxWindowMs) this.close(s);
    }
  }

  /** Runs still open that already pass (shown live; they become final once their window ends). */
  openRuns(): StopRun[] {
    return (['BUY', 'SELL'] as const)
      .map((s) => this.open[s])
      .filter((o): o is OpenRun => !!o && passesFilters(o.run, this.f, this.tick))
      .map((o) => o.run);
  }

  closeAll(): void {
    this.close('BUY');
    this.close('SELL');
  }

  private close(s: StopSide): void {
    const o = this.open[s];
    this.open[s] = undefined;
    if (!o || !passesFilters(o.run, this.f, this.tick)) return;
    this.runs.push(o.run);
    if (this.runs.length > this.maxRuns) this.runs.splice(0, this.runs.length - this.maxRuns);
  }
}

// ───────────────────────────── Estimated mode (trades only) ─────────────────────────────

export interface EstOptions {
  /** Same-side aggressive prints within `windowMs`. */
  minPrints: number;
  windowMs: number;
  /** Distinct price levels the burst sweeps. */
  minLevels: number;
  /** The burst must start at the level or within this many ticks beyond it. */
  nearTicks: number;
  /**
   * Adapt to the feed's own print rate (thin feeds: MT5 quote ticks, stocks, quiet venues): the window widens to
   * 15 typical gaps between prints (300 ms … 2 s) and the print count becomes the market's top-0.5 % same-side burst
   * (≥ 5, never above `minPrints`). Busy feeds keep `minPrints` / `windowMs` exactly.
   */
  adaptive?: boolean;
  /** Adaptive mode: the burst count is this quantile of the feed's same-side window counts (default 0.995). */
  burstQuantile?: number;
}
export const DEFAULT_EST: EstOptions = { minPrints: 15, windowMs: 300, minLevels: 3, nearTicks: 2, adaptive: true };

/** The thresholds the estimated detector uses right now. */
export interface EstEffective {
  minPrints: number;
  windowMs: number;
  /** Still learning the feed's print rate (fixed thresholds until enough prints). */
  learning: boolean;
  /** Median gap between prints, ms. */
  medianGapMs?: number;
}

const quantile = (xs: readonly number[], q: number) => {
  const a = [...xs].sort((x, y) => x - y);
  return a.length ? a[Math.min(a.length - 1, Math.floor(q * a.length))] : 0;
};

export interface EstTrade {
  ts: number;
  price: number;
  size: number;
  side: 'buy' | 'sell';
}

/**
 * Estimated stop runs. `setLevels` gives the current stop pools (swing highs / lows, prior-session high / low).
 * Each qualifying burst is passed on trade by trade through `onStop` (with the level it broke); a level fires
 * only once.
 */
export class EstimatedStopDetector {
  private highs: number[] = [];
  private lows: number[] = [];
  private readonly used = new Set<string>();
  private readonly win: Record<'buy' | 'sell', EstTrade[]> = { buy: [], sell: [] };
  /** Active burst per side: the level it broke; further same-side prints in its window join it. */
  private active: Partial<Record<'buy' | 'sell', { level: number; until: number }>> = {};
  /** Adaptive mode: recent gaps between prints and same-side window counts (ring buffers). */
  private gaps: number[] = [];
  private counts: number[] = [];
  private lastTs = NaN;
  private seen = 0;
  private eff: EstEffective;

  constructor(
    private readonly opts: EstOptions,
    private readonly tick: number,
    private readonly onStop: (t: StopTrade, level: number) => void,
  ) {
    this.eff = { minPrints: opts.minPrints, windowMs: opts.windowMs, learning: !!opts.adaptive };
  }

  /** Thresholds in use (fixed, or adapted to this feed's print rate). */
  get effective(): EstEffective {
    return this.eff;
  }

  /** Re-derives the adaptive thresholds from the last few thousand prints (every 500 prints). */
  private adapt(): void {
    if (!this.opts.adaptive || this.gaps.length < 300) return;
    const med = quantile(this.gaps, 0.5);
    const windowMs = Math.round(Math.max(this.opts.windowMs, Math.min(2000, 15 * med)));
    const q = Math.ceil(quantile(this.counts, this.opts.burstQuantile ?? 0.995));
    const minPrints = Math.max(5, Math.min(this.opts.minPrints, q));
    this.eff = { minPrints, windowMs, learning: false, medianGapMs: +med.toFixed(1) };
  }

  setLevels(highs: number[], lows: number[]): void {
    this.highs = highs;
    this.lows = lows;
  }

  onTrade(t: EstTrade): void {
    if (this.opts.adaptive) {
      if (Number.isFinite(this.lastTs) && t.ts >= this.lastTs) {
        this.gaps.push(t.ts - this.lastTs);
        if (this.gaps.length > 4000) this.gaps.splice(0, this.gaps.length - 4000);
      }
      this.lastTs = t.ts;
    }
    const W = this.eff.windowMs;
    const w = this.win[t.side];
    w.push(t);
    while (w.length && t.ts - w[0].ts > W) w.shift();
    if (this.opts.adaptive) {
      this.counts.push(w.length);
      if (this.counts.length > 8000) this.counts.splice(0, this.counts.length - 8000);
      if (++this.seen % 500 === 0) this.adapt();
    }
    const a = this.active[t.side];
    if (a && t.ts <= a.until) {
      w.length = 0;
      this.onStop(this.toStop(t), a.level);
      return;
    }
    if (a) this.active[t.side] = undefined;
    if (w.length < this.eff.minPrints) return;
    const tick = this.tick > 0 ? this.tick : 1e-9;
    if (new Set(w.map((x) => Math.round(x.price / tick))).size < this.opts.minLevels) return;
    const first = w[0].price;
    const near = this.opts.nearTicks * tick + 1e-12;
    let level: number | undefined;
    if (t.side === 'sell') {
      let lo = Infinity;
      for (const x of w) lo = Math.min(lo, x.price);
      // Breaks a low: trades through it, and the burst began at the level or within `nearTicks` beyond it.
      for (const L of this.lows) if (lo < L && first >= L - near && !this.used.has(`L${L}`) && (level === undefined || L > level)) level = L;
      if (level !== undefined) this.used.add(`L${level}`);
    } else {
      let hi = -Infinity;
      for (const x of w) hi = Math.max(hi, x.price);
      for (const H of this.highs) if (hi > H && first <= H + near && !this.used.has(`H${H}`) && (level === undefined || H < level)) level = H;
      if (level !== undefined) this.used.add(`H${level}`);
    }
    if (level === undefined) return;
    this.active[t.side] = { level, until: w[0].ts + W };
    for (const x of w) this.onStop(this.toStop(x), level);
    w.length = 0;
  }

  private toStop(t: EstTrade): StopTrade {
    return { ts: t.ts, price: t.price, size: t.size, side: t.side === 'buy' ? 'BUY' : 'SELL' };
  }
}

// ───────────────────────────── Accumulators (sub-chart) ─────────────────────────────

export type AccumMode = 'EXPONENTIAL' | 'SUM' | 'RESET' | 'SLIDING' | 'SAME_SIDE_SUM';
export interface AccumOptions {
  mode: AccumMode;
  /** EXPONENTIAL half-life in bars. */
  halfLife: number;
  /** RESET period / SLIDING window, bars. */
  period: number;
}
export const DEFAULT_ACCUM: AccumOptions = { mode: 'EXPONENTIAL', halfLife: 3, period: 20 };

/**
 * Stop pressure per bar from per-bar run totals (contracts or stop counts).
 *  EXPONENTIAL   S(i) = S(i−1)·0.5^(1/halfLife) + x(i)
 *  SUM           cumulative since the first bar
 *  RESET         total since the last reset (every `period` bars, counted from bar 0)
 *  SLIDING       total over the last `period` bars
 *  SAME_SIDE_SUM one side accumulates until the other side prints, then it restarts at 0
 */
export function accumulate(sell: readonly number[], buy: readonly number[], o: AccumOptions): { sell: number[]; buy: number[] } {
  const n = Math.min(sell.length, buy.length);
  const S = new Array<number>(n).fill(0);
  const B = new Array<number>(n).fill(0);
  const k = Math.pow(0.5, 1 / Math.max(1e-9, o.halfLife));
  const P = Math.max(1, Math.round(o.period));
  let s = 0;
  let b = 0;
  for (let i = 0; i < n; i++) {
    const xs = sell[i] || 0;
    const xb = buy[i] || 0;
    switch (o.mode) {
      case 'EXPONENTIAL':
        s = s * k + xs;
        b = b * k + xb;
        break;
      case 'SUM':
        s += xs;
        b += xb;
        break;
      case 'RESET':
        if (i % P === 0) s = b = 0;
        s += xs;
        b += xb;
        break;
      case 'SLIDING':
        s += xs - (i >= P ? sell[i - P] || 0 : 0);
        b += xb - (i >= P ? buy[i - P] || 0 : 0);
        break;
      case 'SAME_SIDE_SUM':
        if (xs > 0 && xb === 0) b = 0;
        if (xb > 0 && xs === 0) s = 0;
        s += xs;
        b += xb;
        break;
    }
    S[i] = Math.abs(s) < 1e-9 ? 0 : s;
    B[i] = Math.abs(b) < 1e-9 ? 0 : b;
  }
  return { sell: S, buy: B };
}

/** Index of the bar containing `ts` (bars ascending by start, each `tf` ms long); -1 if outside. */
export function barIndexOf(starts: readonly number[], tf: number, ts: number): number {
  let lo = 0;
  let hi = starts.length - 1;
  if (hi < 0 || ts < starts[0]) return -1;
  while (lo < hi) {
    const mid = (lo + hi + 1) >> 1;
    if (starts[mid] <= ts) lo = mid;
    else hi = mid - 1;
  }
  return tf > 0 && ts >= starts[lo] + tf && lo === starts.length - 1 ? -1 : lo;
}

/** Per-bar sums of run volume (or stop counts) by side. A run belongs to the bar where it started. */
export function perBar(runs: readonly StopRun[], starts: readonly number[], tf: number, units: 'contracts' | 'stops'): { sell: number[]; buy: number[] } {
  const sell = new Array<number>(starts.length).fill(0);
  const buy = new Array<number>(starts.length).fill(0);
  for (const r of runs) {
    const i = barIndexOf(starts, tf, r.startTs);
    if (i < 0) continue;
    const v = units === 'stops' ? r.stopsCount : r.volume;
    if (r.side === 'SELL') sell[i] += v;
    else buy[i] += v;
  }
  return { sell, buy };
}

// ───────────────────────────── Stop pools ─────────────────────────────

export interface PoolBar {
  t: number;
  o: number;
  h: number;
  l: number;
  c: number;
}
export interface StopPool {
  kind: 'high' | 'low';
  price: number;
  /** Pivot bar. */
  i: number;
  /** Known (confirmed) from this bar on: pivot + length. */
  from: number;
  /** First bar after confirmation that traded through it (undefined = still resting). */
  sweptAt?: number;
}

/** Swing highs / lows (pivot `len` bars each side): where resting stops are likely to sit. */
export function stopPools(bars: readonly PoolBar[], len = 5): StopPool[] {
  const out: StopPool[] = [];
  for (let i = len; i < bars.length - len; i++) {
    let hi = true;
    let lo = true;
    for (let j = i - len; j <= i + len && (hi || lo); j++) {
      if (j === i) continue;
      // Ties: the earlier bar is the pivot.
      if (j < i ? bars[j].h > bars[i].h : bars[j].h >= bars[i].h) hi = false;
      if (j < i ? bars[j].l < bars[i].l : bars[j].l <= bars[i].l) lo = false;
    }
    if (hi) out.push({ kind: 'high', price: bars[i].h, i, from: i + len });
    if (lo) out.push({ kind: 'low', price: bars[i].l, i, from: i + len });
  }
  for (const p of out)
    for (let j = p.from + 1; j < bars.length; j++)
      if (p.kind === 'low' ? bars[j].l < p.price : bars[j].h > p.price) {
        p.sweptAt = j;
        break;
      }
  return out;
}

/** Levels known and still unswept at the start of bar `i` (what the estimated detector watches during bar i). */
export function livePools(pools: readonly StopPool[], i: number): { highs: number[]; lows: number[] } {
  const highs: number[] = [];
  const lows: number[] = [];
  for (const p of pools) {
    if (p.from >= i || (p.sweptAt !== undefined && p.sweptAt < i)) continue;
    (p.kind === 'high' ? highs : lows).push(p.price);
  }
  return { highs, lows };
}

/**
 * A pool is spent (drawn dimmed) once price has swept it AND a stop run fired there: a SELL run trading at / below a
 * swept low (BUY run at / above a swept high) that started on the sweep bar or later.
 */
export function poolFired(p: StopPool, runs: readonly StopRun[], starts: readonly number[]): boolean {
  if (p.sweptAt === undefined) return false;
  const from = starts[p.sweptAt];
  if (from === undefined) return false;
  return runs.some((r) => r.startTs >= from && (p.kind === 'low' ? r.side === 'SELL' && r.low <= p.price : r.side === 'BUY' && r.high >= p.price));
}

// ───────────────────────────── Stop-hunt reversal signal ─────────────────────────────

export interface HuntOptions {
  /** Bars after the sweep for a close back beyond the swept level. */
  k: number;
  /** Minimum run volume. */
  minVolume: number;
  /** Also require the opposite side's stop pressure to be rising at the reclaim. */
  needOppositeRise: boolean;
  /** Target in R. */
  targetR: number;
  /** Stop buffer beyond the run / sweep extreme, in ATR(14). */
  bufferAtr: number;
  /** Close the trade after this many bars. */
  maxHold: number;
}
export const DEFAULT_HUNT: HuntOptions = { k: 3, minVolume: 0, needOppositeRise: false, targetR: 2, bufferAtr: 0.1, maxHold: 48 };

export interface HuntSignal {
  dir: 1 | -1;
  /** Reclaim bar (entry at its close). */
  i: number;
  /** Bar of the sweep. */
  sweep: number;
  swept: number;
  runVolume: number;
  entry: number;
  stop: number;
  target: number;
  result?: { r: number; exit: number; bars: number; open: boolean };
}

export function atr14(bars: readonly PoolBar[]): number[] {
  const out: number[] = [];
  let a = 0;
  for (let i = 0; i < bars.length; i++) {
    const tr = i === 0 ? bars[i].h - bars[i].l : Math.max(bars[i].h - bars[i].l, Math.abs(bars[i].h - bars[i - 1].c), Math.abs(bars[i].l - bars[i - 1].c));
    a = i === 0 ? tr : a + (tr - a) / 14;
    out.push(a);
  }
  return out;
}

/**
 * LONG: a bar sweeps a known swing low; a SELL stop run (≥ minVolume) starts between the sweep bar and the reclaim
 * bar and trades at / below the level; within `k` bars a candle closes back above the level while the sell-stop
 * accumulator is past its peak (decaying) [and buy-stop pressure rising, if required]. Entry = reclaim close,
 * stop = lowest of the run / sweep lows − buffer, target = `targetR` R. SHORT mirrors. Results are simulated on the
 * bars after the entry (a bar touching both = stop). One trade at a time.
 */
export function stopHuntSignals(
  bars: readonly PoolBar[],
  runs: readonly StopRun[],
  pools: readonly StopPool[],
  acc: { sell: readonly number[]; buy: readonly number[] },
  tf: number,
  o: HuntOptions = DEFAULT_HUNT,
): HuntSignal[] {
  const starts = bars.map((b) => b.t);
  const atr = atr14(bars);
  const runsAt = new Map<number, StopRun[]>();
  for (const r of runs) {
    if (r.volume < o.minVolume) continue;
    const i = barIndexOf(starts, tf, r.startTs);
    if (i < 0) continue;
    const a = runsAt.get(i) ?? [];
    a.push(r);
    runsAt.set(i, a);
  }
  const cands: HuntSignal[] = [];
  for (const p of pools) {
    const s = p.sweptAt;
    if (s === undefined) continue;
    const dir: 1 | -1 = p.kind === 'low' ? 1 : -1;
    const own: StopSide = dir > 0 ? 'SELL' : 'BUY';
    for (let j = s; j <= Math.min(bars.length - 1, s + o.k); j++) {
      const reclaimed = dir > 0 ? bars[j].c > p.price : bars[j].c < p.price;
      if (!reclaimed) continue;
      let run: StopRun | undefined;
      for (let q = s; q <= j && !run; q++) for (const r of runsAt.get(q) ?? []) if (r.side === own && (dir > 0 ? r.low <= p.price : r.high >= p.price)) run = r;
      if (!run) break;
      const ownAcc = dir > 0 ? acc.sell : acc.buy;
      const oppAcc = dir > 0 ? acc.buy : acc.sell;
      let peak = 0;
      for (let q = s; q <= j; q++) peak = Math.max(peak, ownAcc[q] ?? 0);
      const decaying = (ownAcc[j] ?? 0) < peak || (j > s && (ownAcc[j] ?? 0) <= (ownAcc[j - 1] ?? 0));
      const oppRise = j > 0 && (oppAcc[j] ?? 0) > (oppAcc[j - 1] ?? 0);
      if (!decaying || (o.needOppositeRise && !oppRise)) break;
      let ext = dir > 0 ? run.low : run.high;
      for (let q = s; q <= j; q++) ext = dir > 0 ? Math.min(ext, bars[q].l) : Math.max(ext, bars[q].h);
      const entry = bars[j].c;
      const stop = ext - dir * o.bufferAtr * atr[j];
      const risk = (entry - stop) * dir;
      if (!(risk > 0)) break;
      cands.push({ dir, i: j, sweep: s, swept: p.price, runVolume: run.volume, entry, stop, target: entry + dir * o.targetR * risk });
      break;
    }
  }
  cands.sort((a, b) => a.i - b.i);
  const out: HuntSignal[] = [];
  let busyUntil = -1;
  for (const c of cands) {
    if (c.i <= busyUntil) continue;
    c.result = simulateHunt(bars, c, o.maxHold);
    busyUntil = c.result.open ? Infinity : c.i + c.result.bars;
    out.push(c);
  }
  return out;
}

export function simulateHunt(bars: readonly PoolBar[], s: HuntSignal, maxHold: number): NonNullable<HuntSignal['result']> {
  const risk = (s.entry - s.stop) * s.dir;
  for (let j = s.i + 1; j < bars.length && j <= s.i + maxHold; j++) {
    const b = bars[j];
    const hitStop = s.dir > 0 ? b.l <= s.stop : b.h >= s.stop;
    const hitTgt = s.dir > 0 ? b.h >= s.target : b.l <= s.target;
    if (hitStop) return { r: -1, exit: s.stop, bars: j - s.i, open: false };
    if (hitTgt) return { r: ((s.target - s.entry) * s.dir) / risk, exit: s.target, bars: j - s.i, open: false };
    if (j === s.i + maxHold) return { r: ((b.c - s.entry) * s.dir) / risk, exit: b.c, bars: j - s.i, open: false };
  }
  const last = bars[bars.length - 1];
  return { r: ((last.c - s.entry) * s.dir) / risk, exit: last.c, bars: bars.length - 1 - s.i, open: true };
}

/** `149`, `6.08` (2 decimals under 10), `12.4K`. */
export function fmtStop(v: number): string {
  const a = Math.abs(v);
  if (a >= 1e6) return `${(v / 1e6).toFixed(1)}M`;
  if (a >= 1e4) return `${(v / 1e3).toFixed(1)}K`;
  if (a >= 10) return String(Math.round(v));
  return v.toFixed(2);
}
