import { describe, expect, it } from 'vitest';
import { FLIP_DEFAULTS, FlipAsset, FlipBar, flipJourney, flipMinBalance, flipPlan, flipRng, simulateFlip } from '../src/exec/flipCalc';
import { FLIP_SOURCES, flipSignals } from '../src/exec/flipSignals';
import { flipAutoOpen, flipAutoStep, flipBrokerQty } from '../src/exec/flipAuto';

describe('flip auto-trader steps', () => {
  const A1: FlipAsset = { contractSize: 1, quoteToAccount: 1, lotStep: 0.01, minQty: 0.01, maxQty: 0, leverage: 1000, commissionPerLot: 0, spread: 0, slippage: 0 };
  const P1 = { ...FLIP_DEFAULTS, start: 50, goal: 10_000, legs: 4, addEveryR: 1, riskPct: 50, trail: 'prev' as const, targetMode: 'goal' as const, maxHold: 3, allocPct: 100 };
  const plan = flipPlan({ dir: 1, entry: 100, stop: 99 }, A1, P1);
  const H = 3_600_000;
  it('adds at each leg price and trails the stop, then flattens at the trailed stop', () => {
    const tr = flipAutoOpen(plan, 0, 0)!;
    expect(flipAutoStep(tr, 100.5, true, 1, H, 3)).toEqual([]);
    expect(flipAutoStep(tr, 101, true, 2, H, 3)).toEqual([{ t: 'add', k: 1, lots: 37.5, stop: 100 }, { t: 'move-stop', stop: 100 }]);
    // A jump through two more legs: both adds, the stop trails to 102.
    expect(flipAutoStep(tr, 103.2, true, 3, H, 3).map((a) => a.t)).toEqual(['add', 'add', 'move-stop']);
    expect(tr.stop).toBe(102);
    expect(flipAutoStep(tr, 101.9, true, 4, H, 3)).toEqual([{ t: 'flatten', why: 'trailed stop 102' }]);
    expect(flipAutoStep(tr, 101.9, true, 5, H, 3)).toEqual([]); // waiting for flat
    expect(flipAutoStep(tr, 101.9, false, 6, H, 3)).toEqual([{ t: 'done', why: 'trailed stop 102' }]);
  });
  it('goal, time exit, broker close and an entry that never filled', () => {
    const g = flipAutoOpen(plan, 0, 0)!;
    g.filled = 4;
    g.stop = 102;
    expect(flipAutoStep(g, plan.exit! + 0.1, true, 1, H, 3)).toEqual([{ t: 'flatten', why: 'goal reached' }]);
    const t = flipAutoOpen(plan, 0, 0)!;
    expect(flipAutoStep(t, 100.2, true, 3 * H, H, 3)).toEqual([{ t: 'flatten', why: 'time exit after 3 candles' }]);
    const b = flipAutoOpen(plan, 0, 0)!;
    flipAutoStep(b, 100.2, true, 1, H, 3);
    expect(flipAutoStep(b, 99, false, 2, H, 3)).toEqual([{ t: 'done', why: 'closed at the broker' }]);
    const n = flipAutoOpen(plan, 0, 0)!;
    expect(flipAutoStep(n, 100, false, 1, H, 3)).toEqual([]);
    expect(flipAutoStep(n, 100, false, 2 * H + 1, H, 3)).toEqual([{ t: 'done', why: 'the entry did not fill' }]);
  });
  it('break-even at +1R with a single position (live step and the candle replay)', () => {
    const one = flipPlan({ dir: 1, entry: 100, stop: 99 }, A1, { ...P1, legs: 1, targetMode: 'r', targetR: 3 });
    const tr = flipAutoOpen(one, 0, 0)!;
    expect(flipAutoStep(tr, 100.9, true, 1, H, 0, 1)).toEqual([]);
    expect(flipAutoStep(tr, 101, true, 2, H, 0, 1)).toEqual([{ t: 'move-stop', stop: 100 }]);
    expect(flipAutoStep(tr, 101.5, true, 3, H, 0, 1)).toEqual([]); // already at break-even
    expect(flipAutoStep(tr, 99.99, true, 4, H, 0, 1)).toEqual([{ t: 'flatten', why: 'trailed stop 100' }]);
    // Replay: +1R then back to the entry → out at break-even (0), not the −1R stop.
    const bars: FlipBar[] = [
      { t: 0, o: 100, h: 100, l: 100, c: 100 },
      { t: 1, o: 100.2, h: 101.3, l: 100.1, c: 101 },
      { t: 2, o: 101, h: 101.1, l: 98.5, c: 98.8 },
    ];
    const run = simulateFlip(one, bars, 0, A1, { ...P1, legs: 1, targetMode: 'r', targetR: 3, beAtR: 1 });
    expect(run.how).toBe('stop');
    expect(run.equity).toBeCloseTo(50, 9);
    const noBe = simulateFlip(one, bars, 0, A1, { ...P1, legs: 1, targetMode: 'r', targetR: 3, beAtR: 0 });
    expect(noBe.equity).toBeCloseTo(25, 9);
  });
  it('broker size: Deriv stake = lots × contract × price ÷ multiplier', () => {
    // 0.08 lots of a 90,000 index at multiplier 100: point value per $1 stake = 100 / 90,000.
    expect(flipBrokerQty(0.08, 1, 1, 100 / 90_000)).toBeCloseTo(72, 9);
    expect(flipBrokerQty(0.08, 1, 1, 0)).toBe(0);
  });
});

