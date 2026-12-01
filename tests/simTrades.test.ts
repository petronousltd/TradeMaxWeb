// Sim trades (quick-scalp simulator): $ SL / $ TP → stop / target prices per sizing mode, tick rounding, R:R,
// auto-close at TP / SL, prop guard and stats.
import { describe, expect, it } from 'vitest';
import { closeSim, defaultSimMode, simCsv, simGuard, simOnPrice, simPlan, simPnlAt, simSizeForRisk, simSpecFor, simStats, SimTrade } from '../src/exec/simTrades';

const tradeFrom = (over: Partial<SimTrade>): SimTrade => ({
  id: 'x',
  symbol: 'NQZ6',
  feed: 'rithmic',
  badge: 'Prop futures',
  unit: 'contracts',
  side: 'long',
  size: 1,
  entry: 18000,
  stop: 17995,
  target: 18002.5,
  pv: 20,
  tick: 0.25,
  fees: 0,
  slipTicks: 0,
  risk: 100,
  openedAt: 1000,
  best: 18000,
  worst: 18000,
  ...over,
});

describe('simSpecFor — auto-detected sizing', () => {
  it('EURUSD in lots: 1 lot = 100,000 units → $10 per pip', () => {
    const s = simSpecFor('forex', 'EURUSD', 1.085, 'lots');
    expect(s.pv).toBe(100_000);
    expect(s.tick).toBeCloseTo(0.00001, 12);
    expect(s.pip).toBe(0.0001);
    expect(s.pv * s.pip).toBeCloseTo(10, 9);
    expect(s.unit).toBe('lots');
    expect(s.badge).toBe('FX lots');
  });
  it('USDJPY in lots converts the JPY quote to USD with the price', () => {
    const s = simSpecFor('forex', 'USDJPY', 150, 'lots');
    expect(s.pv * s.pip).toBeCloseTo(100_000 * 0.01 / 150, 9);
  });
  it('futures use the CME point value and tick (NQ $20 / 0.25, ES $50, MNQ $2, MES $5, GC $100, CL $1000)', () => {
    expect(simSpecFor('futures', 'NQZ6', 18000, 'perp')).toMatchObject({ pv: 20, tick: 0.25, unit: 'contracts', badge: 'Prop futures' });
    expect(simSpecFor('futures', 'ESZ6', 5000, 'perp').pv).toBe(50);
    expect(simSpecFor('futures', 'MNQ', 18000, 'perp').pv).toBe(2);
    expect(simSpecFor('futures', 'MES', 5000, 'perp').pv).toBe(5);
    expect(simSpecFor('futures', 'GC', 2400, 'perp').pv).toBe(100);
    expect(simSpecFor('futures', 'CL', 80, 'perp').pv).toBe(1000);
  });
  it('perp mode sizes a raw quantity with leverage; lots mode sizes metals by ounces', () => {
    const p = simSpecFor('crypto-perp', 'BTCUSDT', 60000, 'perp', { venueTick: 0.1, venueLeverage: 50 });
    expect(p).toMatchObject({ pv: 1, tick: 0.1, unit: 'qty', leverage: 50, badge: 'Perp' });
    expect(simSpecFor('cfd', 'XAUUSD', 2400, 'lots', { rowSize: 0.01 }).pv).toBe(100);
    expect(simSpecFor('cfd', 'XAUUSD', 2400, 'perp', { rowSize: 0.01 }).pv).toBe(1);
  });
  it('overrides win, and natural modes follow the asset class', () => {
    expect(simSpecFor('futures', 'NQZ6', 18000, 'perp', {}, { pv: 2, tick: 0.5 })).toMatchObject({ pv: 2, tick: 0.5, source: 'manual' });
    expect(defaultSimMode('forex')).toBe('lots');
    expect(defaultSimMode('futures')).toBe('perp');
    expect(defaultSimMode('crypto-perp')).toBe('perp');
  });
});

