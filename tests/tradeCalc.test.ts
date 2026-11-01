import { describe, expect, it } from 'vitest';
import { autoQuoteToAccount, CalcInput, calcTrade, expectedLongestStreak, presetFor, riskOfRuin, splitSymbol } from '../src/exec/tradeCalc';

/** EUR/USD on a $10,000 account risking 1 %, no costs. */
const base = (o: Partial<CalcInput> = {}): CalcInput => ({
  balance: 10_000,
  riskMode: 'pct',
  riskPct: 1,
  riskCash: 0,
  side: 'long',
  entry: 1.1,
  stop: { mode: 'pips', value: 20 },
  targets: [{ mode: 'r', value: 2, closePct: 100 }],
  tickSize: 0.00001,
  pipSize: 0.0001,
  contractSize: 100_000,
  quoteToAccount: 1,
  lotStep: 0.01,
  minQty: 0.01,
  maxQty: 0,
  leverage: 30,
  maintMarginPct: 1.67,
  commissionPerLot: 0,
  commissionPct: 0,
  spread: 0,
  slippageTicks: 0,
  financingPctPerDay: 0,
  holdDays: 0,
  winRate: 0.5,
  maxDailyLossPct: 3,
  projectionTrades: 100,
  ...o,
});

describe('trade calculator', () => {
  it('sizes a forex trade from pips ($10 per pip per lot)', () => {
    const r = calcTrade(base());
    expect(r.ok).toBe(true);
    expect(r.stopPrice).toBeCloseTo(1.098, 10);
    expect(r.pipValuePerLot).toBeCloseTo(10, 10);
    expect(r.qty).toBe(0.5);
    expect(r.units).toBe(50_000);
    expect(r.risk).toBeCloseTo(100, 6);
    expect(r.targets[0].price).toBeCloseTo(1.104, 10);
    expect(r.targets[0].profit).toBeCloseTo(200, 6);
    expect(r.rr).toBeCloseTo(2, 6);
    expect(r.notional).toBeCloseTo(55_000, 4);
    expect(r.margin).toBeCloseTo(55_000 / 30, 4);
  });

  it('converts a JPY-quoted pair to the USD account (pip value = 1000 ¥ ÷ price)', () => {
    const q = autoQuoteToAccount('USD/JPY', 150, 'USD')!;
    expect(q).toBeCloseTo(1 / 150, 12);
    const r = calcTrade(base({ entry: 150, pipSize: 0.01, tickSize: 0.001, quoteToAccount: q, stop: { mode: 'pips', value: 30 } }));
    expect(r.pipValuePerLot).toBeCloseTo(1000 / 150, 8);
    expect(r.qty).toBe(0.5);
    expect(autoQuoteToAccount('EUR/GBP', 0.85, 'USD')).toBeUndefined();
    expect(autoQuoteToAccount('BTC/USDT:USDT', 77_000, 'USD')).toBe(1);
  });

  it('includes commission, spread, slippage and financing in the risk and the breakeven', () => {
    const r = calcTrade(base({ commissionPerLot: 7 }));
    // Loss per lot = $200 + $7 → 100 / 207 = 0.483 → 0.48 lots.
    expect(r.qty).toBe(0.48);
    expect(r.costs.total).toBeCloseTo(0.48 * 7, 8);
    expect(r.breakeven).toBeCloseTo(1.1 + 7 / 100_000, 10);
    const all = calcTrade(base({ spread: 0.0001, slippageTicks: 2, financingPctPerDay: 0.01, holdDays: 2, commissionPct: 0.001 }));
    expect(all.costs.spread).toBeGreaterThan(0);
    expect(all.costs.slippage).toBeGreaterThan(0);
    expect(all.costs.financing).toBeGreaterThan(0);
    expect(all.risk).toBeLessThanOrEqual(100 + 1e-9);
  });

  it('scale-out shares sum to 100 % and profits accumulate', () => {
    const r = calcTrade(
      base({
        targets: [
          { mode: 'r', value: 1, closePct: 50 },
          { mode: 'r', value: 2, closePct: 30 },
          { mode: 'pips', value: 60, closePct: 50 },
        ],
      }),
    );
    expect(r.targets.map((t) => t.closePct)).toEqual([50, 30, 20]);
    // 0.25 lot × 20 pips + 0.15 × 40 + 0.10 × 60 = 50 + 60 + 60 = $170.
    expect(r.totalProfit).toBeCloseTo(170, 6);
    expect(r.targets[2].cumulative).toBeCloseTo(170, 6);
    expect(r.rr).toBeCloseTo(1.7, 6);
  });

  it('computes the liquidation price and rejects a stop beyond it', () => {
    const perp = { ...presetFor('crypto-perp', 'BTC/USDT:USDT', 0.1), commissionPct: 0, financingPctPerDay: 0, maxQty: 0, quoteToAccount: 1 };
    const ok = calcTrade(base({ ...perp, entry: 100, stop: { mode: 'price', value: 95 }, leverage: 10, maintMarginPct: 0.5 }));
    expect(ok.liquidation).toBeCloseTo(90.5, 8);
    expect(ok.ok).toBe(true);
    const bad = calcTrade(base({ ...perp, entry: 100, stop: { mode: 'price', value: 89 }, leverage: 10, maintMarginPct: 0.5 }));
    expect(bad.stopBeyondLiquidation).toBe(true);
    expect(bad.ok).toBe(false);
    const short = calcTrade(base({ ...perp, side: 'short', entry: 100, stop: { mode: 'price', value: 105 }, leverage: 10, maintMarginPct: 0.5 }));
    expect(short.liquidation).toBeCloseTo(109.5, 8);
    expect(short.targets[0].price).toBeCloseTo(90, 8);
  });

  it('caps the size by margin, max quantity and minimum', () => {
    const m = calcTrade(base({ balance: 1000, riskPct: 10, entry: 50_000, contractSize: 1, pipSize: 1, tickSize: 0.1, stop: { mode: 'price', value: 49_900 }, leverage: 1, lotStep: 0.001, minQty: 0.001 }));
    expect(m.qtyRaw).toBeCloseTo(1, 8);
    expect(m.cappedBy).toBe('margin');
    expect(m.qty).toBe(0.02);
    const mx = calcTrade(base({ maxQty: 0.2 }));
    expect(mx.qty).toBe(0.2);
    expect(mx.cappedBy).toBe('max');
    const tiny = calcTrade(base({ riskPct: 0.0001 }));
    expect(tiny.ok).toBe(false);
    expect(tiny.qty).toBe(0);
  });

  it('stop modes: ticks, %, ATR and the wrong side', () => {
    expect(calcTrade(base({ stop: { mode: 'ticks', value: 200 } })).stopPrice).toBeCloseTo(1.098, 10);
    expect(calcTrade(base({ stop: { mode: 'pct', value: 1 } })).stopPrice).toBeCloseTo(1.089, 10);
    expect(calcTrade(base({ stop: { mode: 'atr', value: 2 }, atr: 0.001 })).stopPrice).toBeCloseTo(1.098, 10);
    expect(calcTrade(base({ stop: { mode: 'atr', value: 2 } })).ok).toBe(false);
    expect(calcTrade(base({ stop: { mode: 'price', value: 1.2 } })).errors[0]).toMatch(/below the entry/);
  });

  it('expectancy, Kelly, breakeven win rate, ruin and streaks', () => {
    const r = calcTrade(base());
    expect(r.expectancy.evR).toBeCloseTo(0.5, 6);
    expect(r.expectancy.evCash).toBeCloseTo(50, 4);
    expect(r.expectancy.breakevenWinRate).toBeCloseTo(1 / 3, 6);
    expect(r.expectancy.kelly).toBeCloseTo(0.25, 6);
    expect(r.expectancy.tradesToDailyLimit).toBe(3);
    expect(r.expectancy.projected).toBeCloseTo(10_000 * 1.005 ** 100, 2);
    expect(riskOfRuin(0.4, 1, 50)).toBe(1); // no edge → certain ruin in the long run
    expect(riskOfRuin(0.5, 2, 50)).toBeLessThan(1e-6);
    expect(expectedLongestStreak(100, 0.5)).toBeCloseTo(Math.log2(50), 6);
  });

  it('reads symbols in every format', () => {
    expect(splitSymbol('EUR/USD')).toEqual({ base: 'EUR', quote: 'USD' });
    expect(splitSymbol('frxGBPJPY')).toEqual({ base: 'GBP', quote: 'JPY' });
    expect(splitSymbol('EUR_USD')).toEqual({ base: 'EUR', quote: 'USD' });
    expect(splitSymbol('BTCUSDT')).toEqual({ base: 'BTC', quote: 'USDT' });
    expect(splitSymbol('BTC/USDT:USDT')).toEqual({ base: 'BTC', quote: 'USDT' });
    expect(splitSymbol('R_100')).toEqual({});
  });
});
