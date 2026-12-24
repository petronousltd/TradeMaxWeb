/**
 * Directional Dots: port of the user's Pine v6 script. A dot when price, three EMAs and smoothed RSI momentum line up,
 * once per direction; caution dots when price is stretched or volatility is squeezed; sweeps of the last swing; zones at
 * the newest swings. The script has no exits: the record's stop and target are this app's addition. Closed bars only.
 * Pure and DOM-free.
 */
import { type Bar, pivotAt, type Signal, signalTrades, type Trade } from './barTools';
import { atr, ema, rsi, sma, stdev } from './library';

export interface DdParams {
  fast: number;
  mid: number;
  slow: number;
  rsi: number;
  smooth: number;
  left: number;
  right: number;
  sl: number;
  rr: number;
}
export const DD_DEFAULTS: DdParams = { fast: 21, mid: 50, slow: 200, rsi: 14, smooth: 5, left: 5, right: 5, sl: 2, rr: 2 };
export type Stack = 1 | -1 | 0;
/** 1 = close over fast over mid over slow, −1 = the reverse. */
export const emaStack = (b: readonly Bar[], lens: readonly [number, number, number]): { e: number[][]; stack: Stack[] } => {
  const c = b.map((x) => x.c);
  const e = lens.map((n) => ema(c, n));
  return { e, stack: c.map((x, i) => (x > e[0][i] && e[0][i] > e[1][i] && e[1][i] > e[2][i] ? 1 : x < e[0][i] && e[0][i] < e[1][i] && e[1][i] < e[2][i] ? -1 : 0)) };
};
export interface DdResult {
  e: number[][];
  stack: Stack[];
  mom: number[];
  caution: boolean[];
  sweeps: Signal[];
  zones: Array<Signal & { p: number; half: number }>;
  trades: Trade[];
}

export function runDirectionalDots(b: readonly Bar[], p: DdParams): DdResult {
  const c = b.map((x) => x.c), h = b.map((x) => x.h), l = b.map((x) => x.l);
  const { e, stack } = emaStack(b, [p.fast, p.mid, p.slow]);
  const mom = ema(rsi(c, p.rsi).map((x) => x - 50), p.smooth);
  const a = atr({ open: b.map((x) => x.o), high: h, low: l, close: c, volume: [], delta: [], time: [] }, 14);
  const width = stdev(c, 20).map((x, i) => x / c[i]), usual = sma(width, 100);
  const out: DdResult = { e, stack, mom, caution: [], sweeps: [], zones: [], trades: [] };
  const signals: Signal[] = [];
  let hi = NaN, lo = NaN;
  for (let i = 0; i < b.length; i++) {
    const s = stack[i];
    if (s && mom[i] * s > 0 && (mom[i] - mom[i - 1]) * s > 0 && signals[signals.length - 1]?.dir !== s) signals.push({ i, dir: s });
    out.caution.push(Math.abs(c[i] - e[0][i]) > a[i] * 2.5 || (usual[i] > 0 && width[i] < usual[i] * 0.6));
    for (const dir of [1, -1] as const) {
      const px = pivotAt(dir === 1 ? h : l, i, p.left, dir, p.right);
      if (!Number.isFinite(px)) continue;
      if (dir === 1) hi = px;
      else lo = px;
      out.zones.push({ i: i - p.right, dir, p: px, half: a[i] * 0.1 });
    }
    if (l[i] < lo && c[i] > lo) out.sweeps.push({ i, dir: 1 });
    if (h[i] > hi && c[i] < hi) out.sweeps.push({ i, dir: -1 });
  }
  out.trades = signalTrades(b, signals, a, p.sl, p.rr);
  return out;
}
