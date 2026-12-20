// Sim trades (quick-scalp simulator): $ SL / $ TP → stop / target prices per sizing mode, tick rounding, R:R,
// auto-close at TP / SL, prop guard and stats.
import { describe, expect, it } from 'vitest';
import { closeSim, defaultSimMode, simBreakeven, simCsv, simGuard, simMove, simOnPrice, simOrderFor, simPartial, simPlan, simPnlAt, simRiskAt, simSizeForRisk, simSpecFor, simStats, simStep, simToBreakeven, SimTrade } from '../src/exec/simTrades';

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

describe('pro sim book: pending orders, dragging levels, break-even, trailing, partials', () => {
  it('order type from the entry vs the price: a buy below is a limit, above a stop; at the price it is market', () => {
    expect(simOrderFor('long', 17990, 18000, 0.25)).toBe('limit');
    expect(simOrderFor('long', 18010, 18000, 0.25)).toBe('stop');
    expect(simOrderFor('short', 18010, 18000, 0.25)).toBe('limit');
    expect(simOrderFor('short', 17990, 18000, 0.25)).toBe('stop');
    expect(simOrderFor('long', 18000.1, 18000, 0.25)).toBe('market');
  });
  it('a pending buy limit fills on a touch at its price, then runs like a market sim', () => {
    const t = tradeFrom({ pending: true, order: 'limit', entry: 17990, stop: 17985, target: 18000, placedAt: 1000, risk: 100 });
    const trades = [t];
    expect(simStep(trades, 'NQZ6', 17995, 17995, 2000)).toEqual([]);
    const ev = simStep(trades, 'NQZ6', 17989, 17989, 3000);
    expect(ev.map((e) => e.kind)).toEqual(['fill']);
    expect(t.pending).toBe(false);
    expect(t.entry).toBe(17990); // a limit never fills worse than its price
    expect(t.openedAt).toBe(3000);
    expect(t.risk0).toBe(100);
    expect(simOnPrice(trades, 'NQZ6', 18000, 18000, 4000)).toEqual([t]);
    expect(t.reason).toBe('TP');
    expect(t.pnl).toBe(200);
    expect(t.r).toBe(2);
  });
  it('a buy stop fills at the worse of its price and the print, plus slippage', () => {
    const t = tradeFrom({ pending: true, order: 'stop', entry: 18010, stop: 18005, target: 18030, slipTicks: 1 });
    simStep([t], 'NQZ6', 18012, 18012, 2000);
    expect(t.entry).toBe(18012.25);
  });
  it('dragging: a filled sim keeps its entry; the stop / target must stay on the right side of the price; risk follows the stop', () => {
    const t = tradeFrom({});
    expect(simMove(t, 'entry', 17000, 18001).ok).toBe(false);
    expect(simMove(t, 'stop', 18002, 18001).ok).toBe(false);
    expect(simMove(t, 'target', 18000.5, 18001).ok).toBe(false);
    expect(simMove(t, 'stop', 17997.6, 18001)).toEqual({ ok: true });
    expect(t.stop).toBe(17997.5); // snapped to the 0.25 tick
    expect(t.risk).toBe(50);
    expect(t.stopTag).toBe('manual');
    expect(simMove(t, 'target', 18010, 18001).ok).toBe(true);
    expect(t.target).toBe(18010);
  });
  it('dragging a pending order entry moves the whole bracket and its order type', () => {
    const t = tradeFrom({ pending: true, order: 'limit', entry: 17990, stop: 17985, target: 18000 });
    expect(simMove(t, 'entry', 18010, 18000).ok).toBe(true);
    expect([t.entry, t.stop, t.target, t.order]).toEqual([18010, 18005, 18020, 'stop']);
    expect(simMove(t, 'stop', 18011, 18000).ok).toBe(false); // above a buy's entry
  });
  it('break-even after fees, by hand and automatically at +R; hitting it exits as BE', () => {
    const t = tradeFrom({ fees: 4 });
    expect(simBreakeven(t)).toBe(18000.25); // $4 / $20 = 0.2 pt → rounded up to the tick
    expect(simToBreakeven(t, 18000).ok).toBe(false);
    const a = tradeFrom({ beR: 1, stop0: 17995, risk0: 100, target: 18020 });
    const ev = simStep([a], 'NQZ6', 18005, 18005, 2000);
    expect(ev.map((e) => e.kind)).toEqual(['be']);
    expect(a.stop).toBe(18000);
    expect(a.risk).toBe(0);
    simStep([a], 'NQZ6', 17999, 17999, 3000);
    expect(a.reason).toBe('BE');
    expect(a.pnl).toBe(-20); // a print through the stop fills at the print (17999), as for any stop
  });
  it('the trailing stop follows the best price once in profit by the trail, never loosens, exits as TS', () => {
    const t = tradeFrom({ trailTicks: 8, target: 18050 }); // 8 ticks = 2 pts
    expect(simStep([t], 'NQZ6', 18001, 18001, 2000)).toEqual([]);
    const ev = simStep([t], 'NQZ6', 18004, 18004, 3000);
    expect(ev).toMatchObject([{ kind: 'trail', first: true }]);
    expect(t.stop).toBe(18002);
    simStep([t], 'NQZ6', 18003, 18003, 4000);
    expect(t.stop).toBe(18002);
    simStep([t], 'NQZ6', 18001.75, 18001.75, 5000);
    expect(t.reason).toBe('TS');
    expect(t.pnl).toBe(35);
  });
  it('partial take-profit at +R closes its share as its own sim and keeps the rest running', () => {
    const t = tradeFrom({ size: 2, risk: 200, risk0: 200, fees: 8, partR: 1, partPct: 50, target: 18020 });
    const trades = [t];
    const ev = simStep(trades, 'NQZ6', 18005, 18005, 2000);
    expect(ev.map((e) => e.kind)).toEqual(['part']);
    expect(trades).toHaveLength(2);
    const part = trades[1];
    expect(part.parent).toBe('x');
    expect(part.reason).toBe('TP1');
    expect(part.size).toBe(1);
    expect(part.pnl).toBe(96); // 5 pt × $20 − $4 fees
    expect(part.r).toBeCloseTo(0.96, 9);
    expect(t.size).toBe(1);
    expect(t.fees).toBe(4);
    expect(t.risk0).toBe(100);
    expect(simStep(trades, 'NQZ6', 18006, 18006, 3000)).toEqual([]); // fires once
  });
  it('a manual half close splits fees and risk; stats track streaks, drawdown and the equity curve', () => {
    const t = tradeFrom({ size: 2, fees: 8, risk: 200 });
    const half = simPartial(t, 0.5, 18002, 2000);
    expect([half.size, half.fees, half.pnl, t.size, t.risk]).toEqual([1, 4, 36, 1, 100]);
    const mk = (pnl: number, at: number) => closeSim(tradeFrom({ openedAt: at - 10 }), 18000 + pnl / 20, at, 'manual');
    const s = simStats([mk(100, 1), mk(-50, 2), mk(-150, 3), mk(40, 4), mk(60, 5)]);
    expect(s.equity).toEqual([100, 50, -100, -60, 0]);
    expect(s.maxDD).toBe(-200);
    expect(s.streak).toBe(2);
    expect(s.maxLossStreak).toBe(2);
    expect(s.avgWin).toBeCloseTo(200 / 3, 9);
    expect(s.avgLoss).toBe(-100);
    expect([s.best, s.worst]).toEqual([100, -150]);
  });
  it('risk follows the stop with slippage; a stop past the entry locks profit and adds no guard risk', () => {
    const t = tradeFrom({ slipTicks: 2 });
    expect(simRiskAt(t, 17995)).toBe(110);
    const locked = tradeFrom({ stop: 18001, risk: simRiskAt(tradeFrom({}), 18001) });
    expect(locked.risk).toBe(-20);
    const now = Date.now();
    expect(simGuard({ account: 50_000, dailyLimit: 500, maxDD: 0 }, [locked], 0, now).openRisk).toBe(0);
  });
});
