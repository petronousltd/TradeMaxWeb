/**
 * Five opening range breakouts ported from the user's scripts:
 *  - ADX ORB: enters only while the ADX is above a limit; target half the risk; no closing time.
 *  - Intraday ORB: enters only inside set hours; target 1.25 × the risk; flat at 16:00 New York.
 *  - VWAP ORB: a 10-minute range; enters only on the right side of the session VWAP; target 1 × the risk; flat at 15:45.
 *  - EMA ORB: enters only on the right side of an EMA; target 10 × the risk; flat at 16:00.
 *  - ORB 2R (`again`): enters on every fresh close beyond the range (the close before was still inside or on it) while
 *    no trade is open, Monday to Friday; target 2 × the risk; flat at 16:00. The bar that ends a trade cannot open the
 *    next one, a break during a trade counts for nothing, the entry hours are tested at the bar's close, both ends
 *    included, and there is no warm-up.
 * Shared rules: the range is the first `minutes` from 09:30 New York. The first bar of the session that closes beyond it
 * while the filters agree enters, once long and once short a session (not ORB 2R). Stop at the other side of the range.
 * A session runs from 18:00 to 18:00 New York (the futures day), as in the scripts; its range is dropped at the end.
 * The scripts leave positions to their host. Here one trade is open at a time, and it is followed from the bar after its
 * entry until the stop, the target (stop first when a bar touches both) or the closing time. A signal that comes while a
 * trade is open is not taken, but it uses up its side and counts for the daily limit, as in the scripts.
 * Closed bars only. Pure and DOM-free.
 */
import { type Bar, followTrade, nyDay, nyMinute, type Trade } from './barTools';
import { adxSeries } from './crtLoc';
import { ema as emaOf } from './library';

interface Range {
  /** Start of the range, HHMM New York time. */
  from: string;
  /** Length of the range in minutes. */
  minutes: number;
}
interface Base extends Range {
  /** Target in units of the risk. */
  rr: number;
  /** Entries per session; 0 = no limit. */
  perDay: number;
}
export interface AdxOrbParams extends Base {
  adxLen: number;
  adxMin: number;
}
export interface IntradayOrbParams extends Base {
  /** Take entries only from `first` to `last` (HHMM New York, bar start; `last` itself is outside). */
  hours: boolean;
  first: string;
  last: string;
  /** Everything is closed at this time. */
  flat: string;
}
export interface VwapOrbParams extends IntradayOrbParams {
  /** The VWAP starts here each session, HHMM New York time. */
  vwapFrom: string;
}
export interface EmaOrbParams extends IntradayOrbParams {
  /** Longs need a close above this EMA, shorts one below it. */
  emaLen: number;
}
export interface Orb2rParams extends IntradayOrbParams {
  /** Every fresh break may enter, not only the first one a side. */
  again: true;
}
export type OrbBreakParams = Base & Partial<AdxOrbParams & VwapOrbParams & EmaOrbParams & Orb2rParams>;
export const ADX_ORB_DEFAULTS: AdxOrbParams = { from: '0930', minutes: 15, adxLen: 14, adxMin: 35, rr: 0.5, perDay: 0 };
export const INTRADAY_ORB_DEFAULTS: IntradayOrbParams = { from: '0930', minutes: 15, rr: 1.25, hours: true, first: '0945', last: '1600', flat: '1600', perDay: 0 };
export const VWAP_ORB_DEFAULTS: VwapOrbParams = { from: '0930', minutes: 10, vwapFrom: '0930', rr: 1, hours: true, first: '0930', last: '1600', flat: '1545', perDay: 0 };
export const EMA_ORB_DEFAULTS: EmaOrbParams = { from: '0930', minutes: 15, emaLen: 50, rr: 10, hours: true, first: '0930', last: '1600', flat: '1600', perDay: 0 };
export const ORB_2R_DEFAULTS: Orb2rParams = { from: '0930', minutes: 15, rr: 2, hours: true, first: '0945', last: '1600', flat: '1600', perDay: 0, again: true };
/** Bars before the first entry (the scripts' WARMUP_BARS; 200 with an EMA). */
export const ORB_WARMUP = 50;

