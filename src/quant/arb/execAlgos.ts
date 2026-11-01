import { Trade } from '../../core/types';
import { rng } from './stats';

/**
 * Execution algorithms (pure schedulers + a trade-driven runner + an offline simulator). Paper only: the runner
 * emits child orders through a `send` callback that the UI wires to the paper broker.
 *
 *  TWAP     equal slices over the horizon.
 *  VWAP     slices ∝ a historical intraday volume profile (time-of-day buckets from candles).
 *  POV      each child = participation × market volume printed since the previous child.
 *  Iceberg  fixed show-size slices; the next slice is released only after the previous one fills.
 *  IS       Almgren-Chriss-style front-loaded trajectory x(t) = X sinh(κ(T−t)) / sinh(κT); κT = urgency
 *           (0 ⇒ TWAP). Trades sooner to cut timing risk against arrival price at the cost of more impact.
 */

export interface SliceLimits {
  /** Lot size: every child is a multiple of it (0/undefined = continuous). */
  lot?: number;
  /** Maximum child size. */
  maxChild?: number;
}

const EPS = 1e-9;

/**
 * Splits `qty` across `weights` so the parts sum exactly to `qty`, are lot multiples (largest-remainder rounding)
 * and never exceed `maxChild` (excess is water-filled into uncapped slices, then appended as extra slices).
 */
export function allocate(qty: number, weights: readonly number[], limits: SliceLimits = {}): number[] {
  if (!(qty > 0)) return weights.map(() => 0);
  const lot = limits.lot && limits.lot > 0 ? limits.lot : 0;
  const unitsTotal = lot ? Math.round(qty / lot) : qty;
  const cap = limits.maxChild && limits.maxChild > 0 ? (lot ? Math.max(1, Math.floor(limits.maxChild / lot + EPS)) : limits.maxChild) : Infinity;
  let w = weights.map((x) => (x > 0 && Number.isFinite(x) ? x : 0));
  if (!w.some((x) => x > 0)) w = weights.map(() => 1);
  if (!w.length) w = [1];
  // Water-fill: proportional shares, capped, excess re-spread over uncapped slices.
  const share = new Array<number>(w.length).fill(0);
  let left = unitsTotal;
  let open = w.map((_, i) => i);
  while (left > EPS && open.length) {
    const ws = open.reduce((s, i) => s + w[i], 0);
    const next: number[] = [];
    let used = 0;
    for (const i of open) {
      const add = ws > 0 ? (left * w[i]) / ws : left / open.length;
      const room = cap - share[i];
      const take = Math.min(add, room);
      share[i] += take;
      used += take;
      if (share[i] < cap - EPS) next.push(i);
    }
    left -= used;
    if (next.length === open.length && used <= EPS) break;
    open = next;
  }
  let parts = share;
  if (lot) {
    // Largest remainder in whole lots, respecting the cap.
    const fl = share.map((s) => Math.floor(s + EPS));
    let rem = unitsTotal - fl.reduce((s, x) => s + x, 0);
    const order = share.map((s, i) => [s - Math.floor(s + EPS), i] as const).sort((a, b) => b[0] - a[0]);
    for (const [, i] of order) {
      if (rem <= 0) break;
      if (fl[i] + 1 <= cap) {
        fl[i]++;
        rem--;
      }
    }
    left = rem;
    parts = fl;
  }
  const out = parts.map((p) => (lot ? p * lot : p));
  // Anything still unplaced (every slice at the cap) goes into extra capped slices.
  while (left > EPS) {
    const take = Math.min(cap, left);
    out.push(lot ? take * lot : take);
    left -= take;
  }
  if (lot) return out.map((x) => Number(x.toFixed(10)));
  // Continuous: absorb float dust so the sum is exact.
  const diff = qty - out.reduce((s, x) => s + x, 0);
  if (Math.abs(diff) > 0) {
    const i = out.findIndex((x) => x + diff <= cap + EPS && x + diff >= 0);
    if (i >= 0) out[i] += diff;
  }
  return out;
}

export const twapSchedule = (qty: number, slices: number, limits?: SliceLimits): number[] => allocate(qty, new Array(Math.max(1, Math.round(slices))).fill(1), limits);

/** Time-of-day volume profile: share of volume per `bucketMs` bucket of the UTC day (sums to 1). */
export function volumeProfile(candles: ReadonlyArray<{ t: number; v: number }>, bucketMs = 30 * 60_000): number[] {
  const n = Math.max(1, Math.round(86_400_000 / bucketMs));
  const acc = new Array<number>(n).fill(0);
  for (const c of candles) if (c.v > 0) acc[Math.floor(((c.t % 86_400_000) + 86_400_000) % 86_400_000 / bucketMs) % n] += c.v;
  const tot = acc.reduce((s, x) => s + x, 0);
  return tot > 0 ? acc.map((x) => x / tot) : acc.map(() => 1 / n);
}

