/**
 * Kumo Plan backtest (pure): how the A+ / B+ entries Kumo marked in the past played out.
 *
 * Walk-forward, no look-ahead: at each step bar i the plan is rebuilt from the candles closed up to i
 * (src/ai/tradePlan.ts buildTradePlan, on the prior day + today only, as live). Every new setup of the chosen grades
 * becomes a limit order at its entry (the zone's near edge), valid for `expiryBars`. Overlapping zones of the same
 * side are one setup. From the next candle on:
 *   - fill: price trades to the entry (a gap beyond it fills at the open, if still short of the stop);
 *   - then stop first (a candle reaching both the stop and a target counts as the stop — pessimistic);
 *   - targets T1 / T2 / T3 are recorded as reached; the trade exits at the chosen target (`exitAt`) or the stop;
 *     with `beAfterT1` the stop moves to the entry once T1 trades;
 *   - not filled within `expiryBars` → expired (no trade); still running at the end → open.
 * R = (exit − entry) ÷ (entry − first stop), per unit, before costs.
 */
import type { FootprintBar } from '../core/types';
import { buildTradePlan, type TpGrade, type TpParams, type TpTarget } from './tradePlan';
import { sessionKey } from '../indicators/vpSuite';

export interface BtPlanParams {
  grades: TpGrade[];
  /** Exit at T1, T2 or T3 (1 / 2 / 3; capped at the setup's last target). */
  exitAt: 1 | 2 | 3;
  expiryBars: number;
  beAfterT1: boolean;
  /** Rebuild the plan every this many candles (1 = every candle). */
  stepBars: number;
  /** Ignore the first candles (the plan needs a prior day). */
  warmupBars: number;
}
export const BT_PLAN_DEFAULTS: BtPlanParams = { grades: ['A+'], exitAt: 2, expiryBars: 36, beAfterT1: true, stepBars: 1, warmupBars: 60 };

export type BtOutcome = 'stop' | 'be' | 'T1' | 'T2' | 'T3' | 'expired' | 'open';
export interface BtPlanTrade {
  grade: TpGrade;
  dir: 1 | -1;
  iSignal: number;
  zoneLo: number;
  zoneHi: number;
  entry: number;
  stop: number;
  /** Planned risk |entry − stop| at the signal; every R uses it, also after a gap fill moves entry. */
  risk: number;
  targets: TpTarget[];
  why: string;
  iFill?: number;
  iExit?: number;
  exit?: number;
  outcome: BtOutcome;
  /** Highest target reached (0 = none). */
  reached: number;
  r: number;
  mfeR: number;
}

