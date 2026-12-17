/**
 * One optimizer job: backtest combinations of a strategy's inputs with its own Report engine (ReportStrategy.run, the
 * same code and saved settings the chart uses), costs taken off every trade, then the overfitting checks.
 *
 * Runs in src/workers/paramOpt.worker.ts (off the UI thread) or, where module workers are unavailable, on the main
 * thread in slices (src/ui/paramOptimizerMount.ts). Each combination is applied → run → restored in one synchronous
 * step (paramOpt.applyCombo), so nothing else can see the temporary values.
 */
import type { ReportStrategy } from './strategies';
import { kpis, simulate, type BtTrade, type Kpis } from './metrics';
import { applyCombo, paramWalkForward, type ParamAxis, type ParamMarket } from './paramOpt';
import { bootstrapTrades, dailyMatrix, deflatedSharpe, inputImportance, pboCscv, rankBy, realityCheck, smartSearchSteps, tradeCostR, type Bootstrap, type Costs, type Deflated, type Importance, type Pbo, type PickMode, type Pt, type RealityCheck, type SmartOpts, type SmartResult } from './smartOpt';

export interface SmartJob {
  strategyId: string;
  axes: ParamAxis[];
  markets: ParamMarket[];
  opts: SmartOpts;
  costs: Costs;
  /** Walk-forward folds (anchored re-picks). */
  folds: number;
  /** Bootstrap samples for White's Reality Check (0 = skip). */
  boots: number;
  /** Pick the best by its peak score or by its plateau (the mean with its neighbours). */
  pick?: PickMode;
  /** Account simulation of the chosen and current settings (the Report's trade simulator). */
  sim?: SimAccount;
}
/** The account the simulator trades: start balance, sizing (fixed $ or % of balance a trade), most trades open. */
export interface SimAccount {
  balance: number;
  sizing: 'fixed' | 'percent';
  risk: number;
  maxOpen: number;
}
/** The simulator's main numbers for one row over one span, and its balance curve (thinned). */
export interface SimSummary {
  k: Pick<Kpis, 'start' | 'end' | 'net' | 'returnPct' | 'cagrPct' | 'trades' | 'winRate' | 'profitFactor' | 'expectancyUsd' | 'maxDdUsd' | 'maxDdPct' | 'maxDdDays' | 'sharpe' | 'sortino' | 'calmar' | 'recoveryFactor' | 'maxLossStreak' | 'kellyPct' | 'skipped' | 'ruinAt' | 'avgHoldH' | 'tradesPerDay'>;
  curve: Array<[number, number]>;
}
export interface SimCompare {
  account: SimAccount;
  best: { all: SimSummary; oos: SimSummary };
  current?: { all: SimSummary; oos: SimSummary };
}
export interface SmartJobResult {
  res: SmartResult;
  dsr?: Deflated;
  rc?: RealityCheck;
  wf?: ReturnType<typeof paramWalkForward>;
  /** Probability of backtest overfitting (CSCV over the whole period). */
  pbo?: Pbo;
  /** Which inputs move the score (forest permutation importance). */
  importance?: Importance[];
  /** Monte Carlo of the chosen row's trades (whole period, after costs). */
  boot?: Bootstrap;
  /** Index in res.rows of the chosen row. */
  bestIndex?: number;
  /** Account simulation (start balance, sizing, open-trade cap) of the chosen vs the current settings. */
  sim?: SimCompare;
  /** Markets that failed to run (symbol: message). */
  errors: string[];
}
export type JobStep = { phase: 'search' | 'checks'; done: number; total: number; best: number };

/** The strategy's closed trades for one combination, R after costs (drawings dropped). */
export function tradesFor(st: ReportStrategy, axes: readonly ParamAxis[], markets: readonly ParamMarket[], costs: Costs, values: unknown[], from: number, to: number): BtTrade[] {
  const out: BtTrade[] = [];
  const restore = applyCombo(axes, values);
  try {
    for (const m of markets) {
      let trades: BtTrade[];
      try {
        trades = st.run(m.bars, m.symbol, m.venue, m.tf, m.ctx);
      } catch {
        continue;
      }
      for (const t of trades) {
        if (t.open || t.pending || !Number.isFinite(t.r) || t.tFill < from || t.tFill >= to) continue;
        out.push({ symbol: t.symbol, venue: t.venue, strategy: t.strategy, dir: t.dir, entry: t.entry, sl: t.sl, tp: t.tp, r: t.r - tradeCostR(t, costs), how: t.how, tFill: t.tFill, tExit: t.tExit });
      }
    }
  } finally {
    restore();
  }
  return out.sort((a, b) => a.tFill - b.tFill);
}

