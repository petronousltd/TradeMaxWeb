import { describe, expect, it } from 'vitest';
import { BookAbsorptionDetector, footprintAbsorption } from '../src/core/absorption';
import { barDeltaDivergence, cumulativeDelta, deltaDivergences } from '../src/core/delta';
import { applyTrade, barPoc, FootprintAggregator, newBar } from '../src/core/footprint';
import { findImbalances, stackedImbalances } from '../src/core/imbalance';
import { marketProfile } from '../src/core/marketProfile';
import { inWindow, sessionKey } from '../src/core/session';
import { FootprintBar, PriceGrid, Side, Trade } from '../src/core/types';
import { valueArea, volumeNodes, VolumeProfile } from '../src/core/volumeProfile';

const grid = new PriceGrid(1);
const tr = (ts: number, price: number, size: number, side: Side): Trade => ({ ts, price, size, side });

/** Build a bar from {price: [bid, ask]} plus explicit OHLC. */
function bar(levels: Record<number, [number, number]>, o: number, h: number, l: number, c: number, start = 0): FootprintBar {
  const b = newBar(start, o);
  for (const [p, [bid, ask]] of Object.entries(levels)) {
    if (bid) applyTrade(b, tr(start, Number(p), bid, 'sell'), grid);
    if (ask) applyTrade(b, tr(start, Number(p), ask, 'buy'), grid);
  }
  Object.assign(b, { open: o, high: h, low: l, close: c });
  return b;
}

describe('footprint', () => {
  it('splits volume by aggressor and tracks delta extremes', () => {
    const fp = new FootprintAggregator(grid, 60_000);
    fp.add(tr(0, 100, 5, 'buy'));
    fp.add(tr(1, 101, 3, 'buy'));
    fp.add(tr(2, 100, 10, 'sell'));
    const b = fp.last!;
    expect(b.levels.get(100)).toEqual({ bid: 10, ask: 5 });
    expect(b.volume).toBe(18);
    expect(b.delta).toBe(-2);
    expect(b.maxDelta).toBe(8);
    expect(b.minDelta).toBe(-2);
    expect(barPoc(b)).toBe(100);
  });

  it('rolls bars on the timeframe boundary and reports the closed bar', () => {
    const fp = new FootprintAggregator(grid, 60_000);
    fp.add(tr(59_999, 100, 1, 'buy'));
    const u = fp.add(tr(60_000, 101, 1, 'buy'));
    expect(u.isNewBar).toBe(true);
    expect(u.closed?.start).toBe(0);
    expect(fp.bars.length).toBe(2);
  });

  it('credits a late print to its older bar without overwriting that bar close', () => {
    const fp = new FootprintAggregator(grid, 60_000);
    fp.add(tr(10_000, 100, 1, 'buy'));
    fp.add(tr(50_000, 103, 1, 'buy'));
    fp.add(tr(70_000, 105, 1, 'buy')); // opens bar 2
    fp.add(tr(30_000, 99, 2, 'sell')); // late print for bar 1 (older than its last print)
    const b0 = fp.bars[0];
    expect(b0.close).toBe(103);
    expect(b0.low).toBe(99);
    expect(b0.volume).toBe(4);
    fp.add(tr(60_000, 104, 1, 'buy')); // late within bar 2 — still older than its newest print
    expect(fp.last!.close).toBe(105);
    fp.add(tr(70_000, 106, 1, 'buy')); // same ts as the newest → newest wins
    expect(fp.last!.close).toBe(106);
  });

  it('keys rows on integers so float prices do not drift', () => {
    const g = new PriceGrid(0.25);
    expect(g.row(20000.25)).toBe(80001);
    expect(g.price(g.row(0.1 + 0.2))).toBe(0.25);
  });
});

