import { describe, expect, it } from 'vitest';
import { HiResHeatmap, intensity, percentile, robustScale } from '../src/core/heatmapHiRes';
import { BookLevel, BookSnapshot, PriceGrid } from '../src/core/types';
import { HeatmapLayer } from '../src/ui/heatmapLayer';

const grid = new PriceGrid(1);
const snap = (ts: number, bids: BookLevel[], asks: BookLevel[] = []): BookSnapshot => ({ ts, bids, asks });

/** No-op CanvasRenderingContext2D stand-in (node has no DOM); records nothing. */
function stubCtx(): CanvasRenderingContext2D {
  const fn = () => undefined;
  return new Proxy({} as Record<string, unknown>, {
    get: (t, k) => (k in t ? t[k as string] : fn),
    set: (t, k, v) => {
      t[k as string] = v;
      return true;
    },
  }) as unknown as CanvasRenderingContext2D;
}

describe('HiResHeatmap change log', () => {
  it('stores only changes and keeps size between snapshots', () => {
    const h = new HiResHeatmap(grid);
    h.onBook(snap(0, [[100, 5]]));
    h.onBook(snap(10, [[100, 5]]));
    h.onBook(snap(1000, [[100, 5]]));
    expect(h.changeCount).toBe(1);
    expect(h.sizeAt(100, 500)).toBe(5);
    expect(h.sizeAt(100, 5000)).toBe(5);
    expect(h.sizeAt(100, -1)).toBe(0);
    expect(h.rowChanges(100)).toEqual([[0, 5]]);
  });

  it('records level removal when a level disappears from the book', () => {
    const h = new HiResHeatmap(grid);
    h.onBook(snap(0, [[100, 7], [99, 3]]));
    h.onBook(snap(10, [[100, 7]]));
    expect(h.sizeAt(99, 9.99)).toBe(3);
    expect(h.sizeAt(99, 10)).toBe(0);
    expect(h.rowChanges(99)).toEqual([[0, 3], [10, 0]]);
    h.onBook(snap(20, [[100, 7]]));
    // [0,20): 3 for 10 ms, 0 for 10 ms
    expect(h.rasterize(0, 20, 99, 99, 1)[0]).toBeCloseTo(1.5, 10);
  });

  it('sums bids and asks that share a row, ignores zero sizes', () => {
    const h = new HiResHeatmap(new PriceGrid(0.5));
    h.onBook(snap(0, [[100.0, 2]], [[100.1, 3], [100.5, 0]]));
    expect(h.sizeAt(200, 0)).toBe(5);
    expect(h.sizeAt(201, 0)).toBe(0);
  });

  it('same-timestamp snapshots overwrite instead of appending', () => {
    const h = new HiResHeatmap(grid);
    h.onBook(snap(5, [[100, 1]]));
    h.onBook(snap(5, [[100, 9]]));
    expect(h.rowChanges(100)).toEqual([[5, 9]]);
  });

  it('retainOutsideDepth keeps levels beyond the new snapshot span', () => {
    const h = new HiResHeatmap(grid, { retainOutsideDepth: true });
    h.onBook(snap(0, [[100, 1], [90, 4]], [[101, 1]]));
    h.onBook(snap(10, [[100, 1], [99, 2]], [[101, 1]]));
    expect(h.sizeAt(90, 20)).toBe(4); // below the deepest bid of the new snapshot → retained
    h.onBook(snap(20, [[100, 1], [85, 2]], [[101, 1]]));
    expect(h.sizeAt(90, 20)).toBe(0); // inside the span and absent → pulled
  });
});

