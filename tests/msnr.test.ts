import { describe, expect, it } from 'vitest';
import { highBodyLevel, lowBodyLevel, MSNR_DEFAULTS, msnrActive, MsnrBar, msnrConfluence, msnrPriceAt, msnrSwings, runMsnr } from '../src/indicators/msnr';

const H = 3_600_000;
const P = { ...MSNR_DEFAULTS, pivot: 2 };

/**
 * A zig-zag through `points`, `n` bars per leg: each bar opens at the previous close and closes `1/n` of the way to
 * the next point; wicks 0.1 beyond the body. A peak is then a bull candle closing AT the point followed by a bear
 * candle opening at it → its MSNR body level is exactly the point, its wick the point + 0.1.
 */
function zig(points: number[], n = 4): MsnrBar[] {
  const out: MsnrBar[] = [];
  let o = points[0];
  for (let j = 0; j + 1 < points.length; j++)
    for (let m = 0; m < n; m++) {
      const c = points[j] + ((points[j + 1] - points[j]) * (m + 1)) / n;
      out.push({ t: out.length * H, o, h: Math.max(o, c) + 0.1, l: Math.min(o, c) - 0.1, c });
      o = c;
    }
  return out;
}

describe('MSNR body levels (close / open, not the wick)', () => {
  it('swing high = max(bull close, bear open) at the peak; swing low = min(bear close, bull open); fallback = body top / bottom', () => {
    const b: MsnrBar[] = [
      { t: 0, o: 100, h: 101, l: 99, c: 100.5 },
      { t: H, o: 100.5, h: 103, l: 100, c: 102 }, // bull, closes 102
      { t: 2 * H, o: 102.2, h: 105, l: 101, c: 101.5 }, // bear, opens 102.2, wick 105
      { t: 3 * H, o: 101.5, h: 101.8, l: 99, c: 99.5 },
    ];
    expect(highBodyLevel(b, 2)).toBe(102.2);
    expect(highBodyLevel(b, 2, 'close')).toBe(102);
    expect(highBodyLevel(b, 3)).toBe(101.5); // no bull→bear pair: body top
    const lows: MsnrBar[] = [
      { t: 0, o: 105, h: 105, l: 103, c: 103.5 },
      { t: H, o: 103.5, h: 104, l: 100, c: 101 }, // bear, closes 101
      { t: 2 * H, o: 100.8, h: 103, l: 98, c: 102.5 }, // bull, opens 100.8, wick 98
    ];
    expect(lowBodyLevel(lows, 2)).toBe(100.8);
    const sw = msnrSwings(zig([100, 110, 104, 112]), 2);
    expect(sw.find((s) => s.kind === 'H')).toMatchObject({ i: 3, conf: 5, body: 110 });
    expect(sw.find((s) => s.kind === 'H')!.wick).toBeCloseTo(110.1, 9);
  });
});

