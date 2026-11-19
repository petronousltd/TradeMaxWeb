import { describe, expect, it } from 'vitest';
import { propAccountFrom, propLotSpec, propPosition, propPositionLines } from '../src/exec/propPosition';

const state = (s: Record<string, unknown>) => JSON.stringify({ startBalance: 50_000, maxDD: 2_000, dailyLimit: 0, target: 3_000, type: 'trailing-intraday', lock: true, divisor: 7, useLog: true, log: [], ...s });

describe('Prop position (Prop calc engine on the long / short tool)', () => {
  it('reads the Prop calc account: the trade log sets the balance and the trailing peak', () => {
    const a = propAccountFrom(state({ log: [{ pnl: 500 }, { pnl: -200 }] }));
    expect(a.balance).toBe(50_300);
    expect(a.peak).toBe(50_500);
    expect(a.recent).toEqual([500, -200]);
    // % rules: 4 % max loss of 50 000 = 2 000.
    expect(propAccountFrom(state({ rulesPct: true, maxLossPct: 4, dailyPct: 2, targetPct: 6 }))).toMatchObject({ maxDD: 2_000, dailyLimit: 1_000, target: 3_000 });
    expect(propAccountFrom(null)).toMatchObject({ startBalance: 50_000, balance: 50_000, divisor: 7 });
  });

  it('lots only — forex 100 000 units, gold 100 oz, synthetics 1 unit (no futures)', () => {
    expect(propLotSpec('frxEURUSD', 1.1)).toMatchObject({ usdPerPoint: 100_000, step: 0.01 });
    expect(propLotSpec('XAUUSD', 3800)).toMatchObject({ usdPerPoint: 100, minLot: 0.01 });
    expect(propLotSpec('R_75', 40_000)).toMatchObject({ usdPerPoint: 1, step: 0.001 });
    // A futures symbol is not treated as a futures contract here.
    expect(propLotSpec('ESZ5', 6000).usdPerPoint).toBe(1);
  });

  it('room ÷ N → lots at the drawn stop, the $ at stop and target, and the plan', () => {
    const a = propAccountFrom(state({}));
    // Room 2 000, ÷7 = 285.71 budget. Gold: 4.85 stop × 100 = 485 per lot → 0.58 lots.
    const r = propPosition('long', 3858.91, 3854.06, 3868.59, 'XAUUSD', a);
    expect(r.budget).toBeCloseTo(2000 / 7, 6);
    expect(r.lots).toBeCloseTo(0.58, 9);
    expect(r.risk).toBeCloseTo(0.58 * 485, 6);
    expect(r.risk).toBeLessThanOrEqual(r.budget);
    expect(r.profit).toBeCloseTo(0.58 * 968, 6);
    expect(r.plan?.status).toBe('trade');
    const L = propPositionLines(r, a);
    expect(L.size).toMatch(/^PROP ÷7: 0\.58 lots/);
    expect(L.branches.join('\n')).toMatch(/If it WINS/);
  });

  it('a short mirrors it; a budget under the minimum lot = no trade; a breached account says so', () => {
    const a = propAccountFrom(state({}));
    expect(propPosition('short', 1.1, 1.102, 1.096, 'frxEURUSD', a).lots).toBeCloseTo(1.42, 9); // 285.71 / 200 per lot
    const tiny = propAccountFrom(state({ maxDD: 10 }));
    const t = propPosition('long', 3858, 3848, 3878, 'XAUUSD', tiny);
    expect(t.lots).toBe(0);
    expect(t.warnings.join()).toMatch(/under the minimum/);
    const gone = propAccountFrom(state({ log: [{ pnl: -2_100 }] }));
    const g = propPosition('long', 3858, 3848, 3878, 'XAUUSD', gone);
    expect(g.lots).toBe(0);
    expect(g.plan?.status).toBe('breached');
  });
});
