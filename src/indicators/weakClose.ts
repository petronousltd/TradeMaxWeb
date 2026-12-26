/**
 * Weak Close Bounce: port of the user's Python strategy. Buys a bar that closes in the lowest part of its own range
 * (close − low ≤ 20 % of the range), except on one weekday (Friday), and sells on the first later close above the entry,
 * or at the closing time (16:00 New York). No stop and no target. A weak bar right after another one is no new signal:
 * the condition has to clear first.
 * The script reads the weekday 12 hours after the bar's time, which suits daily bars stamped the evening before; that
 * shift is used on daily and slower charts, and an intraday bar counts for its own day. A daily bar always contains the
 * closing time, so there a trade lasts one bar unless the closing time is switched off.
 * After a close by time the script still remembers the old entry price; here every trade is measured from its own entry.
 * Closed bars only. Pure and DOM-free.
 */
import { type Bar, hhmm, nyDay, slotOf } from './barTools';
import { closePct, type PctTrade } from './pctTrades';

const WARMUP = 50;
export interface WeakCloseParams {
  /** Highest place of the close in its range, in % (0 = at the low). */
  limit: number;
  /** Weekday without entries: 0 = Sunday … 6 = Saturday, −1 = none. */
  skip: number;
  timed: boolean;
  /** Closing time, HHMM New York. */
  flat: string;
  /** Entries per New York day; 0 = no limit. */
  perDay: number;
}
export const WEAK_CLOSE_DEFAULTS: WeakCloseParams = { limit: 20, skip: 5, timed: true, flat: '1600', perDay: 0 };

/** Where the close lies in the bar's range, in %; NaN for a bar without a range. */
export const closePlace = (x: Pick<Bar, 'h' | 'l' | 'c'>): number => (x.h > x.l ? ((x.c - x.l) / (x.h - x.l)) * 100 : NaN);

export function runWeakClose(b: readonly Bar[], p: WeakCloseParams, tfMs: number): PctTrade[] {
  const out: PctTrade[] = [];
  const flat = hhmm(p.flat);
  const shift = tfMs >= 86_400_000 ? 43_200_000 : 0;
  let open: PctTrade | undefined;
  let armed = true, date = NaN, entries = 0, sells = NaN;
  for (let i = 0; i < b.length; i++) {
    const x = b[i], day = nyDay(x.t + shift);
    if (day !== date) {
      date = day;
      entries = 0;
    }
    const weak = closePlace(x) <= p.limit && (((day + 4) % 7) + 7) % 7 !== p.skip;
    if (!weak) armed = true;
    if (open) {
      if (x.c > open.entry) closePct(open, i, x.c, 'close above the entry');
      else if (p.timed && slotOf(x.t + tfMs, flat) > sells) closePct(open, i, x.c, 'closing time');
      if (open.exitI !== undefined) open = undefined;
    } else if (weak && armed && i >= WARMUP && !(p.perDay > 0 && entries >= p.perDay)) {
      out.push((open = { i, entry: x.c }));
      sells = slotOf(x.t + tfMs, flat);
      armed = false;
      entries++;
    }
  }
  return out;
}
