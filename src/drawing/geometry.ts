/**
 * Pure drawing geometry in price/time space (no DOM): channels, pitchforks, fib levels, regression,
 * measurement stats, position sizing, angle constraint and magnet snapping.
 */
import type { TP } from '../analysis/drawings';
import { maxOf, minOf } from '../core/arrayStats';
import { drtAtr, drtHtfBias } from '../indicators/drt';
import { consolidationDeviations, consolidationForLeg, DEFAULT_PRED, drtLevels, DrtLevels, drtZone, PredZone } from '../indicators/drtPredictor';

export interface BarLike {
  start: number;
  open: number;
  high: number;
  low: number;
  close: number;
  volume: number;
}

export interface RangeProfile {
  /** Price of the bottom edge of row 0. */
  lo: number;
  /** Row height (price). */
  step: number;
  /** Volume per row, bottom → top. */
  vols: number[];
  /** Point of control (middle of the busiest row). */
  poc: number;
  /** Value area (70 % of the volume around the POC). */
  vaLo: number;
  vaHi: number;
  total: number;
  bars: number;
}

/**
 * Volume profile of the bars that start inside [t0, t1] (order-insensitive): each bar's volume is spread evenly over
 * the rows its high–low range covers. Value area grows from the POC row toward the busier neighbour until it holds
 * `vaPct` of the volume. Undefined when no bar falls in the range.
 */
export function rangeProfile(bars: readonly BarLike[], t0: number, t1: number, rows = 24, vaPct = 0.7): RangeProfile | undefined {
  const a = Math.min(t0, t1);
  const b = Math.max(t0, t1);
  const inside = bars.filter((x) => x.start >= a && x.start <= b && x.volume > 0 && Number.isFinite(x.high) && Number.isFinite(x.low));
  if (!inside.length) return undefined;
  const lo = minOf(inside.map((x) => x.low));
  const hi = maxOf(inside.map((x) => x.high));
  const n = Math.max(1, rows);
  const step = hi > lo ? (hi - lo) / n : 1;
  const vols = new Array<number>(n).fill(0);
  for (const x of inside) {
    const r0 = Math.max(0, Math.min(n - 1, Math.floor((x.low - lo) / step)));
    const r1 = Math.max(0, Math.min(n - 1, Math.floor((x.high - lo) / step - 1e-9)));
    const share = x.volume / (r1 - r0 + 1);
    for (let r = r0; r <= r1; r++) vols[r] += share;
  }
  const total = vols.reduce((s, v) => s + v, 0);
  let pocRow = 0;
  for (let r = 1; r < n; r++) if (vols[r] > vols[pocRow]) pocRow = r;
  let lo2 = pocRow;
  let hi2 = pocRow;
  let acc = vols[pocRow];
  while (acc < total * vaPct && (lo2 > 0 || hi2 < n - 1)) {
    const down = lo2 > 0 ? vols[lo2 - 1] : -1;
    const up = hi2 < n - 1 ? vols[hi2 + 1] : -1;
    if (up >= down) acc += vols[++hi2];
    else acc += vols[--lo2];
  }
  return { lo, step, vols, poc: lo + (pocRow + 0.5) * step, vaLo: lo + lo2 * step, vaHi: lo + (hi2 + 1) * step, total, bars: inside.length };
}

/** Price of the (infinite) line through a and b at time t. */
export function lineAt(a: TP, b: TP, t: number): number {
  if (b.t === a.t) return a.p;
  return a.p + ((b.p - a.p) * (t - a.t)) / (b.t - a.t);
}

/**
 * Price of a line segment at t honouring extensions ("right" = the later end), or undefined when t is outside
 * the drawn part. Vertical segments have no price function.
 */
export function segmentPriceAt(a: TP, b: TP, t: number, extendLeft = false, extendRight = false): number | undefined {
  if (a.t === b.t) return undefined;
  const t0 = Math.min(a.t, b.t), t1 = Math.max(a.t, b.t);
  if (t < t0 && !extendLeft) return undefined;
  if (t > t1 && !extendRight) return undefined;
  return lineAt(a, b, t);
}

