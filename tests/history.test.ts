import { describe, expect, it } from 'vitest';
import { candleToBar, resample } from '../src/feeds/history';
import { PriceGrid } from '../src/core/types';

describe('history backfill', () => {
  it('resamples native candles into timeframe buckets', () => {
    const m = 60_000;
    const out = resample(
      [
        { t: 0, o: 10, h: 12, l: 9, c: 11, v: 1, buy: 0.6 },
        { t: m, o: 11, h: 15, l: 10, c: 14, v: 2, buy: 1.5 },
        { t: 2 * m, o: 14, h: 14, l: 8, c: 9, v: 3, buy: 1 },
      ],
      2 * m,
    );
    expect(out).toHaveLength(2);
    expect(out[0]).toMatchObject({ t: 0, o: 10, h: 15, l: 9, c: 14, v: 3, buy: 2.1 });
    expect(out[1]).toMatchObject({ t: 2 * m, o: 14, c: 9, v: 3 });
  });

  it('turns a candle into an approximate footprint bar that conserves volume', () => {
    const grid = new PriceGrid(1);
    const b = candleToBar({ t: 5, o: 100, h: 104, l: 100, c: 104, v: 10, buy: 7 }, grid);
    expect(b.approx).toBe(true);
    expect(b.levels.size).toBe(5);
    let ask = 0;
    let bid = 0;
    for (const l of b.levels.values()) {
      ask += l.ask;
      bid += l.bid;
    }
    expect(ask).toBeCloseTo(7);
    expect(bid).toBeCloseTo(3);
    expect(b.delta).toBeCloseTo(4);
    expect(b.maxDelta).toBeCloseTo(4);
    expect(b.minDelta).toBe(0);
  });

  it('falls back to a body-direction split without taker-buy volume', () => {
    const b = candleToBar({ t: 0, o: 104, h: 104, l: 100, c: 100, v: 8 }, new PriceGrid(1));
    expect(b.delta).toBeCloseTo(-4); // 25% buy share on a full bearish body
  });
});
