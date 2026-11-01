import { describe, expect, it } from 'vitest';
import { valueArea, VolumeProfile, volumeNodes } from '../src/core/volumeProfile';

describe('volume profile on a huge row range (MT5 index with a 0.001 tick)', () => {
  // Two volume clusters 2 000 000 rows apart — Math.max(...dense) used to overflow the stack here.
  const p = new VolumeProfile();
  for (let r = 0; r < 3000; r++) p.addLevel(100_000 + r, 5 + Math.round(20 * Math.exp(-((r - 1500) ** 2) / 2e5)), 5);
  for (let r = 0; r < 3000; r++) p.addLevel(2_100_000 + r, 5 + Math.round(40 * Math.exp(-((r - 1500) ** 2) / 2e5)), 5);

  it('valueArea and volumeNodes finish quickly, without throwing, with rows inside the traded range', () => {
    const t0 = performance.now();
    const va = valueArea(p)!;
    const nodes = volumeNodes(p, { smoothing: 50 });
    expect(performance.now() - t0).toBeLessThan(500);
    // The bigger cluster holds the POC.
    expect(va.poc).toBeGreaterThanOrEqual(2_100_000);
    expect(va.poc).toBeLessThan(2_103_000);
    expect(va.val).toBeLessThanOrEqual(va.poc);
    expect(va.vah).toBeGreaterThanOrEqual(va.poc);
    const hvn = nodes.filter((n) => n.kind === 'HVN');
    expect(hvn.length).toBeGreaterThanOrEqual(2);
    for (const n of nodes) {
      expect(n.from).toBeLessThanOrEqual(n.row);
      expect(n.to).toBeGreaterThanOrEqual(n.row);
    }
  });

  it('small profiles are not binned (k = 1, identical to dense)', () => {
    const q = new VolumeProfile();
    q.addLevel(10, 1, 2);
    q.addLevel(14, 3, 0);
    const b = q.binned();
    expect(b.k).toBe(1);
    expect(b.volumes).toEqual(q.dense().volumes);
  });
});

import { candleToBar, MAX_APPROX_LEVELS } from '../src/feeds/history';
import { PriceGrid } from '../src/core/types';

describe('approximate candle bars on a fine grid (MT5 Boom 1000, 0.001 tick)', () => {
  it('a 50-point candle gets at most MAX_APPROX_LEVELS levels, volume and delta preserved', () => {
    const grid = new PriceGrid(0.001);
    const bar = candleToBar({ t: 0, o: 14_000, h: 14_050, l: 14_000, c: 14_040, v: 600 }, grid);
    expect(bar.levels.size).toBeLessThanOrEqual(MAX_APPROX_LEVELS);
    let vol = 0;
    let delta = 0;
    for (const l of bar.levels.values()) {
      vol += l.bid + l.ask;
      delta += l.ask - l.bid;
    }
    expect(vol).toBeCloseTo(600, 6);
    expect(delta).toBeCloseTo(bar.delta, 6);
    const rows = [...bar.levels.keys()];
    expect(Math.min(...rows)).toBe(grid.row(14_000));
    expect(Math.max(...rows)).toBeLessThanOrEqual(grid.row(14_050));
  });

  it('a normal candle still gets one level per row', () => {
    const grid = new PriceGrid(0.25);
    const bar = candleToBar({ t: 0, o: 100, h: 102, l: 100, c: 101, v: 90 }, grid);
    expect(bar.levels.size).toBe(9);
  });
});

import { marketProfile, MAX_TPO_ROWS } from '../src/core/marketProfile';

describe('TPO profile on a fine grid', () => {
  it('a wide session at a 0.001 tick stays within MAX_TPO_ROWS rows and runs fast', () => {
    const grid = new PriceGrid(0.001);
    const bars = Array.from({ length: 48 }, (_, i) => candleToBar({ t: i * 1_800_000, o: 14_000 + i, h: 14_050 + i, l: 14_000 + i, c: 14_020 + i, v: 100 }, grid));
    const t0 = performance.now();
    const mp = marketProfile(bars, grid)!;
    expect(performance.now() - t0).toBeLessThan(300);
    expect(mp.tpos.size).toBeLessThanOrEqual(MAX_TPO_ROWS);
    expect(mp.periods).toBe(48);
    expect(mp.val).toBeLessThanOrEqual(mp.poc);
    expect(mp.vah).toBeGreaterThanOrEqual(mp.poc);
  });
});