describe('HiResHeatmap rasterize (exact integration)', () => {
  const build = () => {
    const h = new HiResHeatmap(grid);
    h.onBook(snap(0, [[100, 10]]));
    h.onBook(snap(30, [[100, 20]]));
    h.onBook(snap(100, [[100, 20]]));
    return h;
  };

  it('time-weights change points inside a column', () => {
    const h = build();
    expect(h.rasterize(0, 100, 100, 100, 1)[0]).toBeCloseTo((10 * 30 + 20 * 70) / 100, 10);
    const two = h.rasterize(0, 100, 100, 100, 2);
    expect(two[0]).toBeCloseTo((10 * 30 + 20 * 20) / 50, 10);
    expect(two[1]).toBe(20);
  });

  it('max mode returns the peak within each column', () => {
    const h = build();
    expect(h.rasterize(0, 100, 100, 100, 1, 'max')[0]).toBe(20);
    expect(Array.from(h.rasterize(0, 100, 100, 100, 4, 'max'))).toEqual([10, 20, 20, 20]);
  });

  it('a value that holds for zero time does not count toward max', () => {
    const h = new HiResHeatmap(grid);
    h.onBook(snap(0, [[100, 1]]));
    h.onBook(snap(50, [[100, 99]]));
    h.onBook(snap(50, [[100, 2]])); // same ms → overwritten
    h.onBook(snap(100, [[100, 2]]));
    expect(h.rasterize(0, 100, 100, 100, 1, 'max')[0]).toBe(2);
  });

  it('only integrates over known time (live edge / before first data)', () => {
    const h = build(); // data in [0, 100]
    const r = h.rasterize(-100, 200, 100, 100, 3);
    expect(r[0]).toBe(0); // [-100, 0): before first snapshot
    expect(r[1]).toBeCloseTo(17, 10); // [0, 100)
    expect(r[2]).toBe(0); // [100, 200): after lastTs
    const live = h.rasterize(50, 150, 100, 100, 1);
    expect(live[0]).toBe(20); // averaged over the known [50,100) only
  });

  it('layout is top row first, multiple rows', () => {
    const h = new HiResHeatmap(grid);
    h.onBook(snap(0, [[100, 1]], [[102, 3]]));
    h.onBook(snap(10, [[100, 1]], [[102, 3]]));
    const r = h.rasterize(0, 10, 100, 102, 2);
    expect(Array.from(r)).toEqual([3, 3, 0, 0, 1, 1]);
  });

  it('matches brute-force integration on a random log', () => {
    const h = new HiResHeatmap(grid);
    let seed = 7;
    const rnd = () => ((seed = (seed * 1103515245 + 12345) % 2147483648) / 2147483648);
    for (let t = 0; t <= 2000; t += 1 + Math.floor(rnd() * 7)) {
      const bids: BookLevel[] = [];
      for (let p = 100; p < 110; p++) if (rnd() < 0.7) bids.push([p, 1 + Math.floor(rnd() * 50)]);
      h.onBook(snap(t, bids));
    }
    const lastTs = h.lastTs;
    const dt = 10;
    const n = Math.floor(lastTs / dt);
    const avg = h.rasterize(0, n * dt, 100, 109, n);
    const mx = h.rasterize(0, n * dt, 100, 109, n, 'max');
    for (let row = 100; row <= 109; row++) {
      for (let c = 0; c < n; c++) {
        let sum = 0;
        let peak = 0;
        for (let t = c * dt; t < (c + 1) * dt; t++) {
          const v = h.sizeAt(row, t + 0.5); // integer change times ⇒ midpoint sampling is exact
          sum += v;
          peak = Math.max(peak, v);
        }
        const j = (109 - row) * n + c;
        expect(avg[j]).toBeCloseTo(sum / dt, 4);
        expect(mx[j]).toBe(peak);
      }
    }
  });
});