describe('flip signal sources', () => {
  // A seeded random walk with trends: 1,500 × 15-minute candles.
  const rnd = flipRng(11);
  const bars: FlipBar[] = [];
  let p = 100;
  const t0 = Date.UTC(2026, 9, 5);
  for (let k = 0; k < 1500; k++) {
    const drift = Math.sin(k / 60) * 0.08;
    const o = p;
    const c = o + drift + (rnd() - 0.5) * 0.8;
    bars.push({ t: t0 + k * 900_000, o, c, h: Math.max(o, c) + rnd() * 0.3, l: Math.min(o, c) - rnd() * 0.3 });
    p = c;
  }
  for (const [src] of FLIP_SOURCES)
    it(`${src}: valid trades (stop on the risk side, bars in range, oldest first)`, () => {
      const sigs = flipSignals(src, bars, { tfMs: 900_000 });
      for (const s of sigs) {
        expect(s.i).toBeGreaterThanOrEqual(0);
        expect(s.i).toBeLessThan(bars.length);
        expect((s.stop - s.entry) * s.dir).toBeLessThan(0);
      }
      for (let k = 1; k < sigs.length; k++) expect(sigs[k].i).toBeGreaterThanOrEqual(sigs[k - 1].i);
    });
  it('MSNR (the default) finds signals and the score filter only removes some', () => {
    const all = flipSignals('msnr', bars, { tfMs: 900_000 });
    expect(all.length).toBeGreaterThan(0);
    expect(flipSignals('msnr', bars, { tfMs: 900_000, msnrMinScore: 4 }).length).toBeLessThanOrEqual(all.length);
  });
});

const A: FlipAsset = { contractSize: 1, quoteToAccount: 1, lotStep: 0.01, minQty: 0.01, maxQty: 0, leverage: 1000, commissionPerLot: 0, spread: 0, slippage: 0 };
const SIG = { dir: 1 as const, entry: 100, stop: 99 };
const P = { ...FLIP_DEFAULTS, start: 50, goal: 10_000, legs: 4, addEveryR: 1, riskPct: 50, trail: 'prev' as const, targetMode: 'goal' as const, allocPct: 100 };

describe('flip plan (pyramid)', () => {
  it('sizes each leg on the open equity and trails the stop to the previous leg', () => {
    const pl = flipPlan(SIG, A, P);
    expect(pl.legs.map((L) => L.price)).toEqual([100, 101, 102, 103]);
    expect(pl.legs.map((L) => L.lots)).toEqual([25, 37.5, 68.75, 134.37]);
    expect(pl.legs.map((L) => L.stopAfter)).toEqual([99, 100, 101, 102]);
    expect(pl.legs[3].equityAtFill).toBeCloseTo(268.75, 6);
    // Stopped right after the last add: 50 + 25·2 + 37.5·1 + 0 − 134.37 = 3.13.
    expect(pl.legs[3].equityIfStopped).toBeCloseTo(3.13, 6);
    // Goal price: Σ lots·(x − P) = 9,950.
    expect(pl.goalPrice!).toBeCloseTo((9950 + 25 * 100 + 37.5 * 101 + 68.75 * 102 + 134.37 * 103) / 265.62, 6);
    expect(pl.finalEquity).toBeCloseTo(10_000, 4);
    expect(pl.reachesGoal).toBe(true);
    expect(pl.flipsNeeded).toBe(1);
    expect(pl.moveR).toBeGreaterThan(39);
  });

  it('a fixed R exit: the multiple and the flips needed to compound to the goal', () => {
    const pl = flipPlan(SIG, A, { ...P, targetMode: 'r', targetR: 5 });
    expect(pl.exit).toBe(105);
    expect(pl.finalEquity).toBeCloseTo(50 + 25 * 5 + 37.5 * 4 + 68.75 * 3 + 134.37 * 2, 6);
    expect(pl.reachesGoal).toBe(false);
    expect(pl.flipsNeeded).toBe(2); // 16× per flip: 50 → 800 → 12,800
  });

  it('costs, margin and the minimum lot', () => {
    const costly = flipPlan(SIG, { ...A, spread: 0.1, commissionPerLot: 0.05 }, P);
    expect(costly.legs[0].lots).toBeLessThan(25);
    expect(costly.costs).toBeGreaterThan(0);
    const lowLev = flipPlan(SIG, { ...A, leverage: 10 }, P);
    expect(lowLev.legs[0].lots).toBe(5); // 50 × 10 ÷ 100
    expect(lowLev.legs[0].note).toMatch(/margin/);
    const big = flipPlan(SIG, { ...A, minQty: 1, lotStep: 1, contractSize: 100 }, P);
    expect(big.legs).toHaveLength(0);
    expect(big.warnings.join(' ')).toMatch(/below the minimum lot/);
    // $50 cannot margin 0.001 lot of a 90,000 index at 1×: the warning names the leverage needed.
    const idx = flipPlan({ dir: 1, entry: 90_000, stop: 89_700 }, { ...A, lotStep: 0.001, minQty: 0.001, leverage: 1 }, P);
    expect(idx.legs).toHaveLength(0);
    expect(idx.warnings.join(' ')).toMatch(/margin at 1× leverage .* about 2× leverage/);
    expect(flipMinBalance(SIG, A, P)).toBeCloseTo(0.02, 9);
  });

  it('uses only a portion of the balance per trade (the reserve is never at risk)', () => {
    const pl = flipPlan(SIG, A, { ...P, allocPct: 20 });
    expect(pl.base).toBe(10);
    expect(pl.reserve).toBe(40);
    expect(pl.legs[0].lots).toBe(5); // 50 % risk of the $10 part at a 1-point stop
    expect(pl.legs[0].equityIfStopped).toBeCloseTo(45, 9); // lose $5 of the part, the $40 reserve stays
    expect(pl.finalEquity).toBeCloseTo(10_000, 4);
    // Worst case on candles: the trade's part can go to 0, the balance keeps the reserve.
    const crash: FlipBar[] = [{ t: 0, o: 100, h: 100, l: 100, c: 100 }, { t: 1, o: 50, h: 50, l: 40, c: 45 }];
    const run = simulateFlip(pl, crash, 0, A, { ...P, allocPct: 20 });
    expect(run.equity).toBeCloseTo(40, 9);
    expect(run.how).toBe('bust');
    expect(flipMinBalance(SIG, A, { ...P, allocPct: 20 })).toBeCloseTo(0.1, 9);
  });

  it('shorts mirror longs; a stop on the wrong side is rejected', () => {
    const s = flipPlan({ dir: -1, entry: 100, stop: 101 }, A, P);
    expect(s.legs.map((L) => L.price)).toEqual([100, 99, 98, 97]);
    expect(s.goalPrice!).toBeLessThan(97);
    expect(flipPlan({ dir: 1, entry: 100, stop: 101 }, A, P).warnings[0]).toMatch(/wrong side/);
  });
});

