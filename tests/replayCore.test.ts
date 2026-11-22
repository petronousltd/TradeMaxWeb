import { describe, expect, it } from 'vitest';
import type { FootprintBar, LevelVolume } from '../src/core/types';
import { barIndexAtTs, intrabarRows, isReplayView, partialBar, planIntrabar, rawFp, ReplayAccount, replayView, revealedBars, stepCount } from '../src/replay/replayCore';
import { FootprintAggregator } from '../src/core/footprint';
import { PriceGrid } from '../src/core/types';

describe('replay view of the bar store (every indicator replays)', () => {
  const agg = () => {
    const a = new FootprintAggregator(new PriceGrid(0.25), 60_000, 100);
    for (let i = 0; i < 10; i++) a.add({ ts: i * 60_000 + 1, price: 100 + i, size: 1, side: 'buy' });
    return a;
  };

  it('readers see only the replayed bars; trades keep building the real store', () => {
    const real = agg();
    let idx = 3;
    const v = replayView(real, (bars) => revealedBars(bars, idx));
    expect(isReplayView(v)).toBe(true);
    expect(isReplayView(real)).toBe(false);
    expect(rawFp(v)).toBe(real);
    expect(rawFp(real)).toBe(real);
    expect(v.bars).toHaveLength(4);
    expect(v.last!.close).toBe(103);
    // A live trade goes to the real store (method bound to it), not to the 4-bar view.
    const u = v.add({ ts: 10 * 60_000 + 1, price: 120, size: 1, side: 'sell' });
    expect(u.index).toBe(10);
    expect(real.bars).toHaveLength(11);
    expect(v.bars).toHaveLength(4);
    // Properties read / write through.
    v.fillGapMs = 1234;
    expect(real.fillGapMs).toBe(1234);
    expect(v.timeframeMs).toBe(60_000);
    expect(v instanceof FootprintAggregator).toBe(true);
    idx = 7;
    expect(v.bars).toHaveLength(8);
  });

  it('the forming bar is the partial one', () => {
    const real = agg();
    const plan = planIntrabar(real.bars[5], 0.25);
    const p = { ...real.bars[5], close: 999 };
    void plan;
    const v = replayView(real, (bars) => revealedBars(bars, 5, p));
    expect(v.bars[5]).toBe(p);
    expect(v.last).toBe(p);
    expect(real.bars[5].close).toBe(105);
  });
});

/** Bar on a 0.25 grid: levels given as row → [bid, ask]. */
function mk(start: number, o: number, h: number, l: number, c: number, lv: Record<number, [number, number]>): FootprintBar {
  const levels = new Map<number, LevelVolume>();
  let vol = 0;
  let delta = 0;
  for (const [r, [bid, ask]] of Object.entries(lv)) {
    levels.set(Number(r), { bid, ask });
    vol += bid + ask;
    delta += ask - bid;
  }
  return { start, open: o, high: h, low: l, close: c, volume: vol, delta, maxDelta: Math.max(0, delta), minDelta: Math.min(0, delta), trades: 40, levels };
}

const RS = 0.25;
// Bullish bar: open 100, low 99.5, high 101, close 100.75 (rows 400, 398, 404, 403).
const bull = mk(60_000, 100, 101, 99.5, 100.75, { 398: [5, 1], 399: [4, 2], 400: [3, 3], 401: [2, 4], 402: [1, 6], 403: [2, 5], 404: [1, 1] });

describe('intrabar path', () => {
  it('goes open → nearer extreme → other extreme → close, one row per step', () => {
    expect(intrabarRows(bull, RS)).toEqual([400, 399, 398, 399, 400, 401, 402, 403, 404, 403]);
  });

  it('bearish bar nearer the high pops first', () => {
    const bear = mk(0, 100, 100.25, 99, 99.25, {});
    expect(intrabarRows(bear, RS)).toEqual([400, 401, 400, 399, 398, 397, 396, 397]);
  });

  it('a flat bar is a single step', () => {
    expect(intrabarRows(mk(0, 5, 5, 5, 5, {}), RS)).toEqual([20]);
  });
});

