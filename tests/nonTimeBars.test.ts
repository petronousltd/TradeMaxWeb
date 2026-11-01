import { createRequire } from 'node:module';
import { describe, expect, it } from 'vitest';
import { barSpecLabel, FootprintAggregator, parseBarSpec } from '../src/core/footprint';
import { PriceGrid, Trade } from '../src/core/types';

const require = createRequire(import.meta.url);
const { FootprintAgg } = require('../electron/tradeArchive.cjs');

const T0 = Date.UTC(2026, 9, 30, 12);
const tr = (i: number, price: number, size: number, side: 'buy' | 'sell' = 'buy', dtMs = 1000): Trade => ({ ts: T0 + i * dtMs, price, size, side });

function run(spec: string, trades: Trade[]): FootprintAggregator {
  const fp = new FootprintAggregator(new PriceGrid(1), 60_000, 3000, parseBarSpec(spec));
  for (const t of trades) fp.add(t);
  return fp;
}

describe('non-time bars', () => {
  it('parses tf values and labels them', () => {
    expect(parseBarSpec('300000')).toBeUndefined();
    expect(parseBarSpec('bars:tick:500:1')).toEqual({ kind: 'tick', size: 500, minutes: 1 });
    expect(parseBarSpec('bars:volume:0:5')).toEqual({ kind: 'volume', size: 0, minutes: 5 });
    expect(barSpecLabel({ kind: 'tick', size: 500, minutes: 1 })).toBe('500T');
    expect(barSpecLabel({ kind: 'dollar', size: 2_500_000, minutes: 1 })).toBe('$2.5M');
    expect(barSpecLabel({ kind: 'volume', size: 0, minutes: 5 })).toBe('≈5m vol');
  });

  it('tick bars close every N trades', () => {
    const fp = run('bars:tick:3:1', Array.from({ length: 10 }, (_, i) => tr(i, 100 + i, 1)));
    expect(fp.bars.map((b) => b.trades)).toEqual([3, 3, 3, 1]);
    expect(fp.bars[1].open).toBe(103);
    expect(fp.bars[1].close).toBe(105);
  });

  it('volume and dollar bars close on traded size / notional', () => {
    const vol = run('bars:volume:5:1', [tr(0, 100, 2), tr(1, 100, 2), tr(2, 100, 2), tr(3, 100, 4), tr(4, 100, 1)]);
    expect(vol.bars.map((b) => b.volume)).toEqual([6, 5]);
    const usd = run('bars:dollar:1000:1', [tr(0, 100, 4), tr(1, 200, 3), tr(2, 100, 1)]);
    expect(usd.bars.map((b) => b.trades)).toEqual([2, 1]);
  });

  it('imbalance bars close when |delta| reaches the size, either direction', () => {
    const fp = run('bars:imbalance:3:1', [tr(0, 100, 2, 'buy'), tr(1, 100, 1, 'sell'), tr(2, 100, 2, 'buy'), tr(3, 100, 2, 'sell'), tr(4, 100, 3, 'sell'), tr(5, 100, 1, 'buy')]);
    expect(fp.bars.map((b) => b.delta)).toEqual([3, -5, 1]);
  });

  it('bar starts stay strictly increasing within one millisecond', () => {
    const fp = run('bars:tick:1:1', [tr(0, 100, 1, 'buy', 0), tr(0, 101, 1, 'buy', 0), tr(0, 102, 1, 'buy', 0)]);
    expect(fp.bars.map((b) => b.start - T0)).toEqual([0, 1, 2]);
  });

  it('auto size: time bars while calibrating, then ≈ one bar per `minutes`', () => {
    // 1 trade of 2 units every second → 120 units / minute.
    const fp = run('bars:volume:0:1', Array.from({ length: 600 }, (_, i) => tr(i, 100, 2)));
    expect(Math.abs(fp.barSize - 120)).toBeLessThan(1.5);
    // 10 minutes of trades → about 10 bars.
    expect(fp.bars.length).toBeGreaterThanOrEqual(9);
    expect(fp.bars.length).toBeLessThanOrEqual(11);
  });

  it('archive aggregator (main process) builds the same non-time bars as the chart', () => {
    const trades = Array.from({ length: 900 }, (_, i) => tr(i, 100 + Math.round(Math.sin(i / 9) * 5), 1 + (i % 4), i % 3 ? 'buy' : 'sell', 700));
    for (const spec of ['bars:tick:25:1', 'bars:volume:0:2', 'bars:dollar:0:1', 'bars:imbalance:0:1']) {
      const fp = run(spec, trades);
      const agg = new FootprintAgg(60_000, 1, parseBarSpec(spec));
      for (const t of trades) agg.add(t.ts, t.price, t.size, t.side === 'buy' ? 1 : -1);
      const wire = agg.result() as Array<{ start: number; volume: number; delta: number }>;
      expect(wire.map((b) => b.start)).toEqual(fp.bars.map((b) => b.start));
      expect(wire.map((b) => b.volume)).toEqual(fp.bars.map((b) => b.volume));
      expect(wire.map((b) => b.delta)).toEqual(fp.bars.map((b) => b.delta));
    }
  });
});
