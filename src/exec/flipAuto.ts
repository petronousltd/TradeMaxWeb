/**
 * Flip auto-trader — the decisions, pure (the order calls are in src/ui/flipCalcMount.ts, through the 'flip' order
 * source: PAPER unless LIVE AUTO is armed and the flip source is allowed).
 *
 * One trade at a time per chart symbol. A new signal on the newest closed candle opens leg 0 at market with the plan's
 * stop and exit; while it runs, every tick:
 *  - the next leg's price reached → add (market) and trail the stop to that leg's `stopAfter`;
 *  - price at / through the trailed stop → flatten (the broker-side stops stay as the backstop: on Deriv each add is
 *    its own contract and only the first contract's stop is moved, so the app closes the whole stack itself);
 *  - price at / through the exit (goal or target) → flatten;
 *  - after maxHold candles → flatten;
 *  - the broker reports no position after one was seen → the trade ended at the broker (stop / target / stop-out).
 */
import { flipBreakEven, type FlipPlan } from './flipCalc';

export interface FlipAutoTrade {
  /** Open time of the signal candle (one trade per signal). */
  sigT: number;
  plan: FlipPlan;
  /** Legs sent so far (1 = the entry). */
  filled: number;
  /** The trailed stop the app enforces. */
  stop: number;
  openedAt: number;
  /** The broker reported the position at least once. */
  seenPos: boolean;
  /** A flatten was sent: wait for the broker to report flat. */
  closing?: string;
}

export type FlipAction =
  | { t: 'add'; k: number; lots: number; stop: number }
  | { t: 'move-stop'; stop: number }
  | { t: 'flatten'; why: string }
  | { t: 'done'; why: string };

/** Opens the bookkeeping for a new trade (the caller sends leg 0). */
export function flipAutoOpen(plan: FlipPlan, sigT: number, now: number): FlipAutoTrade | undefined {
  if (!plan.legs.length) return undefined;
  return { sigT, plan, filled: 1, stop: plan.legs[0].stopAfter, openedAt: now, seenPos: false };
}

/**
 * One tick of a running trade at `price`. `hasPos` = the broker holds the position now. Mutates `tr` and returns the
 * order actions to take, in order.
 */
export function flipAutoStep(tr: FlipAutoTrade, price: number, hasPos: boolean, now: number, barMs: number, maxHold: number, beAtR = 0): FlipAction[] {
  const d = tr.plan.dir;
  if (hasPos) tr.seenPos = true;
  if (tr.closing) return hasPos ? [] : [{ t: 'done', why: tr.closing }];
  // Closed at the broker (its stop / target / Deriv stop-out), or never opened within two candles.
  if (!hasPos && tr.seenPos) return [{ t: 'done', why: 'closed at the broker' }];
  if (!hasPos && now - tr.openedAt > 2 * barMs) return [{ t: 'done', why: 'the entry did not fill' }];
  if (!hasPos || !Number.isFinite(price)) return [];
  const flat = (why: string): FlipAction[] => {
    tr.closing = why;
    return [{ t: 'flatten', why }];
  };
  if ((price - tr.stop) * d <= 0) return flat(`trailed stop ${tr.stop}`);
  if (tr.plan.exit !== undefined && (price - tr.plan.exit) * d >= 0) return flat(tr.plan.reachesGoal ? 'goal reached' : 'exit reached');
  if (maxHold > 0 && now - tr.openedAt >= maxHold * barMs) return flat(`time exit after ${maxHold} candles`);
  const out: FlipAction[] = [];
  while (tr.filled < tr.plan.legs.length && (price - tr.plan.legs[tr.filled].price) * d >= 0) {
    const L = tr.plan.legs[tr.filled];
    tr.filled++;
    tr.stop = L.stopAfter;
    out.push({ t: 'add', k: L.k, lots: L.lots, stop: L.stopAfter });
  }
  // Break-even: price beAtR × R in profit → the stop to the entry (when that is tighter).
  const be = flipBreakEven(tr.stop, tr.plan.entry, tr.plan.r, d, beAtR, price);
  const moved = be !== tr.stop;
  tr.stop = be;
  if (out.length || moved) {
    out.push({ t: 'move-stop', stop: tr.stop });
    // A jump through several adds can leave the price at or under the new trailed stop already.
    if ((price - tr.stop) * d <= 0) out.push(...flat(`trailed stop ${tr.stop}`));
  }
  return out;
}

/**
 * Order size for the broker from plan lots: P&L per 1.0 price move = lots × contract size × quote → account; the broker
 * sizes by its own point value (Deriv: the stake, point value = multiplier ÷ price). Rounded down to cents of stake /
 * the broker's step.
 */
export function flipBrokerQty(lots: number, contractSize: number, quoteToAccount: number, brokerPointValue: number, step = 0.01): number {
  if (!(lots > 0) || !(brokerPointValue > 0)) return 0;
  const q = (lots * contractSize * quoteToAccount) / brokerPointValue;
  return step > 0 ? Math.floor(q / step + 1e-9) * step : q;
}
