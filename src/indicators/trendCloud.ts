/**
 * Trend Cloud — a filled cloud between a fast EMA and an ATR trailing stop (SuperTrend logic):
 *  - uptrend: green cloud under price, the stop trails up (never down) and a dot marks each bar the trend holds;
 *  - downtrend: red cloud over price, the stop trails down;
 *  - a flip (close through the stop) starts a new trend: a signal marker on that bar;
 *  - a strip along the bottom shows the slower bias per bar (close above / below the slow EMA): blue / red.
 * Signals only: nothing here places orders.
 */
export interface TCBar {
  /** Optional: without it the previous close stands in. */
  open?: number;
  high: number;
  low: number;
  close: number;
}

export interface TrendCloudParams {
  atrLen: number;
  mult: number;
  fast: number;
  slow: number;
}
export const DEFAULT_TC: TrendCloudParams = { atrLen: 10, mult: 2.5, fast: 9, slow: 50 };

export interface TrendCloudOut {
  /** Trailing stop per bar (NaN during warm-up). */
  stop: number[];
  /** +1 up, −1 down (0 warm-up). */
  dir: number[];
  fast: number[];
  slow: number[];
  /** Bars where the trend flipped (index list). */
  flips: number[];
}

function ema(v: readonly number[], n: number): number[] {
  const k = 2 / (n + 1);
  const out: number[] = [];
  let e = NaN;
  for (let i = 0; i < v.length; i++) {
    e = Number.isNaN(e) ? v[i] : e + k * (v[i] - e);
    out.push(e);
  }
  return out;
}

export function trendCloud(bars: readonly TCBar[], p: TrendCloudParams = DEFAULT_TC): TrendCloudOut {
  const n = bars.length;
  const stop = new Array<number>(n).fill(NaN);
  const dir = new Array<number>(n).fill(0);
  const closes = bars.map((b) => b.close);
  const fast = ema(closes, p.fast);
  const slow = ema(closes, p.slow);
  const flips: number[] = [];
  let atr = NaN;
  let up = NaN;
  let dn = NaN;
  let d = 0;
  for (let i = 0; i < n; i++) {
    const b = bars[i];
    const tr = i ? Math.max(b.high - b.low, Math.abs(b.high - bars[i - 1].close), Math.abs(b.low - bars[i - 1].close)) : b.high - b.low;
    atr = i < p.atrLen ? (Number.isNaN(atr) ? tr : atr + (tr - atr) / (i + 1)) : atr + (tr - atr) / p.atrLen;
    if (i < p.atrLen) continue;
    const mid = (b.high + b.low) / 2;
    const bu = mid - p.mult * atr;
    const bd = mid + p.mult * atr;
    const pc = bars[i - 1].close;
    up = !Number.isNaN(up) && pc > up ? Math.max(bu, up) : bu;
    dn = !Number.isNaN(dn) && pc < dn ? Math.min(bd, dn) : bd;
    const nd = d === 0 ? (b.close >= mid ? 1 : -1) : d === 1 ? (b.close < up ? -1 : 1) : b.close > dn ? 1 : -1;
    if (d !== 0 && nd !== d) flips.push(i);
    d = nd;
    dir[i] = d;
    stop[i] = d === 1 ? up : dn;
  }
  return { stop, dir, fast, slow, flips };
}

// ── Signal quality: chop filter, pullback entries, tested record ──

import { candleConfirm, type CBar } from './candlePatterns';

export interface TCSignalParams {
  /** Pullback entries need a candlestick confirmation (engulfing, pin bar, star, …) on the entry bar. */
  candle: boolean;
  /** Efficiency-ratio length (|net move| / sum of |moves|): 1 = straight line, ~0 = chop. */
  erLen: number;
  /** A flip is a real BUY / SELL only when ER ≥ this (else a weak flip: range, no label). */
  erMin: number;
  /** Also require the close on the slow-EMA side of the trade. */
  bias: boolean;
  /** Mark pullback entries (first dips into the cloud that close back out) after a real trend start. */
  pullbacks: boolean;
  /** Pullback entries per trend. */
  maxEntries: number;
  /** Target in R (risk = entry − trailing stop). */
  targetR: number;
  /** Bars allowed for the target before the trade counts as expired. */
  horizon: number;
}
export const DEFAULT_TC_SIG: TCSignalParams = { candle: true, erLen: 20, erMin: 0.3, bias: true, pullbacks: true, maxEntries: 2, targetR: 2, horizon: 60 };

