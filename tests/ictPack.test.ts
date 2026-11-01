import { describe, expect, it } from 'vitest';
import { ICT_INDICATORS, ote } from '../src/indicators/ictPack';
import { INDICATOR_MAP, Ohlcv, runIndicator } from '../src/indicators/library';

type Row = [number, number, number, number];

function bars(rows: Row[]): Ohlcv {
  return {
    time: rows.map((_, i) => Date.UTC(2026, 9, 27, 13) + i * 300_000),
    open: rows.map((r) => r[0]),
    high: rows.map((r) => r[1]),
    low: rows.map((r) => r[2]),
    close: rows.map((r) => r[3]),
    volume: rows.map(() => 100),
    delta: rows.map(() => 0),
  };
}

describe('ICT OTE and OTE + Break & Retest', () => {
  // Swing high 96, break, impulse 90 → 110 (OTE 62 % = 97.6, 70.5 % = 95.9, 79 % = 94.2), broken level 96 inside the zone.
  const base: Row[] = [
    [93, 94, 92, 93],
    [93, 96, 93, 95], // swing high 96
    [95, 95, 90, 91], // impulse origin 90
    [91, 97, 91, 96.5], // close above 96 = break of structure
    [96.5, 110, 99, 109], // impulse extreme 110
  ];
  const d = bars([
    ...base,
    [109, 109, 96.2, 97.5], // pull-back into the zone, tests 96 and closes above it → B&R
    [97.5, 98, 95.5, 96.5], // taps 70.5 % → OTE entry
  ]);

  it('OTE zone, stop and targets from the impulse; the 70.5 % tap is the entry', () => {
    const r = ote(d, { k: 1, minLegAtr: 0, atrLen: 1 });
    expect(r.signal).toEqual([0, 0, 0, 0, 0, 0, 1]);
    expect(r.z62[6]).toBeCloseTo(97.6, 9);
    expect(r.z705[6]).toBeCloseTo(95.9, 9);
    expect(r.z79[6]).toBeCloseTo(94.2, 9);
    expect(r.stop[6]).toBe(90);
    expect([r.tp1[6], r.t27[6], r.t62[6]].map((x) => +x.toFixed(2))).toEqual([110, 115.44, 122.36]);
    expect(r.brk[6]).toBe(96);
  });

  it('B&R fires when the broken level inside the zone is retested and held (close back above it)', () => {
    expect(ote(d, { k: 1, minLegAtr: 0, atrLen: 1, retestAtr: 0.25 }).brSignal).toEqual([0, 0, 0, 0, 0, 1, 0]);
    // A close back below the broken level is not a hold.
    const fail = bars([...base, [109, 109, 95.8, 95.9]]);
    expect(ote(fail, { k: 1, minLegAtr: 0, atrLen: 1 }).brSignal.every((s) => s === 0)).toBe(true);
  });

  it('the leg ends when the impulse origin is broken', () => {
    const r = ote(bars([...base, [109, 109, 89, 89.5]]), { k: 1, minLegAtr: 0, atrLen: 1 });
    expect(Number.isNaN(r.z705[5])).toBe(true);
  });

  it('both are registered under ICT / SMC and never look ahead', () => {
    let s = 5;
    const rnd = () => ((s = (s * 16807) % 2147483647) / 2147483647);
    const rows: Row[] = [];
    let p = 100;
    for (let i = 0; i < 400; i++) {
      const o = p;
      const c = o + (rnd() - 0.5) * 4;
      rows.push([o, Math.max(o, c) + rnd() * 2, Math.min(o, c) - rnd() * 2, c]);
      p = c;
    }
    const w = bars(rows);
    const part = bars(rows.slice(0, 250));
    for (const def of ICT_INDICATORS) {
      expect(INDICATOR_MAP.get(def.id)?.category).toBe('ICT / SMC');
      const a = runIndicator(def, w);
      const b = runIndicator(def, part);
      for (const o of def.outputs) {
        const fa = a[o.id].slice(0, 250).map((x) => (Number.isNaN(x) ? 'na' : +x.toFixed(8)));
        const fb = b[o.id].map((x) => (Number.isNaN(x) ? 'na' : +x.toFixed(8)));
        expect(fa, `${def.id}.${o.id}`).toEqual(fb);
      }
    }
  });
});

import { buyersSellers } from '../src/indicators/ictPack';

