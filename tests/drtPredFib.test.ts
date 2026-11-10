import { describe, expect, it } from 'vitest';
import { alertLines } from '../src/drawing/alerts';
import { BarLike, drtPredFibPlan } from '../src/drawing/geometry';
import { makeObj, TOOLS } from '../src/drawing/model';
import { primitives, PrimCtx, Proj } from '../src/drawing/primitives';

const proj: Proj = { plotRight: 1000, priceBottom: 500, tsToX: (t) => t / 1000, xToTs: (x) => x * 1000, pToY: (p) => 500 - p, yToP: (y) => 500 - y };
const MS = 10_000;

// A tight base around 110 (the DR high at bar 25), then a drop to 90: the leg's origin consolidation is in bars 0–29.
const base: BarLike[] = Array.from({ length: 30 }, (_, i) => ({ start: i * MS, open: 109.5, high: i === 25 ? 110 : 109.9, low: 109, close: 109.6, volume: 1 }));
const drop: BarLike[] = Array.from({ length: 10 }, (_, k) => {
  const c = 108 - k * 2;
  return { start: (30 + k) * MS, open: c + 1.5, high: c + 1.8, low: k === 9 ? 90 : c - 0.4, close: c, volume: 1 };
});
const bars = [...base, ...drop];
const ctx: PrimCtx = { bars, barMs: MS };
const hi = { t: 25 * MS, p: 110 };
const lo = { t: 39 * MS, p: 90 };

describe('DRT Predictor fib tool', () => {
  it('is in the Fib menu right under the DRT fib, two clicks', () => {
    const i = TOOLS.findIndex((t) => t.kind === 'drtpredfib');
    expect(TOOLS[i - 1].kind).toBe('drtfib');
    expect(TOOLS[i]).toMatchObject({ group: 'fib', n: 2 });
  });

  it('a drop → SELL program: extreme premium zone, stop beyond the DRH, targets 50 / 25 DRT / DRL', () => {
    const p = drtPredFibPlan(hi, lo);
    expect(p).toMatchObject({ dir: -1, zoneLo: 105, zoneHi: 110, entry: 105, stop: 110, targets: [100, 95, 90], target: 100, rr: 1 });
    expect(drtPredFibPlan(hi, lo, [], 0, 'range').target).toBe(90);
  });

  it('a rally → BUY program in the extreme discount (mirror)', () => {
    const p = drtPredFibPlan({ t: 0, p: 90 }, { t: MS, p: 110 }, [], 0, '25');
    expect(p).toMatchObject({ dir: 1, zoneLo: 90, zoneHi: 95, entry: 95, stop: 90, targets: [100, 105, 110], target: 105 });
  });

  it('finds the consolidation at the leg origin from the chart bars and projects its deviations below it', () => {
    const p = drtPredFibPlan(hi, lo, bars, MS);
    expect(p.cons).toBeDefined();
    const c = p.cons!;
    expect(c.hi).toBe(110);
    expect(c.lo).toBe(109);
    expect(c.devs.map((d) => d.p)).toEqual([108, 107, 106, 105]);
    expect(c.devs[3].conf).toBe('75 DRT'); // −4 lands on the 75 DRT: ★ confluence
    expect(p.stop).toBeGreaterThan(110); // 0.1 ATR beyond the DRH
    expect(p.now?.zone).toBe('extreme discount');
  });

  it('draws the zones, levels, consolidation, deviations and the program', () => {
    const texts = primitives(makeObj('drtpredfib', [hi, lo]), proj, ctx)
      .filter((x) => x.k === 'text')
      .map((x) => (x as { text: string }).text);
    expect(texts).toEqual(expect.arrayContaining(['Extreme premium', 'Premium', 'Discount', 'Extreme discount', 'DRH (110.00)', '87.5DRT (107.50)', '50DRT (100.00)', 'DRL (90.00)', 'Consolidation']));
    expect(texts.some((t) => /^−4 dev \(105\.00\) ★ 75 DRT$/.test(t))).toBe(true);
    expect(texts.some((t) => t.startsWith('Predictor SELL program'))).toBe(true);
    expect(texts.some((t) => t.startsWith('TP 50DRT 100.00 ◀ target'))).toBe(true);
  });

  it('alerts on every level and deviation', () => {
    const names = alertLines(makeObj('drtpredfib', [hi, lo]), { bars, barMs: MS }).map((l) => l.label);
    expect(names).toEqual(expect.arrayContaining(['DRH', '75DRT', '50DRT', '25DRT', 'DRL', '12.5DRT', '−1 dev', '−4 dev']));
  });
});
