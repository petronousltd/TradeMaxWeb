import { describe, expect, it } from 'vitest';
import { DrtBar } from '../src/indicators/drt';
import { DEFAULT_HHLL, hhllEntryLine, hhllHtfMults, HhLlTrade, htfHhLlTrend, runDrtHhLl } from '../src/indicators/drtHhLl';

const M = 60_000;
/** Bars along straight legs between [barIndex, price] points (each bar ±0.1 around its open / close). */
function path(points: Array<[number, number]>, t0 = Date.UTC(2026, 0, 5)): DrtBar[] {
  const out: DrtBar[] = [];
  let prev = points[0][1];
  for (let s = 1; s < points.length; s++) {
    const [i0, p0] = points[s - 1];
    const [i1, p1] = points[s];
    for (let i = i0 + 1; i <= i1; i++) {
      const c = p0 + ((p1 - p0) * (i - i0)) / (i1 - i0);
      out.push({ t: t0 + out.length * M, o: prev, h: Math.max(prev, c) + 0.1, l: Math.min(prev, c) - 0.1, c });
      prev = c;
    }
  }
  return out;
}
const mirror = (b: DrtBar[]): DrtBar[] => b.map((x) => ({ t: x.t, o: 200 - x.o, h: 200 - x.l, l: 200 - x.h, c: 200 - x.c }));

// Up structure: HL 104 → HH 116, pullback to 109 (through the 50DRT 110), then a rally to new highs.
const UP = path([
  [0, 100],
  [10, 110],
  [20, 104],
  [30, 116],
  [40, 109],
  [55, 125],
  [65, 118],
  [80, 132],
]);

describe('DRT HH / LL', () => {
  it('labels swings HH / HL and draws the long range from the HL to the HH', () => {
    const r = runDrtHhLl(UP);
    const labels = r.swings.map((s) => `${s.kind === 'high' ? 'H' : 'L'}${Math.round(s.p)}${s.label ?? ''}`);
    expect(labels).toContain('H116HH');
    expect(labels).toContain('L109HL');
    const first = r.ranges[0];
    expect(first).toMatchObject({ dir: 1, hhll: 'HH' });
    expect(first.lo).toBeCloseTo(103.9, 6); // the HL that started the leg (bar low = close − 0.1)
  });

  it('buys the 50DRT pullback with the stop below the range and takes profit at the HH', () => {
    const r = runDrtHhLl(UP);
    const t = r.trades[0];
    expect(t.dir).toBe(1);
    expect(t.entry).toBeCloseTo((t.range.lo + t.range.hi) / 2, 6);
    expect(t.stop).toBeLessThan(t.range.lo);
    expect(t.how).toBe('target');
    expect(t.r).toBeGreaterThan(0);
  });

  it('the short side is the mirror (LL, sell the premium)', () => {
    const r = runDrtHhLl(mirror(UP));
    expect(r.ranges[0]).toMatchObject({ dir: -1, hhll: 'LL' });
    expect(r.trades[0]).toMatchObject({ dir: -1, how: 'target' });
  });

  it('entry level 25 / 75 moves the entry inside the range', () => {
    const at = (level: '25' | '75') => {
      const t = runDrtHhLl(UP, { ...DEFAULT_HHLL, level }).ranges[0];
      return (t.hi - t.entry) / (t.hi - t.lo);
    };
    expect(at('25')).toBeCloseTo(0.25, 6);
    expect(at('75')).toBeCloseTo(0.75, 6);
  });

  it('no look-ahead: every prefix sees the same past ranges and fills', () => {
    const full = runDrtHhLl(UP);
    for (const n of [35, 45, 60, 75]) {
      const part = runDrtHhLl(UP.slice(0, n));
      expect(part.ranges.map((r) => [r.dir, r.originI, r.defI])).toEqual(full.ranges.filter((r) => r.defI < n).map((r) => [r.dir, r.originI, r.defI]));
      expect(part.trades.map((t) => [t.i, t.entry])).toEqual(full.trades.filter((t) => t.i < n).map((t) => [t.i, t.entry]));
    }
  });
});

