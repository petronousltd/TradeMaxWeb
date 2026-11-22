/**
 * The one list of chart timeframes, and calendar-aware bar bucketing.
 *
 * A timeframe is a number of milliseconds (`app.cfg.timeframeMs`). Two values are calendar timeframes rather than
 * fixed-length buckets:
 *  - TF_WEEK  (1W) = 7 days; bars start Monday 00:00 UTC (TradingView / Binance / Bybit / OKX-utc convention);
 *  - TF_MONTH (1M) = the average Gregorian month (30.436875 days), used only as an id and for "about how long" maths;
 *    bars are calendar months, 1st 00:00 UTC, 28 … 31 days long.
 * Every other timeframe is a fixed bucket aligned to the Unix epoch (`floor(ts / tf) * tf`), as before.
 * Code that needs a bar's start, end or the next / previous bar uses tfBucketStart / tfNextStart / tfPrevStart
 * instead of `floor(ts / tf) * tf` and `start + tf`.
 */

export const SEC = 1000;
export const MIN = 60 * SEC;
export const HOUR = 60 * MIN;
export const DAY = 24 * HOUR;
export const TF_WEEK = 7 * DAY;
/** Average Gregorian month, ms (365.2425 days / 12). The id of the 1M timeframe. */
export const TF_MONTH = 2_629_746_000;

/** Monday 1969-12-29 00:00 UTC: the epoch (a Thursday) minus 3 days. */
const MONDAY0 = -3 * DAY;

/** Every timeframe the pickers offer, shortest first: [ms, label]. Shared: do not mutate. */
export const TIMEFRAMES: Array<[number, string]> = [
  [SEC, '1s'],
  [5 * SEC, '5s'],
  [10 * SEC, '10s'],
  [15 * SEC, '15s'],
  [30 * SEC, '30s'],
  [MIN, '1m'],
  [2 * MIN, '2m'],
  [3 * MIN, '3m'],
  [5 * MIN, '5m'],
  [10 * MIN, '10m'],
  [15 * MIN, '15m'],
  [30 * MIN, '30m'],
  [45 * MIN, '45m'],
  [HOUR, '1h'],
  [2 * HOUR, '2h'],
  [3 * HOUR, '3h'],
  [4 * HOUR, '4h'],
  [6 * HOUR, '6h'],
  [8 * HOUR, '8h'],
  [12 * HOUR, '12h'],
  [DAY, '1D'],
  [3 * DAY, '3D'],
  [TF_WEEK, '1W'],
  [TF_MONTH, '1M'],
];

/** The minute-and-up part of TIMEFRAMES (pickers whose data comes from candles only: scanners, research). */
export const CANDLE_TIMEFRAMES = TIMEFRAMES.filter(([ms]) => ms >= MIN);

export const isCalendarTf = (tf: number): boolean => tf === TF_WEEK || tf === TF_MONTH;

/** Start of the bar of timeframe `tf` that contains `ts`. */
export function tfBucketStart(ts: number, tf: number): number {
  if (tf === TF_WEEK) return Math.floor((ts - MONDAY0) / TF_WEEK) * TF_WEEK + MONDAY0;
  if (tf === TF_MONTH) {
    const d = new Date(ts);
    return Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), 1);
  }
  return Math.floor(ts / tf) * tf;
}

/** Start of the bar after the one containing `ts` (= that bar's end, exclusive). */
export function tfNextStart(ts: number, tf: number): number {
  if (tf === TF_MONTH) {
    const d = new Date(tfBucketStart(ts, tf));
    return Date.UTC(d.getUTCFullYear(), d.getUTCMonth() + 1, 1);
  }
  return tfBucketStart(ts, tf) + tf;
}

/** Start of the bar before the one containing `ts`. */
export function tfPrevStart(ts: number, tf: number): number {
  return tfBucketStart(tfBucketStart(ts, tf) - 1, tf);
}

/**
 * The bar after / before a bar that starts at `start`. Fixed timeframes step by exactly `tf` (bars that are not
 * epoch-aligned, e.g. a venue's UTC+8 daily candles, keep their phase); 1W / 1M step by calendar.
 */
export function barAfter(start: number, tf: number): number {
  return isCalendarTf(tf) ? tfNextStart(start, tf) : start + tf;
}
export function barBefore(start: number, tf: number): number {
  return isCalendarTf(tf) ? tfPrevStart(start, tf) : start - tf;
}

/** Smallest bar boundary ≥ ts (ts itself when it sits on one). */
export function tfCeilStart(ts: number, tf: number): number {
  const s = tfBucketStart(ts, tf);
  return s === ts ? ts : tfNextStart(ts, tf);
}

/** Length of the bar containing `ts`, ms (fixed timeframes: `tf`; 1M: 28 … 31 days). */
export function tfBarLength(ts: number, tf: number): number {
  return tfNextStart(ts, tf) - tfBucketStart(ts, tf);
}

