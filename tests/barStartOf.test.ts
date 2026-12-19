import { describe, expect, it } from 'vitest';
import { FootprintAggregator } from '../src/core/footprint';
import { PriceGrid } from '../src/core/types';

// A trade's own bar, also during a history replay where the bars already reach the present.
describe('FootprintAggregator.barStartOf', () => {
  const tf = 5 * 60_000;
  const t0 = Date.UTC(2026, 11, 19, 10, 0, 0);
  const trade = (ts: number, price = 100) => ({ ts, price, size: 1, side: 'buy' as const });

  it('is the time bucket of the print, not the newest bar', () => {
    const fp = new FootprintAggregator(new PriceGrid(0.5), tf, 1000);
    expect(fp.barStartOf(t0)).toBeUndefined();
    for (let k = 0; k < 4; k++) fp.add(trade(t0 + k * tf + 1000)); // bars 10:00, 10:05, 10:10, 10:15
    expect(fp.last!.start).toBe(t0 + 3 * tf);
    expect(fp.barStartOf(t0 + 61_000)).toBe(t0); // an older print: its own bar
    expect(fp.barStartOf(t0 + tf + 5)).toBe(t0 + tf);
    expect(fp.barStartOf(t0 + 3 * tf + 200_000)).toBe(t0 + 3 * tf);
    expect(fp.barStartOf(t0 + 10 * tf)).toBe(t0 + 3 * tf); // never past the newest bar
  });
});

describe('sameSeries', () => {
  const tf = 60_000;
  const trade = (ts: number) => ({ ts, price: 100, size: 1, side: 'buy' as const });
  it('older history prepended = same series; fresh bars, another timeframe or row = new series', async () => {
    const { sameSeries } = await import('../src/core/footprint');
    const a = new FootprintAggregator(new PriceGrid(0.5), tf, 1000);
    for (let k = 0; k < 3; k++) a.add(trade(600_000 + k * tf));
    const b = new FootprintAggregator(new PriceGrid(0.5), tf, 1000);
    b.bars.push({ ...a.bars[0], start: 0 }, ...a.bars); // an older page in front, the same bar objects after it
    expect(sameSeries(a, b)).toBe(true);
    const fresh = new FootprintAggregator(new PriceGrid(0.5), tf, 1000);
    for (let k = 0; k < 3; k++) fresh.add(trade(600_000 + k * tf));
    expect(sameSeries(a, fresh)).toBe(false);
    const other = new FootprintAggregator(new PriceGrid(0.5), 5 * tf, 1000);
    other.bars.push(...a.bars);
    expect(sameSeries(a, other)).toBe(false);
    expect(sameSeries(undefined, b)).toBe(false);
  });
});