export interface TCSignal {
  i: number;
  side: 1 | -1;
  kind: 'flip' | 'pullback';
  entry: number;
  stop: number;
  target: number;
  /** Tested on the bars after it: target first, stop first, expired at the horizon, or still open. */
  outcome: 'win' | 'loss' | 'expired' | 'open';
  /** Result in R (expired: the close at the horizon; open: the latest close). */
  r: number;
}

export function efficiencyRatio(closes: readonly number[], i: number, n: number): number {
  if (i < n) return 0;
  const net = Math.abs(closes[i] - closes[i - n]);
  let path = 0;
  for (let k = i - n + 1; k <= i; k++) path += Math.abs(closes[k] - closes[k - 1]);
  return path > 0 ? net / path : 0;
}

export function trendSignals(bars: readonly TCBar[], o: TrendCloudOut, p: TCSignalParams = DEFAULT_TC_SIG): { signals: TCSignal[]; weak: number[] } {
  const closes = bars.map((b) => b.close);
  // ATR(14) for the candle checks.
  const atr: number[] = [];
  for (let i = 0, a = NaN; i < bars.length; i++) {
    const b = bars[i];
    const tr = i ? Math.max(b.high - b.low, Math.abs(b.high - bars[i - 1].close), Math.abs(b.low - bars[i - 1].close)) : b.high - b.low;
    a = Number.isNaN(a) ? tr : a + (tr - a) / Math.min(14, i + 1);
    atr.push(a);
  }
  const hasOpen = bars.length > 0 && bars[0].open !== undefined;
  const signals: TCSignal[] = [];
  const weak: number[] = [];
  const flipSet = new Set(o.flips);
  let live = false; // inside a trend that started with a real signal
  let entries = 0;
  let touched = false;
  const make = (i: number, side: 1 | -1, kind: TCSignal['kind']) => {
    const entry = bars[i].close;
    const stop = o.stop[i];
    const risk = side === 1 ? entry - stop : stop - entry;
    if (!(risk > 0)) return;
    const target = entry + side * p.targetR * risk;
    let outcome: TCSignal['outcome'] = 'open';
    let r = (side * (closes[closes.length - 1] - entry)) / risk;
    for (let k = i + 1; k < bars.length && k <= i + p.horizon; k++) {
      // Stop checked first inside a bar (conservative when both are touched).
      if (side === 1 ? bars[k].low <= stop : bars[k].high >= stop) {
        outcome = 'loss';
        r = -1;
        break;
      }
      if (side === 1 ? bars[k].high >= target : bars[k].low <= target) {
        outcome = 'win';
        r = p.targetR;
        break;
      }
      if (k === i + p.horizon) {
        outcome = 'expired';
        r = (side * (bars[k].close - entry)) / risk;
      }
    }
    signals.push({ i, side, kind, entry, stop, target, outcome, r });
  };
  for (let i = 1; i < bars.length; i++) {
    const d = o.dir[i] as 1 | -1 | 0;
    if (!d) continue;
    if (flipSet.has(i)) {
      const er = efficiencyRatio(closes, i, p.erLen);
      const okBias = !p.bias || (d === 1 ? bars[i].close >= o.slow[i] : bars[i].close <= o.slow[i]);
      live = er >= p.erMin && okBias;
      entries = 0;
      touched = false;
      if (live) make(i, d, 'flip');
      else weak.push(i);
      continue;
    }
    // A range (weak or no flip) that turns into a trend: signal the trend start when it proves itself (ER + bias).
    if (!live) {
      const er = efficiencyRatio(closes, i, p.erLen);
      live = er >= p.erMin && (!p.bias || (d === 1 ? bars[i].close >= o.slow[i] : bars[i].close <= o.slow[i]));
      if (live) make(i, d, 'flip');
      continue;
    }
    if (!p.pullbacks || entries >= p.maxEntries) continue;
    const b = bars[i];
    // A dip that comes within 20 % of the cloud width of the fast EMA (or into the cloud) counts as a pullback.
    const zone = o.fast[i] + d * 0.2 * Math.abs(o.fast[i] - o.stop[i]);
    if (d === 1 ? b.low <= zone : b.high >= zone) touched = true;
    if (touched && (d === 1 ? b.close > o.fast[i] && b.close > (b.open ?? bars[i - 1].close) : b.close < o.fast[i] && b.close < (b.open ?? bars[i - 1].close))) {
      if (p.candle && hasOpen && !candleConfirm(bars as readonly CBar[], i, d, atr[i])) continue;
      make(i, d, 'pullback');
      entries++;
      touched = false;
    }
  }
  return { signals, weak };
}
