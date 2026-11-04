import { describe, expect, it } from 'vitest';
import type { ExpBar } from '../src/indicators/expansion';
import { planDir, simulatePlans } from '../src/indicators/liquidityPlan';

/** Candles from [high, low, close] (open = previous close), one minute apart, all inside one day. */
function candles(hlc: Array<[number, number, number]>): ExpBar[] {
  let prev = hlc[0][2];
  return hlc.map(([h, l, c], i) => {
    const b = { t: i * 60_000, o: prev, h, l, c, v: 1 };
    prev = c;
    return b;
  });
}

// Pools: SSL 95 (swing low), BSL 110 (swing high), SSL 100 (swing low); then a close below 100 breaks SSL 100.
const SETUP: Array<[number, number, number]> = [
  ...Array.from({ length: 10 }, () => [106, 104, 105] as [number, number, number]),
  [105, 103, 104], [104, 98, 99], [100, 95, 96], [101, 97, 100], [103, 99, 102], [104, 101, 103],
  [106, 102, 105], [108, 104, 107], [110, 106, 108], [109, 105, 106], [107, 103, 104], [106, 102, 103],
  [104, 101, 102], [103, 100, 101], [104, 101, 103], [105, 102, 104], [106, 103, 105],
  [105, 98.5, 99], // break of SSL 100 → continuation short
];
const BREAK = SETUP.length - 1;
const opts = { warmup: 5 };
const cont = () => 'continues' as const;

describe('Liquidity PLAN rules', () => {
  it('trades in the direction the verdict gives', () => {
    const pool = { id: 1, side: 'sell' as const, price: 100, kind: 'swing' as const, strength: 1, touches: 1, born: 0 };
    expect(planDir(pool, 'continues')).toBe(-1);
    expect(planDir(pool, 'reverses')).toBe(1);
    expect(planDir(pool, 'chance')).toBeUndefined();
  });

  // After the break: a pullback through the old 0.5-ATR stop, a sweep of BSL 110 (wick above, close back), then the drop.
  const swept = candles([...SETUP, [103, 99, 102.5], [110.6, 104, 107], [107, 100, 101], [101, 94.5, 95]]);

  it("'tight' is stopped by the pullback toward the opposing pool before the target", () => {
    const [t] = simulatePlans(swept, cont, 'tight', opts);
    expect(t).toMatchObject({ how: 'break', dir: -1, eventIdx: BREAK, target: 95, entry: 100, state: 'lost' });
    expect(t.stop!).toBeLessThan(104);
    expect(t.r).toBeCloseTo(-1);
  });

  it("'beyondPool' puts the stop beyond BSL 110, survives the sweep and reaches the target", () => {
    const [t] = simulatePlans(swept, cont, 'beyondPool', opts);
    expect(t.opp?.price).toBe(110);
    expect(t.stop!).toBeGreaterThan(110.6);
    expect(t).toMatchObject({ entry: 100, state: 'won', exit: 95 });
    expect(t.r!).toBeGreaterThan(0);
  });

  it("'sweepConfirm' arms, enters on the close of the opposing sweep with the stop beyond its wick, and wins", () => {
    const [t] = simulatePlans(swept, cont, 'sweepConfirm', opts);
    expect(t.opp?.price).toBe(110);
    expect(t).toMatchObject({ state: 'won', entryIdx: BREAK + 2, entry: 107, exit: 95 });
    expect(t.stop!).toBeGreaterThan(110.6);
    expect(t.r!).toBeGreaterThan(1);
  });

  it("'sweepConfirm' is cancelled when the opposing pool is broken (close beyond it) — no trade", () => {
    const broken = candles([...SETUP, [103, 99, 102.5], [112, 104, 111], [111, 94, 95]]);
    const [t] = simulatePlans(broken, cont, 'sweepConfirm', opts);
    expect(t.state).toBe('cancelled');
    expect(t.entry).toBeUndefined();
    expect(t.r).toBeUndefined();
  });

  it("'sweepConfirm' expires when nothing happens within armBars, and is cancelled if the target comes first", () => {
    const flat = candles([...SETUP, ...Array.from({ length: 5 }, () => [101, 98, 99] as [number, number, number])]);
    expect(simulatePlans(flat, cont, 'sweepConfirm', { ...opts, armBars: 3 })[0].state).toBe('expired');
    const straight = candles([...SETUP, [99.5, 94, 95]]);
    expect(simulatePlans(straight, cont, 'sweepConfirm', opts)[0]).toMatchObject({ state: 'cancelled', reason: expect.stringMatching(/target/) });
  });

  it('records the candle where every plan ended (for the chart and card)', () => {
    const flat = candles([...SETUP, ...Array.from({ length: 5 }, () => [101, 98, 99] as [number, number, number])]);
    const [exp] = simulatePlans(flat, cont, 'sweepConfirm', { ...opts, armBars: 3 });
    expect(exp).toMatchObject({ state: 'expired', endIdx: BREAK + 3, reason: 'no opposing sweep in time' });
    const broken = candles([...SETUP, [103, 99, 102.5], [112, 104, 111], [111, 94, 95]]);
    expect(simulatePlans(broken, cont, 'sweepConfirm', opts)[0]).toMatchObject({ state: 'cancelled', endIdx: BREAK + 2, reason: expect.stringMatching(/opposing pool broken/) });
    const [won] = simulatePlans(swept, cont, 'sweepConfirm', opts);
    expect(won.endIdx).toBe(won.exitIdx);
  });

  it('counts a candle that touches both stop and target as a loss (conservative)', () => {
    const both = candles([...SETUP, [103, 99, 102.5], [110.6, 104, 107], [112, 94, 100]]);
    const [t] = simulatePlans(both, cont, 'sweepConfirm', opts);
    expect(t.state).toBe('lost');
  });

  it('makes no plan when the verdict is chance', () => {
    expect(simulatePlans(swept, () => 'chance', 'sweepConfirm', opts)).toEqual([]);
  });
});
