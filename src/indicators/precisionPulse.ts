/**
 * Precision Pulse: port of the user's Pine v6 script. A signal needs all four: Hull average slope, RSI side, relative
 * volume and a bar large enough against the ATR, with a cooldown between signals. The script has no exits: the record's
 * stop and target are this app's addition. Closed bars only. Pure and DOM-free.
 */
import { type Bar, type Signal, signalTrades, type Trade } from './barTools';
import { atr, hma, rsi, sma } from './library';

export interface PpParams {
  hma: number;
  rsi: number;
  long: number;
  short: number;
  vol: number;
  rel: number;
  useVol: boolean;
  atr: number;
  move: number;
  cool: number;
  sl: number;
  rr: number;
}
export const PP_DEFAULTS: PpParams = { hma: 34, rsi: 14, long: 52, short: 48, vol: 20, rel: 1.1, useVol: true, atr: 14, move: 0.15, cool: 5, sl: 2, rr: 2 };
export interface PpResult {
  line: number[];
  /** 1 rising, −1 falling over two bars. */
  slope: Array<1 | -1 | 0>;
  rsi: number[];
  relVol: number[];
  clear: boolean[];
  /** Conditions met in the slope's direction, 0–4. */
  score: number[];
  trades: Trade[];
}

export function runPrecisionPulse(b: readonly Bar[], p: PpParams): PpResult {
  const c = b.map((x) => x.c), v = b.map((x) => x.v);
  const line = hma(c, p.hma), r = rsi(c, p.rsi), avg = sma(v, p.vol);
  const a = atr({ open: b.map((x) => x.o), high: b.map((x) => x.h), low: b.map((x) => x.l), close: c, volume: [], delta: [], time: [] }, p.atr);
  const out: PpResult = { line, slope: [], rsi: r, relVol: [], clear: [], score: [], trades: [] };
  const signals: Signal[] = [];
  let last = -Infinity;
  for (let i = 0; i < b.length; i++) {
    const d = line[i] > line[i - 2] ? 1 : line[i] < line[i - 2] ? -1 : 0;
    const rel = avg[i] > 0 ? v[i] / avg[i] : 0;
    const clear = a[i] > 0 && b[i].h - b[i].l >= a[i] * p.move;
    const side = d === 1 ? r[i] > p.long : d === -1 && r[i] < p.short;
    const score = +(d !== 0) + +side + +(!p.useVol || rel >= p.rel) + +clear;
    out.slope.push(d);
    out.relVol.push(rel);
    out.clear.push(clear);
    out.score.push(score);
    if (!d || score < 4 || i - last <= p.cool) continue;
    signals.push({ i, dir: d });
    last = i;
  }
  out.trades = signalTrades(b, signals, a, p.sl, p.rr);
  return out;
}
