import { describe, expect, it } from 'vitest';
import { AuctionVista, DepthSalesTracker, LiquidityTracker, TapeAggregator } from '../src/core/tape';
import { BookSnapshot, PriceGrid, Side } from '../src/core/types';

const grid = new PriceGrid(1);
const t = (ts: number, price: number, size: number, side: Side) => ({ ts, price, size, side });
const book = (ts: number, bids: Array<[number, number]>, asks: Array<[number, number]>): BookSnapshot => ({ ts, bids, asks });

describe('TapeAggregator', () => {
  it('merges same-side fills within the window and computes vwap/low/high/levels', () => {
    const tape = new TapeAggregator({ windowMs: 30 });
    expect(tape.add(t(1000, 100, 2, 'buy'))).toBeUndefined();
    expect(tape.add(t(1010, 101, 3, 'buy'))).toBeUndefined();
    expect(tape.add(t(1030, 101, 5, 'buy'))).toBeUndefined(); // exactly at the boundary → joins
    const p = tape.add(t(1031, 102, 1, 'buy'))!; // 31 ms after first fill → new parent
    expect(p).toMatchObject({ ts: 1000, end: 1030, side: 'buy', size: 10, low: 100, high: 101, fills: 3, levels: 2 });
    expect(p.vwap).toBeCloseTo((200 + 303 + 505) / 10);
    expect(tape.count).toBe(1);
    expect(tape.pending()).toMatchObject({ ts: 1031, size: 1, fills: 1 });
  });

  it('window is anchored at the first fill (no endless chaining)', () => {
    const tape = new TapeAggregator({ windowMs: 30 });
    for (let ts = 0; ts <= 100; ts += 20) tape.add(t(ts, 100, 1, 'sell'));
    tape.flush();
    expect(tape.prints().map((p) => p.fills)).toEqual([2, 2, 2]);
  });

  it('a side flip closes the print even inside the window', () => {
    const tape = new TapeAggregator({ windowMs: 30 });
    tape.add(t(0, 100, 1, 'buy'));
    tape.add(t(5, 100, 1, 'buy'));
    const a = tape.add(t(6, 99, 4, 'sell'))!;
    expect(a).toMatchObject({ side: 'buy', size: 2, fills: 2 });
    const b = tape.add(t(7, 100, 1, 'buy'))!;
    expect(b).toMatchObject({ side: 'sell', size: 4, fills: 1 });
    expect(tape.flushIfIdle(20)).toBeUndefined();
    expect(tape.flushIfIdle(38)).toMatchObject({ side: 'buy', size: 1 });
    expect(tape.prints().map((p) => p.side)).toEqual(['buy', 'sell', 'buy']); // newest first
  });

  it('ring buffer keeps the newest prints and size filter applies on read', () => {
    const tape = new TapeAggregator({ windowMs: 0, capacity: 3 });
    [1, 2, 3, 4, 5].forEach((s, i) => tape.add(t(i * 100, 100, s, i % 2 ? 'buy' : 'sell')));
    tape.flush();
    expect(tape.count).toBe(3);
    expect(tape.prints().map((p) => p.size)).toEqual([5, 4, 3]);
    expect(tape.prints(4).map((p) => p.size)).toEqual([5, 4]);
    tape.minSize = 5;
    expect(tape.prints().map((p) => p.size)).toEqual([5]);
  });

  it('flags large prints vs rolling median × k', () => {
    const tape = new TapeAggregator({ windowMs: 0, largeK: 5 });
    for (let i = 0; i < 9; i++) tape.add(t(i * 100, 100, 2, i % 2 ? 'buy' : 'sell'));
    tape.add(t(1000, 100, 10, 'buy')); // closes 9th small print
    const big = tape.flush()!;
    expect(big.multiple).toBeCloseTo(5);
    expect(big.large).toBe(true);
    expect(tape.prints().slice(1).every((p) => !p.large)).toBe(true);
  });
});

describe('DepthSalesTracker', () => {
  it('size drop fully explained by trades = traded, not pulled', () => {
    const ds = new DepthSalesTracker(grid, { halfLifeMs: Infinity });
    ds.onBook(book(0, [[99, 10], [98, 10]], [[100, 10], [101, 10]]));
    ds.onTrade(t(10, 99, 4, 'sell'));
    const evs = ds.onBook(book(100, [[99, 6], [98, 10]], [[100, 10], [101, 10]]));
    expect(evs).toEqual([]);
    const c = ds.cell(99);
    expect(c).toMatchObject({ pulled: 0, added: 0, tradedBid: 4, tradedAsk: 0 });
  });

  it('drop with no trades = pulled; increase = added; partial = traded + pulled', () => {
    const ds = new DepthSalesTracker(grid, { halfLifeMs: Infinity });
    ds.onBook(book(0, [[99, 10], [98, 10]], [[100, 10], [101, 10]]));
    ds.onTrade(t(10, 100, 3, 'buy'));
    const evs = ds.onBook(book(100, [[99, 4], [98, 15]], [[100, 2], [101, 10]]));
    const find = (row: number) => evs.filter((e) => e.row === row).map((e) => [e.side, e.kind, e.size]);
    expect(find(99)).toEqual([['bid', 'pulled', 6]]);
    expect(find(98)).toEqual([['bid', 'added', 5]]);
    expect(find(100)).toEqual([['ask', 'pulled', 5]]); // 10 − 3 traded = 7 expected, 2 left
    expect(ds.cell(100)).toMatchObject({ tradedAsk: 3, pulled: 5 });
  });

  it('refill beyond the traded amount counts as added; levels scrolling out of view are ignored', () => {
    const ds = new DepthSalesTracker(grid, { halfLifeMs: Infinity });
    ds.onBook(book(0, [[99, 10], [98, 10], [97, 10]], [[100, 10]]));
    ds.onTrade(t(1, 99, 10, 'sell'));
    // 99 fully traded then refilled to 8 (iceberg-like); 97 dropped out of a 2-deep view.
    const evs = ds.onBook(book(10, [[99, 8], [98, 10]], [[100, 10]]));
    expect(evs.map((e) => [e.row, e.kind, e.size])).toEqual([[99, 'added', 8]]);
  });

  it('decays totals by half-life and exposes rows around the mid', () => {
    const ds = new DepthSalesTracker(grid, { halfLifeMs: 1000 });
    ds.onBook(book(0, [[99, 10]], [[101, 10]]));
    ds.onBook(book(0, [[99, 2]], [[101, 10]]));
    expect(ds.cell(99, 1000).pulled).toBeCloseTo(4);
    const rows = ds.rows(2, 0);
    expect(rows.map((r) => r.price)).toEqual([102, 101, 100, 99, 98]);
    expect(rows[3]).toMatchObject({ bidSize: 2, pulled: 8 });
  });
});

