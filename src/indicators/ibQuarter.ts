/**
 * IB 25/75: port of the user's Pine v6 script. The initial balance of the New York open with its 25 / 50 / 75 % lines:
 * a close up through the 25 % line in an up trend = long, a close down through the 75 % line in a down trend = short,
 * once until price closes out of the far side. Also gaps after the balance and whether one sits on the line.
 * The script has no exits: here the stop is the balance's far side (its own invalidation) and the target × risk is this
 * app's addition; a trade ends with the trading day. Closed bars only. Pure and DOM-free.
 */
import { sessionStart } from '../analysis/ivWalls';
import { type Bar, followTrade, inHours, type Signal, type Trade } from './barTools';
import { nyOffsetMs } from './ebpSuite';

export interface IbParams {
  /** HHMM-HHMM, New York time. */
  hours: string;
  gapFrom: number;
  rr: number;
}
export const IB_DEFAULTS: IbParams = { hours: '0930-1030', gapFrom: 3, rr: 2 };
export interface IbDay {
  /** First bar after the balance. */
  from: number;
  to: number;
  hi: number;
  lo: number;
}
export interface IbTrade extends Trade {
  /** A gap on the same bar sits on the line. */
  gap: boolean;
}
export interface IbResult {
  days: IbDay[];
  gaps: Array<Signal & { top: number; bot: number }>;
  trades: IbTrade[];
  /** The last bar is after today's balance. */
  locked: boolean;
}

export function runIbQuarter(b: readonly Bar[], p: IbParams, trend: readonly number[], day: 'utc' | 'cme'): IbResult {
  const inside = inHours(p.hours);
  const out: IbResult = { days: [], gaps: [], trades: [], locked: false };
  let key = NaN, hi = NaN, lo = NaN, was = false;
  let cur: IbDay | undefined;
  let used = { 1: false, [-1]: false };
  for (let i = 0; i < b.length; i++) {
    const x = b[i];
    const k = sessionStart(x.t, day, nyOffsetMs);
    if (k !== key) {
      key = k;
      hi = lo = NaN;
      cur = undefined;
      used = { 1: false, [-1]: false };
      was = false;
    }
    const on = inside(x.t);
    if (on && !cur) {
      hi = Number.isFinite(hi) ? Math.max(hi, x.h) : x.h;
      lo = Number.isFinite(lo) ? Math.min(lo, x.l) : x.l;
    }
    if (was && !on && !cur) out.days.push((cur = { from: i, to: i, hi, lo }));
    was = on;
    if (!cur) continue;
    cur.to = i;
    const size = hi - lo, z = b[i - 2];
    const g = i - cur.from >= p.gapFrom ? (z.h < x.l ? 1 : z.l > x.h ? -1 : 0) : 0;
    const gap = g ? { i, dir: g as 1 | -1, top: g === 1 ? x.l : z.l, bot: g === 1 ? z.h : x.h } : undefined;
    if (gap) out.gaps.push(gap);
    for (const dir of [1, -1] as const) {
      const line = dir === 1 ? lo + size / 4 : hi - size / 4;
      if (!used[dir] && trend[i] === dir && (x.c - line) * dir > 0 && (b[i - 1].c - line) * dir <= 0) {
        used[dir] = true;
        const stop = dir === 1 ? lo : hi;
        const on = gap?.dir === dir && ((gap.bot <= line && gap.top >= line) || Math.abs((gap.top + gap.bot) / 2 - line) <= size * 0.03);
        out.trades.push({ i, dir, entry: x.c, stop, target: x.c + (x.c - stop) * p.rr, gap: !!on });
      }
      if ((x.c - (dir === 1 ? lo : hi)) * dir < 0) used[dir] = false;
    }
  }
  out.locked = !!cur;
  for (const t of out.trades) {
    const d = out.days.find((q) => q.from <= t.i && q.to >= t.i)!;
    Object.assign(t, followTrade(b, t.i, t.dir, t.entry, t.stop, t.target, d.to === b.length - 1 ? undefined : Math.max(d.to, t.i + 1)));
  }
  return out;
}
