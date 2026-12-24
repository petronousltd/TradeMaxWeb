/** Shared by the two draw-on-liquidity tools: previous day levels and a higher-timeframe bias per chart bar. */
import { sessionStart } from '../analysis/ivWalls';
import { tfNextStart } from '../core/timeframes';
import { type Bar, pivotAt } from './barTools';
import { nyOffsetMs } from './ebpSuite';
import { ema } from './library';

export interface DayLevels {
  /** High and low of the last full trading day, and the current day's open. */
  hi: number;
  lo: number;
  open: number;
}
export function dayLevels(b: readonly Bar[], day: 'utc' | 'cme'): DayLevels[] {
  const out: DayLevels[] = [];
  let key = NaN, h = NaN, l = NaN, whole = false;
  let cur: DayLevels = { hi: NaN, lo: NaN, open: NaN };
  for (const x of b) {
    const k = sessionStart(x.t, day, nyOffsetMs);
    if (k !== key) {
      // The chart's first day is used only when its first bar is there.
      cur = { hi: whole ? h : NaN, lo: whole ? l : NaN, open: x.o };
      whole = out.length > 0 || x.t === k;
      key = k;
      h = x.h;
      l = x.l;
    } else {
      h = Math.max(h, x.h);
      l = Math.min(l, x.l);
    }
    out.push(cur);
  }
  return out;
}

export type Bias = 1 | -1 | 0;
/** Close against its EMA. */
export const emaBias = (h: readonly Bar[], len = 50): Bias[] => {
  const c = h.map((x) => x.c), e = ema(c, len);
  return c.map((x, i) => (x > e[i] ? 1 : x < e[i] ? -1 : 0));
};
/** The last close beyond a 2-bar pivot. */
export const pivotBias = (b: readonly Bar[]): Bias[] => {
  const h = b.map((x) => x.h), l = b.map((x) => x.l);
  let hi = NaN, lo = NaN, now: Bias = 0;
  return b.map((x, i) => {
    const ph = pivotAt(h, i, 2, 1), pl = pivotAt(l, i, 2, -1);
    if (Number.isFinite(ph)) hi = ph;
    if (Number.isFinite(pl)) lo = pl;
    if (x.c > hi) now = 1;
    if (x.c < lo) now = -1;
    return now;
  });
};
/** For each chart bar, the value of the last higher candle that had closed when the bar opened. */
export function lastClosed<T>(b: readonly Bar[], higher: readonly Bar[], tf: number, v: readonly T[], none: T): T[] {
  let k = -1;
  return b.map((x) => {
    while (k + 1 < higher.length && tfNextStart(higher[k + 1].t, tf) <= x.t) k++;
    return k < 0 ? none : v[k];
  });
}
export const biasPerBar = (b: readonly Bar[], higher: readonly Bar[], tf: number, bias: readonly Bias[]): Bias[] => lastClosed<Bias>(b, higher, tf, bias, 0);
