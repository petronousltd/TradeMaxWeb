import { describe, expect, it } from 'vitest';
import { accountHealth, cashTargetPrice, existingLossAtStop, positionPnlAt, failPrices, liquidationPrices, lossLadder, openPnl, propFloor, propPlan, propSize, PropSizeInput, replayLog, rulesFromPct, simulate } from '../src/exec/propCalc';

const ACC = { startBalance: 50_000, maxDD: 2_000, type: 'trailing-intraday' as const, lock: true, divisor: 7 };
const base: PropSizeInput = { ...ACC, balance: 50_000, peak: 50_000, stopPoints: 18, pointValue: 2, commission: 1.24, dailyLimit: 0, todayPnl: 0, rewardR: 2 };

describe('Drawdown ÷ 7 — the video\'s numbers', () => {
  it('$2,000 → $285.71; lose it → $1,714.29 → $244.90', () => {
    const r = propSize(base);
    expect(r.remaining).toBe(2000);
    expect(r.budget).toBeCloseTo(285.71, 2);
    expect(r.nextRemaining).toBeCloseTo(1714.29, 2);
    expect(r.nextBudget).toBeCloseTo(244.9, 2);
  });

  it('the straight-loss ladder (each loss is 6/7 of the one before)', () => {
    const l = lossLadder(2000, 7, 7);
    const want = [[2000, 285.71], [1714.29, 244.9], [1469.39, 209.91], [1259.48, 179.93], [1079.55, 154.22], [925.33, 132.19], [793.14, 113.31], [679.83, 97.12]];
    want.forEach(([rem, risk], i) => {
      expect(l[i].remaining).toBeCloseTo(rem, 2);
      expect(l[i].risk).toBeCloseTo(risk, 2);
    });
    expect(l[7].remaining / 2000).toBeCloseTo(0.34, 2); // ~34 % left after 7 straight losses
  });
});

describe('floor', () => {
  it('trailing: peak 50k → 48k; 51k → 49k; with the lock it stops at the start balance', () => {
    expect(propFloor(ACC, 50_000)).toBe(48_000);
    expect(propFloor(ACC, 51_000)).toBe(49_000);
    expect(propFloor(ACC, 53_000)).toBe(50_000);
    expect(propFloor({ ...ACC, lock: false }, 53_000)).toBe(51_000);
    expect(propFloor({ ...ACC, type: 'static' }, 53_000)).toBe(48_000);
  });
});

describe('contracts', () => {
  it('MNQ, 18-point stop, $245 budget → floor(245 / (36 + 1.24)) = 6 contracts', () => {
    const r = propSize({ ...base, balance: 49_715 }); // floor 48,000 → remaining 1,715 → budget 245
    expect(r.budget).toBeCloseTo(245, 6);
    expect(r.perContract).toBeCloseTo(37.24, 6);
    expect(r.contracts).toBe(6);
    expect(r.actualRisk).toBeCloseTo(223.44, 2);
    expect(r.warnings).toHaveLength(0);
  });

  it('budget below 1 contract → 0 contracts and the warning', () => {
    const r = propSize({ ...base, stopPoints: 200 }); // 400 + 1.24 per contract > 285.71
    expect(r.contracts).toBe(0);
    expect(r.warnings.join(' ')).toMatch(/below 1 contract/);
  });

  it('losses until the budget drops below one contract', () => {
    const r = propSize(base); // 37.24 per contract, 2,000 remaining
    expect(r.lossesToMin).toBe(Math.ceil(Math.log((37.24 * 7) / 2000) / Math.log(6 / 7)));
    const ladder = lossLadder(2000, 7, r.lossesToMin);
    expect(ladder[r.lossesToMin].risk).toBeLessThan(37.24);
    expect(ladder[r.lossesToMin - 1].risk).toBeGreaterThanOrEqual(37.24);
  });

  it('daily loss limit caps the budget at the daily room ÷ 2', () => {
    const r = propSize({ ...base, dailyLimit: 500, todayPnl: -200 }); // 300 left today → 150
    expect(r.budget).toBe(150);
    expect(r.dailyCapped).toBe(true);
  });

  it('breached and under-25 % warnings', () => {
    expect(propSize({ ...base, balance: 48_000 }).breached).toBe(true);
    expect(propSize({ ...base, balance: 48_400 }).warnings.join(' ')).toMatch(/under 25 %/);
  });
});

