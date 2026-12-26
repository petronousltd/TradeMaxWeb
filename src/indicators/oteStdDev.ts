/**
 * OTE StdDev: own rules built from a written description (no code was given), with the settings visible on its picture:
 * range 09:30–10:30, session to 16:00, EMA 55, bands 1 / 1.8 / 2.6.
 *  1. The range of the first hour is locked: high, low and the middle (equilibrium).
 *  2. Displacement: after that, a close away from the middle by `dist` of the range, after a move of `move` ATR over
 *     three bars, with a body of at least `body` of the bar. It points the plan up or down.
 *  3. The plan waits for price to come back into the matching zone: 62–79 % back from the far end, so near the low for
 *     longs and near the high for shorts. A bar that touches it and passes two of three checks (wick, body, close
 *     beyond the previous close) enters at its close.
 * Stop beyond the range's end; targets in R; what is open when the session ends is closed.
 * None of the numbers is a tested edge. Closed bars only. Pure and DOM-free.
 */
import { type Bar, followTrade, hhmm, nyDay, nyMinute, type Trade } from './barTools';
import { atr, ema, stdev } from './library';

export interface OteStdParams {
  /** New York time, "HHMM-HHMM" within one day. */
  range: string;
  /** Session end, "HHMM". */
  end: string;
  weekdays: boolean;
  /** Retracement levels in %. */
  near: number;
  far: number;
  move: number;
  body: number;
  dist: number;
  wick: number;
  react: number;
  /** Reaction checks needed, of three. */
  need: number;
  pad: number;
  t1: number;
  t2: number;
  t3: number;
  /** Which target closes the trade in the record. */
  exit: 1 | 2 | 3;
  len: number;
  width: 'both' | 'std' | 'atr';
  m1: number;
  m2: number;
  m3: number;
}
export const OTE_STD_DEFAULTS: OteStdParams = {
  range: '0930-1030', end: '1600', weekdays: true, near: 62, far: 79, move: 1.1, body: 0.55, dist: 0.1, wick: 0.28, react: 0.35, need: 2, pad: 0.1,
  t1: 1, t2: 2, t3: 3, exit: 2, len: 55, width: 'both', m1: 1, m2: 1.8, m3: 2.6,
};

export interface OteDay {
  from: number;
  /** Last bar of the session so far. */
  to: number;
  hi: number;
  lo: number;
  /** First bar after the range; undefined while it is building. */
  lock?: number;
  /** The session is over. */
  over: boolean;
  /** Displacements, oldest first. */
  legs: Array<{ i: number; dir: 1 | -1 }>;
  /** Where the newest plan stands: 0 = none waiting. */
  wait: 1 | -1 | 0;
}
export interface OteStdTrade extends Trade {
  targets: [number, number, number];
}
export interface OteStdResult {
  days: OteDay[];
  trades: OteStdTrade[];
  mid: number[];
  /** One band width per bar, before the multipliers. */
  dev: number[];
}
/** Zone for longs (dir 1) or shorts, low first, and its 70.5 % middle line. */
export function oteZone(d: Pick<OteDay, 'hi' | 'lo'>, dir: 1 | -1, p: Pick<OteStdParams, 'near' | 'far'>): { lo: number; hi: number; mid: number } {
  const at = (pct: number) => (dir === 1 ? d.hi - ((d.hi - d.lo) * pct) / 100 : d.lo + ((d.hi - d.lo) * pct) / 100);
  const [a, z] = [at(p.near), at(p.far)];
  return { lo: Math.min(a, z), hi: Math.max(a, z), mid: (a + z) / 2 };
}
export function oteStdProblem(p: OteStdParams, tfMs: number): string | undefined {
  const from = hhmm(p.range.slice(0, 4)), to = hhmm(p.range.slice(5)), len = to - from;
  if (len <= 0 || hhmm(p.end) <= to) return 'the range must end after it starts and before the session end';
  if (p.near >= p.far) return 'the first OTE level must be smaller than the second';
  if (tfMs * 3 > len * 60_000) return `use a chart of ${Math.floor(len / 3)}m or lower`;
  return undefined;
}