describe('simPlan — $ SL / $ TP → prices', () => {
  it('EURUSD 1 lot: $50 SL = 5 pips, $25 TP = 2.5 pips, R:R 0.5', () => {
    const spec = simSpecFor('forex', 'EURUSD', 1.085, 'lots');
    const p = simPlan({ side: 'long', entry: 1.085, size: 1, slUsd: 50, tpUsd: 25, spec });
    expect(p.ok).toBe(true);
    expect(p.stop).toBe(1.0845);
    expect(p.target).toBe(1.08525);
    expect(p.stopTicks).toBe(50);
    expect(p.stopPips).toBeCloseTo(5, 9);
    expect(p.targetPips).toBeCloseTo(2.5, 9);
    expect(p.rr).toBeCloseTo(0.5, 9);
    expect(p.perTick).toBeCloseTo(1, 9);
    const s = simPlan({ side: 'short', entry: 1.085, size: 1, slUsd: 50, tpUsd: 25, spec });
    expect(s.stop).toBe(1.0855);
    expect(s.target).toBe(1.08475);
  });
  it('NQ 1 contract: $100 SL = 20 ticks, $50 TP = 10 ticks', () => {
    const spec = simSpecFor('futures', 'NQZ6', 18000, 'perp');
    const p = simPlan({ side: 'long', entry: 18000, size: 1, slUsd: 100, tpUsd: 50, spec });
    expect(p).toMatchObject({ ok: true, stop: 17995, target: 18002.5, stopTicks: 20, targetTicks: 10 });
    expect(p.perTick).toBe(5);
    expect(p.rr).toBeCloseTo(0.5, 9);
  });
  it('rounds the stop IN (loss ≤ $ SL) and the target OUT (profit ≥ $ TP) to the tick', () => {
    const spec = simSpecFor('futures', 'NQZ6', 18000, 'perp');
    const p = simPlan({ side: 'long', entry: 18000, size: 1, slUsd: 97, tpUsd: 52, spec });
    expect(p.stopTicks).toBe(19);
    expect(p.stop).toBe(17995.25);
    expect(p.lossAtStop).toBe(95);
    expect(p.targetTicks).toBe(11);
    expect(p.target).toBe(18002.75);
    expect(p.profitAtTarget).toBe(55);
    expect(p.lossAtStop).toBeLessThanOrEqual(97);
    expect(p.profitAtTarget).toBeGreaterThanOrEqual(52);
  });
  it('fees and stop slippage come out of the $ SL and are added to the target distance', () => {
    const spec = simSpecFor('futures', 'NQZ6', 18000, 'perp');
    const p = simPlan({ side: 'long', entry: 18000, size: 1, slUsd: 100, tpUsd: 50, spec, feePerSide: 2 });
    expect(p.fees).toBe(4);
    expect(p.stop).toBe(17995.25); // (100 − 4) / 20 = 4.8 → 19 ticks
    expect(p.lossAtStop).toBe(99);
    expect(p.target).toBe(18002.75); // (50 + 4) / 20 = 2.7 → 11 ticks
    expect(p.profitAtTarget).toBe(51);
    expect(p.breakeven).toBeCloseTo(18000.2, 9);
    const q = simPlan({ side: 'long', entry: 18000, size: 1, slUsd: 100, tpUsd: 50, spec, slippageTicks: 2 });
    expect(q.stopSlip).toBe(10);
    expect(q.lossAtStop).toBeLessThanOrEqual(100);
  });
  it('BTC perp 0.1 qty at 10×: $50 SL = 500 pts, margin and liquidation', () => {
    const spec = simSpecFor('crypto-perp', 'BTCUSDT', 60000, 'perp', { venueTick: 0.1 }, { leverage: 10 });
    const p = simPlan({ side: 'long', entry: 60000, size: 0.1, slUsd: 50, tpUsd: 20, spec });
    expect(p.stop).toBe(59500);
    expect(p.target).toBe(60200);
    expect(p.notional).toBe(6000);
    expect(p.margin).toBe(600);
    expect(p.liquidation).toBeCloseTo(60000 * (1 - (0.1 - 0.005)), 6);
  });
  it('rejects a $ SL smaller than one tick and missing inputs', () => {
    const spec = simSpecFor('futures', 'ESZ6', 5000, 'perp');
    expect(simPlan({ side: 'long', entry: 5000, size: 1, slUsd: 10, tpUsd: 50, spec }).ok).toBe(false); // 1 tick = $12.50
    expect(simPlan({ side: 'long', entry: 5000, size: 0, slUsd: 100, tpUsd: 50, spec }).ok).toBe(false);
    expect(simPlan({ side: 'long', entry: NaN, size: 1, slUsd: 100, tpUsd: 50, spec }).ok).toBe(false);
  });
  it('inverse: size from $ SL and a stop distance', () => {
    expect(simSizeForRisk(100, 5, 20, 1)).toBe(1);
    expect(simSizeForRisk(50, 0.0005, 100_000, 0.01)).toBe(1);
    expect(simSizeForRisk(50, 0.0007, 100_000, 0.01)).toBe(0.71);
  });
});

