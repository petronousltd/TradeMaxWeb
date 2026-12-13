import { describe, expect, it } from 'vitest';
import { BookRecorder, replayBookChunks, type BookRecStore } from '../src/core/bookRecorder';
import { HiResHeatmap } from '../src/core/heatmapHiRes';
import { PriceGrid, type BookSnapshot } from '../src/core/types';

function memStore(): BookRecStore & { rows: Array<{ key: string; t0: number; t1: number; data: Float64Array }> } {
  const rows: Array<{ key: string; t0: number; t1: number; data: Float64Array }> = [];
  return {
    rows,
    async put(key, t0, t1, data) {
      rows.push({ key, t0, t1, data });
    },
    async load(key, since) {
      return rows.filter((r) => r.key === key && r.t1 >= since).sort((a, b) => a.t0 - b.t0).map((r) => r.data);
    },
    async prune(before) {
      for (let i = rows.length - 1; i >= 0; i--) if (rows[i].t1 < before) rows.splice(i, 1);
    },
    async clear() {
      rows.length = 0;
    },
  };
}

const book = (ts: number, wall: number): BookSnapshot => ({
  ts,
  bids: [
    [99.5, 3],
    [99, wall],
  ],
  asks: [
    [100, 2],
    [100.5, 4 + (ts % 3000 === 0 ? 1 : 0)],
  ],
});

describe('order-book recorder (heatmap history)', () => {
  it('replays the recording into a fresh heatmap with the same resting sizes as the live model', async () => {
    const grid = new PriceGrid(0.5);
    const store = memStore();
    const rec = new BookRecorder(store, 'binance|BTCUSDT', { sampleMs: 1000, chunkMs: 10_000 });
    const live = new HiResHeatmap(grid);
    const t0 = 1_700_000_000_000;
    for (let t = t0; t <= t0 + 35_000; t += 1000) {
      const b = book(t, t < t0 + 20_000 ? 10 : 25);
      live.onBook(b);
      rec.onBook(b);
      rec.onBook({ ...b, ts: t + 200 }); // inside the sample interval: ignored
    }
    rec.flush();
    expect(store.rows.length).toBe(4);
    const chunks = await rec.load(t0 + 40_000);
    const m = new HiResHeatmap(grid);
    expect(replayBookChunks(m, chunks)).toBe(36);
    for (const t of [t0 + 5_000, t0 + 19_500, t0 + 21_000, t0 + 35_000])
      for (const p of [99, 99.5, 100, 100.5]) expect(m.sizeAt(grid.row(p), t)).toBe(live.sizeAt(grid.row(p), t));
    expect(m.sizeAt(grid.row(99), t0 + 10_000)).toBe(10);
    expect(m.sizeAt(grid.row(99), t0 + 30_000)).toBe(25);
    // Best bid / ask come back too.
    const bbo = m.bestBidAsk(t0 + 1000, t0 + 2000, 1);
    expect(bbo.bid[0]).toBe(99.5);
    expect(bbo.ask[0]).toBe(100);
  });

  it('shows an empty book across a gap in the recording (app closed) instead of stretching old walls', () => {
    const grid = new PriceGrid(0.5);
    const store = memStore();
    const rec = new BookRecorder(store, 'k', { sampleMs: 1000, chunkMs: 60_000 });
    const t0 = 1_700_000_000_000;
    for (let t = t0; t <= t0 + 5_000; t += 1000) rec.onBook(book(t, 10));
    rec.flush();
    for (let t = t0 + 600_000; t <= t0 + 605_000; t += 1000) rec.onBook(book(t, 30));
    rec.flush();
    const m = new HiResHeatmap(grid);
    replayBookChunks(m, store.rows.map((r) => r.data));
    expect(m.sizeAt(grid.row(99), t0 + 4_000)).toBe(10);
    expect(m.sizeAt(grid.row(99), t0 + 300_000)).toBe(0);
    expect(m.sizeAt(grid.row(99), t0 + 602_000)).toBe(30);
  });

  it('stores only changed levels after the keyframe and keeps at most maxLevels per side', () => {
    const store = memStore();
    const rec = new BookRecorder(store, 'k', { sampleMs: 1000, chunkMs: 60_000, maxLevels: 2 });
    const deep: BookSnapshot = { ts: 0, bids: [[99, 1], [98, 1], [97, 1]], asks: [[100, 1], [101, 1], [102, 1]] };
    rec.onBook(deep);
    rec.onBook({ ...deep, ts: 1000 });
    rec.onBook({ ...deep, ts: 2000, bids: [[99, 2], [98, 1]] });
    const d = rec.pending()!;
    expect(Array.from(d.slice(0, 2))).toEqual([0, 4]); // keyframe: 2 bids + 2 asks
    expect(Array.from(d.slice(10, 12))).toEqual([1000, 0]); // nothing changed
    expect(Array.from(d.slice(12))).toEqual([2000, 1, 99, -2]);
  });

  it('keeps pruning chunks older than keepMs on a long-running connection (hourly)', async () => {
    const store = memStore();
    const keepMs = 2 * 3600_000;
    const rec = new BookRecorder(store, 'k', { sampleMs: 1000, chunkMs: 60_000, keepMs });
    const t0 = 1_700_000_000_000;
    for (let h = 0; h <= 6; h++) {
      const t = t0 + h * 3600_000;
      rec.onBook(book(t, 10));
      rec.onBook(book(t + 1000, 10));
      rec.flush();
      await Promise.resolve();
    }
    const last = t0 + 6 * 3600_000 + 1000;
    expect(store.rows.every((r) => r.t1 >= last - keepMs - 3600_000)).toBe(true);
    expect(store.rows.length).toBeLessThan(7);
  });
});
