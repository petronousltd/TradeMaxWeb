/**
 * Candlestick confirmation patterns (bar i closed), for long (+1) or short (−1) entries:
 *  engulfing, hammer / shooting star (pin bar), morning / evening star, piercing / dark cloud,
 *  tweezer bottom / top, marubozu (strong full-body bar ≥ 1 ATR).
 * Returns the pattern name, or undefined. Pure functions on OHLC.
 */
export interface CBar {
  open: number;
  high: number;
  low: number;
  close: number;
}

export type CandleName = 'engulfing' | 'pin' | 'star' | 'piercing' | 'tweezer' | 'marubozu';
export const CANDLE_LABEL: Record<CandleName, [string, string]> = {
  engulfing: ['Bullish engulfing', 'Bearish engulfing'],
  pin: ['Hammer / pin bar', 'Shooting star / pin bar'],
  star: ['Morning star', 'Evening star'],
  piercing: ['Piercing line', 'Dark cloud cover'],
  tweezer: ['Tweezer bottom', 'Tweezer top'],
  marubozu: ['Bull marubozu', 'Bear marubozu'],
};
export const ALL_CANDLES: CandleName[] = ['engulfing', 'pin', 'star', 'piercing', 'tweezer', 'marubozu'];

const body = (b: CBar) => Math.abs(b.close - b.open);
const range = (b: CBar) => Math.max(1e-12, b.high - b.low);

/** Mirror a bar so that every test can be written for the long side. */
const flip = (b: CBar): CBar => ({ open: -b.open, high: -b.low, low: -b.high, close: -b.close });

function longPattern(b: CBar, p: CBar, pp: CBar | undefined, atr: number, allow: ReadonlySet<CandleName>): CandleName | undefined {
  const up = b.close > b.open;
  // Engulfing: up body covers the previous down body, body ≥ 0.3 ATR.
  if (allow.has('engulfing') && up && p.close < p.open && b.close >= p.open && b.open <= p.close && body(b) >= 0.3 * atr && body(b) > body(p)) return 'engulfing';
  // Hammer / bullish pin: lower wick ≥ 2× body and ≥ 55 % of the range, close in the upper third.
  const lw = Math.min(b.open, b.close) - b.low;
  if (allow.has('pin') && lw >= 2 * body(b) && lw >= 0.55 * range(b) && b.close >= b.low + 0.66 * range(b) && range(b) >= 0.5 * atr) return 'pin';
  // Morning star: big down bar, small body, then an up close past the first body's midpoint.
  if (allow.has('star') && pp && pp.close < pp.open && body(pp) >= 0.5 * atr && body(p) <= 0.35 * body(pp) && up && b.close >= (pp.open + pp.close) / 2) return 'star';
  // Piercing: after a down bar, opens at / below its close and closes above its midpoint (not engulfing).
  if (allow.has('piercing') && up && p.close < p.open && body(p) >= 0.4 * atr && b.open <= p.close && b.close > (p.open + p.close) / 2 && b.close < p.open) return 'piercing';
  // Tweezer bottom: equal lows (≤ 0.1 ATR), down then up bar.
  if (allow.has('tweezer') && up && p.close < p.open && Math.abs(b.low - p.low) <= 0.1 * atr && body(b) >= 0.25 * atr) return 'tweezer';
  // Marubozu: body ≥ 75 % of the range and range ≥ 1 ATR.
  if (allow.has('marubozu') && up && body(b) >= 0.75 * range(b) && range(b) >= atr) return 'marubozu';
  return undefined;
}

/** Candle confirmation for a trade of `side` on bar i. */
export function candleConfirm(bars: readonly CBar[], i: number, side: 1 | -1, atr: number, allow: ReadonlySet<CandleName> = new Set(ALL_CANDLES)): CandleName | undefined {
  if (i < 1 || !(atr > 0)) return undefined;
  const f = side === 1 ? (x: CBar) => x : flip;
  return longPattern(f(bars[i]), f(bars[i - 1]), i >= 2 ? f(bars[i - 2]) : undefined, atr, allow);
}
