/**
 * OTE Sweep Reversal: the user's written rules (NQ, 3 minutes), our own implementation. In order: a swing is swept and
 * reclaimed; a rejection wick; a retracement to the 0.62 level of the newest leg; a fair-value gap on a higher timeframe
 * in the trade's direction, formed since the sweep; a retracement to 0.62 again = a limit order at that level, stop at the
 * swept swing, target 2R. A close beyond the swept swing, or a step that takes too long, resets it.
 * The rejection wick may be the sweep candle itself; every other step needs a later candle. A resting order is filled
 * when price trades at it and is dropped after `wait` candles. Closed bars only. Pure and
 * DOM-free.
 */
import { type Bar, followTrade, pivotAt, type Signal, type Trade } from './barTools';

export interface OteParams {
  swing: number;
  wick: number;
  level: number;
  /** Most candles for each next step. */
  toWick: number;
  toPull: number;
  toGap: number;
  toEntry: number;
  wait: number;
  stop: 'swing' | 'wick';
  rr: number;
}
export const OTE_DEFAULTS: OteParams = { swing: 2, wick: 50, level: 0.62, toWick: 40, toPull: 40, toGap: 40, toEntry: 40, wait: 40, stop: 'swing', rr: 2 };
export interface OteOrder extends Signal {
  entry: number;
  stop: number;
  target: number;
  sweep: number;
  /** Bar it was filled, or dropped. */
  fill?: number;
  dropped?: number;
}
export interface OteResult {
  orders: OteOrder[];
  /** `i` = the bar that filled the order. */
  trades: Trade[];
  /** Steps done after the last bar, 0–4, long and short. */
  steps: { long: number; short: number };
}
/** For each candle, the direction and time (its close) of the newest three-candle gap so far. */
export function newestGap(b: readonly Bar[], tfMs: number): Array<{ dir: 1 | -1; t: number } | undefined> {
  let last: { dir: 1 | -1; t: number } | undefined;
  return b.map((x, i) => {
    const z = b[i - 2];
    if (z && x.l > z.h) last = { dir: 1, t: x.t + tfMs };
    else if (z && x.h < z.l) last = { dir: -1, t: x.t + tfMs };
    return last;
  });
}

export function runOteSweep(b: readonly Bar[], p: OteParams, gap: ReadonlyArray<{ dir: 1 | -1; t: number } | undefined>): OteResult {
  const h = b.map((x) => x.h), l = b.map((x) => x.l);
  const out: OteResult = { orders: [], trades: [], steps: { long: 0, short: 0 } };
  const limit = [0, p.toWick, p.toPull, p.toGap, p.toEntry];
  let hi: Signal & { p: number } | undefined, lo: typeof hi;
  const run: Record<1 | -1, { step: number; at: number; sweep: number; level: number; tip: number }> = { 1: { step: 0, at: 0, sweep: 0, level: 0, tip: 0 }, [-1]: { step: 0, at: 0, sweep: 0, level: 0, tip: 0 } };
  for (let i = 0; i < b.length; i++) {
    const x = b[i];
    const ph = pivotAt(h, i, p.swing, 1), pl = pivotAt(l, i, p.swing, -1);
    if (Number.isFinite(ph)) hi = { i: i - p.swing, dir: 1, p: ph };
    if (Number.isFinite(pl)) lo = { i: i - p.swing, dir: -1, p: pl };
    if (!hi || !lo) continue;
    for (const dir of [1, -1] as const) {
      const s = run[dir];
      const [from, to] = dir === 1 ? [lo, hi] : [hi, lo];
      const tip = dir === 1 ? x.l : x.h;
      if (s.step && ((x.c - s.level) * dir < 0 || i - s.at > limit[s.step])) s.step = 0;
      if (!s.step && (from.p - tip) * dir > 0 && (x.c - from.p) * dir > 0) Object.assign(s, { step: 1, at: i, sweep: i, level: from.p, tip });
      if (!s.step) continue;
      if ((s.tip - tip) * dir > 0) s.tip = tip;
      const pull = to.p - (to.p - from.p) * p.level;
      const back = to.i > from.i && (tip - pull) * dir <= 0;
      const wick = (dir === 1 ? Math.min(x.o, x.c) - x.l : x.h - Math.max(x.o, x.c)) * 100 >= (x.h - x.l) * p.wick && x.h > x.l;
      const g = gap[i];
      const ok = s.step === 1 ? wick : i > s.at && (s.step === 3 ? g?.dir === dir && g.t > b[s.sweep].t : back);
      if (!ok) continue;
      s.at = i;
      if (++s.step < 5) continue;
      s.step = 0;
      const stop = p.stop === 'swing' ? s.level : s.tip;
      const risk = (pull - stop) * dir;
      if (risk > 0) out.orders.push({ i, dir, entry: pull, stop, target: pull + dir * risk * p.rr, sweep: s.sweep });
    }
  }
  out.steps = { long: run[1].step, short: run[-1].step };
  for (const o of out.orders) {
    const { dir } = o;
    // Price already at or through the level when the order is sent: filled at that close.
    let entry = (b[o.i].c - o.entry) * dir <= 0 ? b[o.i].c : NaN;
    let k = o.i;
    while (!Number.isFinite(entry) && ++k < b.length) {
      if ((dir === 1 ? b[k].l : b[k].h) * dir <= o.entry * dir) entry = o.entry;
      else if (k - o.i >= p.wait) break;
    }
    if (!Number.isFinite(entry)) {
      if (k < b.length) o.dropped = k;
      continue;
    }
    if ((entry - o.stop) * dir <= 0) {
      o.dropped = k;
      continue;
    }
    o.fill = k;
    // The fill bar can also reach the stop: that is a loss.
    const out1 = k > o.i && (dir === 1 ? b[k].l <= o.stop : b[k].h >= o.stop);
    out.trades.push({ i: k, dir, entry, stop: o.stop, target: o.target, ...(out1 ? { exitI: k, win: false, r: -1 } : followTrade(b, k, dir, entry, o.stop, o.target)) });
  }
  out.trades.sort((x, y) => x.i - y.i);
  return out;
}
