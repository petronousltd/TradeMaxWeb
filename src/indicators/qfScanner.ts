/**
 * Quantum Flow Scanner: port of the user's Pine v6 script of that name.
 *  - Detection: EMA fast crosses EMA slow with the close on the same side of the midline (EMA of hlc3).
 *  - Bands: midline ± ATR × distance. Strength 25–92 %: the mean of eight factors (volatility, rising-EMA cluster,
 *    distance from the midline, trend age, higher timeframe, volume, candle body, place in the recent range).
 *  - Record: every detection is followed to a fixed stop or target; several can run at once; the stop counts first.
 * The higher timeframe is built from the chart's own bars and used once its bar has closed. Strength is a score, not a
 * probability. Closed bars only. Pure and DOM-free. (The script's `patternScore` is computed but never used: left out.)
 */
import { TF_MONTH, TF_WEEK } from '../core/timeframes';
import { type Bar, type Exit, followTrade, htfCandles } from './barTools';
import { atr, ema, highest, lowest, sma } from './library';

export interface QfParams {
  fast: number;
  slow: number;
  pattern: number;
  atrLen: number;
  dist: number;
  cluster: number;
  /** Higher timeframe in ms; 0 = auto (4 × the chart, at most 4 hours; then a week; then a month). */
  htf: number;
  sl: number;
  tp: number;
  /** Stop and target in price points or in ATR at the detection. */
  unit: 'points' | 'atr';
}
export const QF_DEFAULTS: QfParams = { fast: 9, slow: 21, pattern: 14, atrLen: 14, dist: 2.5, cluster: 5, htf: 0, sl: 10, tp: 20, unit: 'points' };

export interface QfTrade extends Exit {
  i: number;
  dir: 1 | -1;
  strength: number;
  entry: number;
  stop: number;
  target: number;
}
export interface QfResult {
  mid: number[];
  upper: number[];
  lower: number[];
  up: boolean[];
  atr: number[];
  trades: QfTrade[];
}

const MIN = 60_000, DAY = 86_400_000;
export function qfHtf(tfMs: number, set = 0): number {
  if (set) return set;
  if (tfMs < MIN) return 5 * MIN;
  if (tfMs < DAY) return Math.min(tfMs * 4, 240 * MIN);
  return tfMs === DAY ? TF_WEEK : TF_MONTH;
}

/** Per chart bar: is the last CLOSED higher-timeframe bar's fast EMA above its slow EMA? */
function htfUp(b: readonly Bar[], p: QfParams, tfMs: number): boolean[] {
  const { candles, done } = htfCandles(b, tfMs, Math.max(qfHtf(tfMs, p.htf), tfMs));
  const closes = candles.map((k) => k.c);
  const f = ema(closes, p.fast), s = ema(closes, p.slow);
  return done.map((n) => f[n - 1] > s[n - 1]);
}

export function runQfScanner(b: readonly Bar[], p: QfParams, tfMs: number): QfResult {
  const c = b.map((x) => x.c), h = b.map((x) => x.h), l = b.map((x) => x.l), v = b.map((x) => x.v);
  const fast = ema(c, p.fast), slow = ema(c, p.slow);
  const mid = ema(b.map((x) => (x.h + x.l + x.c) / 3), p.slow);
  const a = atr({ open: b.map((x) => x.o), high: h, low: l, close: c, volume: v, delta: [], time: b.map((x) => x.t) }, p.atrLen);
  const aAvg = sma(a, 50), vAvg = sma(v, 20);
  const hh = highest(h, p.pattern), ll = lowest(l, p.pattern);
  const higher = htfUp(b, p, tfMs);
  const width = a.map((x) => x * p.dist);
  const out: QfResult = { mid, upper: mid.map((m, i) => m + width[i]), lower: mid.map((m, i) => m - width[i]), up: c.map((_, i) => fast[i] > slow[i]), atr: a, trades: [] };

  for (let i = 1; i < b.length; i++) {
    const x = b[i];
    const dir = fast[i] > slow[i] && fast[i - 1] <= slow[i - 1] ? 1 : fast[i] < slow[i] && fast[i - 1] >= slow[i - 1] ? -1 : 0;
    if (!dir || !((x.c - mid[i]) * dir > 0)) continue;
    const step = p.unit === 'atr' ? a[i] : 1;
    if (!(step > 0)) continue;
    let rising = 0;
    for (let k = 0; k < p.cluster; k++) if (fast[i - k] > fast[i - k - 1]) rising++;
    const cluster = rising / p.cluster;
    const swing = hh[i] - ll[i];
    const factors = [
      aAvg[i] > 0 ? Math.min(a[i] / aAvg[i], 1.5) / 1.5 : 0.5,
      dir === 1 ? cluster : 1 - cluster,
      width[i] > 0 ? Math.min(Math.abs(x.c - mid[i]) / width[i], 1) : 0,
      0, // trend age: always 0 on the bar of the cross itself
      higher[i] === (dir === 1) ? 1 : 0,
      vAvg[i] > 0 ? Math.min(x.v / vAvg[i], 2) / 2 : 0.5,
      x.h > x.l ? Math.abs(x.c - x.o) / (x.h - x.l) : 0,
      swing > 0 ? (dir === 1 ? x.c - ll[i] : hh[i] - x.c) / swing : 0.5,
    ];
    const stop = x.c - dir * p.sl * step, target = x.c + dir * p.tp * step;
    out.trades.push({ i, dir, strength: 25 + (factors.reduce((s, f) => s + f, 0) / 8) * 67, entry: x.c, stop, target, ...followTrade(b, i, dir, x.c, stop, target) });
  }
  return out;
}
