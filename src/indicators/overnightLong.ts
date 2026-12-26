/**
 * Overnight Long: port of the user's Python strategy. Buys the close of the last bar of the regular New York session
 * (09:30 to 16:00, Monday to Friday) and sells on the first bar of the next one, at that bar's close: the script acts on
 * closed bars. Friday's trade is held over the weekend. No stop and no target.
 * The session is taken from the clock: on days with an early close there is no bar that ends at 16:00, and no trade.
 * Closed bars only. Pure and DOM-free.
 */
import { type Bar, nyDay, nyMinute } from './barTools';
import { closePct, type PctTrade } from './pctTrades';

const OPEN = 570, CLOSE = 960;
/** Bars before the first entry (the script's WARMUP_BARS). */
const WARMUP = 50;
/** Candles must start at 09:30 and end at 16:00. */
export const overnightTfOk = (tfMs: number): boolean => 30 % (tfMs / 60_000) === 0;

export function runOvernightLong(b: readonly Bar[], tfMs: number): PctTrade[] {
  const out: PctTrade[] = [];
  const tf = tfMs / 60_000;
  let seen = NaN;
  let open: PctTrade | undefined;
  for (let i = 0; i < b.length; i++) {
    const m = nyMinute(b[i].t), day = nyDay(b[i].t);
    // Day 0 was a Thursday.
    const wd = (day + 4) % 7;
    if (wd === 0 || wd === 6 || m < OPEN || m >= CLOSE) continue;
    const first = day !== seen;
    seen = day;
    if (open && first) {
      closePct(open, i, b[i].c, 'next session');
      open = undefined;
    } else if (!open && m + tf === CLOSE && i >= WARMUP) out.push((open = { i, entry: b[i].c }));
  }
  return out;
}
