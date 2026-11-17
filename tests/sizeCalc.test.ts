import { describe, expect, it } from 'vitest';
import { calcAmounts, calcCfgOf, calcFutRoot, calcLock, calcLockLine, calcMarketOf, calcQuoteRate, sizeCalc } from '../src/exec/sizeCalc';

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
    // Sized from the $ amounts only: no account-balance warnings.
    expect(r.goal.warn).toEqual([]);
  });

  it('gold by any name is 100 oz per lot; $100 on a 4.85 stop → 0.2 lots, not the forex 100 000 units', () => {
    for (const sym of ['XAUUSD', 'frxXAUUSD', 'XAU_USD', 'OANDA:XAU_USD', 'xyz:GOLD', 'GOLD']) {
      const cfg = calcCfgOf({ account: 10_000, riskPct: 1 }, sym, 3858.91);
      expect(cfg, sym).toMatchObject({ market: 'fx', contract: 100, quoteRate: 1 });
      const r = sizeCalc('long', 3858.91, 3854.06, 3868.59, 10_000, 100, 500, cfg);
      expect(r.risk.size, sym).toBeCloseTo(0.2, 9);
      expect(r.risk.warn, sym).toEqual([]);
    }
    // "Forex" forced on something that is not a pair (an index / crypto CFD): 1 unit per lot, no cross-pair warning.
    const cfd = calcCfgOf({ account: 10_000, riskPct: 1, market: 'fx' }, 'ETHUSDT', 3858.91);
    expect(cfd).toMatchObject({ contract: 1, quoteRate: 1 });
    expect(sizeCalc('long', 3858.91, 3854.06, 3868.59, 10_000, 100, 500, cfd).risk.size).toBeCloseTo(20.61, 9);
  });

  it('under the broker minimum: the exact lots needed, with a note — never swapped for the minimum', () => {
    const cfg = calcCfgOf({ account: 10_000, riskPct: 1 }, 'frxEURUSD', 1.1);
    // $1 on a 20-pip stop needs 0.005 lots (min 0.01).
    const r = sizeCalc('long', 1.1, 1.098, 1.104, 10_000, 1, 2, cfg);
    expect(r.risk.size).toBeCloseTo(0.005, 9);
    expect(r.risk.loss).toBeCloseTo(-1, 9);
    expect(r.risk.warn.join()).toMatch(/under the 0\.01 lot minimum/);
    expect(calcAmounts({ account: 10_000, riskPct: 1, slAmt: 40, tpAmt: 0 })).toEqual({ riskAmt: 40, goal: 200 });
    expect(calcAmounts({ account: 10_000, riskPct: 1 })).toEqual({ riskAmt: 100, goal: 500 });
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

  it('futures: whole contracts from the point value, commission included; the micro when 1 contract is too big', () => {
    expect(calcFutRoot('ESZ5')).toBe('ES');
    expect(calcFutRoot('MESZ25')).toBe('MES');
    expect(calcFutRoot('NQ1!')).toBe('NQ');
    expect(calcFutRoot('/MNQ')).toBe('MNQ');
    expect(calcFutRoot('R_75')).toBeUndefined();
    expect(calcMarketOf('ESZ5')).toBe('fut');
    // ES: 4-point stop = $200 + $4 commission per contract → $500 risk = 2 contracts; 8-point target = $396 net each.
    const es = calcCfgOf({ account: 25_000, riskPct: 2, commission: 4, contractMargin: 1000 }, 'ESZ5', 6000);
    expect(es).toMatchObject({ market: 'fut', pointValue: 50, minLot: 1 });
    const r = sizeCalc('long', 6000, 5996, 6008, 25_000, 500, 2000, es);
    expect(r.risk).toMatchObject({ unit: 'contract', size: 2 });
    expect(r.risk.loss).toBeCloseTo(-408, 9);
    expect(r.risk.profit).toBeCloseTo(792, 9);
    expect(r.risk.margin).toBeCloseTo(2000, 9);
    // Goal $2 000 → ceil(2000 / 396) = 6 contracts, −$1 224 at the stop.
    expect(r.goal.size).toBe(6);
    expect(r.goal.loss).toBeCloseTo(-1224, 9);
    // $100 risk on ES with a 4-point stop: 1 contract risks $200 → still 1, with a warning to use MES.
    const small = sizeCalc('long', 6000, 5996, 6008, 25_000, 100, 500, es);
    expect(small.risk.size).toBe(1);
    expect(small.risk.warn.join()).toMatch(/micro/);
    // MES = $5 / point: the same $100 → 4 contracts (4 × ($20 + $4) = $96).
    const mes = sizeCalc('long', 6000, 5996, 6008, 25_000, 100, 500, calcCfgOf({ account: 25_000, riskPct: 0.4, commission: 4 }, 'MESZ5', 6000));
    expect(mes.risk.size).toBe(4);
  });

  it('amount lock: SL $ and TP $ fix the size; the stop sets the target, the target sets the stop — exact amounts', () => {
    const syn = calcCfgOf({ account: 10_000, riskPct: 1 }, 'R_75', 1000);
    // Stop 10 points away, $100 / $300 → 10 lots, target 30 points away.
    const a = calcLock('long', 1000, 990, 1010, 'stop', 100, 300, 10_000, syn)!;
    expect(a).toMatchObject({ size: 10, unit: 'lot' });
    expect(a.target).toBeCloseTo(1030, 9);
    expect(a.loss).toBeCloseTo(-100, 9);
    expect(a.profit).toBeCloseTo(300, 9);
    // Drag the target to 60 points → 5 lots → the stop moves to 20 points.
    const b = calcLock('long', 1000, 990, 1060, 'target', 100, 300, 10_000, syn)!;
    expect(b.size).toBe(5);
    expect(b.stop).toBeCloseTo(980, 9);
    // A short mirrors it.
    expect(calcLock('short', 1000, 1010, 990, 'stop', 100, 300, 10_000, syn)!.target).toBeCloseTo(970, 9);
    // Forex: 17-pip stop → 0.58 lots (rounded down), the stop re-placed so the loss is exactly $100.
    const fx = calcLock('long', 1.1, 1.0983, 1.104, 'stop', 100, 250, 10_000, calcCfgOf({ account: 10_000, riskPct: 1 }, 'frxEURUSD', 1.1))!;
    expect(fx.size).toBeCloseTo(0.58, 9);
    expect(fx.loss).toBeCloseTo(-100, 6);
    expect(fx.profit).toBeCloseTo(250, 6);
    expect(fx.stop).toBeLessThan(1.0983);
  });

  it('amount lock on futures: contracts, the commission inside the amounts, leverage %', () => {
    const es = calcCfgOf({ account: 25_000, riskPct: 1, commission: 4 }, 'ESZ5', 6000);
    const k = calcLock('long', 6000, 5996, 6008, 'stop', 500, 1000, 25_000, es)!;
    expect(k).toMatchObject({ unit: 'contract', size: 2 });
    expect(k.stop).toBeCloseTo(5995.08, 9);
    expect(k.target).toBeCloseTo(6010.08, 9);
    expect(k.loss).toBeCloseTo(-500, 9);
    expect(k.profit).toBeCloseTo(1000, 9);
    expect(k.levUsed * 100).toBeCloseTo(2400, 6); // 2 × $50 × 6000 = $600 000 on $25 000
    // Default leverage: no margin $/contract set → no margin shown, and nothing from the account balance.
    expect(calcLockLine(k, es, 500, 1000)).toBe('🔒 SL $500.00 · TP $1,000 → 2 contracts · −$500.00 / +$1,000');
    // The 10× chip: margin = 2 × $50 × 6000 ÷ 10 = $60 000.
    const es10 = calcCfgOf({ account: 25_000, riskPct: 1, commission: 4, leverage: 10 }, 'ESZ5', 6000);
    const k10 = calcLock('long', 6000, 5996, 6008, 'stop', 500, 1000, 25_000, es10)!;
    expect(k10.margin).toBeCloseTo(60_000, 6);
    expect(calcLockLine(k10, es10, 500, 1000)).toMatch(/2 contracts · −\$500\.00 \/ \+\$1,000 · 10× · margin \$60,000$/);
    expect(sizeCalc('long', 6000, 5996, 6008, 25_000, 500, 2000, es10).risk.margin).toBeCloseTo(60_000, 6);
    // $100 with a 4-point ES stop: 1 contract is already more → a warning.
    expect(calcLock('long', 6000, 5996, 6008, 'stop', 100, 300, 25_000, es)!.warn.join()).toMatch(/minimum 1 contract/);
  });

  it('knows the markets by symbol and rejects a box with the stop on the wrong side', () => {
    expect(calcMarketOf('frxGBPUSD')).toBe('fx');
    expect(calcMarketOf('R_75')).toBe('syn');
    expect(calcMarketOf('BOOM1000')).toBe('syn');
    expect(calcMarketOf('1HZ100V')).toBe('syn');
    expect(sizeCalc('long', 100, 101, 102, 1000, 10, 50, calcCfgOf({ account: 1000, riskPct: 1 }, 'R_75', 100)).valid).toBe(false);
  });
});