describe('entry naming and exit on opposite structure', () => {
  it('names the entry by the chart line it sits on', () => {
    expect(hhllEntryLine(1, '50')).toBe('50DRT');
    expect(hhllEntryLine(1, '25')).toBe('75DRT'); // a shallow buy pullback stops at the 75DRT
    expect(hhllEntryLine(1, '75')).toBe('25DRT');
    expect(hhllEntryLine(-1, '25')).toBe('25DRT');
    expect(hhllEntryLine(-1, '75')).toBe('75DRT');
    // …and the engine's entry really is on that line.
    const r = runDrtHhLl(UP, { ...DEFAULT_HHLL, level: '25' }).ranges[0];
    expect((r.entry - r.lo) / (r.hi - r.lo)).toBeCloseTo(0.75, 6);
  });

  // Long fills at the 50DRT (~110), price makes a lower high and then a NEW LL (106) above the stop, then rallies.
  const FLIP = path([
    [0, 100],
    [10, 110],
    [20, 104],
    [30, 116],
    [40, 109],
    [46, 113],
    [56, 106],
    [75, 124],
  ]);
  it('off (default): the long rides through the LL to its target', () => {
    const t = runDrtHhLl(FLIP).trades[0] as HhLlTrade;
    expect(t).toMatchObject({ dir: 1, how: 'target' });
    expect(t.exitWhy).toBeUndefined();
  });
  it('on: the long is closed at the close of the bar that confirms the new LL', () => {
    const res = runDrtHhLl(FLIP, { ...DEFAULT_HHLL, exitOnFlip: true });
    const t = res.trades[0] as HhLlTrade;
    expect(t).toMatchObject({ dir: 1, how: 'time', exitWhy: 'structure' });
    const ll = res.swings.find((s) => s.label === 'LL')!;
    expect(t.exitI).toBe(ll.knownI);
    expect(t.exit).toBeCloseTo(FLIP[ll.knownI].c, 9);
    expect(t.r).toBeLessThan(0);
    expect(t.r).toBeGreaterThan(-1); // out before the stop
  });
});

describe('higher-timeframe HH / LL trend', () => {
  // A long staircase: +12 over 12 bars, −7 over 10 bars, repeated (legs span several 4-bar HTF candles).
  const steps: Array<[number, number]> = [[0, 100]];
  for (let c = 0; c < 20; c++) {
    const [i, p] = steps[steps.length - 1];
    steps.push([i + 12, p + 12], [i + 22, p + 5]);
  }
  const stair = path(steps);

  it('reads UP on an up staircase and DOWN on its mirror (completed HTF candles only)', () => {
    expect(htfHhLlTrend(stair, 4)[stair.length - 1]).toBe(1);
    expect(htfHhLlTrend(mirror(stair), 4)[stair.length - 1]).toBe(-1);
    expect(htfHhLlTrend(stair, 1).every((v) => v === 0)).toBe(true);
  });

  it('blocks a counter-trend setup: a LL inside an HTF up trend does not trade with the filter on', () => {
    // The staircase, then a sharp drop to a new low and a bounce into the premium.
    const [li, lp] = steps[steps.length - 1];
    const drop = path([...steps, [li + 6, lp - 30], [li + 12, lp - 8], [li + 18, lp - 10], [li + 22, lp - 40]]);
    const free = runDrtHhLl(drop);
    const shortsFree = free.trades.filter((t) => t.dir === -1).length;
    const filtered = runDrtHhLl(drop, { ...DEFAULT_HHLL, htf: [4] });
    const shortRange = filtered.ranges.filter((r) => r.dir === -1).pop();
    expect(shortsFree).toBeGreaterThan(0);
    expect(shortRange?.htfAt).toEqual([1]);
    expect(filtered.trades.filter((t) => t.dir === -1).length).toBe(0);
  });

  it('HTF multiples from the chart timeframe', () => {
    expect(hhllHtfMults(900_000, 'both')).toEqual([16, 96]);
    expect(hhllHtfMults(3_600_000, '4h')).toEqual([4]);
    expect(hhllHtfMults(14_400_000, 'both')).toEqual([6]); // 4h is not above a 4h chart
    expect(hhllHtfMults(900_000, 'off')).toEqual([]);
  });
});
