import { describe, expect, it } from 'vitest';
import { BtTrade, kpis, monteCarlo, normCdf, pValueT, simulate, SimOpts, wilson } from '../src/report/metrics';

const H = 3_600_000;
const DAY = 24 * H;
const T0 = Date.UTC(2026, 0, 5); // a Monday
const tr = (i: number, r: number, hold = 1, dir: 1 | -1 = 1, symbol = 'A'): BtTrade => ({ symbol, venue: 'X', dir, entry: 100, sl: 99, r, how: r > 0 ? 'tp' : 'sl', tFill: T0 + i * H, tExit: T0 + (i + hold) * H });
const fixed = (balance: number, risk = 200, extra: Partial<SimOpts> = {}): SimOpts => ({ balance, sizing: 'fixed', risk, costPerTrade: 0, maxOpen: 0, ...extra });

describe('report metrics: simulate', () => {
  it('fixed $ risk: P&L = R × risk, balance after each exit', () => {
    const s = simulate([tr(0, 2), tr(2, -1), tr(4, 3)], fixed(10_000), T0);
    expect(s.taken.map((t) => t.pnl)).toEqual([400, -200, 600]);
    expect(s.end).toBe(10_800);
    expect(s.curve.map((c) => c[1])).toEqual([10_000, 10_400, 10_200, 10_800]);
  });

  it('a $1,000 account at $200 a trade is out after five straight losses (later winners are skipped)', () => {
    const ts = [0, 1, 2, 3, 4].map((i) => tr(i * 2, -1)).concat([tr(20, 5)]);
    const s = simulate(ts, fixed(1000), T0);
    expect(s.end).toBe(0);
    expect(s.taken).toHaveLength(5);
    expect(s.skippedMoney).toBe(1);
    expect(s.ruinAt).toBe(T0 + 20 * H);
  });

  it('committed risk limits trades open at once; the cap skips the rest', () => {
    // Three overlapping trades on $500 at $200: only two fit.
    const ts = [tr(0, 1, 10), tr(1, 1, 10), tr(2, 1, 10)];
    expect(simulate(ts, fixed(500), T0).taken).toHaveLength(2);
    const capped = simulate(ts, fixed(10_000, 200, { maxOpen: 1 }), T0);
    expect(capped.taken).toHaveLength(1);
    expect(capped.skippedCap).toBe(2);
    expect(capped.maxOpen).toBe(1);
  });

  it('percent sizing compounds and costs come off every trade', () => {
    const s = simulate([tr(0, 1), tr(2, 1)], { balance: 10_000, sizing: 'percent', risk: 1, costPerTrade: 10, maxOpen: 0 }, T0);
    expect(s.taken[0].pnl).toBe(90); // 1 % of 10,000 = 100, minus 10
    expect(s.taken[1].riskUsd).toBeCloseTo(100.9, 10);
    expect(s.taken[0].rNet).toBeCloseTo(0.9, 10);
  });

  it('a trade that fills and exits on the same bar is opened before it is settled', () => {
    const s = simulate([{ ...tr(0, -1), tExit: T0 }], fixed(1000), T0);
    expect(s.taken).toHaveLength(1);
    expect(s.end).toBe(800);
  });
});

describe('report metrics: kpis', () => {
  const ts = [tr(0, 2), tr(3, -1), tr(6, -1), tr(9, 4), tr(12, -1, 1, -1), tr(15, 2, 1, -1, 'B')];
  const s = simulate(ts, fixed(10_000), T0);
  const k = kpis(s, T0, T0 + 30 * DAY);

  it('win rate, profit factor, expectancy, payoff and break-even win rate', () => {
    expect(k.trades).toBe(6);
    expect(k.wins).toBe(3);
    expect(k.winRate).toBe(50);
    expect(k.grossProfit).toBe(1600);
    expect(k.grossLoss).toBe(600);
    expect(k.profitFactor).toBeCloseTo(1600 / 600, 10);
    expect(k.expectancyR).toBeCloseTo(5 / 6, 10);
    expect(k.payoff).toBeCloseTo(8 / 3, 10);
    expect(k.breakEvenWin).toBeCloseTo(100 / (1 + 8 / 3), 10);
    expect(k.kellyPct).toBeCloseTo((0.5 - 0.5 / (8 / 3)) * 100, 10);
  });

  it('drawdown in $ and %, streaks, breakdowns', () => {
    // 10,000 → 10,400 → 10,200 → 10,000: drop of 400 from 10,400.
    expect(k.maxDdUsd).toBe(400);
    expect(k.maxDdPct).toBeCloseTo((400 / 10_400) * 100, 10);
    expect(k.maxLossStreak).toBe(2);
    expect(k.byDir.map((g) => [g.key, g.n])).toEqual([
      ['Long', 4],
      ['Short', 2],
    ]);
    expect(k.bySymbol[0].key).toBe('X|A');
    expect(k.monthly.map(([m]) => m)).toEqual(['2026-01', '2026-02']);
    expect(k.monthly[0][1]).toBeCloseTo(10, 10);
    expect(k.monthly[1][1]).toBe(0);
    expect(k.rHist.reduce((a, [, c]) => a + c, 0)).toBe(6);
  });

  it('daily series covers the period and Sharpe has the sign of the return', () => {
    expect(k.daily).toHaveLength(30);
    expect(k.daily.at(-1)![1]).toBe(11_000);
    expect(k.sharpe).toBeGreaterThan(0);
    expect(k.returnPct).toBeCloseTo(10, 10);
  });
});

