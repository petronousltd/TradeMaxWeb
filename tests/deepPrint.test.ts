import { describe, expect, it } from 'vitest';
import type { FootprintBar } from '../src/core/types';
import { barStats, barValueArea, BEST_ORDERFLOW, bigTradeRange, bigTradeStyle, extremeRatios, groupRows, passFilter, proportionRef, rowValue, sanitizeDeep, TEMPLATES, volClusters } from '../src/indicators/deepPrint';

const bar = (rows: Array<[number, number, number]>): FootprintBar => ({
  start: 0,
  open: 0,
  high: 0,
  low: 0,
  close: 0,
  volume: rows.reduce((s, [, b, a]) => s + a + b, 0),
  delta: rows.reduce((s, [, b, a]) => s + a - b, 0),
  maxDelta: 0,
  minDelta: 0,
  trades: 1,
  levels: new Map(rows.map(([r, bid, ask]) => [r, { bid, ask }])),
});

describe('Deep Print', () => {
  it('ships the reference configuration as "Best Orderflow"', () => {
    expect(BEST_ORDERFLOW.dpA).toMatchObject({ type: 'delta', mode: 'profile', proportion: 'bar', stdDev: 1, manual: 1, filterMin: 0, filterMax: 0 });
    expect(BEST_ORDERFLOW.dpB).toMatchObject({ type: 'askbid', mode: 'box', proportion: 'bar' });
    expect(BEST_ORDERFLOW.bigTrades).toMatchObject({ daysToLoad: 10, filterMode: 'manual', intensity: 'low', manualMin: 150, manualMax: 0, marker: 'circle', hollow: false, showText: false, stdDev: 2.5, minSize: 1.2, maxSize: 6, minOpacity: 10, maxOpacity: 40, askColor: '#19e3d0', bidColor: '#ff19e0' });
    expect(TEMPLATES['Best Orderflow (any market)'].bigTrades.filterMode).toBe('auto');
  });

  it('groups rows by ticks and gives delta / volume values', () => {
    const rows = groupRows(bar([[10, 1, 3], [11, 2, 2], [12, 5, 0]]), 2);
    expect(rows).toEqual([
      { k: 5, bid: 3, ask: 5 },
      { k: 6, bid: 5, ask: 0 },
    ]);
    expect(rows.map((r) => rowValue(r, 'delta'))).toEqual([2, -5]);
    expect(rows.map((r) => rowValue(r, 'volume'))).toEqual([8, 5]);
  });

  it('bar-relative scaling clips an outlier row at mean + k·σ; manual is a fixed multiplier', () => {
    const vals = [10, 12, 11, 9, 200];
    const clipped = proportionRef(vals, { proportion: 'bar', stdDev: 1, manual: 1 });
    expect(clipped).toBeLessThan(200);
    expect(clipped).toBeGreaterThan(12);
    expect(proportionRef(vals, { proportion: 'bar', stdDev: 0, manual: 1 })).toBe(200);
    expect(proportionRef(vals, { proportion: 'manual', stdDev: 1, manual: 2 })).toBe(100);
    expect(proportionRef([-30, 10, 5], { proportion: 'visible', stdDev: 0, manual: 1 })).toBe(30); // magnitude of a negative delta
    expect(proportionRef([], { proportion: 'bar', stdDev: 1, manual: 1 })).toBe(0);
  });

  it('filter min / max on the row magnitude (0 = no limit)', () => {
    expect(passFilter(5, 0, 0)).toBe(true);
    expect(passFilter(5, 6, 0)).toBe(false);
    expect(passFilter(-7, 6, 0)).toBe(true);
    expect(passFilter(50, 0, 40)).toBe(false);
  });

  it('per-bar value area, volume clusters and extreme ratios', () => {
    const rows = groupRows(bar([[0, 1, 0], [1, 2, 2], [2, 10, 10], [3, 9, 9], [4, 1, 1], [5, 0, 1]]), 1);
    const va = barValueArea(rows)!;
    expect(va.poc).toBe(2);
    expect(va.val).toBeLessThanOrEqual(2);
    expect(va.vah).toBeGreaterThanOrEqual(3);
    expect(volClusters(rows, 70)).toEqual([[2, 3]]);
    expect(volClusters(rows, 95)).toEqual([]); // a single row is not a cluster
    const r = extremeRatios(rows);
    expect(r.low).toBeCloseTo(1 / 2); // bid 1 at the low vs 2 one row up
    expect(r.high).toBeCloseTo(1); // ask 1 at the high vs 1 one row down
    expect(barStats({ volume: 200, delta: -50 })).toEqual({ v: 200, d: -50, pct: -25 });
  });
});