export function backtestPlans(bars: readonly FootprintBar[], rowSize: number, opts: { p?: Partial<TpParams>; bt?: Partial<BtPlanParams>; synthetic?: boolean } = {}): BtPlanTrade[] {
  const B: BtPlanParams = { ...BT_PLAN_DEFAULTS, ...(opts.bt ?? {}) };
  const n = bars.length;
  const trades: BtPlanTrade[] = [];
  const live: BtPlanTrade[] = [];
  const step = Math.max(1, Math.floor(B.stepBars));
  // Start index of each UTC day, to hand the planner the prior day + today only.
  const dayStart: number[] = new Array(n);
  let prevDayStart = 0;
  let curDayStart = 0;
  for (let i = 0; i < n; i++) {
    if (i > 0 && sessionKey(bars[i].start, 'daily') !== sessionKey(bars[i - 1].start, 'daily')) {
      prevDayStart = curDayStart;
      curDayStart = i;
    }
    dayStart[i] = prevDayStart;
  }

  const manage = (t: BtPlanTrade, k: number) => {
    const b = bars[k];
    const d = t.dir;
    const risk = t.risk;
    if (t.iFill === undefined) {
      if (k - t.iSignal > B.expiryBars) {
        t.outcome = 'expired';
        return true;
      }
      const touched = d === 1 ? b.low <= t.entry : b.high >= t.entry;
      if (!touched) return false;
      const px = d === 1 ? Math.min(t.entry, b.open) : Math.max(t.entry, b.open);
      if (d * (px - t.stop) <= 0) {
        t.outcome = 'expired';
        return true;
      }
      t.iFill = k;
      t.entry = px;
    }
    // Stop first (pessimistic), then targets.
    let stop = t.stop;
    if (B.beAfterT1 && t.reached >= 1) stop = d === 1 ? Math.max(stop, t.entry) : Math.min(stop, t.entry);
    if (d === 1 ? b.low <= stop : b.high >= stop) {
      const px = t.iFill === k ? stop : d === 1 ? Math.min(stop, b.open) : Math.max(stop, b.open);
      t.iExit = k;
      t.exit = px;
      t.r = (d * (px - t.entry)) / risk;
      t.outcome = Math.abs(px - t.entry) < 1e-9 ? 'be' : t.r > 0 ? (`T${t.reached}` as BtOutcome) : 'stop';
      return true;
    }
    // On the fill candle the order of its high and low is unknown: no target credit there.
    if (t.iFill === k) return false;
    const best = d === 1 ? b.high : b.low;
    t.mfeR = Math.max(t.mfeR, (d * (best - t.entry)) / risk);
    const exitK = Math.min(B.exitAt, t.targets.length);
    for (let j = t.reached; j < t.targets.length; j++) if (d * (best - t.targets[j].price) >= 0) t.reached = j + 1;
    if (t.reached >= exitK) {
      const px = t.targets[exitK - 1].price;
      t.iExit = k;
      t.exit = px;
      t.r = (d * (px - t.entry)) / risk;
      t.outcome = `T${exitK}` as BtOutcome;
      return true;
    }
    return false;
  };

  for (let i = Math.max(B.warmupBars, 20); i < n; i++) {
    // Manage what is pending / open on this candle (signals from earlier candles only).
    for (let j = live.length - 1; j >= 0; j--) if (manage(live[j], i)) live.splice(j, 1);
    if ((i - B.warmupBars) % step) continue;
    const from = dayStart[i];
    if (i - from < 20) continue;
    const plan = buildTradePlan(bars.slice(from, i + 1), rowSize, { p: opts.p, synthetic: opts.synthetic, noMissed: true });
    if (!plan) continue;
    for (const s of plan.setups) {
      if (!B.grades.includes(s.grade) || s.status !== 'waiting') continue;
      const dup = live.some((t) => t.dir === s.dir && t.zoneLo <= s.zone.hi + 1e-9 && s.zone.lo <= t.zoneHi + 1e-9);
      if (dup) continue;
      const t: BtPlanTrade = { grade: s.grade, dir: s.dir, iSignal: i, zoneLo: s.zone.lo, zoneHi: s.zone.hi, entry: s.entry, stop: s.stop, risk: Math.abs(s.entry - s.stop), targets: s.targets, why: s.why[0], outcome: 'open', reached: 0, r: 0, mfeR: 0 };
      trades.push(t);
      live.push(t);
    }
  }
  return trades;
}

export interface BtPlanStats {
  setups: number;
  filled: number;
  closed: number;
  winRate: number;
  avgR: number;
  sumR: number;
  pf: number;
  maxDdR: number;
  t1Rate: number;
  t2Rate: number;
  t3Rate: number;
}
export function btPlanStats(trades: readonly BtPlanTrade[]): BtPlanStats {
  const filled = trades.filter((t) => t.iFill !== undefined);
  const closed = filled.filter((t) => t.outcome !== 'open');
  const wins = closed.filter((t) => t.r > 1e-9);
  const gw = wins.reduce((a, t) => a + t.r, 0);
  const gl = -closed.filter((t) => t.r < -1e-9).reduce((a, t) => a + t.r, 0);
  let eq = 0;
  let pk = 0;
  let dd = 0;
  for (const t of [...closed].sort((a, b) => (a.iExit ?? 0) - (b.iExit ?? 0))) {
    eq += t.r;
    pk = Math.max(pk, eq);
    dd = Math.max(dd, pk - eq);
  }
  const rate = (k: number) => (filled.length ? filled.filter((t) => t.reached >= k).length / filled.length : NaN);
  return {
    setups: trades.length,
    filled: filled.length,
    closed: closed.length,
    winRate: closed.length ? wins.length / closed.length : NaN,
    avgR: closed.length ? (gw - gl) / closed.length : NaN,
    sumR: gw - gl,
    pf: gl > 0 ? gw / gl : gw > 0 ? Infinity : NaN,
    maxDdR: dd,
    t1Rate: rate(1),
    t2Rate: rate(2),
    t3Rate: rate(3),
  };
}