describe('trade log', () => {
  it('loss shrinks the room, a win trails the limit back up', () => {
    const rows = replayLog(ACC, [{ pnl: -285 }, { pnl: 600 }, { pnl: -100 }]);
    expect(rows[0]).toMatchObject({ balance: 49_715, floor: 48_000, remaining: 1_715 });
    expect(rows[0].nextRisk).toBeCloseTo(245, 6);
    expect(rows[1]).toMatchObject({ balance: 50_315, peak: 50_315, floor: 48_315, remaining: 2_000 });
    expect(rows[2]).toMatchObject({ balance: 50_215, peak: 50_315, floor: 48_315, remaining: 1_900 });
  });

  it('end-of-day trailing only moves on each day\'s last balance', () => {
    const D = 86_400_000;
    const trades = [{ pnl: 1_000, t: 1 * D + 1 }, { pnl: -800, t: 1 * D + 2 }, { pnl: 0, t: 2 * D }];
    const intra = replayLog(ACC, trades);
    const eod = replayLog({ ...ACC, type: 'trailing-eod' }, trades);
    expect(intra[1].floor).toBe(49_000); // the intraday high (51,000) moved it
    expect(eod[1].floor).toBe(48_200); // only the day's close (50,200) counts
    expect(eod[1].remaining).toBe(2_000);
  });

  it('stops at the breach', () => {
    const rows = replayLog(ACC, [{ pnl: -2_100 }, { pnl: 5_000 }]);
    expect(rows[0].breached).toBe(true);
    expect(rows[1].balance).toBe(47_900);
    expect(rows[1].nextRisk).toBe(0);
  });
});

describe('simulation', () => {
  it('÷7 sizing is ruined less often than a fixed $ risk on the same losing sequences', () => {
    const r = simulate({ ...ACC, trades: 60, sims: 2000, winRate: 0.35, rewardR: 1.5, fixedRisk: 0, seed: 7 });
    expect(r.fixedRisk).toBeCloseTo(285.71, 2);
    expect(r.divided.ruin).toBeLessThan(r.fixed.ruin);
    expect(r.fixed.ruin).toBeGreaterThan(0.5);
    // Deterministic for a seed.
    expect(simulate({ ...ACC, trades: 60, sims: 2000, winRate: 0.35, rewardR: 1.5, fixedRisk: 0, seed: 7 })).toEqual(r);
  });
});

describe('rules in % of the account', () => {
  it('converts the firm\'s % rules to $', () => {
    expect(rulesFromPct(50_000, { maxLossPct: 4, dailyLossPct: 2, targetPct: 6 })).toEqual({ maxDD: 2_000, dailyLimit: 1_000, target: 3_000 });
    expect(rulesFromPct(100_000, { maxLossPct: 10, dailyLossPct: 5, targetPct: 8 })).toEqual({ maxDD: 10_000, dailyLimit: 5_000, target: 8_000 });
    expect(rulesFromPct(25_000, { maxLossPct: 6, dailyLossPct: 0, targetPct: 0 })).toEqual({ maxDD: 1_500, dailyLimit: 0, target: 0 });
  });
});