describe('LiquidityTracker', () => {
  it('sums added/pulled per side over rolling windows', () => {
    const lt = new LiquidityTracker(grid, { windowsMs: [10, 100], bucketMs: 1 });
    lt.onBook(book(0, [[99, 10]], [[100, 10]]));
    lt.onBook(book(50, [[99, 15]], [[100, 7]])); // bid +5, ask −3
    lt.onBook(book(95, [[99, 12]], [[100, 9]])); // bid −3, ask +2
    lt.onTrade(t(96, 100, 1, 'buy'));
    const [w10, w100] = lt.windows(100);
    expect(w10).toMatchObject({ bidAdded: 0, bidPulled: 3, askAdded: 2, askPulled: 0, askTraded: 1, bidNet: -3, askNet: 2, net: -5 });
    expect(w100).toMatchObject({ bidAdded: 5, bidPulled: 3, askAdded: 2, askPulled: 3, bidNet: 2, askNet: -1, net: 3 });
  });

  it('tracks how long levels have been resting', () => {
    const lt = new LiquidityTracker(grid);
    lt.onBook(book(0, [[99, 10], [98, 5]], [[100, 10]]));
    lt.onBook(book(1000, [[99, 10]], [[100, 10], [101, 3]])); // 98 dropped out, 101 appears
    lt.onBook(book(3000, [[99, 10], [98, 1]], [[100, 10], [101, 3]]));
    const p = lt.persistence(2, 3000);
    const get = (row: number, side: string) => p.find((r) => r.row === row && r.side === side)?.restingMs;
    expect(get(99, 'bid')).toBe(3000);
    expect(get(98, 'bid')).toBe(0);
    expect(get(101, 'ask')).toBe(2000);
  });

  it('accepts events from a DepthSalesTracker via ingest', () => {
    const ds = new DepthSalesTracker(grid);
    const lt = new LiquidityTracker(grid, { bucketMs: 1, windowsMs: [1000] });
    for (const b of [book(0, [[99, 10]], [[100, 10]]), book(10, [[99, 4]], [[100, 10]])]) {
      lt.ingest(ds.onBook(b));
      lt.onBook(b, false);
    }
    expect(lt.windows(10)[0]).toMatchObject({ bidPulled: 6 });
  });
});

describe('AuctionVista', () => {
  it('slices traded bid/ask volume by time and price', () => {
    const av = new AuctionVista(grid, { sliceMs: 1000, slices: 3 });
    av.onTrade(t(100, 100, 2, 'buy'));
    av.onTrade(t(900, 101, 1, 'sell'));
    av.onTrade(t(999, 100, 3, 'sell'));
    av.onTrade(t(2500, 103, 4, 'buy')); // slice 2 (slice 1 empty)
    const s = av.snapshot();
    expect(s.slices.map((x) => x.start)).toEqual([0, 1000, 2000]);
    expect(s.slices[0]).toMatchObject({ open: 100, high: 101, low: 100, close: 100, buy: 2, sell: 4 });
    expect(s.slices[0].levels).toEqual([
      { row: 101, price: 101, bid: 1, ask: 0 },
      { row: 100, price: 100, bid: 3, ask: 2 },
    ]);
    expect(s.slices[1]).toMatchObject({ buy: 0, sell: 0, levels: [] });
    expect(s.slices[1].high).toBeUndefined();
    expect(s).toMatchObject({ lastPrice: 103, maxLevel: 4, high: 103, low: 100 });
  });

  it('drops slices older than the retention and advances with `now`', () => {
    const av = new AuctionVista(grid, { sliceMs: 1000, slices: 2 });
    av.onTrade(t(0, 100, 1, 'buy'));
    av.onTrade(t(1500, 101, 1, 'buy'));
    av.onTrade(t(2500, 102, 1, 'sell'));
    av.onTrade(t(10, 99, 9, 'sell')); // too old → ignored
    expect(av.snapshot().slices.map((s) => s.start)).toEqual([1000, 2000]);
    expect(av.snapshot().low).toBe(101);
    const later = av.snapshot(5200);
    expect(later.slices.map((s) => s.start)).toEqual([4000, 5000]);
    expect(later.slices.every((s) => s.levels.length === 0)).toBe(true);
  });
});
