import { describe, expect, it } from 'vitest';
import { backtestWeights, capLeverage, gridSearch, monteCarlo, paramGrid, runStrategy, walkForward } from '../src/quant/portfolioBacktest';
import { strategyById } from '../src/quant/strategies';
import { panelFrom, syntheticPanel } from './quantFixtures';

const constW = (T: number, w: number[]) => Array.from({ length: T }, () => w.slice());

describe('quant backtester accounting', () => {
  it('fully invested, no costs: equity follows the price', () => {
    const d = panelFrom([[100], [110], [99], [121]]);
    const r = backtestWeights(d, constW(4, [1]), { costBps: 0 });
    expect(r.equity[0]).toBe(1);
    expect(r.equity[3]).toBeCloseTo(1.21, 12);
    expect(r.stats.totalReturn).toBeCloseTo(0.21, 12);
  });

  it('weights at t earn the return of t+1 (no same-bar fill)', () => {
    const d = panelFrom([[100], [200], [200]]);
    // Long only from bar 1's close: misses the 100→200 jump.
    const r = backtestWeights(d, [[0], [1], [1]], { costBps: 0 });
    expect(r.equity[2]).toBeCloseTo(1, 12);
  });

  it('charges costs in bps of traded notional', () => {
    const d = panelFrom([[100], [100], [100], [100]]);
    const r = backtestWeights(d, [[1], [1], [0], [0]], { costBps: 10 });
    // buy 1.0 at bar 0, sell 1.0 at bar 2 → 2 × 10 bps
    expect(r.equity[0]).toBeCloseTo(1 - 0.001, 12);
    expect(r.equity[3]).toBeCloseTo((1 - 0.001) * (1 - 0.001), 12);
    expect(r.stats.costPaid).toBeCloseTo(0.001 + 0.000999, 9);
    expect(r.attribution[0].costPnl).toBeCloseTo(-r.stats.costPaid, 12);
  });

  it('charges funding to longs and pays it to shorts', () => {
    const d = panelFrom(
      [[100, 100], [100, 100], [100, 100]],
      [[0, 0], [0.001, 0.001], [0.001, 0.001]],
    );
    const r = backtestWeights(d, constW(3, [1, 0]), { costBps: 0 });
    expect(r.equity[2]).toBeCloseTo(0.999 * 0.999, 12);
    const s = backtestWeights(d, constW(3, [0, -1]), { costBps: 0 });
    expect(s.equity[2]).toBeCloseTo(1.001 * 1.001, 12);
    expect(s.attribution[1].fundingPnl).toBeGreaterThan(0);
    expect(backtestWeights(d, constW(3, [1, 0]), { costBps: 0, chargeFunding: false }).equity[2]).toBe(1);
  });

  it('holdings drift between rebalances and reset on rebalance', () => {
    const d = panelFrom([[100, 100], [200, 100], [200, 100], [200, 100]]);
    const drift = backtestWeights(d, constW(4, [0.5, 0.5]), { costBps: 0, rebalanceEvery: 100 });
    expect(drift.lastWeights[0]).toBeCloseTo(2 / 3, 12);
    expect(drift.equity[1]).toBeCloseTo(1.5, 12);
    const rb = backtestWeights(d, constW(4, [0.5, 0.5]), { costBps: 20, rebalanceEvery: 1 });
    // At bar 1 drifted 2/3, 1/3 → trade back to 1/2, 1/2: turnover |Δ| = 1/3 → cost 1/3 × 20 bps on equity 1.5
    expect(rb.equity[1]).toBeCloseTo((1 - 0.002) * 1.5 * (1 - 0.002 / 3), 12);
  });

  it('caps gross leverage', () => {
    expect(capLeverage([3, -1], 2)).toEqual([1.5, -0.5]);
    const d = panelFrom([[100], [110]]);
    const r = backtestWeights(d, [[5], [5]], { costBps: 0, leverageCap: 2 });
    expect(r.equity[1]).toBeCloseTo(1.2, 12);
  });

  it('attribution sums to the P&L', () => {
    const d = syntheticPanel(200, 9);
    const def = strategyById('xsmom')!;
    const r = backtestWeights(d, runStrategy(def, d), { costBps: 5 });
    const sum = r.attribution.reduce((a, x) => a + x.total, 0);
    expect(sum).toBeCloseTo(r.equity[r.equity.length - 1] - 1, 8);
  });
});

describe('quant walk-forward, grid and Monte Carlo', () => {
  const d = syntheticPanel(320, 7);
  const def = strategyById('tsmom')!;

  it('param grid uses declared grids', () => {
    expect(paramGrid(def, {}).length).toBe(3);
    expect(paramGrid(strategyById('meanrev')!, {}).length).toBe(9);
  });

  it('grid search reports IS and OOS', () => {
    const rows = gridSearch(d, def, {}, 0.7);
    expect(rows.length).toBe(3);
    for (const r of rows) expect(Number.isFinite(r.oosSharpe)).toBe(true);
  });

  it('walk-forward produces contiguous OOS folds', () => {
    const wf = walkForward(d, strategyById('meanrev')!, {}, { folds: 3 });
    expect(wf.folds.length).toBe(3);
    for (let k = 1; k < 3; k++) expect(wf.folds[k].oosFrom).toBe(wf.folds[k - 1].oosTo);
    expect(wf.folds[2].oosTo).toBe(320);
    expect(wf.oosEquity.length).toBe(wf.oosRets.length);
    for (const f of wf.folds) expect(f.isTo).toBeLessThanOrEqual(f.oosFrom);
  });

  it('Monte Carlo is deterministic and bands are ordered', () => {
    const rets = Array.from({ length: 200 }, (_, i) => 0.01 * Math.sin(i) + 0.001);
    const a = monteCarlo(rets, { paths: 200, seed: 1 });
    const b = monteCarlo(rets, { paths: 200, seed: 1 });
    expect(a.maxDD).toEqual(b.maxDD);
    const n = rets.length;
    expect(a.bands.p5[n]).toBeLessThanOrEqual(a.bands.p50[n]);
    expect(a.bands.p50[n]).toBeLessThanOrEqual(a.bands.p95[n]);
    expect(a.maxDD.p50).toBeLessThanOrEqual(a.maxDD.p95);
    expect(a.bands.p50.length).toBe(n + 1);
  });

  it('bootstrap blocks run the full block length wherever they start', () => {
    const n = 97;
    const rets = Array.from({ length: n }, (_, i) => (i + 1) / 1e4); // distinct → recoverable indices
    for (const seed of [1, 2, 3, 4, 5]) {
      const eq = monteCarlo(rets, { paths: 1, block: 5, seed }).bands.p50;
      const idx = eq.slice(1).map((e, t) => Math.round((e / eq[t] - 1) * 1e4) - 1);
      let k = 0;
      for (let t = 0; t < idx.length; t++) {
        if (k % 5 === 0 || idx[t - 1] === n - 1) k = 0; // new block (or wrapped past the end)
        else expect(idx[t]).toBe(idx[t - 1] + 1);
        k++;
      }
    }
  });
});
