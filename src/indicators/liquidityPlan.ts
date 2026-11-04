/**
 * Liquidity PLAN rules — what to do after a sweep / break that this market historically follows (or fades).
 *
 * Three rules, simulated bar by bar on closed candles (the same code drives the study and the live panel):
 *  - 'tight'        (≤ 1.32): limit entry back at the taken pool, stop 0.5 ATR beyond it. Cheap risk, but the stop
 *                    often sits in front of the next untaken pool on that side — where stop runs happen.
 *  - 'beyondPool'   limit entry back at the taken pool, stop beyond the nearest OPPOSING pool (+ buffer),
 *                    clamped to [1, 4] ATR from the entry.
 *  - 'sweepConfirm' ARMED after the event: wait for the opposing pool to be swept (wick through, close back),
 *                    enter on that close, stop beyond the sweep wick (+ buffer). Cancelled if the opposing pool is
 *                    broken (close beyond), if the target is reached first, or after `armBars`.
 * Exits for all rules: target = the nearest pool in the trade direction at the event, stop as above, a candle that
 * touches both counts as the stop (conservative), time exit at the close after `maxHold` bars.
 */
import type { ExpBar } from './expansion';
import { LiquidityEngine, Pool } from './liquidityMap';

export type PlanRule = 'tight' | 'beyondPool' | 'sweepConfirm';
export type Verdict = 'continues' | 'reverses' | 'chance' | 'too few';
export type PlanState = 'armed' | 'pending' | 'open' | 'won' | 'lost' | 'timeout' | 'cancelled' | 'expired';

export interface PlanOpts {
  /** Bars a limit entry may wait for its fill (tight / beyondPool). */
  fillBars: number;
  /** Bars a sweepConfirm plan stays armed waiting for the opposing sweep. */
  armBars: number;
  /** Bars a filled trade is held at most. */
  maxHold: number;
  /** Stop buffer beyond a pool / sweep wick, × ATR. */
  bufferAtr: number;
  /** Bars before the first plan (engine warm-up). */
  warmup: number;
}

export const DEFAULT_PLAN_OPTS: PlanOpts = { fillBars: 20, armBars: 30, maxHold: 200, bufferAtr: 0.25, warmup: 100 };

export interface PlanTrade {
  rule: PlanRule;
  how: 'sweep' | 'break';
  dir: 1 | -1;
  /** Index / time of the candle that swept or broke the pool. */
  eventIdx: number;
  eventT: number;
  /** The pool that was taken. */
  pool: Pool;
  /** Nearest pool on the stop side when the plan was made (sweepConfirm waits for its sweep). */
  opp?: Pool;
  target: number;
  atr: number;
  state: PlanState;
  entryIdx?: number;
  entry?: number;
  stop?: number;
  exitIdx?: number;
  exit?: number;
  /** Gross R of a closed trade (no costs). */
  r?: number;
  reason?: string;
  /** Candle where the plan ended (cancelled, expired, won, lost, timeout). */
  endIdx?: number;
  /** Live plans only: closed candles since the event. */
  ageBars?: number;
}

/** Direction the plan trades after an event, given this market's verdict for that event type. */
export function planDir(pool: Pool, v: Verdict): 1 | -1 | undefined {
  const through = pool.side === 'buy' ? 1 : -1;
  return v === 'continues' ? through : v === 'reverses' ? (-through as 1 | -1) : undefined;
}

/** Nearest untaken pool strictly beyond `ref` on the stop side of a trade in `dir`. */
function opposing(e: LiquidityEngine, dir: 1 | -1, ref: number): Pool | undefined {
  let best: Pool | undefined;
  for (const p of e.pools) {
    if (dir < 0 ? p.side === 'buy' && p.price > ref : p.side === 'sell' && p.price < ref) {
      if (!best || (dir < 0 ? p.price < best.price : p.price > best.price)) best = p;
    }
  }
  return best;
}

/**
 * Walks the candles and returns every plan the rule would have made (one at a time per market), with its outcome.
 * `verdictFor` gives this market's verdict for sweeps / breaks as known at bar i (the study passes out-of-sample
 * verdicts; the app passes the verdicts measured on its history).
 */