describe('imbalance', () => {
  it('uses the diagonal comparison (ask[r] vs bid[r-1])', () => {
    const b = bar({ 100: [10, 1], 101: [2, 40], 102: [1, 1] }, 100, 102, 100, 102);
    const imbs = findImbalances(b, { ratio: 4, minVolume: 1 });
    expect(imbs.find((i) => i.row === 101 && i.side === 'buy')?.ratio).toBe(4); // 40 / 10
    expect(imbs.find((i) => i.row === 100 && i.side === 'sell')).toBeUndefined(); // 10 / 40
  });

  it('finds stacked runs', () => {
    const b = bar({ 100: [1, 0], 101: [1, 10], 102: [1, 10], 103: [1, 10], 104: [1, 1] }, 100, 104, 100, 104);
    const stacks = stackedImbalances(findImbalances(b, { ratio: 4 }), 3);
    expect(stacks).toContainEqual({ side: 'buy', from: 101, to: 103, count: 3 });
  });
});

describe('volume profile', () => {
  it('computes POC and a 70% value area by POC expansion', () => {
    const p = new VolumeProfile();
    [5, 10, 20, 40, 20, 10, 5].forEach((v, i) => p.addLevel(100 + i, v, 0));
    const va = valueArea(p, 0.7)!;
    expect(va.poc).toBe(103);
    expect(va.val).toBe(102);
    expect(va.vah).toBe(104);
    expect(va.enclosed).toBeGreaterThanOrEqual(0.7);
  });

  it('finds two HVNs and the LVN between them in a bimodal profile', () => {
    const p = new VolumeProfile();
    const shape = [2, 5, 20, 50, 20, 5, 2, 1, 2, 5, 20, 60, 20, 5, 2];
    shape.forEach((v, i) => p.addLevel(i, v, 0));
    const nodes = volumeNodes(p, { smoothing: 1 });
    const hvn = nodes.filter((n) => n.kind === 'HVN').map((n) => n.row);
    const lvn = nodes.filter((n) => n.kind === 'LVN').map((n) => n.row);
    expect(hvn).toEqual([3, 11]);
    expect(lvn).toHaveLength(1);
    expect(lvn[0]).toBeGreaterThan(5);
    expect(lvn[0]).toBeLessThan(9);
  });
});

describe('market profile', () => {
  it('letters each 30-minute bracket and derives IB and single prints', () => {
    const b1 = bar({ 100: [1, 1], 101: [1, 1] }, 100, 101, 100, 101, 0);
    const b2 = bar({ 101: [1, 1], 102: [1, 1], 103: [1, 1] }, 101, 103, 101, 103, 30 * 60_000);
    const b3 = bar({ 101: [1, 1] }, 101, 101, 101, 101, 60 * 60_000);
    const mp = marketProfile([b1, b2, b3], grid)!;
    expect(mp.tpos.get(101)).toBe('ABC');
    expect(mp.tpos.get(103)).toBe('B');
    expect(mp.poc).toBe(101);
    expect([mp.ibLow, mp.ibHigh]).toEqual([100, 103]);
    expect(mp.singlePrints).toEqual([100, 102, 103]);
  });
});

describe('delta', () => {
  it('builds cumulative delta candles', () => {
    const a = bar({ 100: [0, 10] }, 100, 100, 100, 100);
    const b = bar({ 100: [4, 0] }, 100, 100, 100, 100);
    const c = cumulativeDelta([a, b]);
    expect(c[0]).toMatchObject({ open: 0, close: 10 });
    expect(c[1]).toMatchObject({ open: 10, close: 6 });
  });

  it('flags a bearish divergence: higher high in price, lower high in CVD', () => {
    const highs = [100, 101, 105, 101, 100, 99, 100, 102, 107, 102, 101, 100];
    const deltas = [5, 5, 30, -5, -5, -5, 2, 2, 1, -5, -5, -5];
    const bars = highs.map((h, i) =>
      bar({ [h]: deltas[i] >= 0 ? [0, deltas[i]] : [-deltas[i], 0] }, h - 1, h, h - 2, h - 1, i * 60_000),
    );
    const div = deltaDivergences(bars, cumulativeDelta(bars), 2);
    expect(div.some((d) => d.kind === 'bearish' && d.from === 2 && d.to === 8)).toBe(true);
  });

  it('flags single-bar delta divergence', () => {
    expect(barDeltaDivergence(bar({ 100: [30, 5] }, 99, 101, 98, 101))).toBe('bullish');
    expect(barDeltaDivergence(bar({ 100: [5, 30] }, 101, 102, 98, 99))).toBe('bearish');
  });
});

