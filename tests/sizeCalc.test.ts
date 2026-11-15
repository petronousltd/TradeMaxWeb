import { describe, expect, it } from 'vitest';
import { calcCfgOf, calcMarketOf, calcQuoteRate, sizeCalc } from '../src/exec/sizeCalc';

describe('small-move size calculator', () => {
  it('Deriv MT5 synthetic (the screenshot): $100 risk on a 2.26 stop → 44.247 lots, ≈ +$200 at the 4.51 target', () => {
    const cfg = calcCfgOf({ account: 10_000, riskPct: 1 }, 'R_75', 501.77);
    expect(cfg).toMatchObject({ market: 'mt5', contract: 1, minLot: 0.001 });
    const r = sizeCalc('long', 501.77, 499.51, 506.28, 10_000, 100, 500, cfg);
    expect(r.risk.size).toBeCloseTo(44.247, 9);
    expect(r.risk.loss).toBeCloseTo(-100, 1);
    expect(r.risk.profit).toBeCloseTo(199.55, 1);
    expect(r.risk.riskPct).toBeCloseTo(1, 2);
    // Goal $500 from the same 0.90 % move: 110.865 lots, and the stop then costs ≈ $250.
    expect(r.goal.size).toBeCloseTo(110.865, 9);
    expect(r.goal.loss).toBeCloseTo(-250.6, 1);
    expect(r.goal.warn.join()).toMatch(/2\.5% of the account/);
  });

  it('forex lots: EUR/USD 20-pip stop, $100 risk → 0.5 lots, +$200 at 40 pips, margin $110 at 1:500; goal $500 → 1.25 lots', () => {
    const cfg = calcCfgOf({ account: 10_000, riskPct: 1 }, 'frxEURUSD', 1.1);
    expect(cfg).toMatchObject({ market: 'fx', contract: 100_000, quoteRate: 1, leverage: 500 });
    const r = sizeCalc('long', 1.1, 1.098, 1.104, 10_000, 100, 500, cfg);
    expect(r.risk.size).toBeCloseTo(0.5, 9);
    expect(r.risk.profit).toBeCloseTo(200, 6);
    expect(r.risk.margin).toBeCloseTo(110, 6);
    expect(r.goal.size).toBeCloseTo(1.25, 9);
    expect(r.goal.loss).toBeCloseTo(-250, 6);
  });

  it('gold: 100 oz per lot — a $2 stop with $100 risk is 0.5 lots', () => {
    const cfg = calcCfgOf({ account: 10_000, riskPct: 1 }, 'frxXAUUSD', 2650);
    expect(cfg).toMatchObject({ market: 'fx', contract: 100, quoteRate: 1 });
    expect(sizeCalc('long', 2650, 2648, 2656, 10_000, 100, 500, cfg).risk.size).toBeCloseTo(0.5, 9);
  });

  it('USD/JPY converts the quote (1 ÷ price); a cross needs the rate; the spread is charged', () => {
    expect(calcQuoteRate('frxUSDJPY', 150)).toBeCloseTo(1 / 150, 12);
    expect(calcQuoteRate('frxEURGBP', 0.85)).toBe(0);
    const cfg = { ...calcCfgOf({ account: 10_000, riskPct: 1 }, 'frxUSDJPY', 150), spread: 0.02 };
    const r = sizeCalc('short', 150, 150.3, 149.4, 10_000, 100, 300, cfg);
    // $ per lot per 1.00 = 100 000 ÷ 150 = 666.67; stop 0.30 + spread 0.02 → $213.33 per lot → 0.46 lots.
    expect(r.risk.size).toBeCloseTo(0.46, 9);
    expect(r.risk.cost).toBeCloseTo(0.46 * 0.02 * (100_000 / 150), 6);
    expect(sizeCalc('long', 0.85, 0.849, 0.852, 10_000, 100, 300, calcCfgOf({ account: 10_000, riskPct: 1 }, 'frxEURGBP', 0.85)).risk.warn.join()).toMatch(/cross pair/);
  });

  it('Deriv Multipliers: stake × multiplier × % move; the loss stops at the stake beyond the wipe point', () => {
    const cfg = calcCfgOf({ account: 1_000, riskPct: 10, market: 'mult', multiplier: 100 }, 'R_75', 1000);
    const r = sizeCalc('long', 1000, 995, 1010, 1_000, 100, 400, cfg);
    expect(r.wipePct).toBeCloseTo(1, 9);
    expect(r.risk).toMatchObject({ unit: 'stake', size: 200 });
    expect(r.risk.profit).toBeCloseTo(200, 6);
    expect(r.risk.loss).toBeCloseTo(-100, 6);
    expect(r.goal.size).toBeCloseTo(400, 6);
    // A 2 % stop with ×100: the stake is gone at 1 % → risk the whole stake.
    const far = sizeCalc('long', 1000, 980, 1010, 1_000, 100, 400, cfg);
    expect(far.risk.size).toBeCloseTo(100, 6);
    expect(far.risk.loss).toBeCloseTo(-100, 6);
    expect(far.risk.warn.join()).toMatch(/stake-wipe point/);
  });

  it('knows the markets by symbol and rejects a box with the stop on the wrong side', () => {
    expect(calcMarketOf('frxGBPUSD')).toBe('fx');
    expect(calcMarketOf('R_75')).toBe('syn');
    expect(calcMarketOf('BOOM1000')).toBe('syn');
    expect(calcMarketOf('1HZ100V')).toBe('syn');
    expect(sizeCalc('long', 100, 101, 102, 1000, 10, 50, calcCfgOf({ account: 1000, riskPct: 1 }, 'R_75', 100)).valid).toBe(false);
  });
});