/** Simulate an account on a trade list (costs are already in R, so the simulator adds none). */
export function simSummary(trades: readonly BtTrade[], acc: SimAccount, from: number, to: number): SimSummary {
  const sim = simulate(trades.filter((t) => t.tFill >= from && t.tFill < to), { balance: acc.balance, sizing: acc.sizing, risk: acc.risk, costPerTrade: 0, maxOpen: acc.maxOpen, feePct: 0, commission: 0 }, from);
  const k = kpis(sim, from, to);
  const step = Math.max(1, Math.ceil(sim.curve.length / 300));
  const curve = sim.curve.filter((_, i) => i % step === 0 || i === sim.curve.length - 1);
  const pick = (({ start, end, net, returnPct, cagrPct, trades: n, winRate, profitFactor, expectancyUsd, maxDdUsd, maxDdPct, maxDdDays, sharpe, sortino, calmar, recoveryFactor, maxLossStreak, kellyPct, skipped, ruinAt, avgHoldH, tradesPerDay }) => ({ start, end, net, returnPct, cagrPct, trades: n, winRate, profitFactor, expectancyUsd, maxDdUsd, maxDdPct, maxDdDays, sharpe, sortino, calmar, recoveryFactor, maxLossStreak, kellyPct, skipped, ruinAt, avgHoldH, tradesPerDay }))(k);
  return { k: pick, curve };
}

/** The strategy's closed trades in R after costs, for one combination (`g` = before costs). */
export function evaluator(st: ReportStrategy, axes: readonly ParamAxis[], markets: readonly ParamMarket[], costs: Costs, errors: string[]): (values: unknown[]) => Pt[] {
  return (values) => {
    const pts: Pt[] = [];
    const restore = applyCombo(axes, values);
    try {
      for (const m of markets) {
        let trades;
        try {
          trades = st.run(m.bars, m.symbol, m.venue, m.tf, m.ctx);
        } catch (e) {
          const msg = `${m.symbol}: ${String((e as Error)?.message ?? e).slice(0, 80)}`;
          if (!errors.includes(msg) && errors.length < 10) errors.push(msg);
          continue;
        }
        for (const t of trades) {
          if (t.open || t.pending || !Number.isFinite(t.r)) continue;
          pts.push({ r: t.r - tradeCostR(t, costs), t: t.tFill, g: t.r });
        }
      }
    } finally {
      restore();
    }
    return pts;
  };
}

export function* smartJobSteps(job: SmartJob, strategies: readonly ReportStrategy[]): Generator<JobStep, SmartJobResult> {
  const st = strategies.find((x) => x.id === job.strategyId);
  if (!st) throw new Error(`unknown strategy ${job.strategyId}`);
  const errors: string[] = [];
  const g = smartSearchSteps(job.axes, evaluator(st, job.axes, job.markets, job.costs, errors), { ...job.opts, markets: job.markets.length });
  let res: SmartResult;
  for (;;) {
    const x = g.next();
    if (x.done) {
      res = x.value;
      break;
    }
    yield { phase: 'search', ...x.value };
  }
  yield { phase: 'checks', done: res.tested, total: res.tested, best: res.trace[res.trace.length - 1] ?? -Infinity };
  const ranked = rankBy(res, job.pick ?? 'peak');
  const best = ranked[0];
  const out: SmartJobResult = { res, errors };
  if (best) {
    const inSample = (r: { pts: Array<{ r: number; t: number }> }) => r.pts.filter((p) => p.t < res.splitAt).map((p) => p.r);
    // Every combination tried counts as a trial (not only the ranked ones): that is what the search looked at.
    const srs = res.rows.filter((r) => r.is.n >= 2).map((r) => r.is.sharpe);
    out.dsr = deflatedSharpe(inSample(best), srs);
    if (job.boots > 0) {
      const rules = res.rows.filter((r) => r.is.n > 0).slice(0, 300);
      out.rc = realityCheck(dailyMatrix(rules, res.from, res.splitAt), { boots: job.boots, seed: 3 });
    }
    out.wf = paramWalkForward(res, res.by, res.minTrades, job.folds);
    out.bestIndex = res.rows.indexOf(best);
    const withTrades = res.rows.filter((r) => r.all.n > 0).slice(0, 200);
    if (withTrades.length >= 2) out.pbo = pboCscv(dailyMatrix(withTrades, res.from, res.to), 8);
    out.importance = inputImportance(res);
    out.boot = bootstrapTrades(best.pts.map((p) => p.r), 1000);
    if (job.sim) {
      const acc = job.sim;
      const both = (values: unknown[]) => {
        const tr = tradesFor(st, job.axes, job.markets, job.costs, values, res.from, res.to);
        return { all: simSummary(tr, acc, res.from, res.to), oos: simSummary(tr, acc, res.splitAt, res.to) };
      };
      const cur = res.rows.find((r) => r.current);
      out.sim = { account: acc, best: both(best.values), current: cur && cur !== best ? both(cur.values) : undefined };
    }
  }
  return out;
}
