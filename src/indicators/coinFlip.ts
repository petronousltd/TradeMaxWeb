/**
 * Coin Flip: port of the user's Python strategy. While there is no trade, every close opens one: long when the fast
 * stochastic %K is at 50 or more, short below it. The first bar of a session (18:00 New York) is always long. Stop and
 * target are a set percentage of the price (1 % each).
 * A trade needs a stop of at least a quarter of the ATR(14) and a target no smaller than the stop, as in the script.
 * %K over two bars mostly says whether the last close is in the upper half of those bars, so this is close to a coin
 * toss: a yardstick. The script also has a %D length that it never uses; it is left out.
 * One trade at a time, followed from the bar after its entry (stop first when a bar touches both).
 * Closed bars only. Pure and DOM-free.
 */
import { type Bar, followTrade, nyDay, type Trade } from './barTools';
import { atr, sma, stoch } from './library';

export interface CoinFlipParams {
  /** Stop and target in % of the price. */
  sl: number;
  tp: number;
  /** Bars of the %K and of its average. */
  len: number;
  smooth: number;
}
export const COIN_FLIP_DEFAULTS: CoinFlipParams = { sl: 1, tp: 1, len: 2, smooth: 1 };
const WARMUP = 50;

export const coinFlipProblem = (p: CoinFlipParams): string => (p.tp < p.sl ? 'the target must be at least as large as the stop' : '');

export function runCoinFlip(b: readonly Bar[], p: CoinFlipParams): { trades: Trade[]; k: number[] } {
  const c = b.map((x) => x.c), h = b.map((x) => x.h), l = b.map((x) => x.l);
  const raw = stoch(c, h, l, p.len), k = p.smooth > 1 ? sma(raw, p.smooth) : raw;
  const a = atr({ open: b.map((x) => x.o), high: h, low: l, close: c, volume: [], delta: [], time: [] }, 14);
  const trades: Trade[] = [];
  if (coinFlipProblem(p)) return { trades, k };
  let busy = -1, day = NaN;
  for (let i = 0; i < b.length; i++) {
    const d = nyDay(b[i].t + 21_600_000), first = d !== day;
    day = d;
    if (i < WARMUP || i < busy || !(a[i] > 0)) continue;
    const dir = first || k[i] >= 50 ? 1 : k[i] < 50 ? -1 : 0;
    const entry = c[i], risk = (entry * p.sl) / 100;
    if (!dir || risk < a[i] / 4) continue;
    const stop = entry - dir * risk, target = entry + (dir * entry * p.tp) / 100;
    if (!(target > 0)) continue;
    const t: Trade = { i, dir, entry, stop, target, ...followTrade(b, i, dir, entry, stop, target) };
    trades.push(t);
    busy = t.exitI ?? Infinity;
  }
  return { trades, k };
}
