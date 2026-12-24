/**
 * iFVG Ultimate+: port of the user's Pine v6 script. A sweep of the last swing, then a fair-value gap with displacement
 * within a few bars, then a close through the far side of that gap (the inversion) within the window = the model. Stop
 * beyond the gap plus an ATR buffer, a 1R break-even line, and a grade from displacement, session and SMT.
 * The script draws no target: the record's target is this app's addition; a trade also ends when the script calls the
 * model invalid (a close beyond the gap's other side). Closed bars only. Pure and DOM-free.
 */
import { type Bar, type Exit, followTrade, nyMinute, pivotAt } from './barTools';
import { atr } from './library';

export interface IfvgParams {
  swing: number;
  sens: 'Sensitive' | 'Normal' | 'Strict';
  window: number;
  ahead: number;
  buffer: number;
  smt: boolean;
  /** Record: target × risk. */
  rr: number;
}
export const IFVG_DEFAULTS: IfvgParams = { swing: 5, sens: 'Normal', window: 15, ahead: 10, buffer: 0.25, smt: true, rr: 2 };
export interface IfvgZone {
  i: number;
  /** Direction of the gap; its inversion trades the other way. */
  gap: 1 | -1;
  top: number;
  bot: number;
}
export interface IfvgModel extends Exit {
  i: number;
  zone: IfvgZone;
  dir: 1 | -1;
  entry: number;
  stop: number;
  be: number;
  target: number;
  grade: 'A+' | 'B' | 'C';
  /** Bar that invalidated it. */
  bad?: number;
}
export interface IfvgResult {
  hi: number[];
  lo: number[];
  sweeps: Array<{ i: number; dir: 1 | -1 }>;
  /** Every gap that followed a sweep. */
  zones: IfvgZone[];
  /** Those still waiting for an inversion. */
  pending: IfvgZone[];
  models: IfvgModel[];
  /** The middle candle of the last three had displacement. */
  displaced: boolean;
}
/** Asia from 20:00 to midnight, London 02:00 to 05:00, New York time. */
export const ifvgSession = (t: number): 'Asia' | 'London' | undefined => {
  const m = nyMinute(t);
  return m >= 1200 ? 'Asia' : m >= 120 && m < 300 ? 'London' : undefined;
};

/** `other` = highs and lows of the correlated market on the same bars. */
export function runIfvgUltimate(b: readonly Bar[], p: IfvgParams, other?: { h: readonly number[]; l: readonly number[] }): IfvgResult {
  const h = b.map((x) => x.h), l = b.map((x) => x.l);
  const a = atr({ open: b.map((x) => x.o), high: h, low: l, close: b.map((x) => x.c), volume: [], delta: [], time: [] }, 14);
  const mult = { Sensitive: 0.8, Normal: 1.2, Strict: 1.6 }[p.sens];
  const out: IfvgResult = { hi: [], lo: [], sweeps: [], zones: [], pending: [], models: [], displaced: false };
  const live = new Set<IfvgModel>();
  const swept = { 1: -Infinity, [-1]: -Infinity }, smt = { 1: false, [-1]: false };
  let hi = NaN, lo = NaN, oHi = NaN, oLo = NaN;
  const keep = (v: number, old: number) => (Number.isFinite(v) ? v : old);
  for (let i = 0; i < b.length; i++) {
    const x = b[i];
    hi = keep(pivotAt(h, i, p.swing, 1), hi);
    lo = keep(pivotAt(l, i, p.swing, -1), lo);
    if (other) {
      oHi = keep(pivotAt(other.h, i, p.swing, 1), oHi);
      oLo = keep(pivotAt(other.l, i, p.swing, -1), oLo);
    }
    out.hi.push(hi);
    out.lo.push(lo);
    // dir = where a sweep points: a swept high is bearish.
    if (x.h > hi && x.c < hi) {
      out.sweeps.push({ i, dir: -1 });
      swept[-1] = i;
      if (p.smt && other && other.h[i] < oHi) smt[-1] = true;
    }
    if (x.l < lo && x.c > lo) {
      out.sweeps.push({ i, dir: 1 });
      swept[1] = i;
      if (p.smt && other && other.l[i] > oLo) smt[1] = true;
    }
    if (i < 2) continue;
    const m = b[i - 1], z = b[i - 2];
    const body = Math.abs(m.c - m.o);
    const displaced = m.h > m.l && body / (m.h - m.l) >= 0.6 && body >= a[i] * mult;
    out.displaced = displaced;

    const used = { 1: false, [-1]: false };
    out.pending = out.pending.filter((q) => {
      const dir = (q.gap === -1 ? 1 : -1) as 1 | -1;
      if (!((x.c - (dir === 1 ? q.top : q.bot)) * dir > 0)) return i - q.i <= p.window;
      const stop = dir === 1 ? q.bot - a[i] * p.buffer : q.top + a[i] * p.buffer;
      const risk = x.c - stop;
      const score = 1 + +displaced + +!!ifvgSession(x.t) + +smt[dir];
      const model: IfvgModel = { i, zone: q, dir, entry: x.c, stop, be: x.c + risk, target: x.c + risk * p.rr, grade: score >= 4 ? 'A+' : score === 3 ? 'B' : 'C' };
      out.models.push(model);
      live.add(model);
      used[dir] = true;
      return false;
    });
    if (used[1]) smt[1] = false;
    if (used[-1]) smt[-1] = false;
    for (const q of live)
      if (q.dir === 1 ? x.c < q.zone.bot : x.c > q.zone.top) {
        q.bad = i;
        live.delete(q);
      }
    if (!displaced) continue;
    const zone: IfvgZone | undefined = z.l > x.h && i - swept[-1] <= p.ahead ? { i, gap: -1, top: z.l, bot: x.h } : z.h < x.l && i - swept[1] <= p.ahead ? { i, gap: 1, top: x.l, bot: z.h } : undefined;
    if (zone) {
      out.zones.push(zone);
      out.pending.push(zone);
    }
  }
  for (const q of out.models) Object.assign(q, followTrade(b, q.i, q.dir, q.entry, q.stop, q.target, q.bad));
  return out;
}
