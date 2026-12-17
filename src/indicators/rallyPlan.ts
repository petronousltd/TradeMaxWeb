/**
 * Rally Plan: trade the 30m candle after a Stat Arb rally signal (BREAKOUT / EARLY) on Gold, aggressively, on 1-minute
 * bars, by pyramiding: a first position sized from the risk %, then an add every `stepR` × the first stop distance in
 * profit, the whole stop moved to the last add's entry each time. Everything closes at the 30m candle's close, at the
 * stop, at the goal balance, or at a margin stop-out.
 *
 * Simulation only (the Sim trades book format), with real XAUUSD contract specs: 1 lot = 100 oz, so $100 per $1 move
 * per lot; 0.01-lot steps; margin = lots × 100 × price ÷ leverage.
 *
 * Every number the planner shows is also run over past signals (compounding one bankroll, like a real account) and
 * bootstrapped into odds of reaching the goal or blowing the account — the honest answer to "can $50 become $1,000?".
 */
import type { SimTrade } from '../exec/simTrades';

export interface RpBar {
  t: number;
  o: number;
  h: number;
  l: number;
  c: number;
}
export interface RpSignal {
  /** Start time of the 30m signal candle (the trade runs on the next one). */
  t: number;
  side: 1 | -1;
  kind: 'early' | 'breakout';
}
export interface RpParams {
  /** Starting balance and goal, $. */
  start: number;
  goal: number;
  /** Share of equity lost if the first position is stopped (aggressive: 10–30 %). */
  riskPct: number;
  /** Most positions (first + adds). */
  stages: number;
  /** Add a position every stepR × the first stop distance in profit. */
  stepR: number;
  /** Each add's size = the previous position's × addScale (1 = equal, < 1 = shrinking pyramid). */
  addScale: number;
  /**
   * How adds are sized: 'grow' = riskPct of the equity at the add (balance + open profit) over the add's own risk
   * (its trigger to the new stop), times addScale — lots grow as the candle runs; 'fixed' = previous size × addScale.
   */
  sizing: 'grow' | 'fixed';
  /** First stop = stopAtr × the 1m ATR(14) before entry. */
  stopAtr: number;
  /** Signal candle length (ms). */
  tf: number;
  /** Execution bar length (ms): the bars the stages fill on (1m by default; must be shorter than tf). */
  bar: number;
  leverage: number;
  /** Max share of equity used as margin. */
  marginUse: number;
  /** Margin level (equity ÷ margin) at which the broker closes everything. */
  stopOut: number;
  /** Spread in $ per oz (paid once per position) and commission $ per lot round turn. */
  spread: number;
  commission: number;
  contract: number;
  lotStep: number;
  minLot: number;
  maxLot: number;
  /** Which signals to trade. */
  kinds: 'breakout' | 'early' | 'both';
}
export const RP_DEFAULTS: RpParams = {
  start: 100,
  goal: 1000,
  riskPct: 0.2,
  stages: 4,
  stepR: 1,
  addScale: 1,
  sizing: 'grow',
  stopAtr: 3,
  tf: 1_800_000,
  bar: 60_000,
  leverage: 500,
  marginUse: 0.9,
  stopOut: 0.5,
  spread: 0.2,
  commission: 0,
  contract: 100,
  lotStep: 0.01,
  minLot: 0.01,
  maxLot: 50,
  kinds: 'breakout',
};

const floorStep = (v: number, step: number) => Math.floor(v / step + 1e-9) * step;
const r2 = (v: number) => Math.round(v * 100) / 100;

/** 1m ATR(14) from the bars before index i (true range); undefined with < 5 bars. */
export function atrBefore(bars: readonly RpBar[], i: number, len = 14): number | undefined {
  const from = Math.max(1, i - len);
  if (i - from < 5) return undefined;
  let s = 0;
  for (let k = from; k < i; k++) s += Math.max(bars[k].h - bars[k].l, Math.abs(bars[k].h - bars[k - 1].c), Math.abs(bars[k].l - bars[k - 1].c));
  return s / (i - from);
}

