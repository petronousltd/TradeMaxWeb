import { describe, expect, it } from 'vitest';
import { atrOf, miniScale, pickLine, priceRange, snapTick, type MiniLine } from '../src/ui/calcMiniChart';
import { positionPnlAt, qtyForProfit } from '../src/exec/propCalc';

describe('qtyForProfit — size from a fixed $ profit at the TP price', () => {
  it('long: (profit + costs) / (TP distance × point value), and the result pays exactly the target', () => {
    // EURUSD-like: 100k units / lot, TP 50 pips away, $7 round-trip cost per lot, want $1000.
    const q = qtyForProfit('long', 1.1, [{ price: 1.105, share: 1 }], 7, 1000, 100_000)!;
    expect(q).toBeCloseTo(1000 / (0.005 * 100_000 - 7), 9);
    expect(positionPnlAt('long', [{ qty: q, entry: 1.1, costPerLot: 7 }], 1.105, 100_000)).toBeCloseTo(1000, 6);
  });

  it('moving the TP closer makes the size bigger; the $ target is unchanged', () => {
    const far = qtyForProfit('short', 0.69, [{ price: 0.68, share: 1 }], 0, 500, 100_000)!;
    const near = qtyForProfit('short', 0.69, [{ price: 0.685, share: 1 }], 0, 500, 100_000)!;
    expect(near).toBeCloseTo(2 * far, 9);
  });

  it('scale-out targets: the shares are weighted', () => {
    const q = qtyForProfit('long', 100, [{ price: 101, share: 0.5 }, { price: 103, share: 0.5 }], 0, 200, 1)!;
    expect(q).toBeCloseTo(200 / (0.5 * 1 + 0.5 * 3), 9);
  });

  it('a position already open counts toward the target', () => {
    const ex = { qty: 1, entry: 99, costPerLot: 0 };
    const q = qtyForProfit('long', 100, [{ price: 102, share: 1 }], 0, 10, 1, ex)!;
    expect(q).toBeCloseTo((10 - 3) / 2, 9);
  });

  it('a TP on the wrong side (or inside the costs) has no size', () => {
    expect(qtyForProfit('long', 100, [{ price: 99, share: 1 }], 0, 100, 1)).toBeUndefined();
    expect(qtyForProfit('short', 100, [{ price: 101, share: 1 }], 0, 100, 1)).toBeUndefined();
    expect(qtyForProfit('long', 100, [{ price: 100.5, share: 1 }], 1, 100, 1)).toBeUndefined();
  });
});

describe('mini chart helpers', () => {
  it('price range covers the candles and the lines', () => {
    expect(priceRange([{ h: 10, l: 8 }, { h: 11, l: 9 }], [12, 7, NaN])).toEqual([7, 12]);
    const [lo, hi] = priceRange([], [5]);
    expect(lo).toBeLessThan(5);
    expect(hi).toBeGreaterThan(5);
  });

  it('price ↔ y are inverses, higher prices are higher up', () => {
    const s = miniScale(100, 110, 0, 200);
    expect(s.yToP(s.pToY(104.3))).toBeCloseTo(104.3, 9);
    expect(s.pToY(110)).toBeLessThan(s.pToY(100));
  });

  it('picks the nearest draggable line within the tolerance', () => {
    const s = miniScale(100, 110, 0, 200);
    const lines: MiniLine[] = [
      { id: 'entry', price: 105, color: '', label: '', drag: true },
      { id: 'be', price: 105.05, color: '', label: '', drag: false },
      { id: 'stop', price: 102, color: '', label: '', drag: true },
    ];
    expect(pickLine(lines, s.pToY(105.05), s.pToY)?.id).toBe('entry'); // 'be' is not draggable
    expect(pickLine(lines, s.pToY(102) + 3, s.pToY)?.id).toBe('stop');
    expect(pickLine(lines, s.pToY(108), s.pToY)).toBeUndefined();
  });

  it('snaps to the tick', () => {
    expect(snapTick(1.234567, 0.0001)).toBe(1.2346);
    expect(snapTick(5.3, 0)).toBe(5.3);
  });

  it('ATR of the closed candles (the forming one left out)', () => {
    const k = Array.from({ length: 20 }, (_, i) => ({ h: 102, l: 100, c: 101 + (i === 19 ? 50 : 0) }));
    expect(atrOf(k)).toBeCloseTo(2, 9);
    expect(atrOf(k.slice(0, 10))).toBeUndefined();
  });
});
