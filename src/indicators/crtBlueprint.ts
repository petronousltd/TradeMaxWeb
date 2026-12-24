/**
 * CRT Blueprint: port of the user's Pine v6 script "CRT Blueprint (HTF Range Sweep)". The high and low of the last closed
 * higher-timeframe candle are the range. A bar that trades beyond one side and closes back inside arms a setup; the
 * first later close still inside enters, with the stop at the sweep's extreme and targets in R.
 * On history the script reads its range one candle late (its live behaviour is the newest closed candle); here history
 * and live both use the newest closed candle, so nothing repaints. Pure and DOM-free.
 */
import { type Bar, type Exit, followTrade, htfCandles } from './barTools';

export interface CrtbParams {
  /** Higher timeframe in ms. */
  htf: number;
  rr1: number;
  rr2: number;
}
export const CRTB_DEFAULTS: CrtbParams = { htf: 3_600_000, rr1: 1, rr2: 2 };
export interface CrtbRange {
  /** Bars it is used on: the higher-timeframe candle after the one that made it. */
  from: number;
  to: number;
  hi: number;
  lo: number;
}
/** Followed to TP2 or the stop. */
export interface CrtbTrade extends Exit {
  i: number;
  /** Bar of the sweep. */
  sweep: number;
  dir: 1 | -1;
  entry: number;
  stop: number;
  tp1: number;
  tp2: number;
  /** TP1 was reached before the stop. */
  hit1: boolean;
}
export interface CrtbResult {
  ranges: CrtbRange[];
  trades: CrtbTrade[];
}

export function runCrtBlueprint(b: readonly Bar[], p: CrtbParams, tfMs: number): CrtbResult {
  const out: CrtbResult = { ranges: [], trades: [] };
  if (p.htf <= tfMs) return out;
  const { candles } = htfCandles(b, tfMs, p.htf);
  let setup: { dir: 1 | -1; level: number; stop: number; i: number } | undefined;
  for (let k = 1; k < candles.length; k++) {
    const src = candles[k - 1];
    if (src.cut) continue;
    const { from, to } = candles[k];
    out.ranges.push({ from, to, hi: src.h, lo: src.l });
    for (let i = from; i <= to; i++) {
      const x = b[i];
      if (!setup) {
        if (x.l < src.l && x.c > src.l) setup = { dir: 1, level: src.l, stop: x.l, i };
        else if (x.h > src.h && x.c < src.h) setup = { dir: -1, level: src.h, stop: x.h, i };
        continue;
      }
      const { dir, level, stop } = setup;
      if (!((x.c - level) * dir > 0)) continue;
      const risk = Math.abs(x.c - stop);
      const tp1 = x.c + dir * risk * p.rr1, tp2 = x.c + dir * risk * p.rr2;
      out.trades.push({ i, sweep: setup.i, dir, entry: x.c, stop, tp1, tp2, hit1: !!followTrade(b, i, dir, x.c, stop, tp1).win, ...followTrade(b, i, dir, x.c, stop, tp2) });
      setup = undefined;
    }
  }
  return out;
}
