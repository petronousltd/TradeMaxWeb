import { describe, expect, it } from 'vitest';
import { BacktestOptions, prepareReplay, runBacktest } from '../src/backtest/engine';
import { monteCarlo, percentile } from '../src/backtest/montecarlo';
import { expectancyObjective, geneticOptimize, gridSearch, isOverfit, ParamSpace, rangeValues, walkForward } from '../src/backtest/optimize';
import { computeStats, equityCurve } from '../src/backtest/stats';
import { FootprintAggregator } from '../src/core/footprint';
import { PriceGrid, Trade } from '../src/core/types';
import { Fill, PaperBroker } from '../src/exec/paper';
import { SyntheticFeed } from '../src/feeds/synthetic';
import { CreamerEngine, DEFAULT_CREAMER } from '../src/strategy/creamer';
import { DEFAULT_RISK, RiskManager } from '../src/strategy/risk';

/** Permissive settings so the engine actually trades on synthetic data (defaults almost never do). */
const BASE: BacktestOptions = {
  timeframeMs: 180_000,
  rowSize: 0.5,
  slippage: 0.125,
  commissionPerContract: 1,
  pointValue: 2,
  startingCapital: 10_000,
  strategy: {
    bias: 'both',
    requireOutsideValue: false,
    requireInternalStructure: false,
    participationMin: 0,
    tradeWindowStart: '00:00',
    tradeWindowMinutes: 1440,
    swingStrength: 3,
    minorStrength: 1,
    minLegRows: 4,
    armedTimeoutBars: 10,
    retestTimeoutBars: 6,
  },
  risk: { maxTradesPerSession: 50, maxConsecutiveLosses: 50, dailyLossLimit: 1e9, riskPerTrade: 1000 },
};

let tape: Trade[] | undefined;
/** 36 simulated hours (~3.4M prints), generated once. */
function day(): Trade[] {
  tape ??= new SyntheticFeed({ seed: 7, startTs: Date.UTC(2026, 0, 4, 17, 0) }).generate(36 * 3600).trades;
  return tape;
}

describe('stats', () => {
  const t = [2, -1, -1, 3, -1].map((r) => ({ r, pnl: r * 100 }));

  it('matches hand-computed values', () => {
    const s = computeStats(t, { startingCapital: 1000 });
    expect(s).toMatchObject({ count: 5, wins: 2, losses: 3, grossProfit: 500, grossLoss: 300, netPnl: 200, longestLosingStreak: 2 });
    expect(s.winRate).toBeCloseTo(0.4);
    expect(s.profitFactor).toBeCloseTo(5 / 3);
    expect(s.expectancyR).toBeCloseTo(0.4);
    expect(s.expectancy).toBeCloseTo(40);
    expect(s.avgWinR).toBeCloseTo(2.5);
    expect(s.avgLossR).toBeCloseTo(-1);
    // equity 1000 → 1200 → 1100 → 1000 → 1300 → 1200: worst fall 1200 → 1000
    expect(s.maxDrawdown).toBeCloseTo(200);
    expect(s.maxDrawdownPct).toBeCloseTo(200 / 1200);
    // deviations from 0.4: 1.6, −1.4, −1.4, 2.6, −1.4 → Σ² = 15.2, sample var 3.8
    expect(s.sharpe).toBeCloseTo(0.4 / Math.sqrt(3.8));
    expect(s.sortino).toBeCloseTo(0.4 / Math.sqrt(3 / 5));
    expect(s.endingEquity).toBe(1200);
    expect(equityCurve(t, 1000).map((p) => p.equity)).toEqual([1000, 1200, 1100, 1000, 1300, 1200]);
  });

  it('zero trades → zeros, never NaN', () => {
    const s = computeStats([]);
    for (const v of Object.values(s)) expect(Number.isNaN(v)).toBe(false);
    expect(s).toMatchObject({ count: 0, profitFactor: 0, sharpe: 0, sortino: 0, maxDrawdown: 0 });
  });

  it('all wins → PF and Sortino are Infinity, no drawdown', () => {
    const s = computeStats([{ r: 1, pnl: 50 }, { r: 2, pnl: 100 }]);
    expect(s.profitFactor).toBe(Infinity);
    expect(s.sortino).toBe(Infinity);
    expect(s.maxDrawdown).toBe(0);
    expect(s.winRate).toBe(1);
  });
});