export function simulatePlans(
  bars: readonly ExpBar[],
  verdictFor: (how: 'sweep' | 'break', i: number) => Verdict,
  rule: PlanRule,
  opts: Partial<PlanOpts> = {},
  from = 0,
): PlanTrade[] {
  const o = { ...DEFAULT_PLAN_OPTS, ...opts };
  const e = new LiquidityEngine();
  const out: PlanTrade[] = [];
  let cur: PlanTrade | undefined;

  const close = (t: PlanTrade, state: PlanState, i: number, exit: number) => {
    t.state = state;
    t.exitIdx = i;
    t.endIdx = i;
    t.exit = exit;
    const risk = Math.abs(t.entry! - t.stop!);
    t.r = risk > 0 ? (t.dir * (exit - t.entry!)) / risk : 0;
  };

  for (let i = 0; i < bars.length; i++) {
    const b = bars[i];
    // 1. Advance the live plan with this candle (before the engine sees it, so its levels are the plan's own).
    if (cur) {
      const t = cur;
      const up = t.dir > 0;
      const reachedTarget = up ? b.h >= t.target : b.l <= t.target;
      if (t.state === 'armed') {
        const opp = t.opp!.price;
        const swept = up ? b.l < opp && b.c >= opp : b.h > opp && b.c <= opp;
        const broken = up ? b.c < opp : b.c > opp;
        if (reachedTarget) Object.assign(t, { state: 'cancelled', endIdx: i, reason: 'target reached before the opposing sweep' });
        else if (broken) Object.assign(t, { state: 'cancelled', endIdx: i, reason: `opposing pool broken (close beyond ${opp})` });
        else if (swept) {
          const entry = b.c;
          const wick = up ? b.l : b.h;
          let stop = wick - t.dir * o.bufferAtr * t.atr;
          if (Math.abs(entry - stop) < 0.5 * t.atr) stop = entry - t.dir * 0.5 * t.atr;
          if (up ? t.target <= entry : t.target >= entry) Object.assign(t, { state: 'cancelled', endIdx: i, reason: 'no room to the target' });
          else Object.assign(t, { state: 'open', entryIdx: i, entry, stop });
        } else if (i - t.eventIdx >= o.armBars) Object.assign(t, { state: 'expired', endIdx: i, reason: 'no opposing sweep in time' });
      } else if (t.state === 'pending') {
        const filled = up ? b.l <= t.entry! : b.h >= t.entry!;
        if (filled) {
          t.state = 'open';
          t.entryIdx = i;
          // A gap through the limit fills at the open (better price); the fill candle reaching the stop = loss.
          const fill = up ? Math.min(t.entry!, b.o) : Math.max(t.entry!, b.o);
          t.entry = fill;
          if (up ? fill <= t.stop! : fill >= t.stop!) Object.assign(t, { state: 'cancelled', endIdx: i, reason: 'gapped through the stop before the fill' });
          else if (up ? b.l <= t.stop! : b.h >= t.stop!) close(t, 'lost', i, t.stop!);
        } else if (reachedTarget) Object.assign(t, { state: 'expired', endIdx: i, reason: 'target reached without a pullback' });
        else if (i - t.eventIdx >= o.fillBars) Object.assign(t, { state: 'expired', endIdx: i, reason: 'no pullback fill in time' });
      } else if (t.state === 'open' && i > t.entryIdx!) {
        const hitStop = up ? b.l <= t.stop! : b.h >= t.stop!;
        if (hitStop) close(t, 'lost', i, up ? Math.min(t.stop!, b.o) : Math.max(t.stop!, b.o));
        else if (reachedTarget) close(t, 'won', i, t.target);
        else if (i - t.entryIdx! >= o.maxHold) close(t, 'timeout', i, b.c);
      }
      if (t.state !== 'armed' && t.state !== 'pending' && t.state !== 'open') cur = undefined;
    }

    // 2. Engine update and new events.
    e.push(b);
    if (cur || i < Math.max(o.warmup, from) || !(e.atr > 0)) continue;
    const ev = e.lastSweeps.filter((s) => s.t === b.t).pop();
    if (!ev) continue;
    const dir = planDir(ev.pool, verdictFor(ev.how, i));
    if (!dir) continue;
    const atr = e.atr;
    const { above, below } = e.nearest(b.c);
    const tgt = dir > 0 ? above : below;
    if (!tgt) continue;
    const t: PlanTrade = { rule, how: ev.how, dir, eventIdx: i, eventT: b.t, pool: ev.pool, target: tgt.price, atr, state: 'pending' };
    if (rule === 'sweepConfirm') {
      const opp = opposing(e, dir, dir < 0 ? Math.max(ev.pool.price, b.c) : Math.min(ev.pool.price, b.c));
      if (!opp) continue;
      Object.assign(t, { opp: { ...opp }, state: 'armed' });
    } else {
      const entry = ev.pool.price;
      if (dir > 0 ? tgt.price <= entry : tgt.price >= entry) continue;
      let stop: number;
      if (rule === 'tight') stop = dir > 0 ? Math.min(ev.pool.price, b.c) - 0.5 * atr : Math.max(ev.pool.price, b.c) + 0.5 * atr;
      else {
        const opp = opposing(e, dir, entry);
        t.opp = opp && { ...opp };
        const raw = opp ? opp.price - dir * o.bufferAtr * atr : entry - dir * 1.5 * atr;
        const d = Math.min(4 * atr, Math.max(1 * atr, Math.abs(entry - raw)));
        stop = entry - dir * d;
      }
      t.entry = entry;
      t.stop = stop;
    }
    out.push(t);
    cur = t;
  }
  return out;
}

/** Summary of closed trades: count, win rate, mean R after costs (cost in price units per round trip). */
export function planStats(trades: readonly PlanTrade[], cost = 0): { n: number; win: number; meanR: number; t: number; totalR: number } {
  const rs = trades.filter((t) => t.r !== undefined).map((t) => t.r! - cost / Math.abs(t.entry! - t.stop!));
  const n = rs.length;
  if (!n) return { n: 0, win: NaN, meanR: NaN, t: NaN, totalR: 0 };
  const mean = rs.reduce((a, x) => a + x, 0) / n;
  const sd = Math.sqrt(rs.reduce((a, x) => a + (x - mean) ** 2, 0) / Math.max(1, n - 1));
  return { n, win: trades.filter((t) => t.state === 'won').length / n, meanR: mean, t: sd > 0 ? (mean / sd) * Math.sqrt(n) : NaN, totalR: mean * n };
}