export interface OrbBreakDay {
  /** First bar after the range, and the session's last bar so far. */
  from: number;
  to: number;
  hi: number;
  lo: number;
  /** The session's one signal on each side was given (never set for ORB 2R). */
  long: boolean;
  short: boolean;
  /** Entries counted for the daily limit. */
  entries: number;
}
export interface OrbBreakResult {
  days: OrbBreakDay[];
  trades: Trade[];
  /** Empty without an ADX filter. */
  adx: number[];
  /** Empty without a VWAP filter; NaN before it starts and without volume. */
  vwap: number[];
  /** Empty without an EMA filter. */
  ema: number[];
}

/** Session number (18:00 New York to 18:00) and minutes since it began. */
const session = (t: number): [day: number, minute: number] => {
  const m = nyMinute(t);
  return m >= 1080 ? [nyDay(t) + 1, m - 1080] : [nyDay(t), m + 360];
};
const at = (hhmm: string): number => (Number(hhmm.slice(0, 2)) * 60 + Number(hhmm.slice(2)) + 360) % 1440;
const clock = (hhmm: string): string => `${hhmm.slice(0, 2)}:${hhmm.slice(2)}`;
/** Session days are numbered from Thursday 1 January 1970. */
const weekend = (day: number): boolean => (day + 4) % 7 === 0 || (day + 4) % 7 === 6;
/** Why these settings cannot be used on this timeframe; '' when they can. */
export function orbBreakProblem(p: OrbBreakParams, tfMs: number): string {
  const from = at(p.from), to = from + p.minutes, tf = tfMs / 60_000;
  if (to >= 1440) return 'the opening range must end before 18:00 New York';
  if (p.flat !== undefined && at(p.flat) <= to) return 'the closing time must be after the opening range';
  if (p.hours && at(p.last!) <= at(p.first!)) return 'the last entry must be after the first';
  return tf > p.minutes || from % tf || p.minutes % tf ? 'candles must fit exactly inside the opening range; use a faster chart' : '';
}
/** Entries are possible on a bar that starts at session minute m: inside the hours, and not on the bar that closes everything. */
const open = (p: OrbBreakParams, m: number, tf: number): boolean => (!p.hours || (p.again ? m + tf >= at(p.first!) && m + tf <= at(p.last!) : m >= at(p.first!) && m < at(p.last!))) && (p.flat === undefined || m + tf < at(p.flat));

