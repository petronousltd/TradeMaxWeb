import { describe, expect, it } from 'vitest';
import { drtFibPlan, drtPredFibPlan } from '../src/drawing/geometry';
import { chartHiLo, drtAnchorObj } from '../src/ui/drtAnchor';

const MS = 60_000;
const bar = (i: number, h: number, l: number) => ({ start: i * MS, open: (h + l) / 2, high: h, low: l, close: (h + l) / 2, volume: 1 });

describe('DRT on the chart H / L labels', () => {
  // H at bar 2 (14295.477), L at bar 7 (14096.915); bars 0 and 9 are off screen.
  const series = [bar(0, 14400, 14000), bar(1, 14280, 14250), bar(2, 14295.477, 14260), bar(3, 14270, 14230), bar(4, 14240, 14190), bar(5, 14200, 14150), bar(6, 14160, 14110), bar(7, 14130, 14096.915), bar(8, 14150, 14120), bar(9, 14500, 13900)];

  it('takes the highest high and lowest low on screen, in time order (H first = a drop)', () => {
    const leg = chartHiLo({ series, first: 1, last: 8 })!;
    expect(leg).toEqual({ a: { t: 2 * MS, p: 14295.477 }, b: { t: 7 * MS, p: 14096.915 }, hi: 14295.477, lo: 14096.915 });
    // L first → a rally leg.
    const up = chartHiLo({ series: series.slice(5, 9).concat([bar(9, 14320, 14200)]).map((b, i) => ({ ...b, start: i * MS })), first: 0, last: 4 })!;
    expect(up.a.p).toBe(14096.915);
    expect(up.b.p).toBe(14320);
    expect(chartHiLo({ series: [], first: 0, last: 0 })).toBeUndefined();
  });

  it('plots the same plans as the fibs drawn by hand from H to L', () => {
    const leg = chartHiLo({ series, first: 1, last: 8 })!;
    const pred = drtAnchorObj(leg, { kind: 'drtpredfib', target: '50' });
    expect(pred.kind).toBe('drtpredfib');
    expect(pred.pts).toEqual([leg.a, leg.b]);
    const plan = drtPredFibPlan(pred.pts[0], pred.pts[1]);
    expect(plan.dir).toBe(-1); // SELL program after the drop
    expect(plan.levels.l50).toBeCloseTo((14295.477 + 14096.915) / 2, 6);
    const fib = drtAnchorObj(leg, { kind: 'drtfib', model: 'continuation' });
    expect(fib.style.drtModel).toBe('continuation');
    expect(drtFibPlan(fib.pts[0], fib.pts[1], 'continuation').dir).toBe(-1);
  });
});