/** VWAP weights for `slices` equal-length slices starting at `start` over `durationMs`, read from a profile. */
export function vwapWeights(profile: readonly number[], start: number, durationMs: number, slices: number): number[] {
  const n = Math.max(1, Math.round(slices));
  const bucketMs = 86_400_000 / profile.length;
  return Array.from({ length: n }, (_, i) => {
    const mid = start + ((i + 0.5) * durationMs) / n;
    return profile[Math.floor((((mid % 86_400_000) + 86_400_000) % 86_400_000) / bucketMs) % profile.length];
  });
}

export const vwapSchedule = (qty: number, profile: readonly number[], start: number, durationMs: number, slices: number, limits?: SliceLimits): number[] =>
  allocate(qty, vwapWeights(profile, start, durationMs, slices), limits);

/** Almgren-Chriss-style front-loaded weights: trades n_j = x_{j−1} − x_j with x(t) = sinh(κ(T−t))/sinh(κT). */
export function isWeights(slices: number, urgency: number): number[] {
  const n = Math.max(1, Math.round(slices));
  if (!(urgency > 1e-6)) return new Array(n).fill(1);
  const x = (j: number) => Math.sinh(urgency * (1 - j / n)) / Math.sinh(urgency);
  return Array.from({ length: n }, (_, j) => x(j) - x(j + 1));
}

export const isSchedule = (qty: number, slices: number, urgency: number, limits?: SliceLimits): number[] => allocate(qty, isWeights(slices, urgency), limits);

/** Iceberg slices of at most `show` (optionally randomised down by up to `jitter` × show, seeded). */
export function icebergSlices(qty: number, show: number, opts: { lot?: number; jitter?: number; seed?: number } = {}): number[] {
  if (!(qty > 0) || !(show > 0)) return [];
  const u = rng(opts.seed ?? 7);
  const lot = opts.lot && opts.lot > 0 ? opts.lot : 0;
  const out: number[] = [];
  let left = qty;
  while (left > EPS) {
    let s = show * (1 - (opts.jitter ?? 0) * u());
    if (lot) s = Math.max(lot, Math.floor(s / lot + EPS) * lot);
    s = Math.min(s, left);
    out.push(Number(s.toFixed(10)));
    left = Number((left - s).toFixed(10));
  }
  return out;
}

/** POV child sizes for a sequence of interval market volumes (stops when the parent is done; capped per child). */
export function povSchedule(qty: number, intervalVolumes: readonly number[], participation: number, limits: SliceLimits = {}): number[] {
  const out: number[] = [];
  let left = qty;
  const cap = limits.maxChild && limits.maxChild > 0 ? limits.maxChild : Infinity;
  const lot = limits.lot && limits.lot > 0 ? limits.lot : 0;
  let carry = 0;
  for (const v of intervalVolumes) {
    if (left <= EPS) break;
    carry += participation * Math.max(0, v);
    let s = Math.min(carry, cap, left);
    if (lot) s = Math.floor(s / lot + EPS) * lot;
    s = Number(s.toFixed(10));
    out.push(s);
    carry -= s;
    left = Number((left - s).toFixed(10));
  }
  return out;
}

// ── Trade-driven runner ─────────────────────────────────────────────────────

export type AlgoKind = 'twap' | 'vwap' | 'pov' | 'iceberg' | 'is';

export interface AlgoSpec {
  algo: AlgoKind;
  side: 'buy' | 'sell';
  qty: number;
  durationMs: number;
  slices: number;
  lot?: number;
  maxChild?: number;
  /** POV participation (0..1). */
  participation?: number;
  /** Iceberg show size. */
  showSize?: number;
  /** IS urgency κT. */
  urgency?: number;
  /** VWAP profile (time-of-day shares). */
  profile?: number[];
  /** Optional limit: children are held back while the last price is worse than this. */
  limitPrice?: number;
}

export interface ChildOrder {
  ts: number;
  qty: number;
  tag: string;
}

export interface AlgoStats {
  sent: number;
  filled: number;
  remaining: number;
  progress: number;
  arrival?: number;
  avgFill?: number;
  marketVwap?: number;
  /** Signed cost vs arrival, bps (positive = worse than arrival). */
  slipVsArrivalBps?: number;
  slipVsVwapBps?: number;
  children: number;
  done: boolean;
}

/**
 * Drives one parent order from the live (or replayed) trade stream. Call `onTrade` for every market trade and
 * `onFill` for each child fill the broker reports. `send` returns false if the broker rejected the child.
 */
export class AlgoRunner {
  readonly children: ChildOrder[] = [];
  private start?: number;
  private arrival?: number;
  private schedule: number[] = [];
  private nextSlice = 0;
  private sent = 0;
  private filled = 0;
  private fillNotional = 0;
  private mktPV = 0;
  private mktV = 0;
  private povAcc = 0;
  private icebergWaiting = false;
  private seq = 0;
  stopped = false;