export function runOrbBreak(b: readonly Bar[], p: OrbBreakParams, tfMs: number): OrbBreakResult {
  const adx = p.adxMin === undefined ? [] : adxSeries(b, p.adxLen);
  const ema = p.emaLen === undefined ? [] : emaOf(b.map((x) => x.c), p.emaLen);
  const warmup = p.again ? 0 : p.emaLen === undefined ? ORB_WARMUP : 200;
  const from = at(p.from), to = from + p.minutes, tf = tfMs / 60_000;
  const days: OrbBreakDay[] = [], trades: Trade[] = [], vwap: number[] = [];
  const vFrom = p.vwapFrom === undefined ? NaN : at(p.vwapFrom);
  let pv = 0, vol = 0;
  let id = NaN, hi = NaN, lo = NaN, cut = false;
  let day: OrbBreakDay | undefined;
  /** The open trade ends on this bar; its close can already open the next one. */
  let busy = -1;
  /** The bar whose close ends the session's trades: the one that reaches the closing time, or the last one before a gap. */
  const lastBar = (i: number, d: number): number => {
    if (p.flat === undefined) return Infinity;
    for (let k = i + 1; k < b.length; k++) {
      const [dk, mk] = session(b[k].t);
      if (dk !== d) return k - 1;
      if (mk + tf >= at(p.flat)) return k;
    }
    return Infinity;
  };
  for (let i = 0; i < b.length; i++) {
    const x = b[i];
    const [d, m] = session(x.t);
    if (d !== id) {
      id = d;
      hi = lo = NaN;
      cut = false;
      day = undefined;
      pv = vol = 0;
    }
    if (p.vwapFrom !== undefined) {
      if (m >= vFrom) {
        pv += ((x.h + x.l + x.c) / 3) * x.v;
        vol += x.v;
      }
      vwap.push(vol > 0 ? pv / vol : NaN);
    }
    if (m >= from && m < to) {
      // The history starts inside this range: its real high and low are unknown.
      if (i === 0 && m > from) cut = true;
      hi = Number.isFinite(hi) ? Math.max(hi, x.h) : x.h;
      lo = Number.isFinite(lo) ? Math.min(lo, x.l) : x.l;
    }
    if (m < to || !Number.isFinite(hi) || cut || (p.again && weekend(d))) continue;
    if (!day) days.push((day = { from: i, to: i, hi, lo, long: false, short: false, entries: 0 }));
    day.to = i;
    const dir = x.c > hi ? 1 : x.c < lo ? -1 : 0;
    if (!dir || !open(p, m, tf) || (p.adxMin !== undefined && !(adx[i] > p.adxMin)) || (p.vwapFrom !== undefined && !((x.c - vwap[i]) * dir > 0)) || (p.emaLen !== undefined && !((x.c - ema[i]) * dir > 0))) continue;
    const side = dir === 1 ? 'long' : 'short';
    if (p.again) {
      const before = b[i - 1].c;
      if (i <= busy || (dir === 1 ? before > hi : before < lo)) continue;
    } else {
      if (day[side]) continue;
      day[side] = true;
    }
    if (i < warmup || (p.perDay > 0 && day.entries >= p.perDay)) continue;
    const stop = dir === 1 ? lo : hi, target = x.c + (x.c - stop) * p.rr;
    if (!(stop > 0 && target > 0)) continue;
    day.entries++;
    if (i < busy) continue;
    const t: Trade = { i, dir, entry: x.c, stop, target, ...followTrade(b, i, dir, x.c, stop, target, lastBar(i, d)) };
    trades.push(t);
    busy = t.exitI ?? Infinity;
  }
  return { days, trades, adx, vwap, ema };
}

/** What the newest session still waits for. `near` = price is beyond the range on a side not used yet, and a filter holds it back. */
export function orbBreakState(b: readonly Bar[], r: OrbBreakResult, p: OrbBreakParams, tfMs: number): { day?: OrbBreakDay; adx: number; near: 1 | -1 | 0; text: string } {
  const li = b.length - 1, adx = r.adx[li] ?? NaN, last = r.days[r.days.length - 1];
  const day = last?.to === li ? last : undefined;
  if (!day) return { adx, near: 0, text: p.again && weekend(session(b[li].t)[0]) ? 'no trades at the weekend' : 'waits for a complete opening range' };
  if ((day.long && day.short) || (p.perDay > 0 && day.entries >= p.perDay)) return { day, adx, near: 0, text: 'done for this session' };
  // The next bar is the one that could enter.
  const [, m] = session(b[li].t), tf = tfMs / 60_000;
  if (!open(p, m + tf, tf)) return { day, adx, near: 0, text: p.hours && m + (p.again ? 2 : 1) * tf < at(p.first!) ? `no entries before ${clock(p.first!)}` : 'no more entries this session' };
  const c = b[li].c, side = c > day.hi ? 1 : c < day.lo ? -1 : 0;
  if (side && p.again) return { day, adx, near: 0, text: 'beyond the range, needs a close back inside first' };
  if (side && !(side === 1 ? day.long : day.short) && p.adxMin !== undefined) return { day, adx, near: side, text: `beyond the range, waits for the ADX above ${p.adxMin}` };
  if (side && !(side === 1 ? day.long : day.short) && p.vwapFrom !== undefined) return { day, adx, near: side, text: `beyond the range, waits for the ${side === 1 ? 'upper' : 'lower'} side of the VWAP` };
  if (side && !(side === 1 ? day.long : day.short) && p.emaLen !== undefined) return { day, adx, near: side, text: `beyond the range, waits for a close ${side === 1 ? 'above' : 'below'} the EMA ${p.emaLen}` };
  return { day, adx, near: 0, text: day.long ? 'waits for a close below the range' : day.short ? 'waits for a close above the range' : 'waits for a close beyond the range' };
}
