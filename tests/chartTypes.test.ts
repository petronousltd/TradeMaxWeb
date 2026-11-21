import { describe, expect, it } from 'vitest';
import {
  atr,
  barsToPath,
  buildSeries,
  heikinAshi,
  isPriceBased,
  kagi,
  lineBreak,
  OhlcBar,
  pointFigure,
  PricePoint,
  priceScale,
  rangeBars,
  renko,
  roundBox,
} from '../src/core/chartTypes';

const bar = (start: number, open: number, high: number, low: number, close: number, volume = 1): OhlcBar => ({ start, open, high, low, close, volume });
const pts = (...prices: number[]): PricePoint[] => prices.map((price, i) => ({ ts: 1000 * (i + 1), price, volume: 1 }));
const oc = (bs: Array<{ open: number; close: number }>) => bs.map((b) => [b.open, b.close]);

describe('Heikin-Ashi', () => {
  it('uses the standard formulas', () => {
    const ha = heikinAshi([bar(0, 10, 12, 9, 11), bar(60, 11, 13, 10, 12)]);
    expect(ha[0]).toMatchObject({ start: 0, open: 10.5, close: 10.5, high: 12, low: 9 });
    expect(ha[1]).toMatchObject({ start: 60, open: 10.5, close: 11.5, high: 13, low: 10 });
  });
  it('high/low envelope includes HA open and close', () => {
    const ha = heikinAshi([bar(0, 10, 10, 10, 10), bar(1, 20, 21, 19, 20)]);
    expect(ha[1].open).toBe(10);
    expect(ha[1].low).toBe(10);
  });
});

describe('ATR', () => {
  it('is NaN before n bars, then Wilder-smoothed', () => {
    const a = atr([bar(0, 10, 11, 9, 10), bar(1, 10, 12, 10, 11), bar(2, 11, 11, 10, 10)], 2);
    expect(Number.isNaN(a[0])).toBe(true);
    expect(a[1]).toBe(2); // (2 + 2) / 2
    expect(a[2]).toBe(1.5); // (2·1 + 1) / 2
  });
});

describe('price-based safety (audit fix)', () => {
  it('a microscopic or string box size cannot hang the renderer', async () => {
    const { renko: rk, rangeBars: rb } = await import('../src/core/chartTypes');
    const pts = [
      { ts: 1, price: 60_000, volume: 1 },
      { ts: 2, price: 61_000, volume: 1 },
      { ts: 3, price: 59_000, volume: 1 },
    ];
    const t0 = Date.now();
    const a = rk(pts, 1e-12);
    const b = rb(pts, 1e-12);
    expect(Date.now() - t0).toBeLessThan(2000);
    expect(a.length).toBeLessThanOrEqual(200_000);
    expect(b.length).toBeLessThanOrEqual(200_001);
    // A string from a settings field is a number, not concatenated ("60000" + "10").
    expect(rk(pts, '1000' as unknown as number).length).toBe(rk(pts, 1000).length);
  });
});

describe('Renko', () => {
  it('builds trend bricks and needs two boxes to reverse', () => {
    const r = renko(pts(10, 11, 12, 11.5, 10, 9), 1);
    expect(oc(r)).toEqual([
      [10, 11],
      [11, 12],
      [11, 10],
      [10, 9],
    ]);
    expect(r[0].start).toBe(2000); // real timestamp of the print that completed it
  });
  it('a gap creates several bricks with the same timestamp', () => {
    const r = renko(pts(100, 103.2), 1);
    expect(r.length).toBe(3);
    expect(r.every((b) => b.start === 2000)).toBe(true);
  });
  it('ATR mode rounds the box to 2 significant digits', () => {
    expect(roundBox(12.345)).toBe(12);
    expect(roundBox(0.04567)).toBeCloseTo(0.046, 10);
  });
});

describe('Range bars', () => {
  it('every closed bar spans exactly the range', () => {
    const r = rangeBars(pts(100, 101, 103, 99), 2);
    expect(r.map((b) => [b.open, b.high, b.low, b.close])).toEqual([
      [100, 102, 100, 102],
      [102, 103, 101, 101],
      [101, 101, 99, 99],
    ]);
  });
});

describe('Line break', () => {
  it('reverses only past the extreme of the last 3 lines', () => {
    const closes = [11, 12, 13, 12.5, 10.5, 9];
    const lb = lineBreak(closes.map((c, i) => bar(i, i === 0 ? 10 : closes[i - 1], c, c, c)), 3);
    expect(oc(lb)).toEqual([
      [10, 11],
      [11, 12],
      [12, 13],
      [12, 9],
    ]);
  });
});

