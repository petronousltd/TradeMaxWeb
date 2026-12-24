/**
 * VWAP Deviation + Opening Range: port of the user's Pine v6 script. The VWAP of the New York cash session (09:30–16:00),
 * its opening range, and one signal per excursion: BUY when the close is the deviation % below the VWAP, SELL above it,
 * re-armed once price is back within half the band. The script has no exits: the record's target is the VWAP at the
 * signal and its stop a multiple of that distance, both this app's addition; a trade ends with the next session's start.
 * Closed bars only. Pure and DOM-free.
 */
import { type Bar, type Exit, followTrade, nyDay, nyMinute } from './barTools';

export interface VdevParams {
  /** % from the VWAP. */
  dev: number;
  /** Opening range in minutes. */
  mins: number;
  /** Record: stop as a multiple of the distance to the VWAP. */
  sl: number;
}
export const VDEV_DEFAULTS: VdevParams = { dev: 3, mins: 30, sl: 1 };
export interface VdevTrade extends Exit {
  i: number;
  dir: 1 | -1;
  entry: number;
  stop: number;
  target: number;
}
export interface VdevResult {
  vwap: number[];
  hi: number[];
  lo: number[];
  /** % from the VWAP at each close. */
  dev: number[];
  /** First bar of each session. */
  starts: number[];
  trades: VdevTrade[];
}

export function runVwapDeviation(b: readonly Bar[], p: VdevParams): VdevResult {
  const out: VdevResult = { vwap: [], hi: [], lo: [], dev: [], starts: [], trades: [] };
  let pv = 0, v = 0, hi = NaN, lo = NaN, inside = false, date = NaN, start = 0;
  const armed = { 1: true, [-1]: true };
  for (let i = 0; i < b.length; i++) {
    const x = b[i];
    const m = nyMinute(x.t), d = nyDay(x.t);
    const rth = m >= 570 && m < 960;
    // A new date counts too: feeds with cash hours only have no bar outside the session.
    if (rth && (!inside || d !== date)) {
      pv = v = 0;
      hi = lo = NaN;
      armed[1] = armed[-1] = true;
      start = x.t;
      out.starts.push(i);
    }
    inside = rth;
    date = d;
    if (rth && out.starts.length) {
      pv += ((x.h + x.l + x.c) / 3) * x.v;
      v += x.v;
      if (x.t - start < p.mins * 60_000) {
        hi = Number.isFinite(hi) ? Math.max(hi, x.h) : x.h;
        lo = Number.isFinite(lo) ? Math.min(lo, x.l) : x.l;
      }
    }
    const w = v > 0 ? pv / v : NaN;
    const dev = ((x.c - w) / w) * 100;
    out.vwap.push(w);
    out.hi.push(hi);
    out.lo.push(lo);
    out.dev.push(dev);
    const dir = dev >= p.dev ? -1 : dev <= -p.dev ? 1 : 0;
    if (dir && armed[dir]) {
      armed[dir] = false;
      out.trades.push({ i, dir, entry: x.c, stop: x.c - (w - x.c) * p.sl, target: w });
    }
    if (dev < p.dev / 2) armed[-1] = true;
    if (dev > -p.dev / 2) armed[1] = true;
  }
  for (const t of out.trades) {
    const next = out.starts.find((s) => s > t.i);
    Object.assign(t, followTrade(b, t.i, t.dir, t.entry, t.stop, t.target, next === undefined ? undefined : Math.max(t.i + 1, next - 1)));
  }
  return out;
}