describe('absorption', () => {
  it('detects sell absorption: heavy selling in the lower wick, close in upper half', () => {
    const b = bar({ 100: [80, 5], 101: [60, 5], 102: [10, 10], 103: [5, 20], 104: [5, 15] }, 102, 104, 100, 103.5);
    const s = footprintAbsorption(b, grid)!;
    expect(s.kind).toBe('sell-absorption');
    expect(s.bias).toBe('bullish');
    expect(s.score).toBeGreaterThan(0.5);
  });

  it('does not call sell absorption when price closed at the low (selling got its result)', () => {
    const b = bar({ 100: [80, 5], 101: [60, 5], 102: [10, 10], 103: [5, 20], 104: [5, 15] }, 104, 104, 100, 100);
    expect(footprintAbsorption(b, grid)?.kind).not.toBe('sell-absorption');
  });

  it('book detector fires when a held bid absorbs more than it displayed', () => {
    const d = new BookAbsorptionDetector(grid, { minVolume: 50, refillRatio: 2, minHoldMs: 1000 });
    d.onBook({ ts: 0, bids: [[100, 20]], asks: [[101, 20]] });
    let sig;
    for (let t = 0; t <= 2000; t += 100) sig = d.onTrade(tr(t, 100, 5, 'sell')) ?? sig;
    expect(sig?.kind).toBe('sell-absorption');
    expect(sig?.volume).toBeGreaterThanOrEqual(50);
  });

  it('book detector resets when the bid level breaks', () => {
    const d = new BookAbsorptionDetector(grid, { minVolume: 50, refillRatio: 2, minHoldMs: 1000 });
    d.onBook({ ts: 0, bids: [[100, 20]], asks: [[101, 20]] });
    for (let t = 0; t < 900; t += 100) d.onTrade(tr(t, 100, 5, 'sell'));
    d.onBook({ ts: 900, bids: [[99, 20]], asks: [[100, 20]] });
    let sig;
    for (let t = 1000; t <= 1500; t += 100) sig = d.onTrade(tr(t, 99, 5, 'sell')) ?? sig;
    expect(sig).toBeUndefined();
  });
});

describe('session', () => {
  it('maps CME 18:00 ET opens to the next trade date, across DST', () => {
    const cfg = { tz: 'America/New_York', sessionStart: '18:00' };
    expect(sessionKey(Date.UTC(2026, 0, 5, 23, 30), cfg)).toBe('2026-01-06'); // 18:30 EST
    expect(sessionKey(Date.UTC(2026, 0, 5, 14, 30), cfg)).toBe('2026-01-05'); // 09:30 EST
    expect(sessionKey(Date.UTC(2026, 6, 6, 22, 30), cfg)).toBe('2026-07-07'); // 18:30 EDT
  });

  it('checks the NY trade window in local time', () => {
    expect(inWindow(Date.UTC(2026, 0, 5, 14, 45), 'America/New_York', '09:30', 90)).toBe(true); // 09:45 EST
    expect(inWindow(Date.UTC(2026, 6, 6, 14, 45), 'America/New_York', '09:30', 90)).toBe(true); // 10:45 EDT
    expect(inWindow(Date.UTC(2026, 0, 5, 16, 30), 'America/New_York', '09:30', 90)).toBe(false); // 11:30 EST
  });
});