describe('Kagi', () => {
  it('reverses on the percentage and switches yang/yin at shoulders and waists', () => {
    const k = kagi(pts(100, 105, 110, 98, 95, 106, 120), 10);
    expect(oc(k)).toEqual([
      [100, 110],
      [110, 95],
      [95, 120],
    ]);
    expect(k.map((s) => s.yang)).toEqual([true, false, true]);
    expect(k[1].switchAt).toBe(100);
    expect(k[2].switchAt).toBe(110);
  });
});

describe('Point & figure', () => {
  it('builds X/O columns with a 3-box reversal', () => {
    const pf = pointFigure(pts(10, 12.5, 13, 11, 9.5, 12.2, 14), 1, 3);
    expect(pf.map((c) => [c.close > c.open ? 'X' : 'O', c.low, c.high])).toEqual([
      ['X', 10, 13],
      ['O', 10, 12],
      ['X', 11, 14],
    ]);
  });
});

describe('buildSeries', () => {
  it('time-based types keep one bar per source bar; price-based use the path', () => {
    const bars = [bar(0, 10, 12, 9, 11), bar(60_000, 11, 15, 10, 14)];
    expect(buildSeries('line', bars, 60_000)).toBe(bars);
    expect(buildSeries('heikinAshi', bars, 60_000).length).toBe(2);
    expect(isPriceBased('renko')).toBe(true);
    expect(isPriceBased('hollow')).toBe(false);
    const path = barsToPath(bars, 60_000);
    expect(path.map((p) => p.price)).toEqual([10, 9, 12, 11, 11, 10, 15, 14]);
    const r = buildSeries('renko', bars, 60_000, { renkoMode: 'fixed', renkoBox: 2, atrLength: 14, rangeSize: 1, lineBreakLines: 3, kagiReversalPct: 1, pnfBox: 1, pnfReversal: 3 });
    expect(r.length).toBeGreaterThan(0);
    for (let i = 1; i < r.length; i++) expect(r[i].start).toBeGreaterThanOrEqual(r[i - 1].start);
  });
});

describe('price scale', () => {
  const prices = [90, 97.3, 100, 104.2, 110];
  for (const mode of ['auto', 'log', 'percent', 'indexed'] as const)
    for (const invert of [false, true])
      it(`${mode}${invert ? ' inverted' : ''} round-trips price ↔ y`, () => {
        const s = priceScale({ mode, pMin: 90, pMax: 110, top: 10, bottom: 410, invert, base: 100 });
        for (const p of prices) expect(s.fromY(s.toY(p))).toBeCloseTo(p, 9);
        expect(s.toY(90)).toBeCloseTo(invert ? 10 : 410, 9);
        expect(s.toY(110)).toBeCloseTo(invert ? 410 : 10, 9);
      });
  it('percent and indexed labels are relative to the base', () => {
    const pct = priceScale({ mode: 'percent', pMin: 90, pMax: 110, top: 0, bottom: 100, base: 100 });
    expect(pct.label(100)).toBe('+0.00%');
    expect(pct.label(95)).toBe('-5.00%');
    expect(pct.fromDisplay(pct.display(107))).toBeCloseTo(107, 10);
    const idx = priceScale({ mode: 'indexed', pMin: 90, pMax: 110, top: 0, bottom: 100, base: 50 });
    expect(idx.label(50)).toBe('100.00');
    expect(idx.display(75)).toBe(150);
  });
  it('log scale gives equal spacing to equal ratios', () => {
    const s = priceScale({ mode: 'log', pMin: 10, pMax: 1000, top: 0, bottom: 300 });
    expect(s.toY(10) - s.toY(100)).toBeCloseTo(s.toY(100) - s.toY(1000), 9);
    expect(s.toY(100)).toBeCloseTo(150, 9);
  });
  it('ticks lie inside the range', () => {
    for (const mode of ['auto', 'log', 'percent', 'indexed'] as const) {
      const s = priceScale({ mode, pMin: 95, pMax: 105, top: 0, bottom: 300, base: 100 });
      const t = s.ticks();
      expect(t.length).toBeGreaterThan(2);
      for (const p of t) expect(p).toBeGreaterThanOrEqual(95 - 1e-9);
    }
  });
});