describe('Buyers vs Sellers liquidity', () => {
  it('zones split the range and the percentages add up to 100 (delta, then candle direction)', () => {
    const t = (o: number, h: number, l: number, c: number): [number, number, number, number] => [o, h, l, c];
    const rows = [t(100, 101, 99, 100.5), t(100.5, 101, 95, 96), t(96, 97, 90, 91), t(91, 92, 89, 90)];
    const d = { time: rows.map((_, i) => i), open: rows.map((r) => r[0]), high: rows.map((r) => r[1]), low: rows.map((r) => r[2]), close: rows.map((r) => r[3]), volume: [10, 30, 40, 20], delta: [0, 0, 0, 0] };
    const r = buyersSellers(d, 4, 0.25);
    expect([r.hi[3], r.lo[3], r.supplyLo[3], r.demandHi[3]]).toEqual([101, 89, 98, 92]);
    expect(r.sellers[3]).toBeCloseTo(90, 9); // 90 of 100 volume on down candles
    expect(r.sellers[3] + r.buyers[3]).toBeCloseTo(100, 9);
    const withDelta = buyersSellers({ ...d, delta: [10, -30, -40, -20] }, 4, 0.25);
    expect(withDelta.buyers[3]).toBeCloseTo(10, 9);
  });
});

describe('Buyers vs Sellers — volume-profile basis', () => {
  it('splits the range volume at the current close (above = sellers, below = buyers)', () => {
    // Bar 0 trades 100–110 (vol 100), bar 1 trades 90–100 (vol 100), last bar 94–96 closes at 95 (vol 20).
    const d = { time: [0, 1, 2], open: [101, 99, 95], high: [110, 100, 96], low: [100, 90, 94], close: [109, 91, 95], volume: [100, 100, 20], delta: [0, 0, 0] };
    const r = buyersSellers(d, 3, 0.25, 'Volume profile');
    // Above 95: all of bar 0 (100) + half of bar 1 (50) + half of bar 2 (10) = 160 of 220.
    expect(r.sellers[2]).toBeCloseTo((160 / 220) * 100, 9);
    expect(r.buyers[2]).toBeCloseTo((60 / 220) * 100, 9);
    // The default basis is unchanged (order flow).
    expect(buyersSellers(d, 3, 0.25).sellers[2]).toBeCloseTo(50, 9); // 100 up vs 100 down; the doji adds nothing
  });
});

import { bookLiquiditySplit } from '../src/indicators/liveBook';

describe('Buyers vs Sellers — order-book basis', () => {
  it('compares resting asks above the price with resting bids below it, inside the range only', () => {
    const book = { ts: 0, bids: [[99, 10], [95, 20], [80, 500]] as [number, number][], asks: [[101, 30], [105, 60], [130, 900]] as [number, number][] };
    // Range 90–110: bids 10 + 20 = 30 below, asks 30 + 60 = 90 above (80 and 130 are outside the range).
    const r = bookLiquiditySplit(book, 100, 90, 110)!;
    expect(r.above).toBeCloseTo(75, 9);
    expect(r.below).toBeCloseTo(25, 9);
    expect(bookLiquiditySplit({ ts: 0, bids: [], asks: [] }, 100, 90, 110)).toBeUndefined();
  });
});

describe('Buyers vs Sellers — range-position basis', () => {
  it('the % equals the share of the range above / below the close (the zone areas)', () => {
    // Range 107 400 – 120 000, close 109 042.62 → about 87 % of the range is above the price.
    const d = { time: [0, 1], open: [119000, 110000], high: [120000, 110500], low: [112000, 107400], close: [113000, 109042.62], volume: [5, 999], delta: [0, 0] };
    const r = buyersSellers(d, 2, 0.25, 'Range position');
    expect(r.sellers[1]).toBeCloseTo(((120000 - 109042.62) / 12600) * 100, 9);
    expect(r.sellers[1] + r.buyers[1]).toBeCloseTo(100, 9);
  });
});

import { liquidityDraw } from '../src/indicators/ictPack';

describe('Liquidity Draw', () => {
  const H = [10, 12, 10, 15, 10, 11, 10, 10.5, 10, 10];
  const Lo = [9, 11, 9, 14, 9, 10, 9, 9.5, 9, 9];
  const mk = (h: number[], l: number[]) => ({ time: h.map((_, i) => i), open: h.map((x, i) => (x + l[i]) / 2), high: h, low: l, close: h.map((x, i) => (x + l[i]) / 2), volume: h.map(() => 1), delta: h.map(() => 0) });

  it('untouched swing highs are buy-side pools (nearest first); traded-through swing lows are not pools', () => {
    const r = liquidityDraw(mk(H, Lo), 6, 1);
    // Bar 9 looks back 6 bars (3…8): swing highs 10.5 (bar 7), 11 (bar 5), 15 (bar 3), all above everything since.
    expect([r.a1[9], r.a2[9], r.a3[9]]).toEqual([10.5, 11, 15]);
    expect(r.above[9]).toBe(3);
    // Swing lows 9 at bars 4 and 6 were traded at again (lows of 9 later) → touched, not pools.
    expect(r.below[9]).toBe(0);
    expect(Number.isNaN(r.b1[9])).toBe(true);
    expect(r.buyside[9]).toBe(100);
    // Not ready before bar 8 (needs look + side + 1 candles).
    expect(r.buyside[7]).toBe(50);
  });

});