describe('dynamic plan', () => {
  const P = { ...ACC, balance: 50_000, peak: 50_000, target: 3_000, dailyLimit: 1_000, todayPnl: 0, risk: 280, winProfit: 560, recent: [] as number[] };
  it('win and loss branches, daily room and the path to the target', () => {
    const p = propPlan(P);
    expect(p.status).toBe('trade');
    expect(p.ifWin).toMatchObject({ balance: 50_560, floor: 48_560, remaining: 2_000 }); // the limit trails up
    expect(p.ifWin.nextRisk).toBeCloseTo(285.71, 2);
    expect(p.ifLoss).toMatchObject({ balance: 49_720, floor: 48_000, remaining: 1_720 });
    expect(p.ifLoss.nextRisk).toBeCloseTo(245.71, 2);
    expect(p.tradesLeftToday).toBe(3); // 1,000 / 280
    expect(p.toTarget).toBe(3_000);
    expect(p.winsToTarget).toBe(6); // 3,000 / 560 → 5.36 → 6
    expect(p.steps.join(' ')).toMatch(/If it WINS.*If it LOSES.*Today.*Target/);
  });
  it('stops: done for today, take a break, defensive, target reached, breached', () => {
    expect(propPlan({ ...P, todayPnl: -800 }).status).toBe('stop-today'); // 200 left < 280
    expect(propPlan({ ...P, recent: [100, -250, -240, -210] })).toMatchObject({ status: 'break', lossStreak: 3 });
    expect(propPlan({ ...P, balance: 48_400 }).status).toBe('defensive');
    expect(propPlan({ ...P, balance: 53_000, peak: 53_000 }).status).toBe('target');
    expect(propPlan({ ...P, balance: 48_000 }).status).toBe('breached');
    expect(propPlan({ ...P, dailyLimit: 0 }).tradesLeftToday).toBe(Infinity);
  });
});

describe('order ticket numbers', () => {
  it('fail price: the move that uses the room left, costs included', () => {
    // 2 lots × $100 per 1.0 move = $200 per point; room $1,000, costs $40 → 4.8 points.
    const f = failPrices({ entry: 2000, qty: 2, pointValuePerLot: 100, costs: 40, room: 1000 });
    expect(f.long).toBeCloseTo(1995.2, 9);
    expect(f.short).toBeCloseTo(2004.8, 9);
    expect(failPrices({ entry: 2000, qty: 0, pointValuePerLot: 100, costs: 0, room: 1000 })).toEqual({});
  });
  it('liquidation: 25× with 0.5 % maintenance', () => {
    const l = liquidationPrices(2000, 25, 0.5);
    expect(l.long).toBeCloseTo(2000 * (1 - 0.035), 9);
    expect(l.short).toBeCloseTo(2000 * (1 + 0.035), 9);
    expect(liquidationPrices(2000, 1, 0.5)).toEqual({});
  });
  it('open P&L and account health', () => {
    const o = { side: 'short' as const, symbol: 'X', entry: 100, qty: 3, stop: 101, target: 98, pointValuePerLot: 10, costs: 6, t: 0 };
    expect(openPnl(o, 99)).toBeCloseTo(24, 9);
    const h = accountHealth({ equity: 49_200, floor: 48_000, maxDD: 2_000 });
    expect(h).toMatchObject({ room: 1200, pct: 0.6, level: 'good' });
    expect(accountHealth({ equity: 48_300, floor: 48_000, maxDD: 2_000 }).level).toBe('danger');
  });
});

describe('planning by cash ($ loss at SL, $ profit at TP)', () => {
  // The SPCX example: short 1.2525 already open @ 137.02, add a short @ 136.39, stop 140, 0.167 / unit costs.
  const open = { qty: 1.2525, entry: 137.02, costPerLot: 0.0835 };
  it('budget for the new order = wanted loss − what the open position loses at the stop', () => {
    const ex = existingLossAtStop('short', open, 140, 1);
    expect(ex).toBeCloseTo(1.2525 * (140 - 137.02 + 0.0835), 9);
    const perUnit = 140 - 136.39 + 0.167;
    const qty = (200 - ex) / perUnit;
    expect(qty).toBeCloseTo(51.94, 1);
    const legs = [open, { qty, entry: 136.39, costPerLot: 0.167 }];
    expect(-positionPnlAt('short', legs, 140, 1)).toBeCloseTo(200, 6);
    const tp = cashTargetPrice('short', legs, 1000, 1)!;
    expect(tp).toBeCloseTo(117.44, 1);
    expect(positionPnlAt('short', legs, tp, 1)).toBeCloseTo(1000, 6);
  });
  it('long, no open position: TP above the entry by (profit + costs) / size', () => {
    const legs = [{ qty: 35.79, entry: 136.53, costPerLot: 0.167 }];
    const tp = cashTargetPrice('long', legs, 1000, 1)!;
    expect(tp).toBeCloseTo(136.53 + (1000 + 35.79 * 0.167) / 35.79, 9);
    expect(cashTargetPrice('long', [], 1000, 1)).toBeUndefined();
  });
});
