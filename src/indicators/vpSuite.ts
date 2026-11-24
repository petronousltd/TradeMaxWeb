/**
 * Orderflow VP Suite — pure parts (drawn by src/ui/vpSuiteMount.ts; patterns in src/indicators/vpCallouts.ts).
 *  - Aggressive orders: consecutive same-side prints no more than `windowMs` apart (default 50 ms) merge into one
 *    order {side, size, prints, avg, high, low, vwap}. Each order belongs to the bar its first print fell in.
 *  - Bubbles: orders at or above a size threshold — a percentile of the recent orders (`OrderSizes`, causal) or a
 *    fixed size. Radius ∝ √size, clamped 4–34 px; the session's largest order is highlighted.
 *  - Volume profiles from the footprint rows (exact per-price bid / ask volume): POC = the row with the most volume,
 *    value area = 70 % by the standard two-row method (compare the next two rows above with the next two below,
 *    take the larger pair). Daily / weekly sessions in UTC (`sessionVps`), developing POC per bar (`DevPoc`).
 *  - Volume bars: colour bucket from delta / volume.
 */
import type { FootprintBar, Trade } from '../core/types';

export type Side = 'buy' | 'sell';

export interface AggOrder {
  id: number;
  side: Side;
  size: number;
  prints: number;
  /** Average print size. */
  avg: number;
  high: number;
  low: number;
  vwap: number;
  ts: number;
  end: number;
  /** Start of the bar the order belongs to. */
  bar: number;
}

/** Merges consecutive same-side prints ≤ `windowMs` apart into aggressive orders. */
export class OrderAggregator {
  private cur?: { side: Side; size: number; pv: number; prints: number; high: number; low: number; ts: number; end: number; bar: number };
  private nextId = 1;
  constructor(readonly windowMs = 50) {}

  /** Feeds a print of the bar starting at `barStart`; returns the order it closed, if any. */
  add(t: Trade, barStart: number): AggOrder | undefined {
    if (!(t.size > 0) || !Number.isFinite(t.price)) return undefined;
    const c = this.cur;
    if (c && c.side === t.side && t.ts >= c.end && t.ts - c.end <= this.windowMs) {
      c.size += t.size;
      c.pv += t.price * t.size;
      c.prints++;
      c.high = Math.max(c.high, t.price);
      c.low = Math.min(c.low, t.price);
      c.end = t.ts;
      return undefined;
    }
    const done = this.flush();
    this.cur = { side: t.side, size: t.size, pv: t.price * t.size, prints: 1, high: t.price, low: t.price, ts: t.ts, end: t.ts, bar: barStart };
    return done;
  }

  /** Closes the open order. */
  flush(): AggOrder | undefined {
    const c = this.cur;
    if (!c) return undefined;
    this.cur = undefined;
    return { id: this.nextId++, side: c.side, size: c.size, prints: c.prints, avg: c.size / c.prints, high: c.high, low: c.low, vwap: c.pv / c.size, ts: c.ts, end: c.end, bar: c.bar };
  }
}

/** Nearest-rank percentile of `sorted` (ascending), q in 0…1. */
export function percentileSorted(sorted: readonly number[], q: number): number {
  if (!sorted.length) return NaN;
  const k = Math.min(sorted.length - 1, Math.max(0, Math.ceil(q * sorted.length) - 1));
  return sorted[k];
}

/**
 * Rolling sample of recent order sizes for the bubble threshold (causal: the threshold for a bar uses orders closed
 * before it). Keeps the last `cap` sizes; `threshold(q)` re-sorts lazily.
 */
export class OrderSizes {
  private buf: number[] = [];
  private sorted?: number[];
  constructor(readonly cap = 20_000) {}
  push(size: number): void {
    this.buf.push(size);
    if (this.buf.length > this.cap) this.buf.splice(0, this.buf.length - this.cap);
    this.sorted = undefined;
  }
  get count(): number {
    return this.buf.length;
  }
  threshold(q: number): number {
    if (!this.sorted) this.sorted = [...this.buf].sort((a, b) => a - b);
    return percentileSorted(this.sorted, q);
  }
}

