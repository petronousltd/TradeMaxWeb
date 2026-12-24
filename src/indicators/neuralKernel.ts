/**
 * Neural Kernel Bands: port of the user's Pine v6 script. A kernel-weighted average of the last closes (it only looks
 * back, so it never repaints) whose bandwidth widens with volatility, bands from the residuals' deviation, a state that
 * flips when price closes outside the opposite band, and slope divergences. The script has no exits: the stop, target
 * and exit on the opposite flip that make its record are this app's addition. Closed bars only. Pure and DOM-free.
 */
import { type Bar, type Exit, followTrade } from './barTools';
import { atr, ema, stdev } from './library';

export type NkKernel = 'Gaussian' | 'Epanechnikov' | 'Tricube';
export type NkSource = 'close' | 'open' | 'high' | 'low' | 'hl2' | 'hlc3' | 'ohlc4';
export interface NkParams {
  kernel: NkKernel;
  look: number;
  h: number;
  src: NkSource;
  atrLen: number;
  atrFactor: number;
  jump: number;
  sigLen: number;
  sigSmooth: number;
  mult: number;
  divLook: number;
  divFrac: number;
  divCool: number;
  /** Record: stop and target × ATR. */
  sl: number;
  tp: number;
}
export const NK_DEFAULTS: NkParams = { kernel: 'Gaussian', look: 50, h: 8, src: 'close', atrLen: 14, atrFactor: 25, jump: 0.25, sigLen: 100, sigSmooth: 20, mult: 2, divLook: 20, divFrac: 0.15, divCool: 10, sl: 2, tp: 4 };
export interface NkTrade extends Exit {
  i: number;
  dir: 1 | -1;
  entry: number;
  stop: number;
  target: number;
}
export interface NkResult {
  src: number[];
  mid: number[];
  upper: number[];
  lower: number[];
  /** 1 bullish, −1 bearish, 0 before the first close outside a band. */
  state: number[];
  divs: Array<{ i: number; dir: 1 | -1 }>;
  /** Bars where the bandwidth jumped. */
  jumps: number[];
  trades: NkTrade[];
}

const SOURCES: Record<NkSource, (x: Bar) => number> = {
  close: (x) => x.c, open: (x) => x.o, high: (x) => x.h, low: (x) => x.l,
  hl2: (x) => (x.h + x.l) / 2, hlc3: (x) => (x.h + x.l + x.c) / 3, ohlc4: (x) => (x.o + x.h + x.l + x.c) / 4,
};
export function kernelWeight(u: number, h: number, k: NkKernel): number {
  if (k === 'Gaussian') return Math.exp(-(u * u) / (2 * h * h));
  const r = Math.abs(u / h);
  if (r >= 1) return 0;
  return k === 'Epanechnikov' ? 1 - r * r : (1 - r ** 3) ** 3;
}

export function runNeuralKernel(b: readonly Bar[], p: NkParams): NkResult {
  const n = b.length;
  const src = b.map(SOURCES[p.src]);
  const a = atr({ open: b.map((x) => x.o), high: b.map((x) => x.h), low: b.map((x) => x.l), close: b.map((x) => x.c), volume: [], delta: [], time: [] }, p.atrLen);
  const h = b.map((x, i) => p.h * (1 + (a[i] / x.c) * p.atrFactor));
  const mid = new Array<number>(n).fill(NaN);
  for (let i = p.look - 1; i < n; i++) {
    if (!(h[i] > 0)) continue;
    let w = 0, s = 0;
    for (let k = 0; k < p.look; k++) {
      const q = kernelWeight(k, h[i], p.kernel);
      if (!q) break; // the weights only fall with distance
      w += q;
      s += q * src[i - k];
    }
    mid[i] = s / w;
  }
  const width = ema(stdev(src.map((x, i) => x - mid[i]), p.sigLen), p.sigSmooth).map((x) => x * p.mult);
  const out: NkResult = { src, mid, upper: mid.map((m, i) => m + width[i]), lower: mid.map((m, i) => m - width[i]), state: [], divs: [], jumps: [], trades: [] };
  const flips: Array<{ i: number; dir: 1 | -1 }> = [];
  let state = 0, lastDiv = 0;
  for (let i = 0; i < n; i++) {
    const c = b[i].c;
    const now = c > out.upper[i] ? 1 : c < out.lower[i] ? -1 : state;
    if (now !== state) flips.push({ i, dir: now as 1 | -1 });
    out.state.push((state = now));
    if (i && Math.abs(h[i] - h[i - 1]) / h[i - 1] > p.jump) out.jumps.push(i);
    const j = i - p.divLook;
    if (j < 0) continue;
    const ps = (src[i] - src[j]) / p.divLook, ks = (mid[i] - mid[j]) / p.divLook;
    if (ps * ks < 0 && Math.min(Math.abs(ps), Math.abs(ks)) > a[i] * p.divFrac && i - lastDiv > p.divCool) {
      out.divs.push({ i, dir: ks > 0 ? 1 : -1 });
      lastDiv = i;
    }
  }
  out.trades = flips.map(({ i, dir }, k) => {
    const entry = b[i].c, stop = entry - dir * p.sl * a[i], target = entry + dir * p.tp * a[i];
    return { i, dir, entry, stop, target, ...followTrade(b, i, dir, entry, stop, target, flips[k + 1]?.i) };
  });
  return out;
}