describe('report metrics: statistics helpers and Monte Carlo', () => {
  it('normal CDF, t p-value and Wilson interval', () => {
    expect(normCdf(0)).toBeCloseTo(0.5, 6);
    expect(normCdf(1.959964)).toBeCloseTo(0.975, 4);
    expect(pValueT(1.959964, 10_000)).toBeCloseTo(0.05, 3);
    expect(pValueT(2.228, 10)).toBeCloseTo(0.05, 2); // Student t, df 10
    const [lo, hi] = wilson(48, 245);
    expect(lo).toBeCloseTo(15.1, 0);
    expect(hi).toBeCloseTo(25.0, 0);
  });

  it('Monte Carlo is seeded, ordered, and a losing-only system is always ruined', () => {
    const a = monteCarlo([2, -1, -1, 3, -1], fixed(10_000), 300, 7);
    const b = monteCarlo([2, -1, -1, 3, -1], fixed(10_000), 300, 7);
    expect(a).toEqual(b);
    expect(a.end[0]).toBeLessThanOrEqual(a.end[2]);
    expect(a.end[2]).toBeLessThanOrEqual(a.end[4]);
    expect(a.bands[0]).toEqual([10_000, 10_000, 10_000]);
    const dead = monteCarlo(Array(20).fill(-1), fixed(1000), 50);
    expect(dead.ruinPct).toBe(100);
    expect(dead.end[4]).toBe(0);
  });
});

describe('report metrics: robustness', () => {
  it('splits 70/30, stresses costs and rolls a window', async () => {
    const { robustness } = await import('../src/report/metrics');
    const ts = Array.from({ length: 60 }, (_, i) => tr(i * 10, i < 42 ? (i % 2 ? 2 : -1) : -1));
    const rb = robustness(ts, fixed(10_000, 100), T0, T0 + 600 * H);
    expect(rb.split).toBe(T0 + 420 * H);
    expect(rb.is.trades).toBe(42);
    expect(rb.oos.trades).toBe(18);
    expect(rb.is.expectancyR).toBeGreaterThan(0);
    expect(rb.oos.expectancyR).toBe(-1);
    expect(rb.costRows[0].expR).toBeCloseTo(rb.breakEvenCostR, 10);
    expect(rb.costRows[2].expR).toBeCloseTo(rb.breakEvenCostR - 0.1, 10); // +0.1R cost a trade
    expect(rb.window).toBe(12);
    expect(rb.rolling).toHaveLength(60 - 12 + 1);
    expect(rb.rolling.at(-1)![1]).toBe(0);
  });
});

describe('report metrics: exchange and futures sizing', () => {
  // Entry 100, stop 99 → 1 % stop distance.
  it('USD amount × leverage: order value, fees, P&L', () => {
    const s = simulate([tr(0, 2)], { balance: 10_000, sizing: 'notional', risk: 1000, costPerTrade: 0, maxOpen: 0, leverage: 10, feePct: 0.01 }, T0);
    const t = s.taken[0];
    expect(t.orderValue).toBe(10_000);
    expect(t.riskUsd).toBeCloseTo(100, 10); // 1 % of 10,000
    expect(t.cost).toBeCloseTo(2, 10); // 0.01 % × 10,000 × 2 sides
    expect(t.pnl).toBeCloseTo(198, 10);
  });

  it('% of balance × leverage, and a stop beyond liquidation loses the margin', () => {
    // 50x: liquidation at 2 % − 0.5 % = 1.5 %; a 1 % stop is inside → normal 1R loss.
    const ok = simulate([tr(0, -1)], { balance: 10_000, sizing: 'margin', risk: 10, costPerTrade: 0, maxOpen: 0, leverage: 50 }, T0);
    expect(ok.taken[0].pnl).toBeCloseTo(-500, 10); // margin 1,000 × 50 = 50,000 × 1 %
    expect(ok.liquidations).toBe(0);
    // 100x: liquidation at 1 % − 0.5 % = 0.5 % < the 1 % stop → liquidated, the 1,000 margin is lost.
    const liq = simulate([tr(0, -1), tr(2, 3)], { balance: 10_000, sizing: 'margin', risk: 10, costPerTrade: 0, maxOpen: 0, leverage: 100 }, T0);
    expect(liq.taken[0].liquidated).toBe(true);
    expect(liq.taken[0].how).toBe('liquidated');
    expect(liq.taken[0].pnl).toBe(-1000);
    expect(liq.liquidations).toBe(1);
    expect(liq.stopBeyondLiq).toBe(2);
  });

  it('futures contracts: contracts × $ per point × stop distance, commission per contract', () => {
    const s = simulate([tr(0, 1.5)], { balance: 50_000, sizing: 'contracts', risk: 2, costPerTrade: 0, maxOpen: 0, pointValue: 50, commission: 4 }, T0);
    expect(s.taken[0].riskUsd).toBe(100); // 2 × $50 × 1 point
    expect(s.taken[0].pnl).toBe(142); // 1.5R × 100 − 2 × $4
  });
});
