import { describe, expect, it } from 'vitest';
import { HiResHeatmap } from '../src/core/heatmapHiRes';
import { PriceGrid } from '../src/core/types';
import { HeatmapLayer, HeatmapView, heatSegments, isLinearMap, rowLookup } from '../src/ui/heatmapLayer';

/** CanvasRenderingContext2D stand-in that records arc / moveTo calls (node has no DOM). */
function recCtx(): { g: CanvasRenderingContext2D; arcs: Array<[number, number]>; moves: Array<[number, number]> } {
  const arcs: Array<[number, number]> = [];
  const moves: Array<[number, number]> = [];
  const fn = () => undefined;
  const t: Record<string, unknown> = {
    arc: (x: number, y: number) => void arcs.push([x, y]),
    moveTo: (x: number, y: number) => void moves.push([x, y]),
  };
  const g = new Proxy(t, {
    get: (o, k) => (k in o ? o[k as string] : fn),
    set: (o, k, v) => {
      o[k as string] = v;
      return true;
    },
  }) as unknown as CanvasRenderingContext2D;
  return { g, arcs, moves };
}

const logY = (pTop: number, pBot: number, yTop: number, yBottom: number) => (p: number) =>
  yTop + ((Math.log(pTop) - Math.log(p)) / (Math.log(pTop) - Math.log(pBot))) * (yBottom - yTop);

describe('heatSegments', () => {
  const tf = 60_000;
  const xLeft = (i: number) => 100 + i * 8;

  it('one run when bars are contiguous (same envelope as before)', () => {
    const starts = [0, 1, 2, 3, 4].map((i) => i * tf);
    const s = heatSegments(0, 4, (i) => starts[i], (i) => starts[i] + tf, xLeft, 8);
    expect(s).toEqual([{ t0: 0, t1: 5 * tf, x0: 100, x1: 100 + 5 * 8 }]);
  });

  it('splits at session gaps', () => {
    // bars 0..2 contiguous, then an overnight gap, then bars 3..4.
    const starts = [0, tf, 2 * tf, 1000 * tf, 1001 * tf];
    const s = heatSegments(0, 4, (i) => starts[i], (i) => starts[i] + tf, xLeft, 8);
    expect(s).toEqual([
      { t0: 0, t1: 3 * tf, x0: 100, x1: 124 },
      { t0: 1000 * tf, t1: 1002 * tf, x0: 124, x1: 140 },
    ]);
  });

  it('respects the visible range', () => {
    const starts = [0, tf, 500 * tf, 501 * tf, 900 * tf];
    const s = heatSegments(1, 3, (i) => starts[i], (i) => starts[i] + tf, xLeft, 8);
    expect(s.map((r) => [r.t0, r.t1])).toEqual([
      [tf, 2 * tf],
      [500 * tf, 502 * tf],
    ]);
  });
});

describe('rowLookup', () => {
  it('linear normal scale: top pixel = top row', () => {
    const out = new Float32Array(100);
    // rows 10..19, 10 px each, y 0..100, higher price = smaller y.
    rowLookup(out, 100, 0, 100, 10, 19, (r) => (20 - r) * 10);
    for (let i = 0; i < 100; i++) expect(out[i]).toBe(Math.floor(i / 10));
  });

  it('inverted scale: top pixel = bottom row', () => {
    const out = new Float32Array(100);
    rowLookup(out, 100, 0, 100, 10, 19, (r) => (r - 10) * 10);
    for (let i = 0; i < 100; i++) expect(out[i]).toBe(9 - Math.floor(i / 10));
  });

  it('log scale matches a brute-force inverse', () => {
    const rowLo = 1;
    const rowHi = 100;
    const H = 600;
    const y = logY(rowHi + 0.5, rowLo - 0.5, 0, H);
    const out = new Float32Array(H);
    rowLookup(out, H, 0, H, rowLo, rowHi, (r) => y(r - 0.5));
    for (let i = 0; i < H; i++) {
      const yc = i + 0.5;
      let want = -1;
      for (let r = rowLo; r <= rowHi; r++) if (yc >= y(r + 0.5) && yc < y(r - 0.5)) want = rowHi - r;
      expect(out[i]).toBe(want);
    }
    // Rows are far from evenly spaced: low prices take many more pixels.
    const count = (v: number) => out.filter((x) => x === v).length;
    expect(count(rowHi - 2)).toBeGreaterThan(10 * count(0));
  });

  it('marks pixels outside every row with -1', () => {
    const out = new Float32Array(30);
    rowLookup(out, 30, 0, 30, 0, 0, (r) => (r === 0 ? 20 : 10)); // single row between y 10 and 20
    expect(Array.from(out.slice(0, 10)).every((v) => v === -1)).toBe(true);
    expect(Array.from(out.slice(10, 20)).every((v) => v === 0)).toBe(true);
    expect(Array.from(out.slice(20)).every((v) => v === -1)).toBe(true);
  });
});

