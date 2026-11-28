import { describe, expect, it } from 'vitest';
import { stakePlan } from '../src/exec/stakeCalc';
import { propAccountFrom, propLotSpec, propPosition, propStake } from '../src/exec/propPosition';

const base = { side: 'long' as const, entry: 100, stop: 98, target: 110, riskUsd: 100, feePct: 0, mmPct: 0.5, maxLev: 50 };

describe('stakePlan — stake $ and leverage from the $ risk / $ target and the box', () => {
  it('sizes by the risk and picks the highest leverage with the liquidation 1.5× the stop away', () => {
    const r = stakePlan(base);
    expect(r.qty).toBeCloseTo(50, 9);
    expect(r.notional).toBeCloseTo(5000, 6);
    expect(r.risk).toBeCloseTo(100, 6);
    expect(r.profit).toBeCloseTo(500, 6);
    expect(r.lev).toBe(28); // floor(1 / (0.02 × 1.5 + 0.005))
    expect(r.stake).toBeCloseTo(5000 / 28, 6);
    expect(r.liq!).toBeLessThan(98);
    expect(r.sizedBy).toBe('risk');
  });

  it('short is the mirror', () => {
    const r = stakePlan({ ...base, side: 'short', stop: 102, target: 90 });
    expect(r.qty).toBeCloseTo(50, 9);
    expect(r.liq!).toBeGreaterThan(102);
  });

  it('a smaller $ target sizes down; a bigger one names the target / stop that would pay it', () => {
    const small = stakePlan({ ...base, profitUsd: 200 });
    expect(small.sizedBy).toBe('profit');
    expect(small.profit).toBeCloseTo(200, 6);
    expect(small.risk).toBeCloseTo(40, 6);
    const big = stakePlan({ ...base, profitUsd: 1000 });
    expect(big.risk).toBeCloseTo(100, 6);
    expect(big.needTarget!).toBeCloseTo(120, 6);
    expect(big.needStop!).toBeCloseTo(99, 6);
    expect(big.warnings[0]).toMatch(/move the target/);
  });

  it('the spread widens the stop and shrinks the target', () => {
    const r = stakePlan({ ...base, spread: 0.5 });
    expect(r.qty).toBeCloseTo(40, 9);
    expect(r.risk).toBeCloseTo(100, 6);
    expect(r.profit).toBeCloseTo(380, 6);
  });

  it('fees count on both sides', () => {
    const r = stakePlan({ ...base, feePct: 0.05 });
    expect(r.qty).toBeCloseTo(100 / (2 + 0.0005 * 198), 6);
  });

  it('a small account raises the leverage up to the edge, then warns', () => {
    const r = stakePlan({ ...base, account: 100 });
    expect(r.lev).toBe(40); // floor(1 / (0.02 + 0.005))
    expect(r.warnings.join(' ')).toMatch(/more than the account/);
    const ok = stakePlan({ ...base, account: 150 });
    expect(ok.lev).toBe(34);
    expect(ok.stake).toBeLessThanOrEqual(150);
  });

  it('the exchange maximum caps the leverage', () => {
    expect(stakePlan({ ...base, maxLev: 10 }).lev).toBe(10);
  });

  it('the asset: a USD/JPY box converts through the quote rate and shows lots', () => {
    const spec = propLotSpec('USDJPY', 150);
    expect(spec.quoteRate).toBeCloseTo(1 / 150, 9);
    const r = stakePlan({ side: 'long', entry: 150, stop: 149, target: 152, riskUsd: 100, quoteRate: spec.quoteRate, unitsPerLot: spec.units });
    expect(r.qty).toBeCloseTo(15000, 6);
    expect(r.lots).toBeCloseTo(0.15, 9);
    expect(r.notional).toBeCloseTo(15000, 6);
  });

  it('rejects a box with the target inside the spread', () => {
    expect(stakePlan({ ...base, target: 100.2, spread: 0.5 }).valid).toBe(false);
  });
});

describe('prop box with the spread and the stake', () => {
  const acct = propAccountFrom(JSON.stringify({ startBalance: 50000, maxDD: 2000, target: 3000, divisor: 7, log: [] }));
  it('the spread adds to the distance at risk', () => {
    const a = propPosition('long', 100, 98, 110, 'R_100', acct);
    const b = propPosition('long', 100, 98, 110, 'R_100', acct, 0.5);
    expect(b.lots).toBeLessThan(a.lots);
    expect(b.risk).toBeLessThanOrEqual(b.budget + 1e-9);
  });
  it('the stake defaults to the ÷N budget as the risk', () => {
    const pp = propPosition('long', 100, 98, 110, 'R_100', acct);
    const sk = propStake({}, 'long', 100, 98, 110, pp, acct);
    expect(sk.risk).toBeCloseTo(pp.budget, 6);
    const typed = propStake({ sRisk: 50, sProfit: 120 }, 'long', 100, 98, 110, pp, acct);
    expect(typed.profit).toBeCloseTo(120, 6);
    expect(typed.sizedBy).toBe('profit');
  });
});

describe('venue leverage limits', () => {
  it('Vest: max leverage from the funded margin (GC 25×, stocks 5×, FX 100×), maintenance margin from its share', async () => {
    const { parseVestExchangeInfo } = await import('../src/feeds/vest');
    const m = parseVestExchangeInfo({
      symbols: [
        { symbol: 'GC-PERP', initMarginRatio: '0.04', maintMarginRatio: '0.02', fundedInitMarginRatio: '0.04' },
        { symbol: 'PLTR-USD-PERP', initMarginRatio: '0.04', maintMarginRatio: '0.02', fundedInitMarginRatio: '0.2' },
        { symbol: 'JPY-USD-PERP', initMarginRatio: '0.01', maintMarginRatio: '0.005', fundedInitMarginRatio: '0.01' },
      ],
    });
    expect(m.map((x) => x.maxLev)).toEqual([25, 5, 100]);
    expect(m[0].mmPct).toBeCloseTo(2, 9);
    expect(m[1].mmPct).toBeCloseTo(10, 9);
  });

  it('the stake uses the venue cap unless a max is typed', () => {
    const acct = propAccountFrom(JSON.stringify({ startBalance: 50000, maxDD: 2000, divisor: 7, log: [] }));
    const pp = propPosition('long', 4000, 3995, 4040, 'GC-PERP', acct);
    expect(propStake({}, 'long', 4000, 3995, 4040, pp, acct, { maxLeverage: 25, mmPct: 2 }).lev).toBeLessThanOrEqual(25);
    expect(propStake({}, 'long', 4000, 3995, 4040, pp, acct).lev).toBe(50);
    expect(propStake({ sMaxLev: 10 }, 'long', 4000, 3995, 4040, pp, acct, { maxLeverage: 25 }).lev).toBe(10);
  });
});
