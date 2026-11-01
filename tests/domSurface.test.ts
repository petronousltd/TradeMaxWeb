import { describe, expect, it } from 'vitest';
import { HeatmapColumn, LiquidityHeatmap } from '../src/core/heatmap';
import { PriceGrid } from '../src/core/types';
import {
  buildSurfaceGrid,
  fillDynamic,
  mat4Identity,
  mat4LookAt,
  mat4Multiply,
  mat4Perspective,
  mat4TransformPoint,
  orbitEye,
  SIDE_ASK,
  SIDE_BID,
  SIDE_NONE,
  surfaceColor,
} from '../src/ui/domSurface';

const grid = new PriceGrid(0.5);

/** Heatmap with hand-built columns (prices in grid units of 0.5). */
function hm(cols: Array<{ liq: Array<[number, number]>; bid?: number; ask?: number }>, scale = 100): LiquidityHeatmap {
  const h = new LiquidityHeatmap(grid, 0);
  cols.forEach((c, i) => {
    const liquidity = new Map<number, number>();
    for (const [price, size] of c.liq) liquidity.set(grid.row(price), size);
    const col: HeatmapColumn = { ts: i * 1000, liquidity, bestBid: c.bid, bestAsk: c.ask };
    h.columns.push(col);
  });
  h.scale = scale;
  return h;
}

const at = (s: ReturnType<typeof buildSurfaceGrid>, r: number, c: number) => s.heights[r * s.cols + c];
const side = (s: ReturnType<typeof buildSurfaceGrid>, r: number, c: number) => s.sides[r * s.cols + c];

