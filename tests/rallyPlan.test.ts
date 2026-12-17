import { describe, expect, it } from 'vitest';
import { backtestRallies, planStages, rallyOdds, RP_DEFAULTS, tradeRally, type RpBar, type RpParams } from '../src/indicators/rallyPlan';

const P: RpParams = { ...RP_DEFAULTS, spread: 0, commission: 0, sizing: 'fixed' };
const M = 60_000;
/** 1m bars from a list of closes (o = previous close, h / l = ±wick). */
const barsOf = (closes: number[], t0 = 0, wick = 0.2): RpBar[] =>
  closes.map((c, i) => {
    const o = i ? closes[i - 1] : c;
    return { t: t0 + i * M, o, h: Math.max(o, c) + wick, l: Math.min(o, c) - wick, c };
  });

describe('Rally Plan', () => {
  it('stage table: lots from the risk %, adds every step, stop locked to the previous trigger', () => {
    // $100, 20 % risk = $20; stop $2 → 20 / (2 × 100) = 0.10 lots.
    const pl = planStages(100, 3000, 1, 2, { ...P, leverage: 1e5 }); // margin not binding here (see the next test)
    expect(pl.stages[0].lots).toBeCloseTo(0.1, 9);
    expect(pl.stages[0].ifStopped).toBeCloseTo(80, 6);
    expect(pl.stages[1].trigger).toBe(3002);
    expect(pl.stages[1].stop).toBe(3000); // break-even after the first add
    expect(pl.stages[2].stop).toBe(3002);
    expect(pl.stages.map((s) => s.totalLots)).toEqual([0.1, 0.2, 0.3, 0.4]);
    // Stopped after stage 2 at 3002: lots 0.1 @3000, 0.1 @3002, 0.1 @3004 → +0.2 + 0 − 0.2 = 0 → $100.
    expect(pl.stages[2].ifStopped).toBeCloseTo(100, 6);
    expect(pl.moveToGoal).toBeGreaterThan(0);
  });

  it('margin caps the stack; the minimum lot is flagged when it risks more than asked', () => {
    const capped = planStages(100, 3000, 1, 0.1, { ...P, riskPct: 0.9, leverage: 100 });
    // $100 × 100 × 0.9 / (3000 × 100) = 0.03 lots at most.
    expect(capped.stages[0].lots).toBeCloseTo(0.03, 9);
    expect(capped.stages[0].note).toBe('capped by margin');
    const tiny = planStages(10, 3000, 1, 20, P);
    expect(tiny.minLotOverRisk).toBe(true);
    expect(tiny.stages[0].lots).toBe(0.01);
  });

  it('a trending candle fills every stage; a reversal stops at break-even after the first add', () => {
    const pre = Array.from({ length: 20 }, (_, i) => 3000 + (i % 2 ? 0.5 : -0.5));
    const up = [...pre, ...Array.from({ length: 30 }, (_, i) => 3000 + (i + 1) * 0.6)];
    const b = barsOf(up);
    const r = tradeRally(b, 20, 50, { t: 0, side: 1, kind: 'breakout' }, 100, { ...P, stopAtr: 1, leverage: 1e5 })!;
    expect(r.filled).toBe(4);
    expect(r.exit).toBe('candle close');
    expect(r.equityAfter).toBeGreaterThan(100);
    expect(r.sims).toHaveLength(4);
    expect(r.sims.reduce((s, x) => s + (x.pnl ?? 0), 0)).toBeCloseTo(r.pnl, 6);
    const rev = barsOf([...pre, 3000, 3001.2, 3002.4, 3001, 2999, 2997], 0, 0);
    const s = tradeRally(rev, 20, 26, { t: 0, side: 1, kind: 'breakout' }, 100, { ...P, stopAtr: 1 })!;
    expect(s.exit).toBe('stop');
    expect(s.filled).toBeGreaterThanOrEqual(2);
    expect(s.equityAfter).toBeGreaterThan(95); // the stop was moved up: little lost
  });

  it('backtest compounds one bankroll across signals and stops at the goal', () => {
    const tf = 30 * M;
    const closes: number[] = [];
    for (let k = 0; k < 6; k++) for (let i = 0; i < 60; i++) closes.push(3000 + k * 30 + (i < 30 ? (i % 2 ? 0.4 : -0.4) : (i - 29) * 0.8));
    const b = barsOf(closes);
    const sigs = Array.from({ length: 6 }, (_, k) => ({ t: k * 2 * tf, side: 1 as const, kind: 'breakout' as const }));
    const bt = backtestRallies(b, sigs, { ...P, stopAtr: 1, goal: 1e9 });
    expect(bt.rallies.length).toBe(6);
    expect(bt.curve[0]).toBe(100);
    expect(bt.rallies[1].equityBefore).toBeCloseTo(bt.rallies[0].equityAfter, 9);
    const g = backtestRallies(b, sigs, { ...P, stopAtr: 1, goal: 150 }, true);
    expect(g.goalAt).toBeDefined();
    expect(g.rallies.length).toBe(g.goalAt);
  });

  it('odds: deterministic, a losing record busts, a winning one reaches the goal', () => {
    const lose = rallyOdds([-0.2, -0.3, 0.1, -0.25, -0.15], 100, 1000)!;
    expect(lose.goal).toBe(0);
    expect(lose.bust).toBeGreaterThan(0.5);
    const win = rallyOdds([0.5, 0.4, 0.6, -0.1, 0.3], 100, 1000)!;
    expect(win.goal).toBeGreaterThan(0.9);
    expect(rallyOdds([0.5, 0.4, 0.6, -0.1, 0.3], 100, 1000)).toEqual(win);
  });

  it('a signal older than the fine history is traded on the coarse bars and marked', () => {
    const tf = 30 * M;
    const closes: number[] = [];
    for (let i = 0; i < 240; i++) closes.push(3000 + (i < 120 ? (i % 2 ? 0.4 : -0.4) : (i - 119) * 0.5));
    const fine = barsOf(closes, 576 * 5 * M); // 1m, 4 hours, after the 5m data
    // 5m bars over 2 days ending where the 1m data starts, with a rally after a signal 1 day back.
    const c5: number[] = [];
    for (let i = 0; i < 576; i++) c5.push(3000 + (i >= 300 && i < 306 ? (i - 299) * 1.5 : i % 2 ? 0.5 : -0.5));
    const coarse = c5.map((c, i) => {
      const o = i ? c5[i - 1] : c;
      return { t: i * 5 * M, o, h: Math.max(o, c) + 0.2, l: Math.min(o, c) - 0.2, c };
    });
    const sigT = coarse[300].t - tf; // its trade candle starts at the 5m bar 300
    const sig = { t: sigT, side: 1 as const, kind: 'breakout' as const };
    expect(backtestRallies(fine, [sig], { ...P, stopAtr: 1 }).rallies).toHaveLength(0);
    const bt = backtestRallies(fine, [sig], { ...P, stopAtr: 1 }, false, true, { bars: coarse, bar: 5 * M });
    expect(bt.rallies).toHaveLength(1);
    expect(bt.rallies[0].coarse).toBe(true);
    expect(bt.rallies[0].i1 - bt.rallies[0].i0).toBe(6);
  });

  it('grow sizing: every add risks riskPct of the equity then (open profit included), so lots grow', () => {
    // 100 $, 20 % risk, stop 2 $: first 0.10 lot. Add 1 at +2: equity 120 → 24 / (2 × 100) = 0.12; add 2 at +4: 164 → 0.16; add 3 at +6: 240 → 0.24.
    const pl = planStages(100, 3000, 1, 2, { ...P, sizing: 'grow', leverage: 1e5 });
    expect(pl.stages.map((x) => x.lots)).toEqual([0.1, 0.12, 0.16, 0.24]);
    for (let k = 1; k < pl.stages.length; k++) expect(pl.stages[k].lots).toBeGreaterThan(pl.stages[k - 1].lots);
    expect(RP_DEFAULTS.sizing).toBe('grow');
  });
});