/** Feeds whose prints are price ticks (size 1, side guessed): no order sizes to read. */
export const TICKS_ONLY_FEEDS = new Set(['deriv', 'oanda', 'weltrade']);

/**
 * Do the order sizes carry information? On tick-volume data every order is 1 tick, so the 99th percentile equals the
 * median and "big" orders do not exist. Unknown (true) until 500 orders.
 */
export function sizesInformative(s: OrderSizes): boolean {
  return s.count < 500 || s.threshold(0.99) > s.threshold(0.5);
}

/** Bubble radius: 4 px + 30 px × √(size / largest), clamped to 4–34 px. */
export function bubbleRadius(size: number, largest: number, min = 4, max = 34): number {
  if (!(size > 0) || !(largest > 0)) return min;
  return Math.min(max, Math.max(min, min + (max - min) * Math.sqrt(Math.min(1, size / largest))));
}

export type DeltaBucket = 'strongBuy' | 'buy' | 'balanced' | 'sell' | 'strongSell';
export const DELTA_COLORS: Record<DeltaBucket, string> = {
  strongBuy: '#39ff14',
  buy: '#7dffa0',
  balanced: '#e8e8f0',
  sell: '#c9a0ff',
  strongSell: '#8a2be2',
};

/** Colour bucket of a bar from delta / volume: ≥ 25 % strong, ≥ 8 % mild, else balanced. */
export function deltaBucket(delta: number, vol: number, strong = 0.25, mild = 0.08): DeltaBucket {
  const r = vol > 0 ? delta / vol : 0;
  return r >= strong ? 'strongBuy' : r >= mild ? 'buy' : r <= -strong ? 'strongSell' : r <= -mild ? 'sell' : 'balanced';
}

/** 1.2K / 34K / 1.5M (sign kept). */
export function fmtK(x: number): string {
  const a = Math.abs(x);
  const s = x < 0 ? '-' : '';
  if (a >= 1e6) return `${s}${+(a / 1e6).toFixed(a >= 1e7 ? 0 : 1)}M`;
  if (a >= 1e3) return `${s}${+(a / 1e3).toFixed(a >= 1e4 ? 0 : 1)}K`;
  if (a >= 100 || Number.isInteger(a)) return `${s}${Math.round(a)}`;
  return `${s}${+a.toPrecision(2)}`;
}

// ── Volume profiles ──────────────────────────────────────────────────────────

export interface VpProfile {
  /** Price of row 0 (bottom). */
  lo: number;
  /** Price step of a row. */
  step: number;
  vol: number[];
  /** Aggressive buys / sells per row (delta = ask − bid). */
  ask: number[];
  bid: number[];
  total: number;
}

/** Profile of bars [from, to] from their footprint rows, grouped so it has at most `maxRows` rows. */
export function profileOf(bars: readonly FootprintBar[], from: number, to: number, rowSize: number, maxRows = 160): VpProfile | undefined {
  let rLo = Infinity;
  let rHi = -Infinity;
  for (let i = Math.max(0, from); i <= to && i < bars.length; i++)
    for (const r of bars[i].levels.keys()) {
      if (r < rLo) rLo = r;
      if (r > rHi) rHi = r;
    }
  if (!Number.isFinite(rLo)) return undefined;
  const group = Math.max(1, Math.ceil((rHi - rLo + 1) / maxRows));
  const base = Math.floor(rLo / group);
  const n = Math.floor(rHi / group) - base + 1;
  const vol = new Array<number>(n).fill(0);
  const ask = new Array<number>(n).fill(0);
  const bid = new Array<number>(n).fill(0);
  let total = 0;
  for (let i = Math.max(0, from); i <= to && i < bars.length; i++)
    for (const [r, lv] of bars[i].levels) {
      const k = Math.floor(r / group) - base;
      ask[k] += lv.ask;
      bid[k] += lv.bid;
      vol[k] += lv.ask + lv.bid;
      total += lv.ask + lv.bid;
    }
  const step = rowSize * group;
  // Row k covers rows [ (base+k)·group, (base+k+1)·group − 1 ]: its price is the middle of that span.
  return { lo: Number(((base * group + (group - 1) / 2) * rowSize).toFixed(10)), step, vol, ask, bid, total };
}