export interface Stage {
  k: number;
  /** Price that triggers this position (the entry for k = 0). */
  trigger: number;
  lots: number;
  totalLots: number;
  avgEntry: number;
  /** Stop for the whole stack after this position is on. */
  stop: number;
  /** Equity if stopped right after this stage fills (spread and commission included). */
  ifStopped: number;
  /** Equity when price reaches the next trigger (or one more step, for the last stage). */
  atNext: number;
  margin: number;
  marginLevel: number;
  /** Lots were capped (margin or max lot) or forced up to the minimum lot. */
  note?: string;
}
export interface Plan {
  side: 1 | -1;
  entry: number;
  stopDist: number;
  riskUsd: number;
  stages: Stage[];
  /** Move from entry ($) the full stack needs for equity to reach the goal (undefined = not reachable with this stack). */
  moveToGoal?: number;
  /** The first position at the minimum lot risks more than riskPct. */
  minLotOverRisk: boolean;
}

/** The stage table for a position opened now at `entry`. */
export function planStages(equity: number, entry: number, side: 1 | -1, stopDist: number, p: RpParams = RP_DEFAULTS): Plan {
  const C = p.contract;
  const cost = (lots: number) => lots * (p.spread * C + p.commission);
  const riskUsd = equity * p.riskPct;
  let lots0 = floorStep(riskUsd / (stopDist * C), p.lotStep);
  let minLotOverRisk = false;
  if (lots0 < p.minLot) {
    lots0 = p.minLot;
    minLotOverRisk = true;
  }
  const stages: Stage[] = [];
  let total = 0;
  let notional = 0;
  let paid = 0;
  let prevLots = lots0;
  for (let k = 0; k < p.stages; k++) {
    const trigger = entry + side * k * p.stepR * stopDist;
    // Equity at the trigger before this add: open profit of the stack so far.
    const eqHere = equity - paid + (total ? side * (trigger * total - notional) * C : 0);
    // The add's own risk: from its trigger back to the stop it moves to (the previous trigger).
    const addRisk = p.stepR * stopDist * C;
    let lots = k === 0 ? lots0 : p.sizing === 'grow' ? floorStep(((eqHere * p.riskPct) / addRisk) * p.addScale, p.lotStep) : floorStep(prevLots * p.addScale, p.lotStep);
    let note: string | undefined;
    if (k === 0 && minLotOverRisk) note = `min lot ${p.minLot}: risks more than ${Math.round(p.riskPct * 100)} %`;
    const maxByMargin = floorStep((eqHere * p.leverage * p.marginUse) / (trigger * C) - total, p.lotStep);
    if (lots > maxByMargin) {
      lots = Math.max(0, maxByMargin);
      note = 'capped by margin';
    }
    if (total + lots > p.maxLot) {
      lots = Math.max(0, floorStep(p.maxLot - total, p.lotStep));
      note = `capped at ${p.maxLot} lots`;
    }
    if (lots < p.minLot) break;
    total = r2(total + lots);
    notional += lots * trigger;
    paid += cost(lots);
    prevLots = lots;
    const avg = notional / total;
    // Stop: the first stop for the first position, then the previous trigger (locks in the earlier adds).
    const stop = k === 0 ? entry - side * stopDist : entry + side * (k - 1) * p.stepR * stopDist;
    const pnlAt = (px: number) => side * (px * total - notional) * C;
    const next = entry + side * (k + 1) * p.stepR * stopDist;
    const margin = (total * C * trigger) / p.leverage;
    const eqAfter = equity - paid + pnlAt(trigger);
    stages.push({ k, trigger, lots, totalLots: total, avgEntry: avg, stop, ifStopped: equity - paid + pnlAt(stop), atNext: equity - paid + pnlAt(next), margin, marginLevel: margin > 0 ? eqAfter / margin : Infinity, note });
  }
  let moveToGoal: number | undefined;
  if (stages.length) {
    const last = stages[stages.length - 1];
    // goal = equity − paid + side × (px × total − notional) × C  →  px
    const px = (side * (p.goal - equity + paid)) / C / last.totalLots + notional / last.totalLots;
    const mv = side * (px - entry);
    moveToGoal = Number.isFinite(mv) && mv > 0 ? mv : undefined;
  }
  return { side, entry, stopDist, riskUsd, stages, moveToGoal, minLotOverRisk };
}

