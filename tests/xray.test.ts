import { describe, expect, it } from 'vitest';
import { FootprintBar, PriceGrid } from '../src/core/types';
import { breakIndex, DEFAULT_XRAY, percentile, sideOf, xrayZones } from '../src/indicators/xray';

const grid = new PriceGrid(0.05);
/** Footprint bar from {price: [bidUnits, askUnits]} with an explicit close. */
function bar(start: number, levels: Record<string, [number, number]>, close: number): FootprintBar {
  const m = new Map<number, { bid: number; ask: number }>();
  const prices = Object.keys(levels).map(Number);
  for (const [k, [bid, ask]] of Object.entries(levels)) m.set(grid.row(Number(k)), { bid, ask });
  return { start, open: close, high: Math.max(close, ...prices), low: Math.min(close, ...prices), close, levels: m } as unknown as FootprintBar;
}
const p1 = { ...DEFAULT_XRAY, binTicks: 1, breakTicks: 2 };

describe('XRay pressure zones', () => {
  it('percentile is nearest-rank; sides split at ±0.1', () => {
    const v = [1, 2, 3, 4, 5, 6, 7, 8, 9, 10];
    expect(percentile(v, 0.8)).toBe(8);
    expect(percentile(v, 0.5)).toBe(5);
    expect(percentile(v, 0.99)).toBe(10);
    expect(sideOf(-0.1)).toBe('sell');
    expect(sideOf(-0.09)).toBe('balanced');
    expect(sideOf(0.09)).toBe('balanced');
    expect(sideOf(0.1)).toBe('buy');
  });

  it('keeps bins at or above the filter percentile and merges neighbours at their VWAP', () => {
    const lv: Record<string, [number, number]> = {};
    for (let k = 0; k < 10; k++) lv[(100 + k * 0.05).toFixed(2)] = [1, 1];
    lv['100.20'] = [30, 10]; // 40 units, sell-heavy
    lv['100.25'] = [10, 10]; // 20 units
    const z = xrayZones([bar(0, lv, 100.2)], grid, 0, { ...p1, filter: 0.9 });
    // vols: 8 bins ×2, 40, 20 → nearest-rank 90th of 10 values is the 9th (20) → 100.20 + 100.25 kept, adjacent → one zone.
    expect(z).toHaveLength(1);
    expect(z[0].bins).toBe(2);
    expect(z[0].price).toBeCloseTo((100.2 * 40 + 100.25 * 20) / 60, 6);
    expect(z[0].lo).toBeCloseTo(100.175);
    expect(z[0].hi).toBeCloseTo(100.275);
    expect(z[0].ratio).toBeCloseTo((-20 * 100.2) / (40 * 100.2 + 20 * 100.25), 6);
    expect(z[0].side).toBe('sell');
    expect(z[0].strength).toBe(1);
  });

  it('buckets rows into binTicks bins', () => {
    const z = xrayZones([bar(0, { '100.00': [5, 5], '100.05': [5, 5], '100.10': [1, 0], '100.50': [0, 1] }, 100)], grid, 0, { ...DEFAULT_XRAY, binTicks: 2, filter: 0.9 });
    // rows 2000+2001 share a 2-tick bin → 20 units; the others are tiny.
    expect(z).toHaveLength(1);
    expect(z[0].price).toBeCloseTo(100.025);
    expect(z[0].bins).toBe(1);
  });

  it('anchors at the bar where the zone volume peaked', () => {
    const bars = [bar(0, { 100: [2, 2] }, 100), bar(1, { 100: [9, 9] }, 100), bar(2, { 100: [3, 3] }, 100)];
    expect(xrayZones(bars, grid, 2, p1)[0].anchor).toBe(1);
  });

  it('breaks when a close goes through the zone by more than breakTicks, from the side price left to', () => {
    const mk = (closes: number[]) => closes.map((c, i) => bar(i, { [c.toFixed(2)]: [1, 1] }, c));
    // Leaves above (100.20), comes back to 100.05 (within 2 ticks: not through), then closes 99.80 → broken at 3.
    expect(breakIndex(mk([100, 100.2, 100.05, 99.8]), 0, 3, 100, 2, 0.05)).toBe(3);
    expect(breakIndex(mk([100, 100.2, 100.1, 99.95]), 0, 3, 100, 2, 0.05)).toBeUndefined();
    const bars = [bar(0, { 100: [50, 50] }, 100), ...mk([100.3, 99.6]).map((b, i) => ({ ...b, start: i + 1 }))];
    expect(xrayZones(bars, grid, 2, p1)).toHaveLength(0); // broken → hidden by default
    const shown = xrayZones(bars, grid, 2, { ...p1, showBroken: true });
    expect(shown[0].brokenAt).toBe(2);
  });

  it('caps the zones at maxZones, strongest first', () => {
    const lv: Record<string, [number, number]> = {};
    for (let k = 0; k < 20; k++) lv[(100 + k * 0.1).toFixed(2)] = [k + 1, k + 1]; // every other tick: no merging
    const z = xrayZones([bar(0, lv, 101)], grid, 0, { ...p1, filter: 0.5, maxZones: 3 });
    expect(z).toHaveLength(3);
    expect(z.map((q) => q.price.toFixed(2))).toEqual(['101.90', '101.80', '101.70']);
  });
});
