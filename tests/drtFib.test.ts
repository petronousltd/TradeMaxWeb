import { describe, expect, it } from 'vitest';
import { alertLines } from '../src/drawing/alerts';
import { BarLike, rangeFvgOb } from '../src/drawing/geometry';
import { makeObj, TOOLS } from '../src/drawing/model';
import { primitives, PrimCtx, Proj } from '../src/drawing/primitives';

// 1 px = 1 s horizontally, 1 px = 1 price unit vertically (y grows downward).
const proj: Proj = { plotRight: 1000, priceBottom: 500, tsToX: (t) => t / 1000, xToTs: (x) => x * 1000, pToY: (p) => 500 - p, yToP: (y) => 500 - y };
const MS = 10_000;
// [o, h, l, c]
const raw: Array<[number, number, number, number]> = [
  [100, 101, 99, 100], // 0
  [100, 101, 99, 100.5], // 1
  [100.5, 100.8, 98, 98.5], // 2 down candle = bullish order block (98–100.8)
  [98.5, 104, 98.4, 103.8], // 3 displacement up
  [103.8, 106, 102, 105.5], // 4 low 102 > bar 2 high 100.8 → bullish FVG 100.8–102
  [105.5, 106.5, 104, 104.5], // 5
  [104.5, 105, 101.5, 102], // 6 trades into the FVG (low 101.5) but not through 100.8
  [102, 103, 101, 102.5], // 7
  [102.5, 104, 102, 103.5], // 8
  [103.5, 104, 100.5, 101], // 9 low 100.5 ≤ 100.8 → FVG filled; close 101 ≥ OB low 98 → OB still intact
];
const bars: BarLike[] = raw.map(([open, high, low, close], i) => ({ start: i * MS, open, high, low, close, volume: 1 }));
const ctx: PrimCtx = { bars, barMs: MS };

describe('DRT fib tool', () => {
  it('is in the Fib menu next to OTE, two clicks', () => {
    const i = TOOLS.findIndex((t) => t.kind === 'drtfib');
    expect(i).toBeGreaterThan(-1);
    expect(TOOLS[i].group).toBe('fib');
    expect(TOOLS[i].n).toBe(2);
    expect(TOOLS[i - 1].kind).toBe('ote');
  });

  it('finds the FVG and the order block that made it, and when they were filled / broken', () => {
    const { fvgs, obs } = rangeFvgOb(bars, 0, 9 * MS);
    // Bullish: the gap 100.8–102 (bars 2 → 4), filled on bar 9; its order block = the down candle on bar 2, intact.
    expect(fvgs[0]).toMatchObject({ dir: 1, bot: 100.8, top: 102, t: 3 * MS, doneT: 9 * MS });
    expect(obs[0]).toMatchObject({ dir: 1, bot: 98, top: 100.8, t: 2 * MS });
    expect(obs[0].doneT).toBeUndefined();
    // Bearish: the drop from bar 5 to bar 7 leaves a gap 103–104 (bar 5 low 104 > bar 7 high 103), filled on bar 8;
    // its order block = the last up candle before it (bar 4, 102–106).
    expect(fvgs[1]).toMatchObject({ dir: -1, bot: 103, top: 104, t: 6 * MS, doneT: 8 * MS });
    expect(obs[1]).toMatchObject({ dir: -1, bot: 102, top: 106, t: 4 * MS });
    expect(fvgs).toHaveLength(2);
    expect(obs).toHaveLength(2);
    // Bars outside the drawn span are ignored.
    expect(rangeFvgOb(bars, 7 * MS, 9 * MS).fvgs).toHaveLength(0);
    // Mirror image → the same zones, sides swapped.
    const mir: BarLike[] = bars.map((b) => ({ ...b, open: 200 - b.open, close: 200 - b.close, high: 200 - b.low, low: 200 - b.high }));
    const m = rangeFvgOb(mir, 0, 9 * MS);
    expect(m.fvgs[0]).toMatchObject({ dir: -1, top: 99.2, bot: 98 });
    expect(m.obs[0]).toMatchObject({ dir: -1, top: 102, bot: 99.2 });
    expect(m.fvgs[1]).toMatchObject({ dir: 1, bot: 96, top: 97 });
  });

  it('draws DRH / 75 / 50 / 25 / DRL with prices, whichever way it was drawn, plus the FVG and OB boxes', () => {
    for (const pts of [
      [{ t: 0, p: 110 }, { t: 9 * MS, p: 90 }],
      [{ t: 9 * MS, p: 90 }, { t: 0, p: 110 }],
    ]) {
      const d = makeObj('drtfib', pts);
      const prims = primitives(d, proj, ctx);
      const texts = prims.filter((p) => p.k === 'text').map((p) => (p as { text: string }).text);
      expect(texts).toEqual(expect.arrayContaining(['DRH (110.00)', '75DRT (105.00)', '50DRT (100.00)', '25DRT (95.00)', 'DRL (90.00)']));
      expect(texts.some((x) => x.startsWith('FVG+ '))).toBe(true);
      expect(texts.some((x) => x.startsWith('OB+ 98.00–100.80'))).toBe(true);
      const fifty = prims.find((p) => p.k === 'seg' && p.y0 === proj.pToY(100) && p.y1 === proj.pToY(100));
      expect(fifty?.c).toBe('#ff4d4d');
    }
  });

  it('price alerts can be set on each DRT level', () => {
    const d = makeObj('drtfib', [{ t: 0, p: 90 }, { t: 9 * MS, p: 110 }]);
    const names = alertLines(d, { bars, barMs: MS }).map((l) => l.label);
    expect(names).toEqual(['DRH', '75DRT', '50DRT', '25DRT', 'DRL']);
  });
});
