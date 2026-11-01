import { findPivots } from './swings';
import { FootprintBar } from './types';

export interface DeltaCandle {
  open: number;
  high: number;
  low: number;
  close: number;
}

/**
 * Cumulative delta as candles:
 *   open_i  = CVD_{i−1}
 *   close_i = CVD_{i−1} + delta_i
 *   high_i  = CVD_{i−1} + maxDelta_i,  low_i = CVD_{i−1} + minDelta_i
 * `isNewSession(i)` resets the running total at session boundaries (optional).
 */
export function cumulativeDelta(bars: FootprintBar[], isNewSession?: (i: number) => boolean): DeltaCandle[] {
  const out: DeltaCandle[] = [];
  let cum = 0;
  bars.forEach((b, i) => {
    if (i > 0 && isNewSession?.(i)) cum = 0;
    out.push({ open: cum, high: cum + b.maxDelta, low: cum + b.minDelta, close: cum + b.delta });
    cum += b.delta;
  });
  return out;
}

export interface Divergence {
  kind: 'bullish' | 'bearish';
  /** The two swing indexes being compared (earlier, later). */
  from: number;
  to: number;
  /** Bar index at which the divergence became knowable (pivot confirmation). */
  confirmedAt: number;
}

/**
 * Swing divergence between price and cumulative delta:
 *   bearish: price higher high, CVD lower high  → buyers' aggression is fading into the high
 *   bullish: price lower low,  CVD higher low   → sellers' aggression is fading into the low
 */
export function deltaDivergences(bars: FootprintBar[], cvd: DeltaCandle[], strength = 3): Divergence[] {
  const highs = bars.map((b) => b.high);
  const lows = bars.map((b) => b.low);
  const pivots = findPivots(highs, lows, strength);
  const out: Divergence[] = [];
  let lastHigh: number | undefined;
  let lastLow: number | undefined;
  for (const p of pivots) {
    if (p.kind === 'high') {
      if (lastHigh !== undefined && highs[p.index] > highs[lastHigh] && cvd[p.index].high < cvd[lastHigh].high)
        out.push({ kind: 'bearish', from: lastHigh, to: p.index, confirmedAt: p.index + strength });
      lastHigh = p.index;
    } else {
      if (lastLow !== undefined && lows[p.index] < lows[lastLow] && cvd[p.index].low > cvd[lastLow].low)
        out.push({ kind: 'bullish', from: lastLow, to: p.index, confirmedAt: p.index + strength });
      lastLow = p.index;
    }
  }
  return out;
}

/**
 * Single-bar delta divergence: the bar closes against its own delta
 * (up-close with net selling, or down-close with net buying) — effort without result.
 * `minDeltaRatio` is |delta| / volume, to ignore near-zero deltas.
 */
export function barDeltaDivergence(bar: FootprintBar, minDeltaRatio = 0.1): 'bullish' | 'bearish' | undefined {
  if (bar.volume <= 0 || Math.abs(bar.delta) / bar.volume < minDeltaRatio) return undefined;
  if (bar.close > bar.open && bar.delta < 0) return 'bullish';
  if (bar.close < bar.open && bar.delta > 0) return 'bearish';
  return undefined;
}
