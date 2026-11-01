import { describe, expect, it } from 'vitest';
import { WallPullDetector } from '../src/core/wallPull';
import { BookSnapshot, PriceGrid } from '../src/core/types';

/** Book with best bid `bid` / best ask bid+1, 20 levels a side of size 1, plus extra sizes per price. */
function book(ts: number, bid: number, extra: Record<number, number> = {}): BookSnapshot {
  const bids: Array<[number, number]> = [];
  const asks: Array<[number, number]> = [];
  for (let i = 0; i < 20; i++) {
    bids.push([bid - i, 1 + (extra[bid - i] ?? 0)]);
    asks.push([bid + 1 + i, 1 + (extra[bid + 1 + i] ?? 0)]);
  }
  return { ts, bids, asks };
}

describe('wall-pull / spoof detection', () => {
  it('flags an ask wall pulled as price approaches it (spoof, bullish)', () => {
    const d = new WallPullDetector(new PriceGrid(1));
    expect(d.onBook(book(0, 100, { 110: 50 }))).toEqual([]);
    expect(d.active).toHaveLength(1);
    // Price walks up toward the wall over 5 s.
    for (let i = 1; i <= 7; i++) expect(d.onBook(book(i * 700, 100 + i, { 110: 50 }))).toEqual([]);
    const ev = d.onBook(book(5600, 108, {}));
    expect(ev).toHaveLength(1);
    expect(ev[0]).toMatchObject({ side: 'ask', price: 110, kind: 'spoof', bias: 'bullish', distanceRows: 1, firstDistanceRows: 9 });
    expect(ev[0].removed).toBeCloseTo(50, 0);
  });

  it('a wall eaten by trades is a fill, not a pull', () => {
    const d = new WallPullDetector(new PriceGrid(1));
    d.onBook(book(0, 100, { 97: 40 }));
    d.onBook(book(4000, 98, { 97: 40 }));
    for (let i = 0; i < 4; i++) d.onTrade({ ts: 4100 + i, price: 97, size: 10, side: 'sell' });
    expect(d.onBook(book(4500, 98, {}))).toEqual([]);
  });

  it('a pull far from price is a plain pull; a short-lived flicker is ignored', () => {
    const d = new WallPullDetector(new PriceGrid(1));
    d.onBook(book(0, 100, { 92: 40, 108: 40 }));
    d.onBook(book(500, 100, { 108: 40 })); // bid wall gone after 0.5 s: flicker
    const ev = d.onBook(book(5000, 100, {})); // ask wall gone after 5 s, price never moved
    expect(ev).toHaveLength(1);
    expect(ev[0]).toMatchObject({ side: 'ask', kind: 'pull', distanceRows: 7 });
  });

  it('drops a wall price trades through, and walls that leave the visible book', () => {
    const d = new WallPullDetector(new PriceGrid(1));
    d.onBook(book(0, 100, { 103: 40 }));
    expect(d.onBook(book(4000, 106, {}))).toEqual([]);
    expect(d.active).toHaveLength(0);
  });
});