describe('HiResHeatmap eviction', () => {
  it('bounds change points and keeps resting levels alive after eviction', () => {
    const h = new HiResHeatmap(grid, { maxChanges: 100, horizonMs: Infinity });
    for (let t = 0; t < 1000; t++) h.onBook(snap(t, [[100, 50], [99, 1 + (t % 7)]]));
    expect(h.changeCount).toBeLessThanOrEqual(100);
    expect(h.validFrom).toBeGreaterThan(0);
    // Row 100 was set once at t=0 and its only point was evicted → still 50 now.
    expect(h.sizeAt(100, 999)).toBe(50);
    expect(h.rasterize(990, 999, 100, 100, 1)[0]).toBe(50);
    // Recent history of row 99 is exact.
    expect(h.sizeAt(99, 995)).toBe(1 + (995 % 7));
    expect(h.memoryBytes()).toBeLessThan(200_000);
  });

  it('drops data beyond the time horizon (book, trades, bbo)', () => {
    const h = new HiResHeatmap(grid, { horizonMs: 1000 });
    for (let t = 0; t <= 5000; t += 10) {
      h.onBook(snap(t, [[100 + ((t / 10) % 3), 5]], [[105, 1 + ((t / 10) % 2)]]));
      h.onTrade({ ts: t, price: 104, size: 1, side: 'buy' });
    }
    expect(h.validFrom).toBeGreaterThanOrEqual(3990);
    expect(h.tradeCount).toBeLessThanOrEqual(101);
    expect(h.bboCount).toBeLessThanOrEqual(102);
    expect(h.rowChanges(100).every(([ts]) => ts >= 4000)).toBe(true);
    expect(h.sizeAt(105, 5000)).toBe(1 + (500 % 2));
  });

  it('caps trades and evicts rows that became empty', () => {
    const h = new HiResHeatmap(grid, { maxTrades: 50, maxChanges: 10 });
    for (let i = 0; i < 200; i++) h.onTrade({ ts: i, price: 100, size: 1, side: i % 2 ? 'buy' : 'sell' });
    expect(h.tradeCount).toBe(50);
    let first = -1;
    h.forEachTrade(0, 1e9, (ts) => {
      if (first < 0) first = ts;
    });
    expect(first).toBe(150);
    // each level appears once then is pulled → after eviction empty rows disappear
    for (let t = 0; t < 100; t++) h.onBook(snap(t, [[1000 + t, 1]]));
    expect(h.rowCount).toBeLessThanOrEqual(11);
  });
});

describe('normaliser', () => {
  it('percentile is nearest-rank', () => {
    const v = new Float32Array(100).map((_, i) => 100 - i);
    expect(percentile(v, 100, 0.98)).toBe(98);
    expect(percentile(new Float32Array([5]), 1, 0.5)).toBe(5);
    expect(percentile(new Float32Array(0), 0, 0.5)).toBe(0);
  });

  it('robustScale ignores zeros and outliers', () => {
    const d = new Float32Array(1000);
    for (let i = 0; i < 100; i++) d[i * 10] = i + 1; // 1..100, rest zero
    d[5] = 1e9; // one wall
    // 101 non-zero values, nearest-rank 98% → 99th smallest = 99
    expect(robustScale(d)).toBe(99);
    expect(intensity(99, 99, 0.5)).toBe(1);
    expect(intensity(25, 100, 0.5)).toBeCloseTo(0.5, 10);
    expect(intensity(0, 100)).toBe(0);
  });
});

describe('best bid/ask and trades', () => {
  it('reports the quote in force at each column end', () => {
    const h = new HiResHeatmap(grid);
    h.onBook(snap(10, [[99, 1]], [[101, 1]]));
    h.onBook(snap(25, [[100, 1]], [[101, 1]]));
    h.onBook(snap(35, [], [[102, 1]]));
    h.onBook(snap(50, [[100, 1]], [[102, 1]]));
    expect(h.bboCount).toBe(4);
    const { bid, ask } = h.bestBidAsk(0, 60, 6); // columns end at 10,20,...,60
    expect(Array.from(bid)).toEqual([99, 99, 100, NaN, 100, NaN]);
    expect(Array.from(ask)).toEqual([101, 101, 101, 102, 102, NaN]);
  });

  it('iterates trades in a time window', () => {
    const h = new HiResHeatmap(grid);
    for (let i = 0; i < 10; i++) h.onTrade({ ts: i * 10, price: 100 + i, size: i + 1, side: i % 2 ? 'buy' : 'sell' });
    const got: number[] = [];
    const n = h.forEachTrade(20, 50, (_ts, price, _s, isBuy) => got.push(isBuy ? price : -price));
    expect(n).toBe(4);
    expect(got).toEqual([-102, 103, -104, 105]);
  });
});