/** Parallel channel: base line a–b and the copy shifted in price so that it passes through c. */
export function parallelChannel(a: TP, b: TP, c: TP): { base: [TP, TP]; parallel: [TP, TP]; offset: number } {
  const offset = c.p - lineAt(a, b, c.t);
  return { base: [a, b], parallel: [{ t: a.t, p: a.p + offset }, { t: b.t, p: b.p + offset }], offset };
}

export type PitchforkVariant = 'andrews' | 'schiff' | 'modschiff';

export interface Pitchfork {
  origin: TP;
  /** Midpoint of p1–p2 (the median line passes through it). */
  mid: TP;
  median: [TP, TP];
  upper: [TP, TP];
  lower: [TP, TP];
}

/**
 * Andrews' pitchfork from pivots p0, p1, p2: median line from the origin through the midpoint of p1–p2, with
 * parallels through p1 and p2. Schiff moves the origin to p0's time at the price halfway to p1; modified Schiff
 * uses the midpoint of p0–p1 (time and price).
 */
export function pitchfork(p0: TP, p1: TP, p2: TP, variant: PitchforkVariant = 'andrews'): Pitchfork {
  const mid = { t: (p1.t + p2.t) / 2, p: (p1.p + p2.p) / 2 };
  const origin =
    variant === 'schiff' ? { t: p0.t, p: (p0.p + p1.p) / 2 } : variant === 'modschiff' ? { t: (p0.t + p1.t) / 2, p: (p0.p + p1.p) / 2 } : { ...p0 };
  const dt = mid.t - origin.t, dp = mid.p - origin.p;
  return {
    origin,
    mid,
    median: [origin, mid],
    upper: [p1, { t: p1.t + dt, p: p1.p + dp }],
    lower: [p2, { t: p2.t + dt, p: p2.p + dp }],
  };
}

export interface Level {
  ratio: number;
  price: number;
}

/** Fib retracement: price(r) = b − (b − a)·r (r = 0 at b, 1 at a). */
export function fibRetracement(a: TP, b: TP, levels: number[]): Level[] {
  return levels.map((r) => ({ ratio: r, price: b.p - (b.p - a.p) * r }));
}

/** Trend-based fib extension: price(r) = c + (b − a)·r. */
export function fibExtension(a: TP, b: TP, c: TP, levels: number[]): Level[] {
  return levels.map((r) => ({ ratio: r, price: c.p + (b.p - a.p) * r }));
}

/** Fib channel: copies of the base line a–b shifted by r × (c's offset from the base line). */
export function fibChannel(a: TP, b: TP, c: TP, levels: number[]): Array<{ ratio: number; a: TP; b: TP }> {
  const off = c.p - lineAt(a, b, c.t);
  return levels.map((r) => ({ ratio: r, a: { t: a.t, p: a.p + off * r }, b: { t: b.t, p: b.p + off * r } }));
}

export const FIB_TIME_SEQ = [0, 1, 2, 3, 5, 8, 13, 21, 34, 55, 89, 144];

/** Fib time zones: a.t + n·(b.t − a.t) for n in the Fibonacci sequence. */
export function fibTimeZones(a: TP, b: TP, seq = FIB_TIME_SEQ): Array<{ n: number; t: number }> {
  const unit = b.t - a.t;
  return seq.map((n) => ({ n, t: a.t + n * unit }));
}

/** Speed-resistance fan: lines from a through (b.t, a + (b − a)·r). */
export function fibSpeedFan(a: TP, b: TP, levels: number[]): Array<{ ratio: number; a: TP; b: TP }> {
  return levels.map((r) => ({ ratio: r, a, b: { t: b.t, p: a.p + (b.p - a.p) * r } }));
}