describe('Big Trades', () => {
  it('manual range or automatic intensity percentile', () => {
    const sorted = Array.from({ length: 100 }, (_, i) => i + 1);
    expect(bigTradeRange({ filterMode: 'manual', intensity: 'low', manualMin: 150, manualMax: 0 }, sorted)).toEqual({ min: 150, max: Infinity });
    expect(bigTradeRange({ filterMode: 'manual', intensity: 'low', manualMin: 10, manualMax: 20 }, sorted)).toEqual({ min: 10, max: 20 });
    expect(bigTradeRange({ filterMode: 'auto', intensity: 'low', manualMin: 0, manualMax: 0 }, sorted).min).toBe(90);
    expect(bigTradeRange({ filterMode: 'auto', intensity: 'medium', manualMin: 0, manualMax: 0 }, sorted).min).toBe(95);
    expect(bigTradeRange({ filterMode: 'auto', intensity: 'high', manualMin: 0, manualMax: 0 }, sorted).min).toBe(99);
    expect(bigTradeRange({ filterMode: 'auto', intensity: 'high', manualMin: 0, manualMax: 0 }, []).min).toBe(Infinity);
  });

  it('size and opacity follow the z-score clipped at ± Standard Dev.', () => {
    const cfg = BEST_ORDERFLOW.bigTrades; // ±2.5 σ → 1.2–6 × base, 10–40 % opacity
    const mid = bigTradeStyle(100, 100, 20, cfg, 10);
    expect(mid.u).toBeCloseTo(0.5);
    expect(mid.r).toBeCloseTo((1.2 + 0.5 * 4.8) * 10);
    expect(mid.alpha).toBeCloseTo(0.25);
    const top = bigTradeStyle(1e6, 100, 20, cfg, 10); // far beyond +2.5 σ: clipped
    expect(top.u).toBe(1);
    expect(top.r).toBeCloseTo(60);
    expect(top.alpha).toBeCloseTo(0.4);
    const low = bigTradeStyle(0, 100, 20, cfg, 10);
    expect(low.u).toBe(0);
    expect(low.r).toBeCloseTo(12);
    expect(low.alpha).toBeCloseTo(0.1);
    expect(bigTradeStyle(5, 5, 0, cfg, 10).u).toBe(0.5); // one order: the middle
  });
});

describe('Settings schema', () => {
  it('sanitizes stored settings: clamps numbers, rejects unknown options and colours, keeps defaults', () => {
    const c = sanitizeDeep({
      dpA: { type: 'nonsense', stdDev: 99, mode: 'box' },
      bigTrades: { minOpacity: 80, maxOpacity: 20, minSize: 5, maxSize: 1, askColor: 'red', bidColor: '#00ff00', hacked: 1 },
      deepStats: { delta: 'yes' },
    });
    expect(c.dpA.type).toBe('delta');
    expect(c.dpA.mode).toBe('box');
    expect(c.dpA.stdDev).toBe(10);
    expect(c.bigTrades.maxOpacity).toBe(80); // max raised to min
    expect(c.bigTrades.maxSize).toBe(5);
    expect(c.bigTrades.askColor).toBe('#19e3d0');
    expect(c.bigTrades.bidColor).toBe('#00ff00');
    expect((c.bigTrades as unknown as Record<string, unknown>).hacked).toBeUndefined();
    expect(c.deepStats.delta).toBe(true);
    expect(sanitizeDeep(null)).toEqual(BEST_ORDERFLOW);
  });
});