describe('monte carlo', () => {
  const t = [300, -100, -100, 200, -100, 150, -100, 50].map((pnl) => ({ pnl, r: pnl / 100 }));

  it('percentile interpolates linearly', () => {
    expect(percentile([0, 10, 20, 30, 40], 0.5)).toBe(20);
    expect(percentile([0, 10], 0.95)).toBeCloseTo(9.5);
    expect(percentile([], 0.5)).toBe(0);
  });

  it('shuffle keeps final P&L, varies drawdown, is seed-deterministic', () => {
    const a = monteCarlo(t, { runs: 500, seed: 3 });
    expect(a.finalPnl).toEqual({ p5: 300, p50: 300, p95: 300 });
    expect(a.maxDrawdown.p5).toBeLessThanOrEqual(a.maxDrawdown.p50);
    expect(a.maxDrawdown.p50).toBeLessThanOrEqual(a.maxDrawdown.p95);
    expect(a.maxDrawdown.p5).toBeGreaterThanOrEqual(100); // some loss always comes after the peak
    expect(a.maxDrawdown.p95).toBeLessThanOrEqual(400); // all four losses in a row
    expect(monteCarlo(t, { runs: 500, seed: 3 })).toEqual(a);
  });

  it('bootstrap varies final P&L; ruin probability responds to the limit', () => {
    const b = monteCarlo(t, { runs: 2000, seed: 9, mode: 'bootstrap' });
    expect(b.finalPnl.p5).toBeLessThan(b.finalPnl.p95);
    expect(monteCarlo(t, { runs: 200, ruinDrawdown: 50 }).probabilityOfRuin).toBe(1);
    expect(monteCarlo(t, { runs: 200, ruinDrawdown: 10_000 }).probabilityOfRuin).toBe(0);
    const mid = monteCarlo(t, { runs: 2000, seed: 2, ruinDrawdown: 300 }).probabilityOfRuin;
    expect(mid).toBeGreaterThan(0);
    expect(mid).toBeLessThan(1);
  });
});

describe('backtest engine (synthetic 36 h)', () => {
  it('replays fast and reproduces the app.ts wiring trade-for-trade', () => {
    const trades = day();
    const t0 = performance.now();
    const res = runBacktest(trades, BASE);
    const ms = performance.now() - t0;
    console.log(`backtest: ${trades.length} prints, ${res.bars} bars, ${res.trades.length} trades in ${ms.toFixed(0)} ms`);
    expect(ms).toBeLessThan(5000);
    expect(res.trades.length).toBeGreaterThan(3);

    // Same pipeline wired by hand exactly like app.ts.
    const grid = new PriceGrid(BASE.rowSize);
    const fp = new FootprintAggregator(grid, BASE.timeframeMs, 100_000);
    const broker = new PaperBroker(BASE.slippage);
    const engine = new CreamerEngine({ ...DEFAULT_CREAMER, ...BASE.strategy }, grid, new RiskManager({ ...DEFAULT_RISK, ...BASE.risk, pointValue: 2 }), broker);
    const exits: Fill[] = [];
    broker.onFill((f) => f.kind !== 'entry' && exits.push(f));
    for (const t of trades) {
      const u = fp.add(t);
      if (u.closed) engine.onBarClose(u.closed);
      broker.onTrade(t);
    }
    const closed = res.trades.filter((x) => x.exitKind !== 'end');
    expect(closed.map((x) => [x.exitTs, x.exitKind, x.qty, x.rGross])).toEqual(exits.map((f) => [f.ts, f.kind, f.qty, f.r]));
  });

  it('applies commission, tracks MAE/MFE and builds a consistent equity curve', () => {
    const rep = prepareReplay(day(), BASE.timeframeMs, BASE.rowSize);
    const net = runBacktest(rep, BASE);
    const gross = runBacktest(rep, { ...BASE, commissionPerContract: 0 });
    expect(net.trades.length).toBe(gross.trades.length);
    net.trades.forEach((t, i) => {
      expect(gross.trades[i].pnl - t.pnl).toBeCloseTo(t.qty * 1);
      expect(t.commission).toBe(t.qty);
      const dir = t.side === 'long' ? 1 : -1;
      expect(t.pnl).toBeCloseTo((t.exit - t.entry) * dir * t.qty * 2 - t.commission);
      expect(t.r).toBeCloseTo(t.pnl / (t.risk * t.qty * 2));
      expect(t.mae).toBeLessThanOrEqual(Math.min(0, t.rGross) + 1e-9);
      expect(t.mfe).toBeGreaterThanOrEqual(Math.max(0, t.rGross) - 1e-9);
      expect(t.exitTs).toBeGreaterThanOrEqual(t.entryTs);
    });
    const last = net.equity[net.equity.length - 1].equity;
    expect(last).toBeCloseTo(10_000 + net.trades.reduce((s, t) => s + t.pnl, 0));
    expect(net.equity).toHaveLength(net.trades.length + 1);
    expect(net.stats.count).toBe(net.trades.length);
    expect(runBacktest(rep, BASE)).toEqual(net); // deterministic
  });
});