  constructor(
    readonly spec: AlgoSpec,
    private readonly send: (side: 'buy' | 'sell', qty: number, tag: string) => boolean,
    readonly id = 'algo',
  ) {}

  private buildSchedule(start: number): number[] {
    const s = this.spec;
    const lim = { lot: s.lot, maxChild: s.maxChild };
    switch (s.algo) {
      case 'twap':
        return twapSchedule(s.qty, s.slices, lim);
      case 'vwap':
        return vwapSchedule(s.qty, s.profile?.length ? s.profile : [1], start, s.durationMs, s.slices, lim);
      case 'is':
        return isSchedule(s.qty, s.slices, s.urgency ?? 2, lim);
      case 'iceberg':
        return icebergSlices(s.qty, Math.min(s.showSize ?? s.qty, s.maxChild ?? Infinity), { lot: s.lot });
      case 'pov':
        return [];
    }
  }

  private emit(ts: number, qty: number): void {
    const q = Number(Math.min(qty, this.spec.qty - this.sent).toFixed(10));
    if (!(q > 0)) return;
    const tag = `${this.id}#${++this.seq}`;
    if (!this.send(this.spec.side, q, tag)) return;
    this.sent = Number((this.sent + q).toFixed(10));
    this.children.push({ ts, qty: q, tag });
  }

  private priceOk(p: number): boolean {
    const L = this.spec.limitPrice;
    return L === undefined || (this.spec.side === 'buy' ? p <= L : p >= L);
  }

  onTrade(t: Trade): void {
    if (this.stopped) return;
    if (this.start === undefined) {
      this.start = t.ts;
      this.arrival = t.price;
      this.schedule = this.buildSchedule(t.ts);
    }
    // The VWAP benchmark covers the order's working life only (until fully filled).
    if (this.filled >= this.spec.qty - EPS) return;
    this.mktPV += t.price * t.size;
    this.mktV += t.size;
    if (this.sent >= this.spec.qty - EPS) return;
    const s = this.spec;
    if (!this.priceOk(t.price)) return;
    if (s.algo === 'pov') {
      this.povAcc += (s.participation ?? 0.1) * t.size;
      const min = s.lot && s.lot > 0 ? s.lot : 0;
      let q = Math.min(this.povAcc, s.maxChild ?? Infinity, s.qty - this.sent);
      if (min) q = Math.floor(q / min + EPS) * min;
      if (q > EPS && q >= min) {
        this.povAcc -= q;
        this.emit(t.ts, q);
      }
      return;
    }
    if (s.algo === 'iceberg') {
      if (this.icebergWaiting || this.nextSlice >= this.schedule.length) return;
      this.icebergWaiting = true;
      this.emit(t.ts, this.schedule[this.nextSlice++]);
      return;
    }
    const n = this.schedule.length;
    const interval = s.durationMs / Math.max(1, n);
    while (this.nextSlice < n && t.ts >= this.start + this.nextSlice * interval) this.emit(t.ts, this.schedule[this.nextSlice++]);
  }

  onFill(price: number, qty: number): void {
    this.filled = Number((this.filled + qty).toFixed(10));
    this.fillNotional += price * qty;
    if (this.spec.algo === 'iceberg') this.icebergWaiting = false;
  }

  stats(): AlgoStats {
    const avgFill = this.filled > 0 ? this.fillNotional / this.filled : undefined;
    const marketVwap = this.mktV > 0 ? this.mktPV / this.mktV : undefined;
    const sg = this.spec.side === 'buy' ? 1 : -1;
    const slip = (ref?: number) => (avgFill !== undefined && ref ? sg * ((avgFill - ref) / ref) * 1e4 : undefined);
    return {
      sent: this.sent,
      filled: this.filled,
      remaining: Number((this.spec.qty - this.filled).toFixed(10)),
      progress: this.spec.qty > 0 ? this.filled / this.spec.qty : 0,
      arrival: this.arrival,
      avgFill,
      marketVwap,
      slipVsArrivalBps: slip(this.arrival),
      slipVsVwapBps: slip(marketVwap),
      children: this.children.length,
      done: this.filled >= this.spec.qty - EPS,
    };
  }
}

/**
 * Offline simulator: runs the algo over a recorded trade list; each child fills at the next trade's price ± a fixed
 * slippage (same model as the paper broker). Returns the runner (children, stats).
 */
export function simulateAlgo(trades: readonly Trade[], spec: AlgoSpec, slippage = 0): AlgoRunner {
  const pending: Array<{ qty: number }> = [];
  const runner = new AlgoRunner(spec, (_side, qty) => {
    pending.push({ qty });
    return true;
  }, 'sim');
  for (const t of trades) {
    // Children sent on the previous trade fill on this one.
    for (const p of pending.splice(0)) runner.onFill(spec.side === 'buy' ? t.price + slippage : t.price - slippage, p.qty);
    runner.onTrade(t);
  }
  return runner;
}
