/**
 * Two strategies with the stop at the latest swing, ported from the user's Python scripts:
 *  - EMA Cross Swing: long when the fast EMA crosses above the slow one, short when it crosses below; target 2 × the
 *    risk; closed at 16:00 New York.
 *  - Always Long: buys at every close while there is no trade. No signal at all, so it shows what the stop and target
 *    earn by themselves in a market.
 * A swing needs `left` bars before it and `right` after it, and is known only then. When the latest swing low is not
 * below the entry, a long's stop goes to the low of the entry bar (shorts the other way round), as in the scripts.
 * The scripts leave positions to their host. Here one trade is open at a time, followed from the bar after its entry
 * (stop first when a bar touches both); a signal that comes while one is open is not taken and does not count for the
 * daily limit. The closing time is the first one after the entry, so an evening trade runs into the next day.
 * Closed bars only. Pure and DOM-free.
 */
import { type Bar, followTrade, hhmm, nyDay, pivotAt, slotOf, type Trade } from './barTools';
import { ema } from './library';

interface Base {
  /** Bars before and after a swing. */
  left: number;
  right: number;
  /** Target in units of the risk. */
  rr: number;
  /** Entries per session (18:00 to 18:00 New York); 0 = no limit. */
  perDay: number;
}
export interface EmaSwingParams extends Base {
  fast: number;
  slow: number;
  timed: boolean;
  /** Closing time, HHMM New York. */
  flat: string;
}
export type AlwaysLongParams = Base;
export type SwingStopParams = Base & Partial<EmaSwingParams>;
export const EMA_SWING_DEFAULTS: EmaSwingParams = { fast: 20, slow: 50, left: 2, right: 2, rr: 2, timed: true, flat: '1600', perDay: 0 };
export const ALWAYS_LONG_DEFAULTS: AlwaysLongParams = { left: 2, right: 2, rr: 2, perDay: 0 };

export interface SwingStopResult {
  trades: Trade[];
  /** Empty for Always Long. */
  fast: number[];
  slow: number[];
}

export function runSwingStop(b: readonly Bar[], p: SwingStopParams, tfMs: number): SwingStopResult {
  const cross = p.fast !== undefined;
  const c = b.map((x) => x.c), h = b.map((x) => x.h), l = b.map((x) => x.l);
  const fast = cross ? ema(c, p.fast!) : [], slow = cross ? ema(c, p.slow!) : [];
  // The scripts' WARMUP_BARS.
  const warmup = cross ? 105 : 50;
  const slot = (i: number) => slotOf(b[i].t + tfMs, hhmm(p.flat!));
  const until = (i: number): number => {
    if (!p.timed) return Infinity;
    const s = slot(i);
    for (let k = i + 1; k < b.length; k++) if (slot(k) > s) return k;
    return Infinity;
  };
  const trades: Trade[] = [];
  let hi = NaN, lo = NaN, busy = -1, day = NaN, entries = 0;
  for (let i = 0; i < b.length; i++) {
    const sh = pivotAt(h, i, p.left, 1, p.right), sl = pivotAt(l, i, p.left, -1, p.right);
    if (Number.isFinite(sh)) hi = sh;
    if (Number.isFinite(sl)) lo = sl;
    const d = nyDay(b[i].t + 21_600_000);
    if (d !== day) {
      day = d;
      entries = 0;
    }
    // An exit frees this bar's close for the next entry.
    if (i < warmup || i < busy || (p.perDay > 0 && entries >= p.perDay)) continue;
    const dir = !cross ? 1 : fast[i - 1] <= slow[i - 1] && fast[i] > slow[i] ? 1 : fast[i - 1] >= slow[i - 1] && fast[i] < slow[i] ? -1 : 0;
    if (!dir) continue;
    const entry = c[i], swing = dir === 1 ? lo : hi;
    const stop = (entry - swing) * dir > 0 ? swing : dir === 1 ? l[i] : h[i];
    const target = entry + (entry - stop) * p.rr;
    if (!((entry - stop) * dir > 0 && target > 0)) continue;
    const t: Trade = { i, dir, entry, stop, target, ...followTrade(b, i, dir, entry, stop, target, until(i)) };
    trades.push(t);
    entries++;
    busy = t.exitI ?? Infinity;
  }
  return { trades, fast, slow };
}