/** Number of bar boundaries crossed going from `a` to `b` (a ≤ b): 0 = same bar. */
export function tfBarsBetween(a: number, b: number, tf: number): number {
  if (b <= a) return 0;
  if (tf === TF_MONTH) {
    const x = new Date(a);
    const y = new Date(b);
    return (y.getUTCFullYear() - x.getUTCFullYear()) * 12 + y.getUTCMonth() - x.getUTCMonth();
  }
  return Math.round((tfBucketStart(b, tf) - tfBucketStart(a, tf)) / tf);
}

/**
 * Can bars of `small` be merged into bars of `big` without splitting one (every `big` boundary is a `small`
 * boundary)? Fixed timeframes: `big` is a multiple of `small`. 1W / 1M: any timeframe that divides a day.
 */
export function tfDivides(small: number, big: number): boolean {
  if (!(small > 0) || !(big > 0)) return false;
  if (small === big) return true;
  if (isCalendarTf(small)) return false;
  if (isCalendarTf(big)) return small <= DAY && DAY % small === 0;
  return big % small === 0;
}

/** 1000 → "1s", 300000 → "5m", 3600000 → "1h", 86400000 → "1D", TF_WEEK → "1W", TF_MONTH → "1M". */
export function tfLabel(ms: number): string {
  if (ms === TF_MONTH) return '1M';
  if (ms === TF_WEEK) return '1W';
  if (!(ms > 0)) return '—';
  if (ms < MIN) return `${+(ms / SEC).toFixed(3)}s`;
  if (ms < HOUR) return `${+(ms / MIN).toFixed(2)}m`;
  if (ms < DAY) return `${+(ms / HOUR).toFixed(2)}h`;
  return `${+(ms / DAY).toFixed(2)}D`;
}

/**
 * Parses a typed timeframe → ms; undefined if invalid. Units: s, m (minutes), h, d / D, w / W (1 only = 1W),
 * M / mo / mon / month (1 only = 1M). A bare number is minutes. "M" in capitals is month, "m" is minute
 * (TradingView); spelled-out units are case-insensitive ("2 hours", "1 week").
 */
export function parseTimeframe(s: string): number | undefined {
  const m = /^\s*(\d+(?:\.\d+)?)?\s*([a-zA-Z]*)\s*$/.exec(s);
  if (!m || (m[1] === undefined && !m[2])) return undefined;
  const n = m[1] === undefined ? 1 : Number(m[1]);
  const u = m[2];
  const lu = u.toLowerCase();
  if (!(n > 0)) return undefined;
  let unit: 's' | 'm' | 'h' | 'd' | 'w' | 'M' | undefined;
  if (u === 'M' || ['mo', 'mon', 'mons', 'month', 'months', 'mth'].includes(lu)) unit = 'M';
  else if (u === '' || ['m', 'min', 'mins', 'minute', 'minutes'].includes(lu)) unit = 'm';
  else if (['s', 'sec', 'secs', 'second', 'seconds'].includes(lu)) unit = 's';
  else if (['h', 'hr', 'hrs', 'hour', 'hours'].includes(lu)) unit = 'h';
  else if (['d', 'day', 'days'].includes(lu)) unit = 'd';
  else if (['w', 'wk', 'wks', 'week', 'weeks'].includes(lu)) unit = 'w';
  if (!unit) return undefined;
  // Calendar bars come in single weeks / months only (a "2W" bar has no agreed anchor).
  if (unit === 'M') return n === 1 ? TF_MONTH : undefined;
  if (unit === 'w') return n === 1 ? TF_WEEK : undefined;
  const ms = n * { s: SEC, m: MIN, h: HOUR, d: DAY }[unit];
  if (unit === 'd' && ms === TF_WEEK) return TF_WEEK; // "7d" is the weekly chart
  return ms >= SEC ? Math.round(ms) : undefined;
}

/** `<option>`s for a timeframe `<select>`: the given list (default: all), plus `selected` when it is not in it. */
export function tfOptionsHtml(selected?: number, list: ReadonlyArray<readonly [number, string]> = TIMEFRAMES): string {
  const rows = selected !== undefined && selected > 0 && !list.some(([v]) => v === selected) ? [...list, [selected, tfLabel(selected)] as const].sort((a, b) => a[0] - b[0]) : list;
  return rows.map(([v, l]) => `<option value="${v}"${v === selected ? ' selected' : ''}>${l}</option>`).join('');
}

/** Picker label for `ms`: the list's own label when present, else tfLabel. */
export function tfName(ms: number, list: ReadonlyArray<readonly [number, string]> = TIMEFRAMES): string {
  return list.find(([v]) => v === ms)?.[1] ?? tfLabel(ms);
}