/** Least squares on x = 0..n-1. sd = population standard deviation of the residuals. */
export function linReg(ys: number[]): { slope: number; intercept: number; sd: number } {
  const n = ys.length;
  if (n === 0) return { slope: 0, intercept: 0, sd: 0 };
  if (n === 1) return { slope: 0, intercept: ys[0], sd: 0 };
  let sx = 0, sy = 0, sxx = 0, sxy = 0;
  for (let i = 0; i < n; i++) {
    sx += i;
    sy += ys[i];
    sxx += i * i;
    sxy += i * ys[i];
  }
  const slope = (n * sxy - sx * sy) / (n * sxx - sx * sx);
  const intercept = (sy - slope * sx) / n;
  let ss = 0;
  for (let i = 0; i < n; i++) ss += (ys[i] - (intercept + slope * i)) ** 2;
  return { slope, intercept, sd: Math.sqrt(ss / n) };
}

export interface RegressionChannel {
  a: TP;
  b: TP;
  /** Price offset of the upper/lower lines (dev × sd). */
  offset: number;
  sd: number;
  n: number;
}

/** Linear regression of closes for bars whose start lies in [t0, t1] (either order); lines at bar centres. */
export function regressionChannel(bars: BarLike[], t0: number, t1: number, barMs: number, dev = 2): RegressionChannel | undefined {
  const lo = Math.min(t0, t1), hi = Math.max(t0, t1);
  const sel = bars.filter((b) => b.start + barMs > lo && b.start <= hi);
  if (sel.length < 2) return undefined;
  const r = linReg(sel.map((b) => b.close));
  const n = sel.length;
  const half = barMs / 2;
  return {
    a: { t: sel[0].start + half, p: r.intercept },
    b: { t: sel[n - 1].start + half, p: r.intercept + r.slope * (n - 1) },
    offset: dev * r.sd,
    sd: r.sd,
    n,
  };
}

export interface MeasureStats {
  /** Price change b − a and in %. */
  dp: number;
  pct: number;
  /** Signed bar count and duration (ms). */
  bars: number;
  ms: number;
  /** Total volume of bars starting in [min t, max t). */
  volume: number;
}

export function measure(a: TP, b: TP, bars: BarLike[], barMs: number): MeasureStats {
  const lo = Math.min(a.t, b.t), hi = Math.max(a.t, b.t);
  let volume = 0;
  for (const bar of bars) if (bar.start >= lo && bar.start < hi) volume += bar.volume;
  const ms = b.t - a.t;
  return { dp: b.p - a.p, pct: a.p !== 0 ? ((b.p - a.p) / a.p) * 100 : 0, bars: barMs > 0 ? Math.round(ms / barMs) : 0, ms, volume };
}

export interface PositionStats {
  /** Per-unit distance entry→stop and entry→target (positive when the setup is valid). */
  risk: number;
  reward: number;
  /** Reward / risk. */
  rr: number;
  qty: number;
  /** P&L at target (positive) and at stop (negative), quote currency. */
  pnlTarget: number;
  pnlStop: number;
  pctTarget: number;
  pctStop: number;
  /** Amount risked = qty × risk. */
  riskAmount: number;
  valid: boolean;
}

/**
 * Long/short position tool maths: qty = account × risk% ÷ |entry − stop| unless a manual qty is given.
 * valid ⇔ stop and target are on the correct sides of the entry.
 */
export function positionStats(side: 'long' | 'short', entry: number, stop: number, target: number, account: number, riskPct: number, manualQty?: number): PositionStats {
  const dir = side === 'long' ? 1 : -1;
  const risk = (entry - stop) * dir;
  const reward = (target - entry) * dir;
  const valid = risk > 0 && reward > 0;
  const absRisk = Math.abs(entry - stop);
  const qty = manualQty && manualQty > 0 ? manualQty : absRisk > 0 ? (account * riskPct) / 100 / absRisk : 0;
  return {
    risk,
    reward,
    rr: risk !== 0 ? reward / risk : 0,
    qty,
    pnlTarget: qty * reward,
    pnlStop: -qty * risk,
    pctTarget: entry !== 0 ? ((target - entry) / entry) * 100 : 0,
    pctStop: entry !== 0 ? ((stop - entry) / entry) * 100 : 0,
    riskAmount: qty * absRisk,
    valid,
  };
}

