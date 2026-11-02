import { describe, expect, it } from 'vitest';
import { FootprintBar, PriceGrid } from '../src/core/types';
import { autoLoupeTicks, barClock, bigValue, buildPrintBar, diagonalImbalance, fmtCompact, parseThreshold } from '../src/indicators/printPro';
import { DEFAULT_PULSE, deltaHue, mixOklch, pulseBlocks, pulseSegments } from '../src/indicators/pulseV2';

const grid = new PriceGrid(0.05);
/** Footprint bar from {price: [bidUnits, askUnits]}. */
function bar(start: number, levels: Record<string, [number, number]>, ohlc?: [number, number, number, number]): FootprintBar {
  const m = new Map<number, { bid: number; ask: number }>();
  const prices = Object.keys(levels).map(Number);
  for (const [k, [bid, ask]] of Object.entries(levels)) m.set(grid.row(Number(k)), { bid, ask });
  const [o, h, l, c] = ohlc ?? [prices[0], Math.max(...prices), Math.min(...prices), prices[prices.length - 1]];
  return { start, open: o, high: h, low: l, close: c, volume: 0, delta: 0, maxDelta: 0, minDelta: 0, trades: 0, levels: m } as unknown as FootprintBar;
}

describe('Print Pro data model', () => {
  it('Δ = Ask − Bid in dollars and units, exact per tick row', () => {
    // The reference tooltip: Bid $17k (4.02 oz), Ask $22k (5.27 oz) at 4147.55 → Δ +$5.2k (+1.25 oz).
    const pb = buildPrintBar(bar(0, { 4147.55: [4.02, 5.27] }), grid);
    const r = pb.rows[0];
    expect(r.price).toBeCloseTo(4147.55);
    expect(r.bidU).toBeCloseTo(4.02);
    expect(r.askU).toBeCloseTo(5.27);
    expect(r.deltaU).toBeCloseTo(1.25);
    expect(r.bid$).toBeCloseTo(4.02 * 4147.55);
    expect(r.ask$).toBeCloseTo(5.27 * 4147.55);
    expect(r.delta$).toBeCloseTo(r.ask$ - r.bid$);
    expect(fmtCompact(r.bid$, false)).toBe('17k');
    expect(fmtCompact(r.ask$, false)).toBe('22k');
    expect(fmtCompact(r.delta$)).toBe('+5.2k');
  });

  it('buckets rows at rowTicks with integer row math, high → low', () => {
    const b = bar(0, { '100.00': [1, 0], '100.05': [0, 2], '100.10': [3, 0], '100.15': [0, 4] });
    const one = buildPrintBar(b, grid, 1);
    expect(one.rows.map((r) => r.price.toFixed(2))).toEqual(['100.15', '100.10', '100.05', '100.00']);
    const two = buildPrintBar(b, grid, 2);
    expect(two.rows).toHaveLength(2);
    // Rows 2000+2001 (100.00, 100.05) and 2002+2003 (100.10, 100.15): each bucket keeps its own tick prices.
    expect(two.rows[0].lo).toBeCloseTo(100.1);
    expect(two.rows[0].hi).toBeCloseTo(100.15);
    expect(two.rows[0].bid$).toBeCloseTo(3 * 100.1);
    expect(two.rows[0].ask$).toBeCloseTo(4 * 100.15);
    expect(two.rows[1].bidU + two.rows[1].askU).toBe(3);
    expect(two.totalVol$).toBeCloseTo(one.totalVol$);
  });

  it('finds the POC (max vol$) and the max-|Δ| row, totals, and flags candle-history bars', () => {
    const pb = buildPrintBar(bar(0, { 10: [5, 5], 10.05: [9, 0], 10.1: [1, 2] }), grid);
    expect(pb.rows[pb.poc].price).toBeCloseTo(10);
    expect(pb.rows[pb.maxAbs].price).toBeCloseTo(10.05);
    expect(pb.totalDelta$).toBeCloseTo(pb.rows.reduce((a, r) => a + r.delta$, 0));
    expect(buildPrintBar({ ...bar(0, { 10: [1, 1] }), approx: true }, grid).approx).toBe(true);
    expect(buildPrintBar(bar(0, {}), grid).poc).toBe(-1);
  });

  it('formats compact labels like the reference', () => {
    expect([-21_000, -4_040_000, 139_000, -875, 37, -2_500, 5_100, 0].map((x) => fmtCompact(x))).toEqual(['-21k', '-4.0M', '+139k', '-875', '+37', '-2.5k', '+5.1k', '0']);
    expect(fmtCompact(8_500_000, false)).toBe('8.5M');
    expect(fmtCompact(-5_300_000)).toBe('-5.3M');
  });

  it('parses big-print thresholds and judges |Δ$| or vol$ by mode', () => {
    expect(['500k', '1M', '2.5M', '$1m', '750000'].map(parseThreshold)).toEqual([500_000, 1_000_000, 2_500_000, 1_000_000, 750_000]);
    expect(parseThreshold('abc')).toBeUndefined();
    const r = buildPrintBar(bar(0, { 100: [12_000, 2_000] }), grid).rows[0];
    expect(bigValue(r, 'delta')).toBeCloseTo(1_000_000);
    expect(bigValue(r, 'delta') >= parseThreshold('1M')!).toBe(true);
    expect(bigValue(r, 'volume')).toBeCloseTo(1_400_000);
  });

  it('marks diagonal imbalances (ask vs the bid one row below, bid vs the ask one row above)', () => {
    const pb = buildPrintBar(bar(0, { 10.05: [1, 9], 10: [2, 1] }), grid);
    // 10.05 ask 9 ≥ 3 × bid 2 at 10.00 → buy imbalance; 10.00 bid 2 vs ask 9 above → none.
    expect(diagonalImbalance(pb.rows)).toEqual(['buy', undefined]);
  });

  it('picks a loupe step of about range / 16 rows and formats the bar clock', () => {
    expect(autoLoupeTicks({ high: 4151.1, low: 4146.0 }, grid)).toBe(6); // 5.10 / 16 ≈ 0.32 → 0.30 = 6 ticks
    expect(barClock(16_400)).toBe('00:16');
    expect(barClock(75_000)).toBe('01:15');
  });
});

