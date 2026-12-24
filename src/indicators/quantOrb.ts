/**
 * QuantORB: port of the user's Pine v6 script "TradeX QuantORB". Opening range in New York time; a close beyond it enters
 * while the range size is inside the limits, before the cutoff and under the daily trade limit. V4.1: stop at the other
 * side, 2R, break-even at 1R. V3.1: stop a quarter inside the range, 1.5R, break-even at 0.75R. Flat at the flatten time.
 * A trade is managed from the bar after its entry (the script also tests the entry bar, whose range came before it), and
 * a bar that touches the original stop counts as a loss. Closed bars only. Pure and DOM-free.
 */
import { type Bar, type Exit, nyDay, nyMinute } from './barTools';

export interface OrbParams {
  /** HHMM, New York time. */
  from: string;
  to: string;
  cutoff: string;
  flat: string;
  preset: 'V4.1' | 'V3.1';
  /** Range size limits in price points. */
  min: number;
  max: number;
  perDay: number;
}
export const ORB_DEFAULTS: OrbParams = { from: '0930', to: '0945', cutoff: '1200', flat: '1555', preset: 'V4.1', min: 10, max: 100, perDay: 2 };
export interface OrbDay {
  /** First bar after the range. */
  from: number;
  to: number;
  hi: number;
  lo: number;
  /** The size is inside the limits. */
  ok: boolean;
  trades: number;
}
export interface OrbTrade extends Exit {
  i: number;
  dir: 1 | -1;
  entry: number;
  /** Stop at the entry. */
  stop: number;
  target: number;
  /** Bar that moved the stop to the entry price. */
  beI?: number;
  how?: 'stop' | 'break-even' | 'target' | 'flatten';
}
const mins = (s: string) => Number(s.slice(0, 2)) * 60 + Number(s.slice(2));

export function runQuantOrb(b: readonly Bar[], p: OrbParams): { days: OrbDay[]; trades: OrbTrade[] } {
  const [from, to, cutoff, flat] = [p.from, p.to, p.cutoff, p.flat].map(mins);
  const v4 = p.preset === 'V4.1';
  const rr = v4 ? 2 : 1.5, beAt = v4 ? 1 : 0.75;
  const days: OrbDay[] = [], trades: OrbTrade[] = [];
  let date = NaN, hi = NaN, lo = NaN;
  let day: OrbDay | undefined, open: OrbTrade | undefined;
  const end = (i: number, how: OrbTrade['how'], r: number) => {
    Object.assign(open!, { exitI: i, how, r, win: r > 0, timed: how === 'flatten' || how === 'break-even' });
    open = undefined;
  };
  const atClose = (i: number) => end(i, 'flatten', ((b[i].c - open!.entry) * open!.dir) / Math.abs(open!.entry - open!.stop));
  for (let i = 0; i < b.length; i++) {
    const x = b[i];
    const m = nyMinute(x.t), d = nyDay(x.t);
    if (d !== date) {
      if (open) atClose(i - 1);
      date = d;
      hi = lo = NaN;
      day = undefined;
    }
    if (open) {
      const t = open, risk = Math.abs(t.entry - t.stop);
      const worst = t.dir === 1 ? x.l : x.h, bestPx = t.dir === 1 ? x.h : x.l;
      const past = (px: number, level: number) => (px - level) * t.dir >= 0;
      if ((worst - (t.beI === undefined ? t.stop : t.entry)) * t.dir <= 0) end(i, t.beI === undefined ? 'stop' : 'break-even', t.beI === undefined ? -1 : 0);
      else {
        if (t.beI === undefined && past(bestPx, t.entry + t.dir * risk * beAt)) t.beI = i;
        // Which came first inside the bar is unknown: the worse one counts.
        if (t.beI === i && (worst - t.entry) * t.dir <= 0) end(i, 'break-even', 0);
        else if (past(bestPx, t.target)) end(i, 'target', rr);
        else if (m >= flat) atClose(i);
      }
    }
    if (m >= from && m < to) {
      hi = Number.isFinite(hi) ? Math.max(hi, x.h) : x.h;
      lo = Number.isFinite(lo) ? Math.min(lo, x.l) : x.l;
    }
    if (!day && m >= to && Number.isFinite(hi)) days.push((day = { from: i, to: i, hi, lo, ok: hi - lo >= p.min && hi - lo <= p.max, trades: 0 }));
    if (!day) continue;
    day.to = i;
    if (open || trades[trades.length - 1]?.exitI === i || !day.ok || m >= cutoff || m >= flat || day.trades >= p.perDay) continue;
    const dir = x.c > hi ? 1 : x.c < lo ? -1 : 0;
    if (!dir) continue;
    const stop = dir === 1 ? lo + (v4 ? 0 : (hi - lo) / 4) : hi - (v4 ? 0 : (hi - lo) / 4);
    trades.push((open = { i, dir, entry: x.c, stop, target: x.c + (x.c - stop) * rr }));
    day.trades++;
  }
  return { days, trades };
}