export type RpExit = 'candle close' | 'stop' | 'goal' | 'stop-out';
export interface RallyResult {
  sig: RpSignal;
  /** Index range of the 1m bars traded. */
  i0: number;
  i1: number;
  entry: number;
  stopDist: number;
  equityBefore: number;
  equityAfter: number;
  pnl: number;
  /** Positions opened (stages filled) and the biggest stack. */
  filled: number;
  maxLots: number;
  exit: RpExit;
  exitPx: number;
  exitT: number;
  /** Fills: bar index, price, lots. */
  fills: Array<{ i: number; px: number; lots: number }>;
  /** Equity after every 1m bar (marked at the close), for the replay. */
  path: number[];
  /** Positions in the Sim trades book format. */
  sims: SimTrade[];
  /** Traded on the coarser fallback bars (the signal is older than the fine execution history). */
  coarse?: boolean;
}

/** Trade one rally window [i0, i1) of 1m bars with the plan. */
export function tradeRally(bars: readonly RpBar[], i0: number, i1: number, sig: RpSignal, equity: number, p: RpParams = RP_DEFAULTS): RallyResult | undefined {
  if (i0 >= i1 || i0 < 1) return undefined;
  const C = p.contract;
  const side = sig.side;
  const atr = atrBefore(bars, i0) ?? (bars[i0].h - bars[i0].l || bars[i0].o * 0.0005);
  const stopDist = Math.max(atr * p.stopAtr, bars[i0].o * 0.0002);
  const entry = bars[i0].o + (side * p.spread) / 2;
  const plan = planStages(equity, entry, side, stopDist, p);
  if (!plan.stages.length) return undefined;
  const fills: RallyResult['fills'] = [];
  let total = 0;
  let notional = 0;
  let paid = 0;
  let stop = entry - side * stopDist;
  let next = 0; // next stage index to fill
  const path: number[] = [];
  const open = (k: number, i: number) => {
    const s = plan.stages[k];
    const px = k === 0 ? entry : s.trigger;
    fills.push({ i, px, lots: s.lots });
    total = r2(total + s.lots);
    notional += s.lots * px;
    paid += s.lots * (p.spread * C + p.commission);
    stop = s.stop;
    next = k + 1;
  };
  const eqAt = (px: number) => equity - paid + side * (px * total - notional) * C;
  open(0, i0);
  let exit: RpExit = 'candle close';
  let exitPx = bars[i1 - 1].c;
  let exitI = i1 - 1;
  for (let i = i0; i < i1; i++) {
    const b = bars[i];
    const adverse = side > 0 ? b.l : b.h;
    const favour = side > 0 ? b.h : b.l;
    // Conservative order inside a bar: the stop (and stop-out) before any add or goal.
    const margin = (total * C * b.o) / p.leverage;
    if (side * (adverse - stop) <= 0) {
      exit = 'stop';
      exitPx = i === i0 && side * (b.o - stop) < 0 ? b.o : stop;
      exitI = i;
      break;
    }
    if (margin > 0 && eqAt(adverse) / margin <= p.stopOut) {
      exit = 'stop-out';
      // The broker closes at the price where the margin level hits the stop-out.
      const px = (side * ((p.stopOut * margin - equity + paid) / C) + notional) / total;
      exitPx = px;
      exitI = i;
      break;
    }
    while (next < plan.stages.length && side * (favour - plan.stages[next].trigger) >= 0) open(next, i);
    const goalPx = (side * (p.goal - equity + paid)) / C / total + notional / total;
    if (side * (favour - goalPx) >= 0) {
      exit = 'goal';
      exitPx = goalPx;
      exitI = i;
      break;
    }
    path.push(eqAt(b.c));
  }
  const after = Math.max(0, eqAt(exitPx));
  path.push(after);
  // One Sim trades record per position (same book format as the Sim trades window).
  const sims: SimTrade[] = fills.map((f, j) => {
    const pnl = side * (exitPx - f.px) * f.lots * C - f.lots * (p.spread * C + p.commission);
    const risk = Math.max(1e-9, Math.abs(f.px - (j === 0 ? entry - side * stopDist : plan.stages[j].stop)) * f.lots * C);
    return {
      id: `rp-${sig.t}-${j}`,
      symbol: 'XAUUSD',
      feed: 'Rally Plan backtest',
      badge: 'CFD',
      unit: 'lots',
      side: side > 0 ? 'long' : 'short',
      size: f.lots,
      entry: f.px,
      stop: j === 0 ? entry - side * stopDist : plan.stages[j].stop,
      target: NaN,
      pv: C,
      tick: 0.01,
      fees: f.lots * (p.spread * C + p.commission),
      slipTicks: 0,
      risk,
      openedAt: bars[f.i].t,
      best: f.px,
      worst: f.px,
      closedAt: bars[exitI].t + p.bar,
      exit: exitPx,
      reason: exit === 'stop' || exit === 'stop-out' ? 'SL' : exit === 'goal' ? 'TP' : 'manual',
      pnl,
      r: pnl / risk,
    };
  });
  return { sig, i0, i1, entry, stopDist, equityBefore: equity, equityAfter: after, pnl: after - equity, filled: fills.length, maxLots: total, exit, exitPx, exitT: bars[exitI].t, fills, path, sims };
}

