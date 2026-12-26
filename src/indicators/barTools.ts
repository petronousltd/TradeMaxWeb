/** Small helpers shared by the ported chart tools: closed higher-timeframe candles and following a trade to its exit. */
import { tfBucketStart, tfNextStart } from '../core/timeframes';
import { nyOffsetMs } from './ebpSuite';

export interface Bar {
  t: number;
  o: number;
  h: number;
  l: number;
  c: number;
  v: number;
}

export interface HtfCandle {
  /** Chart bars inside it (inclusive). */
  from: number;
  to: number;
  o: number;
  h: number;
  l: number;
  c: number;
  v: number;
  /** The chart starts inside this candle: its range is not complete. */
  cut: boolean;
}
/** Higher-timeframe candles built from chart bars; `done[i]` = how many had closed by the close of bar i. */
export function htfCandles(b: readonly Bar[], tfMs: number, htf: number): { candles: HtfCandle[]; done: number[] } {
  const candles: HtfCandle[] = [];
  const done: number[] = [];
  let start = NaN;
  for (let i = 0; i < b.length; i++) {
    const x = b[i];
    const s = tfBucketStart(x.t, htf);
    if (s !== start) candles.push({ from: i, to: i, o: x.o, h: x.h, l: x.l, c: x.c, v: x.v, cut: i === 0 && x.t > s });
    else {
      const k = candles[candles.length - 1];
      [k.to, k.h, k.l, k.c, k.v] = [i, Math.max(k.h, x.h), Math.min(k.l, x.l), x.c, k.v + x.v];
    }
    start = s;
    done.push(candles.length - (x.t + tfMs >= tfNextStart(x.t, htf) ? 0 : 1));
  }
  return { candles, done };
}

export interface Exit {
  exitI?: number;
  win?: boolean;
  /** Result in units of the stop distance. */
  r?: number;
  /** Closed by `until`, not by the stop or target. */
  timed?: boolean;
}
/** Follows a trade opened at the close of bar i, from the next bar on. The stop counts first; `until` = bar whose close ends it. */
export function followTrade(b: readonly Bar[], i: number, dir: 1 | -1, entry: number, stop: number, target: number, until = Infinity): Exit {
  const risk = Math.abs(entry - stop);
  for (let k = i + 1; k < b.length; k++) {
    const x = b[k];
    if (dir === 1 ? x.l <= stop : x.h >= stop) return { exitI: k, win: false, r: -1 };
    if (dir === 1 ? x.h >= target : x.l <= target) return { exitI: k, win: true, r: Math.abs(target - entry) / risk };
    if (k >= until) {
      const r = ((x.c - entry) * dir) / risk;
      return { exitI: k, win: r > 0, r, timed: true };
    }
  }
  return {};
}

/** Minutes since midnight and the day number, New York time. */
export const nyMinute = (t: number): number => ((((t + nyOffsetMs(t)) % 86_400_000) + 86_400_000) % 86_400_000) / 60_000;
export const nyDay = (t: number): number => Math.floor((t + nyOffsetMs(t)) / 86_400_000);

/** "1600" → minutes since midnight. */
export const hhmm = (s: string): number => Number(s.slice(0, 2)) * 60 + Number(s.slice(2));
/** Number of the New York day that starts at minute `from`: it goes up by one when that time is reached. */
export const slotOf = (t: number, from: number): number => nyDay(t) - (nyMinute(t) < from ? 1 : 0);

/** The pivot confirmed at index i (`len` bars before its extreme and `right` after it), or NaN. dir 1 = high, −1 = low; of equal extremes the last one counts. */
export function pivotAt(v: readonly number[], i: number, len: number, dir: 1 | -1, right = len): number {
  const m = i - right;
  if (m < len) return NaN;
  for (let k = 1; k <= right; k++) if (v[m + k] * dir >= v[m] * dir) return NaN;
  for (let k = 1; k <= len; k++) if (v[m - k] * dir > v[m] * dir) return NaN;
  return v[m];
}

export interface Trade extends Exit {
  i: number;
  dir: 1 | -1;
  entry: number;
  stop: number;
  target: number;
}
export interface Signal {
  i: number;
  dir: 1 | -1;
}
/** A record for signals without exits of their own: stop in ATRs, target × risk, closed at the next opposite signal. */
export function signalTrades(b: readonly Bar[], signals: readonly Signal[], a: readonly number[], sl: number, rr: number): Trade[] {
  const out: Trade[] = [];
  const next = { 1: Infinity, [-1]: Infinity };
  for (let k = signals.length - 1; k >= 0; k--) {
    const { i, dir } = signals[k];
    const risk = a[i] * sl;
    if (risk > 0) {
      const t = { i, dir, entry: b[i].c, stop: b[i].c - dir * risk, target: b[i].c + dir * risk * rr };
      out.push({ ...t, ...followTrade(b, i, dir, t.entry, t.stop, t.target, next[dir === 1 ? -1 : 1]) });
    }
    next[dir] = i;
  }
  return out.reverse();
}

/** True inside "HHMM-HHMM" New York time. */
export function inHours(hours: string): (t: number) => boolean {
  const [from, to] = hours.split('-').map((x) => Number(x.slice(0, 2)) * 60 + Number(x.slice(2)));
  return (t) => {
    const m = nyMinute(t);
    return from <= to ? m >= from && m < to : m >= from || m < to;
  };
}
