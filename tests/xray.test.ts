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
    // Zone 99.975–100.025, 2 ticks = 0.10. Leaves above (100.20), back to 100.05 (not through), closes 99.80 → broken at 3.
    expect(breakIndex(mk([100, 100.2, 100.05, 99.8]), 0, 3, 99.975, 100.025, 2, 0.05)).toBe(3);
    expect(breakIndex(mk([100, 100.2, 100.1, 99.95]), 0, 3, 99.975, 100.025, 2, 0.05)).toBeUndefined();
    // A wide zone (99–101): chop inside it never breaks it; only a close beyond the far edge does.
    expect(breakIndex(mk([100, 101.2, 99.2, 100.8, 99.1]), 0, 4, 99, 101, 2, 0.05)).toBeUndefined();
    expect(breakIndex(mk([100, 101.2, 99.2, 98.85]), 0, 3, 99, 101, 2, 0.05)).toBe(3);
    const bars = [bar(0, { 100: [50, 50] }, 100), ...mk([100.3, 99.6]).map((b, i) => ({ ...b, start: i + 1 }))];
    expect(xrayZones(bars, grid, 2, { ...p1, showBroken: false })).toHaveLength(0); // broken → hidden when Show broken is off
    const shown = xrayZones(bars, grid, 2, p1); // default: kept, drawn dimmed
    expect(shown[0].brokenAt).toBe(2);
  });

  it('auto bins (the default) scale with the ATR, not a fixed tick count', () => {
    expect(DEFAULT_XRAY.binTicks).toBe(0);
    // ATR ≈ 2.0 with 0.05 ticks → 2 / 8 / 0.05 = 5-tick bins: rows 100.00–100.20 land in one bin.
    const bars = Array.from({ length: 20 }, (_, i) => {
      const b = bar(i, { '100.00': [3, 3], '100.10': [3, 3], '100.20': [3, 3], '105.00': [1, 0] }, 100);
      return { ...b, high: 101, low: 99 };
    });
    const z = xrayZones(bars as FootprintBar[], grid, 19, { ...DEFAULT_XRAY, filter: 0.5 });
    expect(z[0].bins).toBe(1);
    expect(z[0].lo).toBeLessThanOrEqual(99.98);
    expect(z[0].hi).toBeGreaterThanOrEqual(100.22);
  });

  it('lists active zones before broken ones; auto break distance is one bin', () => {
    // Heavy zone at 100 (broken: price leaves above, then closes far below) and a lighter one at 110 (never broken).
    const heavy = bar(0, { 100: [60, 60], 110: [20, 20] }, 100);
    const mk = (c: number, i: number) => ({ ...bar(i, { [c.toFixed(2)]: [1, 1] }, c), high: c + 0.5, low: c - 0.5 });
    const bars = [heavy, mk(101, 1), mk(98, 2), mk(104, 3)];
    const z = xrayZones(bars as FootprintBar[], grid, 3, { ...DEFAULT_XRAY, binTicks: 1, filter: 0.8 });
    expect(z.map((q) => [q.price, q.brokenAt !== undefined])).toEqual([
      [110, false],
      [100, true],
    ]);
  });

  it('splits a wide run of heavy bins at its volume peaks (precise levels, not one band)', () => {
    // Six adjacent kept bins, peaks at 100.05 (30) and 100.20 (25): two zones at those prices, not one 0.30-wide band.
    const vols = [10, 30, 12, 9, 25, 11];
    const lv: Record<string, [number, number]> = {};
    vols.forEach((u, k) => (lv[(100 + k * 0.05).toFixed(2)] = [u / 2, u / 2]));
    const z = xrayZones([bar(0, lv, 100.1)], grid, 0, { ...p1, filter: 0, maxZones: 2 });
    expect(z.map((q) => [q.price.toFixed(2), q.bins])).toEqual([
      ['100.05', 1],
      ['100.20', 1],
    ]);
  });

  it('ranks by the densest bin, not zone width; reports the share from candle-history bars', () => {
    // A wide zone (3 bins × 20 = 60) vs one dense bin (40): the dense level ranks first.
    const wide = { '100.00': [10, 10], '100.05': [10, 10], '100.10': [10, 10] } as Record<string, [number, number]>;
    const live = bar(1, { '101.00': [20, 20] }, 101);
    const hist = { ...bar(0, wide, 100), approx: true };
    const z = xrayZones([hist, live] as FootprintBar[], grid, 1, { ...p1, filter: 0, breakTicks: 100 });
    expect(z[0].price).toBeCloseTo(101);
    expect(z[0].estimated).toBe(0);
    const w = z.find((q) => Math.abs(q.price - 100.05) < 0.01)!;
    expect(w.estimated).toBe(1);
  });

  it('keeps distinct levels: a zone within half an ATR of a stronger one is skipped', () => {
    // Peaks 0.10 apart (shoulders of one level) and one 1.00 away; ATR 2 → gap 1.0.
    const lv = { '100.00': [20, 20], '100.10': [15, 15], '101.00': [10, 10] } as Record<string, [number, number]>;
    const b0 = { ...bar(0, lv, 100), high: 101, low: 99 };
    const z = xrayZones([b0], grid, 0, { ...p1, filter: 0 });
    expect(z.map((q) => q.price.toFixed(2))).toEqual(['100.00', '101.00']);
  });

  it('caps the zones at maxZones, strongest first', () => {
    const lv: Record<string, [number, number]> = {};
    for (let k = 0; k < 20; k++) lv[(100 + k * 0.1).toFixed(2)] = [k + 1, k + 1]; // every other tick: no merging
    const flat = { ...bar(0, lv, 101.9), high: 101.9, low: 101.9 }; // ATR 0: the 2-bin minimum gap applies
    const z = xrayZones([flat], grid, 0, { ...p1, filter: 0.5, maxZones: 3 });
    expect(z).toHaveLength(3);
    expect(z.map((q) => q.price.toFixed(2))).toEqual(['101.90', '101.80', '101.70']);
  });
});