describe('performance', () => {
  // ~1M change points over 400 rows: depth 100 levels/side around a wandering mid, ~20 levels change per update.
  const h = new HiResHeatmap(new PriceGrid(1), { maxChanges: 2_000_000, horizonMs: Infinity });
  let seed = 1;
  const rnd = () => ((seed = (seed * 1103515245 + 12345) % 2147483648) / 2147483648);
  const sizes = new Map<number, number>();
  let mid = 1200;
  let ts = 0;
  const t0Build = performance.now();
  while (h.changeCount < 1_000_000) {
    ts += 1 + Math.floor(rnd() * 3);
    if (rnd() < 0.02) mid += rnd() < 0.5 ? -1 : 1;
    for (let k = 0; k < 20; k++) {
      const p = mid - 100 + Math.floor(rnd() * 200);
      sizes.set(p, 1 + Math.floor(rnd() * (rnd() < 0.01 ? 5000 : 200)));
    }
    const bids: BookLevel[] = [];
    const asks: BookLevel[] = [];
    for (let p = mid - 1; p >= mid - 100; p--) bids.push([p, sizes.get(p) ?? 10]);
    for (let p = mid; p < mid + 100; p++) asks.push([p, sizes.get(p) ?? 10]);
    h.onBook({ ts, bids, asks });
    if (rnd() < 0.3) h.onTrade({ ts, price: mid, size: 1 + Math.floor(rnd() * 20), side: rnd() < 0.5 ? 'buy' : 'sell' });
  }
  const buildMs = performance.now() - t0Build;
  const rowLo = mid - 200;
  const rowHi = mid + 199;

  it('rasterizes 1600 × 400 over ~1M changes quickly', () => {
    expect(h.changeCount).toBeGreaterThanOrEqual(1_000_000);
    h.rasterize(0, h.lastTs, rowLo, rowHi, 1600); // warm-up / JIT
    const t = performance.now();
    const r = h.rasterize(0, h.lastTs, rowLo, rowHi, 1600);
    const ms = performance.now() - t;
    const tm = performance.now();
    h.rasterize(0, h.lastTs, rowLo, rowHi, 1600, 'max');
    const msMax = performance.now() - tm;
    const scale = robustScale(r);
    console.log(
      `[heatmapHiRes perf] ingest ${h.changeCount} changes / ${h.rowCount} rows / ${h.tradeCount} trades in ${buildMs.toFixed(0)} ms; ` +
        `memory ${(h.memoryBytes() / 1048576).toFixed(1)} MB; full raster avg ${ms.toFixed(1)} ms, max ${msMax.toFixed(1)} ms; p98 scale ${scale}`,
    );
    expect(r.length).toBe(1600 * 400);
    expect(scale).toBeGreaterThan(0);
    expect(ms).toBeLessThan(400);
  });

  it('layer steady-state frame only recomputes the live edge', () => {
    const layer = new HeatmapLayer();
    const g = stubCtx();
    const span = h.lastTs * 0.5;
    const view = { t0: h.lastTs - span * 0.95, t1: h.lastTs + span * 0.05, rowLo: mid - 200, rowHi: mid + 199, x0: 0, x1: 1600, yTop: 0, yBottom: 800 };
    layer.draw(g, h, view, { showTrades: true });
    const full = layer.stats;
    expect(full.computedCols).toBeGreaterThanOrEqual(1600);
    const fullMs = full.ms;
    // Next frame: same view, a little more data at the live edge.
    for (let i = 0; i < 5; i++) h.onBook({ ts: h.lastTs + 1, bids: [[mid - 1, 7 + i]], asks: [[mid, 9]] });
    const times: number[] = [];
    for (let f = 0; f < 5; f++) {
      layer.draw(g, h, view, { showTrades: true });
      times.push(layer.stats.ms);
    }
    expect(layer.stats.computedCols).toBeLessThanOrEqual(100); // live columns only (≈5% of view is future)
    const steady = Math.min(...times);
    console.log(`[heatmapLayer perf] first frame ${fullMs.toFixed(1)} ms, steady frame ${steady.toFixed(2)} ms (${layer.stats.computedCols} cols, ${layer.stats.trades} trades visible, CPU-only part)`);
    expect(steady).toBeLessThan(50);
    // Scroll by a new "bar": shift view by exactly 37 columns → only the newly exposed + live columns are computed.
    const dt = (view.t1 - view.t0) / 1600;
    layer.draw(g, h, { ...view, t0: view.t0 + 37 * dt, t1: view.t1 + 37 * dt });
    expect(layer.stats.computedCols).toBeLessThanOrEqual(140);
  });
});
