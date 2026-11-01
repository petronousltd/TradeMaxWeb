/**
 * Per-call series cache for the indicator detectors. One Series wraps the last MAX_BARS closed bars of a
 * SetupContext and memoises every indicator by key, so the ~60 detectors that run on the same bar close
 * share one computation of EMA(21), ATR(14), RSI(14), … (keyed on the bars array + its last bar, so a
 * pushed/replaced bar invalidates it). Nothing here ever reads ctx.forming.
 */
import { atr as libAtr, dmi as libDmi, ema, Ohlcv, rsi as libRsi, sma, stdev, trueRange } from '../../../indicators/library';
import { SBar } from '../../types';
import { pivotTrack, rollMax, rollMin } from './math';

/** Bars kept per computation: enough for SMA200 / 252-bar highs plus warm-up, small enough for O(n) per close. */
export const MAX_BARS = 750;

export class Series {
  readonly n: number;
  readonly t: number[];
  readonly o: number[];
  readonly h: number[];
  readonly l: number[];
  readonly c: number[];
  readonly v: number[];
  readonly d: Ohlcv;
  readonly hasVolume: boolean;
  private readonly memo = new Map<string, unknown>();

  constructor(bars: readonly SBar[]) {
    const start = Math.max(0, bars.length - MAX_BARS);
    const n = bars.length - start;
    this.n = n;
    const t = new Array<number>(n);
    const o = new Array<number>(n);
    const h = new Array<number>(n);
    const l = new Array<number>(n);
    const c = new Array<number>(n);
    const v = new Array<number>(n);
    const dl = new Array<number>(n);
    let vol = 0;
    for (let i = 0; i < n; i++) {
      const b = bars[start + i];
      t[i] = b.t;
      o[i] = b.o;
      h[i] = b.h;
      l[i] = b.l;
      c[i] = b.c;
      v[i] = b.v || 0;
      dl[i] = b.delta ?? 0;
      vol += v[i];
    }
    this.t = t;
    this.o = o;
    this.h = h;
    this.l = l;
    this.c = c;
    this.v = v;
    this.hasVolume = vol > 0;
    this.d = { time: t, open: o, high: h, low: l, close: c, volume: v, delta: dl };
  }

  /** Memoise an arbitrary computation under `key` (include every parameter in the key). */
  get<T>(key: string, f: () => T): T {
    let x = this.memo.get(key) as T | undefined;
    if (x === undefined) {
      x = f();
      this.memo.set(key, x);
    }
    return x;
  }

  ema(len: number, src: 'c' | 'h' | 'l' = 'c'): number[] {
    return this.get(`ema:${src}:${len}`, () => ema(this[src], len));
  }
  sma(len: number, src: 'c' | 'h' | 'l' | 'v' = 'c'): number[] {
    return this.get(`sma:${src}:${len}`, () => sma(this[src], len));
  }
  atr(len = 14): number[] {
    return this.get(`atr:${len}`, () => libAtr(this.d, len));
  }
  tr(): number[] {
    return this.get('tr', () => trueRange(this.d, true));
  }
  rsi(len = 14): number[] {
    return this.get(`rsi:${len}`, () => libRsi(this.c, len));
  }
  dmi(len = 14): { plus: number[]; minus: number[]; adx: number[] } {
    return this.get(`dmi:${len}`, () => libDmi(this.d, len, len));
  }
  hh(len: number, src: 'h' | 'c' = 'h'): number[] {
    return this.get(`hh:${src}:${len}`, () => rollMax(this[src], len));
  }
  ll(len: number, src: 'l' | 'c' = 'l'): number[] {
    return this.get(`ll:${src}:${len}`, () => rollMin(this[src], len));
  }
  macd(fast = 12, slow = 26, sig = 9): { macd: number[]; signal: number[]; hist: number[] } {
    return this.get(`macd:${fast}:${slow}:${sig}`, () => {
      const f = ema(this.c, fast);
      const s = ema(this.c, slow);
      const macd = f.map((x, i) => x - s[i]);
      const signal = ema(macd, sig);
      return { macd, signal, hist: macd.map((x, i) => x - signal[i]) };
    });
  }
  bb(len = 20, mult = 2): { basis: number[]; upper: number[]; lower: number[]; width: number[] } {
    return this.get(`bb:${len}:${mult}`, () => {
      const basis = sma(this.c, len);
      const sd = stdev(this.c, len);
      const upper = basis.map((b, i) => b + mult * sd[i]);
      const lower = basis.map((b, i) => b - mult * sd[i]);
      return { basis, upper, lower, width: basis.map((b, i) => (b !== 0 ? (upper[i] - lower[i]) / b : NaN)) };
    });
  }
  keltner(len = 20, mult = 1.5, atrLen = len): { basis: number[]; upper: number[]; lower: number[] } {
    return this.get(`kc:${len}:${mult}:${atrLen}`, () => {
      const basis = ema(this.c, len);
      const a = this.atr(atrLen);
      return { basis, upper: basis.map((b, i) => b + mult * a[i]), lower: basis.map((b, i) => b - mult * a[i]) };
    });
  }
  /** Latest two confirmed pivot highs / lows as of each bar (strength left/right). */
  pivH(left = 3, right = left): { p1: Int32Array; p2: Int32Array } {
    return this.get(`pivH:${left}:${right}`, () => pivotTrack(this.h, left, right, true));
  }
  pivL(left = 3, right = left): { p1: Int32Array; p2: Int32Array } {
    return this.get(`pivL:${left}:${right}`, () => pivotTrack(this.l, left, right, false));
  }
  /** All confirmed pivot highs (idx) — sorted ascending — for structure targets. */
  pivotList(left = 3, right = left): { hi: number[]; lo: number[] } {
    return this.get(`pivList:${left}:${right}`, () => {
      const hi: number[] = [];
      const lo: number[] = [];
      const ph = this.pivH(left, right).p1;
      const pl = this.pivL(left, right).p1;
      for (let i = 0; i < this.n; i++) {
        if (ph[i] >= 0 && (hi.length === 0 || hi[hi.length - 1] !== ph[i])) hi.push(ph[i]);
        if (pl[i] >= 0 && (lo.length === 0 || lo[lo.length - 1] !== pl[i])) lo.push(pl[i]);
      }
      return { hi, lo };
    });
  }
}

const cache = new WeakMap<readonly SBar[], { len: number; t: number; c: number; h: number; l: number; s: Series }>();

/** Shared Series for a bars array (re-built when the array grows or its last bar changes). */
export function seriesOf(bars: readonly SBar[]): Series {
  const last = bars[bars.length - 1];
  const hit = cache.get(bars);
  if (hit && last && hit.len === bars.length && hit.t === last.t && hit.c === last.c && hit.h === last.h && hit.l === last.l) return hit.s;
  const s = new Series(bars);
  if (last) cache.set(bars, { len: bars.length, t: last.t, c: last.c, h: last.h, l: last.l, s });
  return s;
}