export const rowOf = (p: Pick<VpProfile, 'lo' | 'step'>, k: number): number => Number((p.lo + k * p.step).toFixed(10));

export interface ValueArea {
  poc: number;
  vah: number;
  val: number;
  /** Row indexes. */
  pocIdx: number;
  vahIdx: number;
  valIdx: number;
}

/**
 * Value area by the standard two-row method: from the POC, compare the sum of the next two rows above with the next
 * two below and add the larger pair (ties → above) until `pct` of the volume is inside. POC ties → the row nearest
 * the profile's middle.
 */
export function valueArea(p: VpProfile, pct = 0.7): ValueArea | undefined {
  const v = p.vol;
  if (!v.length || !(p.total > 0)) return undefined;
  const mid = (v.length - 1) / 2;
  let poc = 0;
  for (let i = 1; i < v.length; i++) if (v[i] > v[poc] || (v[i] === v[poc] && Math.abs(i - mid) < Math.abs(poc - mid))) poc = i;
  const target = p.total * Math.min(1, Math.max(0, pct));
  let lo = poc;
  let hi = poc;
  let acc = v[poc];
  while (acc < target - 1e-9 && (lo > 0 || hi < v.length - 1)) {
    const up = hi < v.length - 1 ? v[hi + 1] + (hi + 2 < v.length ? v[hi + 2] : 0) : -1;
    const dn = lo > 0 ? v[lo - 1] + (lo - 2 >= 0 ? v[lo - 2] : 0) : -1;
    if (up >= dn) {
      const add = Math.min(2, v.length - 1 - hi);
      for (let k = 0; k < add; k++) acc += v[++hi];
    } else {
      const add = Math.min(2, lo);
      for (let k = 0; k < add; k++) acc += v[--lo];
    }
  }
  return { poc: rowOf(p, poc), vah: rowOf(p, hi), val: rowOf(p, lo), pocIdx: poc, vahIdx: hi, valIdx: lo };
}

export type SessionKind = 'daily' | 'weekly';

/** UTC session key of a timestamp: the day, or the Monday-started week. */
export function sessionKey(ts: number, kind: SessionKind): number {
  const day = Math.floor(ts / 86_400_000);
  // 1970-01-01 was a Thursday: day + 3 counts from a Monday.
  return kind === 'daily' ? day : Math.floor((day + 3) / 7);
}

export interface SessionVp {
  key: number;
  firstIdx: number;
  lastIdx: number;
  closed: boolean;
  prof?: VpProfile;
  va?: ValueArea;
}

/** Sessions over the bars with their profiles and value areas (the last one is still developing unless closed). */
export function sessionVps(bars: readonly FootprintBar[], rowSize: number, kind: SessionKind, maxRows = 160): SessionVp[] {
  const out: SessionVp[] = [];
  for (let i = 0; i < bars.length; i++) {
    const k = sessionKey(bars[i].start, kind);
    const last = out[out.length - 1];
    if (last && last.key === k) last.lastIdx = i;
    else out.push({ key: k, firstIdx: i, lastIdx: i, closed: false });
  }
  out.forEach((s, j) => {
    s.closed = j < out.length - 1;
    s.prof = profileOf(bars, s.firstIdx, s.lastIdx, rowSize, maxRows);
    s.va = s.prof ? valueArea(s.prof) : undefined;
  });
  return out;
}

/** Developing POC (price of the row with the most volume so far; ties keep the earlier row), bar by bar. */
export class DevPoc {
  private vol = new Map<number, number>();
  private best = -1;
  private bestRow = NaN;
  constructor(private readonly rowSize: number) {}
  reset(): void {
    this.vol.clear();
    this.best = -1;
    this.bestRow = NaN;
  }
  add(b: FootprintBar): void {
    for (const [r, lv] of b.levels) {
      const v = (this.vol.get(r) ?? 0) + lv.ask + lv.bid;
      this.vol.set(r, v);
      if (v > this.best) (this.best = v), (this.bestRow = r);
    }
  }
  get poc(): number {
    return Number.isFinite(this.bestRow) ? Number((this.bestRow * this.rowSize).toFixed(10)) : NaN;
  }
}