export interface Backtest {
  rallies: RallyResult[];
  /** Equity after each rally, starting at p.start (one compounding bankroll). */
  curve: number[];
  final: number;
  peak: number;
  maxDd: number;
  /** Rally number (1-based) when the goal was first reached / the account was blown (< the minimum lot's margin). */
  goalAt?: number;
  bustAt?: number;
  wins: number;
  /** Per-rally return on equity, for the odds. */
  returns: number[];
  skipped: number;
}
/** Every signal in time order, one bankroll; stops trading once the goal is reached or the account is blown. */
/** Coarser execution bars (e.g. 5m) for signals older than the fine (e.g. 1m) history. */
export interface RpFeed {
  bars: readonly RpBar[];
  bar: number;
}
/**
 * compound = false: every rally starts from p.start (no bust), so each one is scored on its own (the optimizer).
 * coarse: a signal whose trade candle is not in `bars` is traded on these bars instead (marked `coarse`).
 */
export function backtestRallies(bars: readonly RpBar[], signals: readonly RpSignal[], p: RpParams = RP_DEFAULTS, stopAtGoal = false, compound = true, coarse?: RpFeed): Backtest {
  const t = bars.map((b) => b.t);
  const tc = coarse?.bars.map((b) => b.t) ?? [];
  const lowerIn = (t: number[], x: number) => {
    let lo = 0;
    let hi = t.length;
    while (lo < hi) {
      const m = (lo + hi) >> 1;
      if (t[m] < x) lo = m + 1;
      else hi = m;
    }
    return lo;
  };
  /** The window [w0, w1) in this series, if it is covered (most of its bars, starting near w0). */
  const windowIn = (src: readonly RpBar[], ts: number[], bar: number, w0: number, w1: number) => {
    const i0 = lowerIn(ts, w0);
    const i1 = lowerIn(ts, w1);
    return i0 < src.length && i0 > 0 && i1 - i0 >= Math.max(1, Math.floor(p.tf / bar) * 0.6) && src[i0].t - w0 <= Math.max(5 * 60_000, 2 * bar) ? { i0, i1 } : undefined;
  };
  let eq = p.start;
  const curve = [eq];
  const rallies: RallyResult[] = [];
  const returns: number[] = [];
  let peak = eq;
  let maxDd = 0;
  let goalAt: number | undefined;
  let bustAt: number | undefined;
  let skipped = 0;
  let busyUntil = 0;
  const minMargin = (px: number) => (p.minLot * p.contract * px) / p.leverage;
  for (const s of [...signals].sort((a, b) => a.t - b.t)) {
    if (p.kinds !== 'both' && s.kind !== p.kinds) continue;
    const w0 = s.t + p.tf;
    const w1 = w0 + p.tf;
    if (w0 < busyUntil) continue;
    let src: readonly RpBar[] = bars;
    let pp = p;
    let win = windowIn(bars, t, p.bar, w0, w1);
    if (!win && coarse && coarse.bar < p.tf) {
      win = windowIn(coarse.bars, tc, coarse.bar, w0, w1);
      src = coarse.bars;
      pp = { ...p, bar: coarse.bar };
    }
    // Need the whole window in execution data (a gap at the start = market closed / no data).
    if (!win) {
      skipped++;
      continue;
    }
    const { i0, i1 } = win;
    if (compound && eq < minMargin(src[i0].o) * 1.2) {
      bustAt ??= rallies.length;
      break;
    }
    const r = tradeRally(src, i0, i1, s, compound ? eq : p.start, pp);
    if (!r) {
      skipped++;
      continue;
    }
    if (src !== bars) r.coarse = true;
    rallies.push(r);
    returns.push(r.pnl / r.equityBefore);
    if (compound) eq = r.equityAfter;
    curve.push(compound ? eq : r.equityAfter);
    busyUntil = w1;
    peak = Math.max(peak, eq);
    maxDd = Math.max(maxDd, peak > 0 ? (peak - eq) / peak : 0);
    if (goalAt === undefined && eq >= p.goal) {
      goalAt = rallies.length;
      if (stopAtGoal) break;
    }
    if (compound && eq < minMargin(r.exitPx) * 1.2 && bustAt === undefined) {
      bustAt = rallies.length;
      break;
    }
  }
  return { rallies, curve, final: eq, peak, maxDd, goalAt, bustAt, wins: rallies.filter((r) => r.pnl > 0).length, returns, skipped };
}

