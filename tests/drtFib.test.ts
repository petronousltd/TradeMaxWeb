import { describe, expect, it } from 'vitest';
import { alertLines } from '../src/drawing/alerts';
import { BarLike, drtFibPlan, htfStructure } from '../src/drawing/geometry';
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

  it('draws DRH / 75 / 50 / 25 / DRL with prices, whichever way it was drawn, without FVG / OB boxes', () => {
    for (const pts of [
      [{ t: 0, p: 110 }, { t: 9 * MS, p: 90 }],
      [{ t: 9 * MS, p: 90 }, { t: 0, p: 110 }],
    ]) {
      const d = makeObj('drtfib', pts);
      const prims = primitives(d, proj, ctx);
      const texts = prims.filter((p) => p.k === 'text').map((p) => (p as { text: string }).text);
      expect(texts).toEqual(expect.arrayContaining(['DRH (110.00)', '75DRT (105.00)', '50DRT (100.00)', '25DRT (95.00)', 'DRL (90.00)']));
      // No FVG / order-block boxes (removed on request).
      expect(texts.some((x) => /^(FVG|OB)[+−]/.test(x))).toBe(false);
      const fifty = prims.find((p) => p.k === 'seg' && p.y0 === proj.pToY(100) && p.y1 === proj.pToY(100));
      expect(fifty?.c).toBe('#ff4d4d');
    }
  });

  it('price alerts can be set on each DRT level', () => {
    const d = makeObj('drtfib', [{ t: 0, p: 90 }, { t: 9 * MS, p: 110 }]);
    const names = alertLines(d, { bars, barMs: MS }).map((l) => l.label);
    expect(names).toEqual(['DRH', '75DRT', '50DRT', '25DRT', 'DRL', 'ENTRY BUY']); // drawn 90 → 110 = a rally; continuation buys the 25DRT
  });
});

describe('DRT fib trade plan', () => {
  const hiFirst = [{ p: 110 }, { p: 90 }] as const; // drawn from the high down = the leg dropped
  const loFirst = [{ p: 90 }, { p: 110 }] as const; // drawn from the low up = the leg rallied
  it('continuation trades with the leg: SELL the 50–75DRT premium after a drop, BUY the 25–50DRT discount after a rally', () => {
    expect(drtFibPlan(hiFirst[0], hiFirst[1], 'continuation')).toMatchObject({ dir: -1, legDown: true, zoneLo: 100, zoneHi: 105, entry: 105, stop: 110, target: 90, rr: 3 });
    expect(drtFibPlan(loFirst[0], loFirst[1], 'continuation')).toMatchObject({ dir: 1, legDown: false, zoneLo: 95, zoneHi: 100, entry: 95, stop: 90, target: 110, rr: 3 });
  });
  it('reversal trades against it: BUY the 25DRT after a drop, SELL the 75DRT after a rally', () => {
    expect(drtFibPlan(hiFirst[0], hiFirst[1], 'reversal')).toMatchObject({ dir: 1, entry: 95, stop: 90, target: 110, rr: 3 });
    expect(drtFibPlan(loFirst[0], loFirst[1], 'reversal')).toMatchObject({ dir: -1, entry: 105, stop: 110, target: 90, rr: 3 });
  });

  // 1h bars: a decline with multi-day bounces (swings on 4h and daily candles) → 4h and 1D structure both point down; mirrored → up.
  const H = 3_600_000;
  const down: BarLike[] = Array.from({ length: 24 * 40 }, (_, i) => {
    const c = 1000 - i * 0.5 + 40 * Math.sin(i / 24);
    return { start: i * H, open: c + 0.3, high: c + 1.5, low: c - 1.5, close: c, volume: 1 };
  });
  const up: BarLike[] = down.map((b) => ({ ...b, open: 2000 - b.open, close: 2000 - b.close, high: 2000 - b.low, low: 2000 - b.high }));
  it('reads the 4h and 1D structure from the chart bars (completed candles only)', () => {
    expect(htfStructure(down, H, 4 * H)).toBe(-1);
    expect(htfStructure(down, H, 24 * H)).toBe(-1);
    expect(htfStructure(up, H, 4 * H)).toBe(1);
    expect(htfStructure(up, H, 24 * H)).toBe(1);
    expect(htfStructure(down, 24 * H, 4 * H)).toBeUndefined(); // a daily chart has no 4h view
    // No look-ahead: the value at a bar only depends on the bars before it.
    expect(htfStructure(down.slice(0, 500), H, 24 * H)).toBe(htfStructure(down.slice(0, 500), H, 24 * H));
  });

  it('draws the entry zone, ENTRY / SL / TP with R:R and the 4h + 1D verdict', () => {
    const MS1 = H;
    const ctxDown: PrimCtx = { bars: down, barMs: MS1 };
    const proj2: Proj = { plotRight: 1000, priceBottom: 1200, tsToX: (t) => t / H, xToTs: (x) => x * H, pToY: (p) => 1200 - p, yToP: (y) => 1200 - y };
    // A drop drawn from bar 800 (high) to bar 900 (low) — continuation SELL, aligned with 4h ↓ and 1D ↓.
    const sell = makeObj('drtfib', [{ t: 800 * H, p: 640 }, { t: 900 * H, p: 560 }]);
    const t1 = primitives(sell, proj2, ctxDown).filter((p) => p.k === 'text').map((p) => (p as { text: string }).text);
    expect(t1).toEqual(expect.arrayContaining(['ENTRY SELL 620.00 · R:R 3.0', 'SL 640.00', 'TP 560.00']));
    expect(t1).toEqual(expect.arrayContaining(['DRT Continuation SELL', '4h ↓ ✓ · 1D ↓ ✓ — aligned']));
    // Same drawing as a reversal → BUY, which the down structure contradicts.
    const buy = makeObj('drtfib', [{ t: 800 * H, p: 640 }, { t: 900 * H, p: 560 }], { style: { drtModel: 'reversal' } as never });
    const t2 = primitives(buy, proj2, ctxDown).filter((p) => p.k === 'text').map((p) => (p as { text: string }).text);
    expect(t2).toEqual(expect.arrayContaining(['ENTRY BUY 580.00 · R:R 3.0']));
    expect(t2.some((x) => x.includes('4h ↓ ✗ · 1D ↓ ✗ — against the higher timeframe'))).toBe(true);
  });
});