describe('isLinearMap', () => {
  const view: HeatmapView = { t0: 0, t1: 1, x0: 0, x1: 1, rowLo: 1, rowHi: 100, yTop: 0, yBottom: 1000 };
  it('accepts the linear map (normal and inverted), rejects a wide log map', () => {
    expect(isLinearMap((p) => (100.5 - p) * 10, view, 1)).toBe(true);
    expect(isLinearMap((p) => 1000 - (100.5 - p) * 10, { ...view, yTop: 1000, yBottom: 0 }, 1)).toBe(true);
    expect(isLinearMap(logY(100.5, 0.5, 0, 1000), view, 1)).toBe(false);
  });
});

describe('HeatmapLayer mapping', () => {
  const grid = new PriceGrid(1);
  const build = () => {
    const h = new HiResHeatmap(grid, { horizonMs: Infinity });
    for (let ts = 0; ts <= 1_000_000; ts += 10_000) h.onBook({ ts, bids: [[10, 5]], asks: [[11, 5]] });
    h.onTrade({ ts: 50_000, price: 10, size: 3, side: 'buy' });
    h.onTrade({ ts: 500_000, price: 10, size: 3, side: 'buy' }); // inside the gap: not drawn
    h.onTrade({ ts: 950_000, price: 10, size: 3, side: 'sell' });
    return h;
  };
  const base: HeatmapView = { t0: 0, t1: 1_000_000, x0: 0, x1: 1000, rowLo: 1, rowHi: 100, yTop: 0, yBottom: 1000 };

  it('inverted price scale still draws, flipped', () => {
    const h = build();
    const { g, arcs } = recCtx();
    new HeatmapLayer().draw(g, h, { ...base, yTop: 1000, yBottom: 0 });
    expect(arcs.length).toBeGreaterThan(0);
    // Linear flipped: price 10 is 9.5 rows above the bottom edge (row 1's lower edge 0.5) → y = 95.
    for (const [, y] of arcs) expect(y).toBeCloseTo(95, 6);
  });

  it('log price scale: trades and best bid/ask follow the chart pToY', () => {
    const h = build();
    const { g, arcs, moves } = recCtx();
    const pToY = logY(100.5, 0.5, 0, 1000);
    new HeatmapLayer().draw(g, h, { ...base, pToY });
    expect(arcs.length).toBeGreaterThan(0);
    for (const [, y] of arcs) expect(y).toBeCloseTo(pToY(10), 6);
    const ys = new Set(moves.map(([, y]) => y));
    expect(ys).toEqual(new Set([Math.round(pToY(10)) + 0.5, Math.round(pToY(11)) + 0.5]));
    // The linear mapping would put price 10 far away.
    expect(Math.abs(pToY(10) - (100.5 - 10) * 10)).toBeGreaterThan(100);
  });

  it('session gaps: each run maps its own time span, only visible columns are rasterised', () => {
    const h = build();
    const { g, arcs, moves } = recCtx();
    const layer = new HeatmapLayer();
    const segments = [
      { t0: 0, t1: 100_000, x0: 0, x1: 500 },
      { t0: 900_000, t1: 1_000_000, x0: 500, x1: 1000 },
    ];
    layer.draw(g, h, { ...base, segments });
    expect(arcs.map(([x]) => x).sort((a, b) => a - b)).toEqual([250, 750]);
    expect(layer.stats.trades).toBe(2);
    // 200 ms per px: 1000 visible columns (the linear 0..1e6 span would need 5000).
    expect(layer.stats.computedCols).toBeGreaterThanOrEqual(1000);
    expect(layer.stats.computedCols).toBeLessThanOrEqual(1002);
    // BBO lines start at each run's left edge.
    expect(new Set(moves.map(([x]) => x))).toEqual(new Set([0, 500]));
    // Steady frame: everything is final and cached.
    layer.draw(g, h, { ...base, segments });
    expect(layer.stats.computedCols).toBe(0);
  });

  it('a single default run behaves like before (no segments given)', () => {
    const h = build();
    const { g, arcs } = recCtx();
    const layer = new HeatmapLayer();
    layer.draw(g, h, base);
    expect(arcs.map(([x]) => x).sort((a, b) => a - b)).toEqual([50, 500, 950]);
    expect(layer.stats.computedCols).toBe(1000);
    for (const [, y] of arcs) expect(y).toBeCloseTo(905, 6);
  });
});