export interface Odds {
  runs: number;
  horizon: number;
  /** Share of runs that reached the goal / were blown within `horizon` rallies. */
  goal: number;
  bust: number;
  median: number;
  p10: number;
  p90: number;
}
/**
 * Bootstrap: draw `horizon` past rally returns (with replacement), compound from `start`; bust below `bustAt` $.
 * Deterministic (seeded) so the numbers do not jump between refreshes.
 */
export function rallyOdds(returns: readonly number[], start: number, goal: number, horizon = 20, runs = 4000, bustAt = 5, seed = 7): Odds | undefined {
  if (returns.length < 5) return undefined;
  let s = seed >>> 0;
  const rnd = () => ((s = (s * 1664525 + 1013904223) >>> 0) / 4294967296);
  let g = 0;
  let b = 0;
  const finals: number[] = [];
  for (let run = 0; run < runs; run++) {
    let eq = start;
    let hit = false;
    for (let k = 0; k < horizon; k++) {
      eq *= 1 + returns[Math.floor(rnd() * returns.length)];
      if (eq >= goal) {
        hit = true;
        break;
      }
      if (eq < bustAt) break;
    }
    if (hit) g++;
    else if (eq < bustAt) b++;
    finals.push(hit ? goal : eq);
  }
  finals.sort((x, y) => x - y);
  const q = (f: number) => finals[Math.min(finals.length - 1, Math.floor(f * finals.length))];
  return { runs, horizon, goal: g / runs, bust: b / runs, median: q(0.5), p10: q(0.1), p90: q(0.9) };
}

// ── Optimizer (Rally Plan copy of Indicators → Optimizer) ──
export type RpOptKey = 'riskPct' | 'stages' | 'stepR' | 'addScale' | 'stopAtr';
export interface RpOptAxis {
  k: RpOptKey;
  label: string;
  from: number;
  to: number;
  step: number;
  /** Shown value × scale = the parameter (risk % → share). */
  scale: number;
}
export const RP_OPT_AXES: RpOptAxis[] = [
  { k: 'riskPct', label: 'risk %', from: 5, to: 40, step: 5, scale: 0.01 },
  { k: 'stages', label: 'stages', from: 1, to: 6, step: 1, scale: 1 },
  { k: 'stepR', label: 'step R', from: 0.5, to: 2, step: 0.25, scale: 1 },
  { k: 'addScale', label: 'add ×', from: 0.5, to: 1.5, step: 0.25, scale: 1 },
  { k: 'stopAtr', label: 'stop ATR', from: 1, to: 6, step: 0.5, scale: 1 },
];
/**
 * One combination's rallies as optimizer points: r = % return on equity of the rally after costs, g = before costs,
 * t = the trade candle's start. Every rally starts from p.start, so a rally's score does not depend on earlier ones.
 */
export function rallyPoints(bars: readonly RpBar[], signals: readonly RpSignal[], p: RpParams, coarse?: RpFeed): Array<{ r: number; t: number; g: number }> {
  return backtestRallies(bars, signals, p, false, false, coarse).rallies.map((r) => {
    const fees = r.sims.reduce((s, x) => s + x.fees, 0);
    return { r: (100 * r.pnl) / r.equityBefore, g: (100 * (r.pnl + fees)) / r.equityBefore, t: r.sig.t + p.tf };
  });
}