describe('buildSurfaceGrid', () => {
  it('centres on the latest mid and maps rows around it', () => {
    const h = hm([
      { liq: [[99.5, 25]], bid: 99.5, ask: 100.5 }, // mid 100 → row 200
      { liq: [[100.5, 100], [99, 4]], bid: 100, ask: 100.5 }, // mid 100.25 → row 200.5 → 201 (round half up)
    ]);
    const s = buildSurfaceGrid(h, grid, 3, 2);
    expect(s.rows).toBe(7);
    expect(s.cols).toBe(2);
    expect(s.centerRow).toBe(grid.row(100.25));
    const base = s.centerRow - 3;
    // ask at 100.5 (row 201) in newest column → r = 201 − base
    expect(at(s, grid.row(100.5) - base, 1)).toBeCloseTo(h.intensity(100));
    expect(at(s, grid.row(99) - base, 1)).toBeCloseTo(Math.sqrt(4 / 100));
    // mid trace is the fractional row of each column's mid
    expect(s.midTrace[1]).toBeCloseTo(100.25 / 0.5 - base);
    expect(s.midTrace[0]).toBeCloseTo(100 / 0.5 - base);
  });

  it('heights match intensity() (sqrt of size/scale, clamped to 1)', () => {
    const h = hm([{ liq: [[100, 25], [101, 400]], bid: 100, ask: 101 }], 100);
    const s = buildSurfaceGrid(h, grid, 4, 1);
    const base = s.centerRow - 4;
    expect(at(s, grid.row(100) - base, 0)).toBeCloseTo(0.5);
    expect(at(s, grid.row(101) - base, 0)).toBe(1);
  });

  it('classifies bids/asks relative to best bid/ask, spread cells by mid, empty cells as none', () => {
    const h = hm([
      {
        liq: [
          [98, 10],
          [99, 10], // best bid
          [99.5, 10], // inside spread, below mid 100 → bid
          [100.5, 10], // inside spread, above mid → ask
          [101, 10], // best ask
          [103, 10],
        ],
        bid: 99,
        ask: 101,
      },
    ]);
    const s = buildSurfaceGrid(h, grid, 10, 1);
    const base = s.centerRow - 10;
    const sd = (p: number) => side(s, grid.row(p) - base, 0);
    expect(sd(98)).toBe(SIDE_BID);
    expect(sd(99)).toBe(SIDE_BID);
    expect(sd(99.5)).toBe(SIDE_BID);
    expect(sd(100.5)).toBe(SIDE_ASK);
    expect(sd(101)).toBe(SIDE_ASK);
    expect(sd(103)).toBe(SIDE_ASK);
    expect(sd(100)).toBe(SIDE_NONE);
    expect(at(s, grid.row(100) - base, 0)).toBe(0);
  });

  it('uses each column’s own best bid/ask (not the current one) for classification', () => {
    const h = hm([
      { liq: [[105, 10]], bid: 105, ask: 105.5 }, // old: 105 was the best bid
      { liq: [[105, 10]], bid: 104, ask: 104.5 }, // now: 105 is above the ask
    ]);
    const s = buildSurfaceGrid(h, grid, 4, 2);
    const r = grid.row(105) - (s.centerRow - 4);
    expect(side(s, r, 0)).toBe(SIDE_BID);
    expect(side(s, r, 1)).toBe(SIDE_ASK);
  });

  it('missing rows are 0 and rows outside the window are dropped', () => {
    const h = hm([{ liq: [[100, 50], [200, 999]], bid: 100, ask: 100.5 }]);
    const s = buildSurfaceGrid(h, grid, 5, 3);
    let nonZero = 0;
    for (const v of s.heights) if (v !== 0) nonZero++;
    expect(nonZero).toBe(1); // 200 is far outside ±5 rows
    expect(s.heights.length).toBe(11 * 3);
  });

  it('downsamples longer history, keeping the newest column at the right edge', () => {
    // 10 columns, each with a single level whose size encodes its index.
    const cols = Array.from({ length: 10 }, (_, i) => ({ liq: [[100, (i + 1) * 10] as [number, number]], bid: 100, ask: 100.5 }));
    const h = hm(cols, 100);
    const s = buildSurfaceGrid(h, grid, 2, 5);
    const r = grid.row(100) - (s.centerRow - 2);
    expect(s.filledFrom).toBe(0);
    expect(s.sourceColumns).toBe(10);
    // bucket c covers source [2c, 2c+2) → newest of bucket = 2c+1 → size (2c+2)*10
    for (let c = 0; c < 5; c++) expect(at(s, r, c)).toBeCloseTo(Math.sqrt(((2 * c + 2) * 10) / 100));
  });

  it('right-aligns shorter history and pads older columns with empty space', () => {
    const h = hm([
      { liq: [[100, 16]], bid: 100, ask: 100.5 },
      { liq: [[100, 64]], bid: 100, ask: 100.5 },
    ]);
    const s = buildSurfaceGrid(h, grid, 2, 6);
    const r = grid.row(100) - (s.centerRow - 2);
    expect(s.filledFrom).toBe(4);
    for (let c = 0; c < 4; c++) {
      expect(at(s, r, c)).toBe(0);
      expect(Number.isNaN(s.midTrace[c])).toBe(true);
    }
    expect(at(s, r, 4)).toBeCloseTo(0.4);
    expect(at(s, r, 5)).toBeCloseTo(0.8);
  });

  it('honours history and reuses arrays of the same shape', () => {
    const cols = Array.from({ length: 8 }, (_, i) => ({ liq: [[100, i + 1] as [number, number]], bid: 100, ask: 100.5 }));
    const h = hm(cols, 100);
    const a = buildSurfaceGrid(h, grid, 2, 4);
    const b = buildSurfaceGrid(h, grid, 2, 4, { history: 2, reuse: a });
    expect(b.heights).toBe(a.heights);
    expect(b.filledFrom).toBe(2);
    expect(b.sourceColumns).toBe(2);
    const r = grid.row(100) - (b.centerRow - 2);
    expect(at(b, r, 0)).toBe(0);
    expect(at(b, r, 3)).toBeCloseTo(Math.sqrt(8 / 100));
  });

  it('works with real onBook data and an empty heatmap', () => {
    const h = new LiquidityHeatmap(grid, 0);
    const empty = buildSurfaceGrid(h, grid, 3, 4);
    expect(empty.filledFrom).toBe(4);
    expect(empty.heights.every((v) => v === 0)).toBe(true);
    h.onBook({ ts: 1, bids: [[100, 5], [99.5, 20]], asks: [[100.5, 7]] });
    const s = buildSurfaceGrid(h, grid, 3, 4);
    const base = s.centerRow - 3;
    expect(side(s, grid.row(99.5) - base, 3)).toBe(SIDE_BID);
    expect(side(s, grid.row(100.5) - base, 3)).toBe(SIDE_ASK);
    expect(at(s, grid.row(99.5) - base, 3)).toBe(1); // largest level = scale
  });

  it('fillDynamic writes height + shaded colour per vertex', () => {
    const h = hm([{ liq: [[100, 100]], bid: 100, ask: 100.5 }]);
    const s = buildSurfaceGrid(h, grid, 2, 2);
    const out = new Float32Array(s.rows * s.cols * 4);
    fillDynamic(s, out);
    const r = grid.row(100) - (s.centerRow - 2);
    const i = (r * s.cols + 1) * 4;
    expect(out[i]).toBe(1);
    expect(out[i + 3]).toBeGreaterThan(out[i + 1]); // bid → blue-dominant
  });
});