describe('the 8 MSNR levels', () => {
  it('Classic A: second peak at the first peak body level → A-Level at the body (not the wick), SELL on the rejection', () => {
    const r = runMsnr(zig([100, 110, 104, 110, 103, 110, 104]), P);
    const a = r.levels.find((L) => L.type === 'A')!;
    expect(a).toMatchObject({ side: -1, price: 110, peaks: [3, 11] });
    // The third visit to 110 touches it and closes back below with a bearish body → SELL.
    expect(a.signals.some((s) => s.dir === -1 && s.kind === 'reject')).toBe(true);
  });

  it('Classic V: the mirror on lows → V-Level, BUY on the rejection', () => {
    const r = runMsnr(zig([110, 100, 106, 100, 107, 100, 106]), P);
    const v = r.levels.find((L) => L.type === 'V')!;
    expect(v).toMatchObject({ side: 1, price: 100 });
    expect(v.signals.some((s) => s.dir === 1)).toBe(true);
  });

  it('QML: high, low, higher high, close below the low (MSS) → QML at the first high body, sell on the return', () => {
    const r = runMsnr(zig([100, 110, 104, 114, 100, 110, 96]), P);
    const q = r.levels.find((L) => L.type === 'QML' && L.side === -1)!;
    expect(q.price).toBe(110);
    expect(q.qm!.mssPrice).toBeCloseTo(103.9, 9); // the broken low (wick)
    expect(q.qm!.head).toBeCloseTo(114.1, 9);
    expect(r.levels.filter((L) => L.type === 'QML' && L.side === -1)).toHaveLength(1);
    expect(q.signals.some((s) => s.dir === -1)).toBe(true);
    // Buy QML: low, high, lower low, close above the high.
    const rb = runMsnr(zig([110, 100, 106, 96, 110, 100, 114]), P);
    expect(rb.levels.find((L) => L.type === 'QML' && L.side === 1)).toMatchObject({ price: 100 });
  });

  it('RBS: a close above a swing high body level, then the retest from above → BUY (retest); SBR mirrors it', () => {
    const r = runMsnr(zig([100, 106, 102, 110, 106, 112]), P);
    const rbs = r.levels.find((L) => L.type === 'RBS' && L.price === 106)!;
    expect(rbs.side).toBe(1);
    expect(rbs.signals[0]).toMatchObject({ dir: 1, kind: 'retest' });
    const s = runMsnr(zig([110, 104, 108, 100, 104, 98]), P);
    const sbr = s.levels.find((L) => L.type === 'SBR' && L.price === 104)!;
    expect(sbr.side).toBe(-1);
    expect(sbr.signals[0]).toMatchObject({ dir: -1, kind: 'retest' });
  });

  it('OCL: open = previous close where an impulse starts → line at that price, side of the impulse', () => {
    const base: MsnrBar[] = Array.from({ length: 20 }, (_, i) => ({ t: i * H, o: 100, h: 100.6, l: 99.4, c: i % 2 ? 100.3 : 99.7 }));
    const b = [...base, { t: 20 * H, o: 99.7, h: 100.2, l: 99.5, c: 100 }, { t: 21 * H, o: 100, h: 104, l: 99.9, c: 103.8 }, { t: 22 * H, o: 103.8, h: 104, l: 103, c: 103.5 }];
    const o = runMsnr(b, P).levels.filter((L) => L.type === 'OCL');
    expect(o).toHaveLength(1);
    expect(o[0]).toMatchObject({ price: 100, side: 1, i0: 20, iAct: 21 });
  });

  it('Trendline: two falling body highs → the 3rd touch is a SELL, a close through it is a BREAK', () => {
    // Highs 120 and 116 four bars a leg → slope −0.5 / bar; the next rally reaches the line, then it breaks.
    const r = runMsnr(zig([100, 120, 105, 116, 100, 111.5, 103, 125]), P);
    const tl = r.levels.filter((L) => L.type === 'TL' && L.side === -1).find((L) => L.anchors![0].p === 120 && L.anchors![1].p === 116)!;
    expect(tl.slope).toBeCloseTo(-0.5, 9);
    expect(msnrPriceAt(tl, 19)).toBeCloseTo(120 - 0.5 * 16, 9);
    expect(tl.signals.find((s) => s.kind === 'touch3')).toMatchObject({ dir: -1 });
    expect(tl.state).toBe('broken');
    expect(tl.signals.find((s) => s.kind === 'break')).toMatchObject({ dir: 1 });
  });

  it('CE W 50%: a sweep of the last swing low with a long wick, closing back above → line at the exact wick 50 %', () => {
    const b = zig([110, 100, 108], 4);
    b.push({ t: b.length * H, o: 104, h: 104.5, l: 99, c: 104.6 }); // sweeps 99.9, closes back above, wick 5 ≥ 1.5 × 0.6
    b.push({ t: b.length * H, o: 104.6, h: 105, l: 104, c: 104.8 });
    const ce = runMsnr(b, P).levels.find((L) => L.type === 'CE')!;
    expect(ce).toMatchObject({ side: 1, price: (104 + 99) / 2 });
    expect(ce.swept).toBeCloseTo(99.9, 9);
  });
});

describe('MSNR lifecycle and confluence', () => {
  it('fresh → tested on the first touch → broken on a body close through it', () => {
    const r = runMsnr(zig([100, 106, 102, 110, 106, 112, 104, 100]), P);
    const rbs = r.levels.find((L) => L.type === 'RBS' && L.price === 106)!;
    expect(rbs.touches.length).toBeGreaterThan(0);
    expect(rbs.state).toBe('broken');
    expect(rbs.iBroken).toBeGreaterThan(rbs.touches[0]);
    expect(msnrActive(r.levels).includes(rbs)).toBe(false);
  });

  it('confluence groups two or more TYPES within the tolerance', () => {
    const r = runMsnr(zig([100, 110, 104, 110, 103, 112, 106, 115]), P);
    const act = msnrActive(r.levels, 10);
    const groups = msnrConfluence(act, 20, 0.5);
    for (const g of groups) {
      expect(new Set(g.types).size).toBeGreaterThanOrEqual(2);
      for (const L of g.levels) expect(Math.abs(msnrPriceAt(L, 20) - g.price)).toBeLessThanOrEqual(0.5);
    }
  });
});