export function runOteStdDev(b: readonly Bar[], p: OteStdParams): OteStdResult {
  const c = b.map((x) => x.c), li = b.length - 1;
  const a = atr({ open: b.map((x) => x.o), high: b.map((x) => x.h), low: b.map((x) => x.l), close: c, volume: [], delta: [], time: [] }, 14);
  const sd = stdev(c, p.len);
  const res: OteStdResult = { days: [], trades: [], mid: ema(c, p.len), dev: sd.map((v, i) => (p.width === 'std' ? v : p.width === 'atr' ? a[i] : (v + a[i]) / 2)) };
  const from = hhmm(p.range.slice(0, 4)), to = hhmm(p.range.slice(5)), end = hhmm(p.end);
  let day: OteDay | undefined, id = NaN, free = 0;
  for (let i = 0; i <= li; i++) {
    const x = b[i], d = nyDay(x.t), m = nyMinute(x.t);
    if (d !== id) {
      if (day) day.over = true;
      day = undefined;
      id = d;
    }
    if (m < from || (p.weekdays && [5, 6].includes((((d + 3) % 7) + 7) % 7))) continue;
    if (m >= end) {
      if (day) day.over = true;
      continue;
    }
    if (m < to) {
      if (day) [day.to, day.hi, day.lo] = [i, Math.max(day.hi, x.h), Math.min(day.lo, x.l)];
      // A range the history starts inside is not complete.
      else if (i || m === from) res.days.push((day = { from: i, to: i, hi: x.h, lo: x.l, over: false, legs: [], wait: 0 }));
      continue;
    }
    if (!day) continue;
    day.to = i;
    day.lock ??= i;
    const { hi, lo } = day, size = hi - lo, eq = (hi + lo) / 2, span = x.h - x.l;
    if (!(size > 0) || !(a[i] > 0)) continue;
    if (day.wait && i >= free) {
      const dir = day.wait, z = oteZone(day, dir, p);
      const wick = dir === 1 ? Math.min(x.o, x.c) - x.l : x.h - Math.max(x.o, x.c);
      const checks = [wick >= p.wick * span, (x.c - x.o) * dir >= p.react * span, (x.c - c[i - 1]) * dir > 0].filter(Boolean).length;
      const back = dir === 1 ? x.l <= z.hi && x.c >= z.lo : x.h >= z.lo && x.c <= z.hi;
      if (span > 0 && back && (x.c - x.o) * dir > 0 && checks >= p.need) {
        const stop = dir === 1 ? Math.min(lo, x.l) - p.pad * a[i] : Math.max(hi, x.h) + p.pad * a[i];
        const risk = (x.c - stop) * dir;
        const targets = [p.t1, p.t2, p.t3].map((r) => x.c + dir * risk * r) as OteStdTrade['targets'];
        // The last bar of the session closes what is still open; on it no trade starts.
        let last = i;
        while (last < li && nyDay(b[last + 1].t) === d && nyMinute(b[last + 1].t) < end) last++;
        const over = last < li;
        if (!over || last > i) {
          const t = { i, dir, entry: x.c, stop, target: targets[p.exit - 1] };
          const out = followTrade(b, i, dir, t.entry, stop, t.target, over ? last : Infinity);
          res.trades.push({ ...t, targets, ...out });
          free = (out.exitI ?? Infinity) + 1;
          day.wait = 0;
          continue;
        }
      }
      // Closing beyond the range's end ends the plan.
      if (dir === 1 ? x.c < lo : x.c > hi) day.wait = 0;
    }
    const ran = i >= 3 ? x.c - c[i - 3] : 0;
    for (const dir of [1, -1] as const)
      // The way back into the zone is often strong too, so a waiting plan only ends by a close beyond the range.
      if (!day.wait && ran * dir >= p.move * a[i] && (x.c - x.o) * dir >= p.body * span && (x.c - eq) * dir >= p.dist * size) {
        day.legs.push({ i, dir });
        day.wait = dir;
      }
  }
  return res;
}

export interface OteStdState {
  day?: OteDay;
  text: string;
  dir: 1 | -1 | 0;
  /** Where the newest close sits: premium above the middle, discount below. */
  side: string;
  /** Distance from the EMA in band widths. */
  stretch: number;
}
export function oteStdState(b: readonly Bar[], r: OteStdResult): OteStdState {
  const li = b.length - 1, c = b[li].c, day = r.days[r.days.length - 1];
  const live = !!day && !day.over, dir = live ? day.wait : 0;
  return {
    day, dir,
    text: !live ? 'waits for the New York session' : day.lock === undefined ? 'range is building' : dir ? `waits for the ${dir === 1 ? 'long' : 'short'} zone` : 'waits for a displacement',
    side: !day ? '–' : c > (day.hi + day.lo) / 2 ? 'Premium' : 'Discount',
    stretch: r.dev[li] > 0 ? (c - r.mid[li]) / r.dev[li] : NaN,
  };
}