describe('surfaceColor', () => {
  it('bids are blue-ish, asks red-ish, empty = floor', () => {
    const [br, , bb] = surfaceColor(SIDE_BID, 0.6);
    const [ar, , ab] = surfaceColor(SIDE_ASK, 0.6);
    expect(bb).toBeGreaterThan(br);
    expect(ar).toBeGreaterThan(ab);
    expect(surfaceColor(SIDE_NONE, 1)).toEqual(surfaceColor(SIDE_BID, 0));
  });
});

describe('mat4 helpers', () => {
  const close = (a: ArrayLike<number>, b: ArrayLike<number>) => {
    expect(a.length).toBe(b.length);
    for (let i = 0; i < a.length; i++) expect(a[i]).toBeCloseTo(b[i], 5);
  };

  it('multiply by identity is a no-op', () => {
    const m = new Float32Array(Array.from({ length: 16 }, (_, i) => i + 1));
    close(mat4Multiply(mat4Identity(), m), m);
    close(mat4Multiply(m, mat4Identity()), m);
  });

  it('multiply composes transforms (a × b applies b first)', () => {
    const t = mat4Identity();
    t[12] = 5; // translate x
    const s = mat4Identity();
    s[0] = 2; // scale x
    const p = mat4TransformPoint(mat4Multiply(t, s), [1, 0, 0]);
    expect(p[0]).toBeCloseTo(7);
  });

  it('perspective maps near/far planes to NDC −1/+1 and scales by fov/aspect', () => {
    const m = mat4Perspective(Math.PI / 2, 2, 1, 10);
    const n = mat4TransformPoint(m, [0, 0, -1]);
    const f = mat4TransformPoint(m, [0, 0, -10]);
    expect(n[2] / n[3]).toBeCloseTo(-1);
    expect(f[2] / f[3]).toBeCloseTo(1);
    // 90° fov: a point at y = −z lands on the top edge; x is divided by aspect.
    const e = mat4TransformPoint(m, [2, 3, -3]);
    expect(e[1] / e[3]).toBeCloseTo(1);
    expect(e[0] / e[3]).toBeCloseTo(1 / 3);
  });

  it('lookAt puts the eye at the origin looking down −Z', () => {
    const v = mat4LookAt([0, 0, 5], [0, 0, 0], [0, 1, 0]);
    close(mat4TransformPoint(v, [0, 0, 0]), [0, 0, -5, 1]);
    close(mat4TransformPoint(v, [0, 0, 5]), [0, 0, 0, 1]);
    const side = mat4LookAt([3, 0, 0], [0, 0, 0], [0, 1, 0]);
    close(mat4TransformPoint(side, [0, 0, 0]), [0, 0, -3, 1]);
    close(mat4TransformPoint(side, [0, 1, 0]), [0, 1, -3, 1]); // up stays up
  });

  it('orbitEye sits at the requested distance', () => {
    const e = orbitEye(0.7, 0.4, 3, [1, 2, 3]);
    expect(Math.hypot(e[0] - 1, e[1] - 2, e[2] - 3)).toBeCloseTo(3);
    const front = orbitEye(0, 0, 2, [0, 0, 0]);
    close(front, [0, 0, 2]);
  });
});