/** Sine line: a is a crest/trough, b the next opposite extreme (half period = b.t − a.t). */
export function sineAt(a: TP, b: TP, t: number): number {
  const half = b.t - a.t;
  const mid = (a.p + b.p) / 2;
  const amp = (a.p - b.p) / 2;
  if (half === 0) return mid;
  return mid + amp * Math.cos((Math.PI * (t - a.t)) / half);
}

/** Cycle lines: a.t + k·(b.t − a.t) for k ≥ 0 within [tMin, tMax] (at most `max`). */
export function cycleTimes(a: TP, b: TP, tMin: number, tMax: number, max = 500): number[] {
  const per = Math.abs(b.t - a.t);
  if (per <= 0) return [a.t];
  const out: number[] = [];
  const k0 = Math.max(0, Math.ceil((tMin - a.t) / per));
  for (let k = k0; out.length < max; k++) {
    const t = a.t + k * per;
    if (t > tMax) break;
    out.push(t);
  }
  return out;
}

/** Harmonic leg ratios |BC|/|AB| etc. for points P0..Pn (consecutive legs). */
export function legRatio(p: TP, q: TP, r: TP): number {
  const l1 = Math.abs(q.p - p.p);
  return l1 > 0 ? Math.abs(r.p - q.p) / l1 : 0;
}

/**
 * Shift-constrain: snaps the direction anchor→q to the nearest multiple of 45° measured in PIXELS
 * (msPerPx / pricePerPx convert to screen units). 0° keeps price, 90° keeps time.
 */
export function constrainAngle(anchor: TP, q: TP, msPerPx: number, pricePerPx: number): TP {
  const dx = (q.t - anchor.t) / msPerPx;
  const dy = (q.p - anchor.p) / pricePerPx;
  const len = Math.hypot(dx, dy);
  if (len === 0) return { ...q };
  const ang = Math.round(Math.atan2(dy, dx) / (Math.PI / 4)) * (Math.PI / 4);
  const ux = Math.cos(ang), uy = Math.sin(ang);
  // Project onto the snapped direction so the cursor's distance along it is preserved.
  const l = dx * ux + dy * uy;
  return { t: anchor.t + Math.round(l * ux * 1e9) / 1e9 * msPerPx, p: anchor.p + Math.round(l * uy * 1e9) / 1e9 * pricePerPx };
}

export type MagnetMode = 'off' | 'weak' | 'strong';

/**
 * Magnet: snaps q to the open/high/low/close of the bar under the cursor (time → bar centre).
 * weak: only when the nearest OHLC price is within radiusPx; strong: always (when a bar is under the cursor).
 */
export function magnetSnap(q: TP, bars: BarLike[], barMs: number, pricePerPx: number, mode: MagnetMode, radiusPx = 12): TP {
  if (mode === 'off' || !bars.length || barMs <= 0) return q;
  // Binary search for the bar whose [start, start+barMs) contains q.t.
  let lo = 0, hi = bars.length - 1, idx = -1;
  while (lo <= hi) {
    const m = (lo + hi) >> 1;
    if (bars[m].start <= q.t) {
      idx = m;
      lo = m + 1;
    } else hi = m - 1;
  }
  if (idx < 0 || q.t >= bars[idx].start + barMs) return q;
  const bar = bars[idx];
  let best = bar.close, bd = Infinity;
  for (const p of [bar.open, bar.high, bar.low, bar.close]) {
    const d = Math.abs(p - q.p);
    if (d < bd) {
      bd = d;
      best = p;
    }
  }
  if (mode === 'weak' && bd / pricePerPx > radiusPx) return q;
  return { t: bar.start + barMs / 2, p: best };
}