describe('sim book — auto-close at TP / SL', () => {
  it('closes a long at the target on a touch, P&L in $ and R', () => {
    const t = tradeFrom({});
    expect(simOnPrice([t], 'NQZ6', 18001, 18001, 2000)).toHaveLength(0);
    const c = simOnPrice([t], 'NQZ6', 18002.5, 18002.5, 3000);
    expect(c).toHaveLength(1);
    expect(t).toMatchObject({ reason: 'TP', exit: 18002.5, pnl: 50, closedAt: 3000 });
    expect(t.r).toBeCloseTo(0.5, 9);
    // Closed sims are not touched again.
    expect(simOnPrice([t], 'NQZ6', 17000, 17000, 4000)).toHaveLength(0);
  });
  it('closes at the stop (worse of the print, minus slippage) and tracks MAE / MFE', () => {
    const t = tradeFrom({ side: 'short', stop: 18005, target: 17997.5, slipTicks: 1 });
    simOnPrice([t], 'NQZ6', 17999, 17999, 2000);
    simOnPrice([t], 'NQZ6', 18006, 18006, 3000);
    expect(t.reason).toBe('SL');
    expect(t.exit).toBe(18006.25);
    expect(t.pnl).toBe(-125);
    expect(t.r).toBeCloseTo(-1.25, 9);
    expect(t.best).toBe(17999);
    expect(t.worst).toBe(18006);
  });
  it('a range covering both levels takes the stop; other symbols and earlier prints are ignored', () => {
    const t = tradeFrom({});
    simOnPrice([t], 'ESZ6', 1, 99999, 2000);
    simOnPrice([t], 'NQZ6', 17990, 18010, 500);
    expect(t.closedAt).toBeUndefined();
    simOnPrice([t], 'NQZ6', 17990, 18010, 2000);
    expect(t.reason).toBe('SL');
  });
  it('manual close, fees in P&L, stats and CSV', () => {
    const a = closeSim(tradeFrom({ fees: 4 }), 18002.5, 61_000, 'TP'); // +46
    const b = closeSim(tradeFrom({}), 17995, 31_000, 'SL'); // −100
    const c = closeSim(tradeFrom({}), 18001, 11_000, 'manual'); // +20
    expect(a.pnl).toBe(46);
    expect(simPnlAt(tradeFrom({ fees: 4 }), 18001)).toBe(16);
    const s = simStats([a, b, c]);
    expect(s.trades).toBe(3);
    expect(s.wins).toBe(2);
    expect(s.net).toBe(-34);
    expect(s.profitFactor).toBeCloseTo(66 / 100, 9);
    expect(s.expectancyR).toBeCloseTo((0.46 - 1 + 0.2) / 3, 9);
    expect(s.avgHoldMs).toBe((60_000 + 30_000 + 10_000) / 3);
    const csv = simCsv([a, b, c, tradeFrom({ id: 'open' })]).split('\n');
    expect(csv).toHaveLength(4);
    expect(csv[1]).toContain(',TP,46.00,');
  });
});

describe('prop guard', () => {
  const now = new Date(2026, 11, 1, 12).getTime();
  it('blocks an entry whose stop-out breaches the daily loss left, warns past half of it', () => {
    const lost = closeSim(tradeFrom({ openedAt: now - 60_000 }), 17985, now - 1000, 'SL'); // −300
    const cfg = { account: 50_000, dailyLimit: 500, maxDD: 2000 };
    const g = simGuard(cfg, [lost], 250, now);
    expect(g.todayPnl).toBe(-300);
    expect(g.roomToday).toBe(200);
    expect(g.block).toBe(true);
    expect(simGuard(cfg, [lost], 150, now)).toMatchObject({ block: false, warn: true });
    expect(simGuard(cfg, [lost], 50, now)).toMatchObject({ block: false, warn: false });
    // An open sim's risk counts against the room.
    expect(simGuard(cfg, [lost, tradeFrom({ risk: 150 })], 100, now).block).toBe(true);
  });
  it('max drawdown trails the closed balance and locks at the account size; off without an account', () => {
    const win = closeSim(tradeFrom({ openedAt: now - 1e7 }), 18100, now - 1e7 + 1, 'TP'); // +2000
    const g = simGuard({ account: 50_000, dailyLimit: 0, maxDD: 1000 }, [win], 100, now);
    expect(g.floor).toBe(50_000);
    expect(g.roomDD).toBe(2000);
    expect(simGuard({ account: 0, dailyLimit: 500, maxDD: 0 }, [], 1e9, now).block).toBe(false);
  });
});