describe('optimisation', () => {
  const space: ParamSpace = {
    'strategy.swingStrength': { min: 2, max: 4, step: 1 },
    'strategy.retestTimeoutBars': { values: [3, 6] },
  };
  const objective = expectancyObjective(1);

  it('rangeValues is inclusive and float-clean', () => {
    expect(rangeValues({ min: 0.7, max: 0.9, step: 0.1 })).toEqual([0.7, 0.8, 0.9]);
  });

  it('grid search evaluates the full product; genetic is deterministic and never beats the grid', () => {
    const rep = prepareReplay(day(), BASE.timeframeMs, BASE.rowSize);
    const g = gridSearch(rep, { space, base: BASE, objective });
    expect(g.evaluations).toHaveLength(6);
    for (let i = 1; i < g.evaluations.length; i++) expect(g.evaluations[i - 1].score).toBeGreaterThanOrEqual(g.evaluations[i].score);
    expect(g.best).toBeDefined();

    const opts = { space, base: BASE, objective, seed: 5, population: 4, generations: 3 };
    const a = geneticOptimize(rep, opts);
    expect(geneticOptimize(rep, opts)).toEqual(a);
    expect(a.best!.score).toBeLessThanOrEqual(g.best!.score);
  });

  it('minimum-trades filter rejects thin samples', () => {
    const rep = prepareReplay(day(), BASE.timeframeMs, BASE.rowSize);
    const g = gridSearch(rep, { space, base: BASE, objective: expectancyObjective(10_000) });
    expect(g.best).toBeUndefined();
  });
});

describe('walk-forward', () => {
  const space: ParamSpace = { 'strategy.swingStrength': { values: [2, 3] } };

  it('overfit guard', () => {
    expect(isOverfit(1, 0.6)).toBe(false);
    expect(isOverfit(1, 0.4)).toBe(true);
    expect(isOverfit(0, 0.4)).toBe(true);
  });

  it('time folds: OOS windows tile the tail, IS precedes each OOS, combined OOS = sum of folds', () => {
    const trades = day();
    const wf = walkForward(trades, { folds: 3, inSampleFraction: 0.6, space, base: BASE, objective: expectancyObjective(1) });
    expect(wf.folds).toHaveLength(3);
    for (let i = 0; i < 3; i++) {
      const f = wf.folds[i];
      expect(f.inSample.to).toBe(f.outOfSample.from);
      if (i > 0) expect(f.outOfSample.from).toBe(wf.folds[i - 1].outOfSample.to);
      for (const t of f.oosTrades) {
        expect(t.entryTs).toBeGreaterThanOrEqual(f.outOfSample.from);
        expect(t.entryTs).toBeLessThan(f.outOfSample.to);
      }
      expect(f.overfit).toBe(isOverfit(f.isStats.expectancyR, f.oosStats.expectancyR));
    }
    expect(wf.folds[0].inSample.from).toBe(trades[0].ts);
    expect(wf.folds[2].outOfSample.to).toBe(trades[trades.length - 1].ts + 1);
    expect(wf.oosStats.count).toBe(wf.folds.reduce((s, f) => s + f.oosStats.count, 0));
    expect(wf.overfit).toBe(isOverfit(wf.isExpectancyR, wf.oosStats.expectancyR));
    console.log(`walk-forward: IS ${wf.isExpectancyR.toFixed(2)}R vs OOS ${wf.oosStats.expectancyR.toFixed(2)}R over ${wf.oosStats.count} trades, overfit=${wf.overfit}`);
  });

  it('session windows: 3 CME sessions, window 2 → 2 folds of 1 IS + 1 OOS session', () => {
    const wf = walkForward(day(), { windowSessions: 2, inSampleFraction: 0.5, space, base: BASE, objective: expectancyObjective(1), method: 'genetic', genetic: { seed: 1, population: 2, generations: 1 } });
    expect(wf.folds).toHaveLength(2);
    expect(wf.folds[1].inSample.from).toBe(wf.folds[0].outOfSample.from);
    // Session 2 opens 18:00 New York on Jan 4 = 23:00 UTC.
    expect(wf.folds[0].outOfSample.from).toBeGreaterThanOrEqual(Date.UTC(2026, 0, 4, 23, 0));
    expect(wf.folds[0].outOfSample.from).toBeLessThan(Date.UTC(2026, 0, 4, 23, 0, 1));
  });
});