export interface DrtFibPlan {
  /** +1 BUY, −1 SELL. */
  dir: 1 | -1;
  /** The leg as drawn: first click = its start, second = its end. */
  legDown: boolean;
  /** Entry zone (price low … high) and the entry line inside it. */
  zoneLo: number;
  zoneHi: number;
  entry: number;
  stop: number;
  target: number;
  rr: number;
}

/**
 * The DRT fib's trade plan from the two clicks (a = where the leg started, b = where it ended):
 *  - continuation (with the leg): after a drop SELL the premium retrace — zone 50–75DRT, entry 75DRT, stop the DRH,
 *    target the DRL; after a rally BUY the discount — zone 25–50DRT, entry 25DRT, stop the DRL, target the DRH;
 *  - reversal (against the leg): after a drop BUY — zone 25–50DRT, entry 25DRT (Entry 1), stop the DRL, target the
 *    DRH; after a rally SELL — zone 50–75DRT, entry 75DRT, stop the DRH, target the DRL.
 */
export function drtFibPlan(a: { p: number }, b: { p: number }, model: 'continuation' | 'reversal'): DrtFibPlan {
  const hi = Math.max(a.p, b.p);
  const lo = Math.min(a.p, b.p);
  const lv = (f: number) => lo + f * (hi - lo);
  const legDown = a.p > b.p;
  const dir: 1 | -1 = model === 'continuation' ? (legDown ? -1 : 1) : legDown ? 1 : -1;
  const plan =
    dir === -1
      ? { zoneLo: lv(0.5), zoneHi: lv(0.75), entry: lv(0.75), stop: hi, target: lo }
      : { zoneLo: lv(0.25), zoneHi: lv(0.5), entry: lv(0.25), stop: lo, target: hi };
  const risk = Math.abs(plan.entry - plan.stop);
  return { dir, legDown, ...plan, rr: risk > 0 ? Math.abs(plan.target - plan.entry) / risk : NaN };
}

/**
 * Structure direction of the chart's bars grouped into `htfMs` candles (4h, 1D …): the direction of the last close
 * through a 2-fractal swing on those candles (+1 up, −1 down, 0 none / not enough bars). Uses completed candles only.
 * Undefined when the chart's own bars are larger than `htfMs`.
 */
export function htfStructure(bars: readonly BarLike[], barMs: number, htfMs: number): 1 | -1 | 0 | undefined {
  if (!(barMs > 0) || barMs > htfMs || bars.length < 10) return undefined;
  const mult = Math.max(1, Math.round(htfMs / barMs));
  const bias = drtHtfBias(bars.map((x) => ({ t: x.start, o: x.open, h: x.high, l: x.low, c: x.close })), mult);
  const v = bias[bias.length - 1];
  return v === 1 || v === -1 ? v : 0;
}

export type DrtPredTarget = '50' | '25' | 'range';
export interface DrtPredFibPlan {
  /** −1 SELL program (the leg dropped: sell its extreme premium), +1 BUY program (the leg rallied). */
  dir: 1 | -1;
  levels: DrtLevels;
  /** The program's zone: extreme premium 75–100 % (sell) or extreme discount 0–25 % (buy). */
  zoneLo: number;
  zoneHi: number;
  /** First touch of the extreme zone (75 / 25 DRT). The Predictor enters on an OB mean-threshold touch + a
   *  confirmation close inside the zone — this line is where that zone starts. */
  entry: number;
  /** Beyond the range extreme by 0.1 ATR (chart bars) — the program's invalidation. */
  stop: number;
  /** 50 DRT, then 25 / 75 DRT, then the range's other end. */
  targets: [number, number, number];
  target: number;
  rr: number;
  /** Consolidation at the leg's origin (from the chart bars) and its deviations, with ★ confluence. */
  cons?: { t0: number; t1: number; hi: number; lo: number; devs: Array<{ n: number; p: number; conf?: string }> };
  /** Where the last chart close sits in the range. */
  now?: { price: number; pct: number; zone: PredZone };
}

