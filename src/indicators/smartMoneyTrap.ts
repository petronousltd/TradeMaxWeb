/**
 * Smart Money Trap: false breaks of the latest swing high or low.
 *
 * Port of "Smart Money Trap Engine" © Jos-ProTrader, a Pine script under the Mozilla Public License 2.0
 * (https://mozilla.org/MPL/2.0/); this file stays under that licence.
 *  - Level: the latest swing high and low (`left` / `right` bars), known only after the bars on the right.
 *  - Trap: a bar trades beyond the level and closes back inside, on more than `volMult` × the average volume
 *    (and on the right side of the EMA, when that filter is on). Each swing gives one signal at most.
 *  - Entry at that close, stop beyond the bar plus `buffer` × ATR, three targets as multiples of the risk.
 * The script draws the levels only. In our record a trade leaves completely at target `final` or at the stop, and every
 * signal counts, also while an earlier one is open. Closed bars only. Pure and DOM-free.
 */
import { type Bar, followTrade, pivotAt, type Trade } from './barTools';
import { atr, ema, sma } from './library';

export interface TrapParams {
  left: number;
  right: number;
  useVol: boolean;
  volLen: number;
  volMult: number;
  useEma: boolean;
  emaLen: number;
  atrLen: number;
  buffer: number;
  rr1: number;
  rr2: number;
  rr3: number;
  final: 1 | 2 | 3;
}
export const TRAP_DEFAULTS: TrapParams = { left: 25, right: 25, useVol: true, volLen: 20, volMult: 1.3, useEma: false, emaLen: 200, atrLen: 14, buffer: 0.3, rr1: 1, rr2: 2, rr3: 3, final: 3 };
export interface TrapLevel {
  side: 1 | -1;
  p: number;
  /** Bar of the swing, first bar it counts on, last bar before a newer one took over. */
  i: number;
  from: number;
  to?: number;
  /** Bar of its signal. */
  usedI?: number;
}
export interface TrapTrade extends Trade {
  level: TrapLevel;
  /** Volume ÷ average (undefined without volume). */
  vol?: number;
  targets: [number, number, number];
  /** Targets touched before the stop: 0 to 3. */
  reached: number;
}
export type TrapMiss = 'volume' | 'trend';
export interface TrapResult {
  levels: TrapLevel[];
  trades: TrapTrade[];
  /** Sweeps that a filter refused. */
  missed: Array<{ i: number; dir: 1 | -1; why: TrapMiss }>;
  ema: number[];
}

export function runSmartMoneyTrap(b: readonly Bar[], p: TrapParams): TrapResult {
  const high = b.map((x) => x.h), low = b.map((x) => x.l), close = b.map((x) => x.c), vol = b.map((x) => x.v || 0);
  const a = atr({ open: b.map((x) => x.o), high, low, close, volume: [], delta: [], time: [] }, p.atrLen), avg = sma(vol, p.volLen);
  const res: TrapResult = { levels: [], trades: [], missed: [], ema: p.useEma ? ema(close, p.emaLen) : [] };
  const now: { 1?: TrapLevel; [-1]?: TrapLevel } = {};
  for (let i = 0; i < b.length; i++) {
    const x = b[i];
    for (const side of [1, -1] as const) {
      const v = pivotAt(side === 1 ? high : low, i, p.left, side, p.right);
      if (Number.isNaN(v)) continue;
      const old = now[side];
      if (old) old.to = i;
      res.levels.push((now[side] = { side, p: v, i: i - p.right, from: i }));
    }
    for (const side of [-1, 1] as const) {
      const q = now[side], dir = -side as 1 | -1;
      if (!q || q.usedI !== undefined || !((side === 1 ? x.h > q.p : x.l < q.p) && (q.p - x.c) * side > 0)) continue;
      if (p.useVol && !(vol[i] > avg[i] * p.volMult)) {
        res.missed.push({ i, dir, why: 'volume' });
        continue;
      }
      if (p.useEma && !((x.c - res.ema[i]) * dir > 0)) {
        res.missed.push({ i, dir, why: 'trend' });
        continue;
      }
      q.usedI = i;
      const stop = dir === 1 ? x.l - a[i] * p.buffer : x.h + a[i] * p.buffer, risk = (x.c - stop) * dir;
      if (!(risk > 0)) continue;
      const targets = [p.rr1, p.rr2, p.rr3].map((r) => x.c + dir * r * risk) as [number, number, number];
      const t: TrapTrade = { i, dir, entry: x.c, stop, target: targets[p.final - 1], level: q, vol: avg[i] > 0 ? vol[i] / avg[i] : undefined, targets, reached: 0, ...followTrade(b, i, dir, x.c, stop, targets[p.final - 1]) };
      t.reached = targets.filter((v) => followTrade(b, i, dir, x.c, stop, v).win).length;
      res.trades.push(t);
    }
  }
  return res;
}
