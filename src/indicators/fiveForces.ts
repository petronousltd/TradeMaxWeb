/**
 * Five Forces: ports of two of the user's Pine v6 scripts.
 * `runForcesPanel` = "Structure, S/R, Momentum, Volume, CET": new swing extremes, a support / resistance band, RSI,
 * relative volume and compression / expansion from the ATR. Marks only.
 * `runForcesSignals` = "Five Forces Confluence": a score of five parts with volume required, once per swing of the score.
 * It has no exits: the record's stop and target are this app's addition. Closed bars only. Pure and DOM-free.
 */
import { type Bar, pivotAt, type Signal, signalTrades, type Trade } from './barTools';
import { atr, dmi, ema, highest, lowest, rsi, sma, stdev } from './library';

const ohlc = (b: readonly Bar[]) => ({ open: b.map((x) => x.o), high: b.map((x) => x.h), low: b.map((x) => x.l), close: b.map((x) => x.c), volume: b.map((x) => x.v), delta: [], time: [] });
const relative = (v: number[], len: number, none: number) => sma(v, len).map((x, i) => (x > 0 ? v[i] / x : none));

export interface FpParams {
  left: number;
  right: number;
  look: number;
  rsi: number;
  hot: number;
  cold: number;
  vol: number;
  atr: number;
  ratio: number;
}
export const FP_DEFAULTS: FpParams = { left: 3, right: 3, look: 50, rsi: 14, hot: 70, cold: 30, vol: 20, atr: 14, ratio: 0.5 };
export interface FpResult {
  /** dir 1 = new high. */
  swings: Array<Signal & { p: number }>;
  hi: number[];
  lo: number[];
  rsi: number[];
  relVol: number[];
  /** ATR against its own average. */
  heat: number[];
}
export function runForcesPanel(b: readonly Bar[], p: FpParams): FpResult {
  const d = ohlc(b);
  const top = highest(d.high, p.left + 1), low = lowest(d.low, p.left + 1);
  const a = atr(d, p.atr), usual = sma(a, p.atr);
  const swings: FpResult['swings'] = [];
  b.forEach((x, i) => {
    if (d.high[i - p.right] < x.h && top[i] === x.h) swings.push({ i, dir: 1, p: x.h });
    if (d.low[i - p.right] > x.l && low[i] === x.l) swings.push({ i, dir: -1, p: x.l });
  });
  return { swings, hi: highest(d.high, p.look), lo: lowest(d.low, p.look), rsi: rsi(d.close, p.rsi), relVol: relative(d.volume, p.vol, NaN), heat: a.map((x, i) => x / usual[i]) };
}

export interface FcParams {
  swing: number;
  look: number;
  /** % of price that counts as "at" a level. */
  near: number;
  rsi: number;
  fast: number;
  slow: number;
  signal: number;
  vol: number;
  rel: number;
  bb: number;
  bbMult: number;
  adx: number;
  trend: number;
  min: number;
  sl: number;
  rr: number;
}
export const FC_DEFAULTS: FcParams = { swing: 5, look: 20, near: 0.25, rsi: 14, fast: 12, slow: 26, signal: 9, vol: 20, rel: 1.3, bb: 20, bbMult: 2, adx: 14, trend: 20, min: 3, sl: 2, rr: 2 };
export type Force = 1 | -1 | 0;
export interface FcResult {
  hi: number[];
  lo: number[];
  upper: number[];
  lower: number[];
  /** Structure, support / resistance, momentum, compression / expansion. */
  parts: Array<[Force, Force, Force, Force]>;
  volume: boolean[];
  /** Bull parts minus bear parts. */
  net: number[];
  trades: Trade[];
}
export function runForcesSignals(b: readonly Bar[], p: FcParams): FcResult {
  const d = ohlc(b), c = d.close;
  const hi = highest(d.high, p.look), lo = lowest(d.low, p.look), r = rsi(c, p.rsi);
  const slow = ema(c, p.slow), macd = ema(c, p.fast).map((x, i) => x - slow[i]), sig = ema(macd, p.signal);
  const rel = relative(d.volume, p.vol, 1);
  const mid = sma(c, p.bb), dev = stdev(c, p.bb).map((x) => x * p.bbMult);
  const width = mid.map((m, i) => (m ? (200 * dev[i]) / m : 0)), usual = sma(width, p.bb);
  const { plus, minus, adx } = dmi(d, p.adx, p.adx);
  const out: FcResult = { hi, lo, upper: mid.map((m, i) => m + dev[i]), lower: mid.map((m, i) => m - dev[i]), parts: [], volume: rel.map((x) => x >= p.rel), net: [], trades: [] };
  const signals: Signal[] = [];
  const armed = { 1: true, [-1]: true };
  let ph = NaN, pl = NaN, bias: Force = 0;
  for (let i = 0; i < b.length; i++) {
    const nh = pivotAt(d.high, i, p.swing, 1), nl = pivotAt(d.low, i, p.swing, -1);
    if (nh > ph) bias = 1;
    if (nh < ph || nl < pl) bias = -1;
    if (Number.isFinite(nh)) ph = nh;
    if (Number.isFinite(nl)) pl = nl;
    const tol = (c[i] * p.near) / 100;
    const sr = Math.abs(d.low[i] - lo[i]) <= tol ? 1 : Math.abs(d.high[i] - hi[i]) <= tol ? -1 : 0;
    const mom = r[i] > 50 && macd[i] > sig[i] ? 1 : r[i] < 50 && macd[i] < sig[i] ? -1 : 0;
    const cet = width[i] > usual[i] && adx[i] > p.trend ? (plus[i] > minus[i] ? 1 : minus[i] > plus[i] ? -1 : 0) : 0;
    const parts: FcResult['parts'][number] = [bias, sr, mom, cet];
    const count = (side: Force) => parts.filter((x) => x === side).length + +out.volume[i];
    const net = count(1) - count(-1);
    out.parts.push(parts);
    out.net.push(net);
    for (const dir of [1, -1] as const) {
      if (!out.volume[i] || !armed[dir] || count(dir) < p.min) continue;
      signals.push({ i, dir });
      armed[dir] = false;
      armed[dir === 1 ? -1 : 1] = true;
      break;
    }
    if (Math.abs(net) <= 1) armed[1] = armed[-1] = true;
  }
  out.trades = signalTrades(b, signals, atr(d, 14), p.sl, p.rr);
  return out;
}