/**
 * The DRT Predictor fib (Pack 9) from two clicks — a = where the leg started, b = where it ended:
 * dealing range 0 / 12.5 / 25 / … / 100 %, extreme premium / premium / discount / extreme discount zones, the
 * consolidation at the leg's origin with its −1…−4 (+1…+4) deviations, and the program: after a drop SELL the extreme
 * premium, after a rally BUY the extreme discount; stop beyond the range extreme, target 50 DRT (or 25 / 75, or the
 * range's other end).
 */
export function drtPredFibPlan(a: { t: number; p: number }, b: { t: number; p: number }, bars: readonly BarLike[] = [], barMs = 0, target: DrtPredTarget = '50'): DrtPredFibPlan {
  const hi = Math.max(a.p, b.p);
  const lo = Math.min(a.p, b.p);
  const lv = drtLevels(hi, lo);
  const dir: 1 | -1 = a.p > b.p ? -1 : 1;
  // Bars: the index of the bar holding a time; ATR at the leg's end for the stop buffer and confluence tolerance.
  const idx = (t: number) => {
    if (!bars.length || !(barMs > 0) || t < bars[0].start || t >= bars[bars.length - 1].start + barMs) return -1;
    let k = 0;
    for (let x = 0; x < bars.length && bars[x].start <= t; x++) k = x;
    return k;
  };
  const db = bars.map((x) => ({ t: x.start, o: x.open, h: x.high, l: x.low, c: x.close }));
  const ia = idx(a.t);
  const ib = idx(b.t);
  const atrs = db.length ? drtAtr(db) : [];
  const atrEnd = ib >= 0 ? atrs[ib] : NaN;
  const A = Number.isFinite(atrEnd) ? atrEnd : 0;
  const buf = DEFAULT_PRED.slBufAtr * A;
  const targets: [number, number, number] = dir === -1 ? [lv.l50, lv.l25, lv.lo] : [lv.l50, lv.l75, lv.hi];
  const tgt = target === '50' ? targets[0] : target === '25' ? targets[1] : targets[2];
  const entry = dir === -1 ? lv.l75 : lv.l25;
  const stop = dir === -1 ? hi + buf : lo - buf;
  const risk = Math.abs(entry - stop);
  const out: DrtPredFibPlan = { dir, levels: lv, zoneLo: dir === -1 ? lv.l75 : lo, zoneHi: dir === -1 ? hi : lv.l25, entry, stop, targets, target: tgt, rr: risk > 0 ? Math.abs(tgt - entry) / risk : NaN };
  if (ia >= 0 && ib >= 0 && ia !== ib) {
    const c = consolidationForLeg(db, dir === -1 ? ia : ib, dir === -1 ? ib : ia, dir);
    if (c) {
      const tol = DEFAULT_PRED.confTolAtr * A;
      const refs: Array<[string, number]> = [['25 DRT', lv.l25], ['50 DRT', lv.l50], ['75 DRT', lv.l75], ['DR low', lv.lo], ['DR high', lv.hi]];
      out.cons = {
        t0: bars[c.i0].start,
        t1: bars[c.i1].start + barMs,
        hi: c.hi,
        lo: c.lo,
        devs: consolidationDeviations(c.hi, c.lo, dir, DEFAULT_PRED.devs).map((p, k) => ({ n: k + 1, p, conf: refs.find(([, v]) => Math.abs(v - p) <= tol)?.[0] })),
      };
    }
  }
  const last = bars[bars.length - 1];
  if (last && hi > lo) out.now = { price: last.close, ...drtZone(last.close, hi, lo) };
  return out;
}