describe('Pulse V2 heat zones', () => {
  const bars = Array.from({ length: 20 }, (_, i) =>
    bar(i * 60_000, i < 10 ? { 100: [10, 1], 100.05: [5, 5], 100.1: [0.1, 0.1] } : { 100: [1, 10], 100.05: [5, 5], 100.1: [0.1, 0.1] }, [100.05, 100.1, 100, 100.05]),
  );

  it('splits the window into tick-snapped bands with vol$ / delta$ and the percentile cutoff', () => {
    const p = { ...DEFAULT_PULSE, lookback: 10, bands: 40, minPct: 40 };
    const blocks = pulseBlocks(bars, grid, 9, p);
    expect(blocks).toHaveLength(3); // only 3 tick rows in range → 3 bands
    expect(blocks[0].lo).toBeCloseTo(99.975);
    expect(blocks[2].hi).toBeCloseTo(100.125);
    expect(blocks[0].ratio).toBeLessThan(-0.7); // heavy selling at 100.00 in the first 10 bars
    expect(blocks[2].quiet).toBe(true); // tiny volume → under the 40th percentile
    expect(blocks[0].quiet).toBe(false);
    const later = pulseBlocks(bars, grid, 19, p);
    expect(later[0].ratio).toBeGreaterThan(0.7); // buyers took over in the last 10 bars
  });

  it('maps ratio → colour at each stop (red · orange · yellow · yellow-green · green)', () => {
    expect(deltaHue(-1)).toBe('rgb(255,59,48)');
    expect(deltaHue(-0.35)).toBe('rgb(255,59,48)');
    expect(deltaHue(-0.2)).toBe('rgb(255,138,0)');
    expect(deltaHue(0)).toBe('rgb(232,227,55)');
    expect(deltaHue(0.2)).toBe('rgb(155,227,59)');
    expect(deltaHue(0.35)).toBe('rgb(34,197,94)');
    expect(mixOklch('#000000', '#ffffff', 0.5)).toMatch(/^rgb\(/);
  });

  it('steps segments every `step` bars, each from its own window', () => {
    const segs = pulseSegments(bars, grid, { ...DEFAULT_PULSE, lookback: 10, step: 8 });
    expect(segs.map((s) => [s.from, s.to])).toEqual([
      [0, 7],
      [8, 15],
      [16, 19],
    ]);
    expect(segs[0].blocks[0].ratio).toBeLessThan(0);
    expect(segs[2].blocks[0].ratio).toBeGreaterThan(0);
    expect(pulseSegments(bars, grid, { ...DEFAULT_PULSE, step: 8 }, 10).map((s) => s.from)).toEqual([8, 16]);
  });
});