describe('flip on real candles', () => {
  const bar = (o: number, h: number, l: number, c: number, t = 0): FlipBar => ({ t, o, h, l, c });
  it('fills the adds, trails the stop and exits there on a reversal', () => {
    const pl = flipPlan(SIG, A, P);
    const bars = [bar(99.5, 100.2, 99.4, 100), bar(100.3, 101.2, 100.2, 101), bar(101, 102.1, 101.1, 102), bar(102, 102.2, 100.5, 100.8)];
    const run = simulateFlip(pl, bars, 0, A, P);
    expect(run.how).toBe('stop');
    expect(run.legsFilled).toBe(3);
    expect(run.equity).toBeCloseTo(6.25, 6);
    expect(run.exitI).toBe(3);
  });
  it('reaches the goal on a straight run', () => {
    const pl = flipPlan(SIG, A, P);
    const bars = [bar(99.5, 100.2, 99.4, 100)];
    for (let k = 1; k <= 45; k++) bars.push(bar(99.6 + k, 100.6 + k, 99.5 + k, 100.5 + k));
    const run = simulateFlip(pl, bars, 0, A, P);
    expect(run.how).toBe('goal');
    expect(run.legsFilled).toBe(4);
    expect(run.equity).toBeCloseTo(10_000, 3);
  });
  it('time exit after maxHold candles', () => {
    const pl = flipPlan(SIG, A, { ...P, maxHold: 2 });
    const bars = [bar(100, 100, 100, 100), bar(100, 100.5, 99.5, 100.2), bar(100.2, 100.6, 99.6, 100.4), bar(100.4, 100.8, 99.9, 100.5)];
    const run = simulateFlip(pl, bars, 0, A, { ...P, maxHold: 2 });
    expect(run.how).toBe('time');
    expect(run.exitI).toBe(2);
    expect(run.equity).toBeCloseTo(50 + 25 * 0.4, 6);
  });
});

describe('flip journey (bootstrap)', () => {
  it('a coin flip between bust and 200× reaches the goal about half the time', () => {
    const j = flipJourney([0, 200], 50, 10_000, 1, { runs: 4000 });
    expect(j.pGoal).toBeGreaterThan(0.45);
    expect(j.pGoal).toBeLessThan(0.55);
    expect(j.pGoal + j.pBust + j.pStuck).toBeCloseTo(1, 9);
    expect(j.medianFlips).toBe(1);
  });
  it('16× needs two wins in a row: about a quarter', () => {
    const j = flipJourney([0, 16], 50, 10_000, 1, { runs: 4000 });
    expect(j.pGoal).toBeGreaterThan(0.2);
    expect(j.pGoal).toBeLessThan(0.3);
    expect(j.medianFlips).toBe(2);
  });
  it('is deterministic for a seed', () => {
    expect(flipJourney([0.5, 3], 50, 10_000, 1, { seed: 3 })).toEqual(flipJourney([0.5, 3], 50, 10_000, 1, { seed: 3 }));
  });
});

