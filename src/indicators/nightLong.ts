/**
 * Night Long: port of the user's Python strategy. Buys the close of the first bar that starts between 18:00 and 18:15
 * New York (the start of the futures day) and sells at the close of the bar that reaches 09:30. No stop and no target.
 * A night without a bar in that window has no trade, so markets that are closed in the evening never trade.
 * Closed bars only. Pure and DOM-free.
 */
import { type Bar, hhmm, nyMinute, slotOf } from './barTools';
import { closePct, type PctTrade } from './pctTrades';

export interface NightLongParams {
  /** Start of the entry window, HHMM New York, and its length in minutes. */
  from: string;
  minutes: number;
  /** Closing time, HHMM New York. */
  flat: string;
}
export const NIGHT_LONG_DEFAULTS: NightLongParams = { from: '1800', minutes: 15, flat: '0930' };
/** Bars before the first entry (the script's WARMUP_BARS). */
const WARMUP = 50;

/** Why this timeframe cannot be used; '' when it can. */
export function nightLongProblem(p: NightLongParams, tfMs: number): string {
  const tf = tfMs / 60_000;
  if (p.from === p.flat) return 'the closing time must differ from the start';
  return hhmm(p.from) % tf || hhmm(p.flat) % tf ? 'candles must start at the entry time and end at the closing time; use a faster chart' : '';
}

export function runNightLong(b: readonly Bar[], p: NightLongParams, tfMs: number): PctTrade[] {
  const out: PctTrade[] = [];
  const from = hhmm(p.from), flat = hhmm(p.flat);
  let open: PctTrade | undefined;
  let night = NaN, sells = NaN;
  for (let i = 0; i < b.length; i++) {
    const t = b[i].t, end = slotOf(t + tfMs, flat);
    if (open && end > sells) {
      closePct(open, i, b[i].c, 'closing time');
      open = undefined;
    }
    const n = slotOf(t, from);
    if ((nyMinute(t) - from + 1440) % 1440 >= p.minutes || n === night) continue;
    night = n;
    if (open || i < WARMUP) continue;
    sells = end;
    out.push((open = { i, entry: b[i].c }));
  }
  return out;
}