describe('partialBar', () => {
  const plan = planIntrabar(bull, RS);

  it('the last step is the recorded bar itself', () => {
    expect(partialBar(plan, 4, 4)).toBe(bull);
    expect(partialBar(plan, plan.rows.length, plan.rows.length)).toBe(bull);
  });

  it('volume and delta build up and add up to the bar', () => {
    const n = plan.rows.length;
    let prevVol = 0;
    for (let k = 1; k < n; k++) {
      const p = partialBar(plan, k, n);
      expect(p.volume).toBeGreaterThanOrEqual(prevVol);
      expect(p.volume).toBeLessThanOrEqual(bull.volume + 1e-9);
      prevVol = p.volume;
      expect(p.start).toBe(bull.start);
      expect(p.open).toBe(bull.open);
      expect(p.low).toBeGreaterThanOrEqual(bull.low);
      expect(p.high).toBeLessThanOrEqual(bull.high);
      expect(p.close).toBeGreaterThanOrEqual(p.low);
      expect(p.close).toBeLessThanOrEqual(p.high);
      let d = 0;
      for (const lv of p.levels.values()) d += lv.ask - lv.bid;
      expect(p.delta).toBeCloseTo(d, 9);
      expect(p.maxDelta).toBeGreaterThanOrEqual(p.delta);
      expect(p.minDelta).toBeLessThanOrEqual(p.delta);
    }
    // Step n-1 of n has revealed everything except the final visit's share of row 403.
    const almost = partialBar(plan, n - 1, n);
    expect(almost.volume).toBeLessThan(bull.volume);
  });

  it('after the dip the low is the real low, before the high is reached the high is lower', () => {
    const n = plan.rows.length;
    const p3 = partialBar(plan, 3, n); // rows 400, 399, 398
    expect(p3.low).toBe(99.5);
    expect(p3.high).toBe(100);
    expect(p3.close).toBe(99.5);
    // Row 398 is visited once and fully revealed; row 400 is visited twice and half revealed.
    expect(p3.levels.get(398)).toEqual({ bid: 5, ask: 1 });
    expect(p3.levels.get(400)).toEqual({ bid: 1.5, ask: 1.5 });
  });

  it('coarser updates map onto the path: ¼ bar', () => {
    const n = plan.rows.length; // 10
    expect(stepCount(plan, 4)).toBe(4);
    expect(stepCount(plan, 0)).toBe(n);
    expect(stepCount(plan, 1)).toBe(1);
    const q1 = partialBar(plan, 1, 4); // ceil(10/4) = 3 rows
    expect(q1.close).toBe(99.5);
    const q3 = partialBar(plan, 3, 4); // ceil(30/4) = 8 rows → row 403
    expect(q3.close).toBe(100.75);
    expect(q3.high).toBe(100.75);
  });

  it('volume on a row the path never visits arrives with the close', () => {
    const odd = mk(0, 100, 100.5, 100, 100.5, { 400: [1, 1], 401: [1, 1], 402: [1, 1], 390: [7, 0] });
    const p = planIntrabar(odd, RS);
    const n = p.rows.length;
    expect(partialBar(p, n - 1, n).levels.has(390)).toBe(false);
    expect(partialBar(p, n, n)).toBe(odd);
  });
});

describe('revealedBars / barIndexAtTs', () => {
  const bars = [mk(0, 1, 1, 1, 1, {}), mk(60_000, 1, 1, 1, 1, {}), bull, mk(180_000, 1, 1, 1, 1, {})];
  bars[2] = { ...bull, start: 120_000 };

  it('finds the bar containing a time', () => {
    expect(barIndexAtTs(bars, -1)).toBe(-1);
    expect(barIndexAtTs(bars, 0)).toBe(0);
    expect(barIndexAtTs(bars, 119_999)).toBe(1);
    expect(barIndexAtTs(bars, 120_000)).toBe(2);
    expect(barIndexAtTs(bars, 9e12)).toBe(3);
  });

  it('live = all bars; replay = bars up to the index with the forming bar swapped in', () => {
    expect(revealedBars(bars, undefined)).toBe(bars);
    expect(revealedBars(bars, 1)).toEqual(bars.slice(0, 2));
    const partial = partialBar(planIntrabar(bars[2], RS), 2, 10);
    const out = revealedBars(bars, 2, partial);
    expect(out).toHaveLength(3);
    expect(out[2]).toBe(partial);
    expect(out[1]).toBe(bars[1]);
    // A stale partial of another bar is ignored.
    expect(revealedBars(bars, 1, partial)[1]).toBe(bars[1]);
  });
});

describe('ReplayAccount', () => {
  it('nets long, scales in, closes partially and flips', () => {
    const a = new ReplayAccount(2);
    a.order('buy', 1, 100, 1);
    a.order('buy', 1, 110, 2);
    expect(a.qty).toBe(2);
    expect(a.avg).toBe(105);
    expect(a.unrealized(115)).toBe(40); // (115-105)*2*2
    a.order('sell', 1, 120, 3); // closes 1 at +15 points × 2
    expect(a.realized).toBe(30);
    expect(a.qty).toBe(1);
    expect(a.avg).toBe(105);
    a.order('sell', 3, 100, 4); // closes 1 at -5 × 2 = -10, opens short 2 @ 100
    expect(a.realized).toBe(20);
    expect(a.qty).toBe(-2);
    expect(a.avg).toBe(100);
    expect(a.unrealized(90)).toBe(40);
    a.flatten(95, 5); // short 2 from 100 to 95 = +5 × 2 × 2
    expect(a.qty).toBe(0);
    expect(a.realized).toBe(40);
    expect(a.wins).toBe(2);
    expect(a.losses).toBe(1);
    expect(a.fills).toHaveLength(5);
  });

  it('ignores bad orders and resets', () => {
    const a = new ReplayAccount();
    expect(a.order('buy', 0, 100, 1)).toBeUndefined();
    expect(a.order('buy', 1, NaN, 1)).toBeUndefined();
    expect(a.flatten(100, 1)).toBeUndefined();
    a.order('sell', 1, 50, 1);
    a.reset();
    expect([a.qty, a.realized, a.fills.length]).toEqual([0, 0, 0]);
  });
});
