import { describe, expect, it } from 'vitest';
import { aggregateHtf, AlcBar, inKillzone, runAlchemist } from '../src/indicators/alchemist';

const M15 = 15 * 60_000;
// Bar 0 is the last 15 m of a 4 h candle, so from bar 1 one HTF candle is closed.
const T0 = Date.UTC(2026, 0, 5, 4) - M15;

/** Bars from [close, low?, high?] with open = previous close. */
function mk(spec: Array<[number, number?, number?]>): AlcBar[] {
  return spec.map(([c, l, h], i) => {
    const o = i ? spec[i - 1][0] : c;
    return { t: T0 + i * M15, o, c, l: l ?? Math.min(o, c) - 0.1, h: h ?? Math.max(o, c) + 0.1 };
  });
}

// Fall into a support POI at 100.5, a minor swing low at 100.4 (bar 10), a sweep to 100.2 that closes back above
// (bar 13), then a shift: a close above the minor swing high 103.5 (bar 8), then a rally.
const SCENARIO = mk([
  [106], [105], [104], [103], [102], [101], [102, 100.8], [103], [102.5, undefined, 103.5], [101.5],
  [100.6, 100.4], [101.2, 100.9], [101, 100.7], [100.9, 100.2], [102], [103], [104], [105], [106], [107],
  [108], [109], [110], [111], [112], [113], [114], [115], [116], [117], [118],
]);

describe('Alchemist (MSNR → sweep → shift → entry)', () => {
  it('aggregates HTF candles', () => {
    const { htf, htfOf } = aggregateHtf(SCENARIO, 4 * 3_600_000);
    expect(htfOf[0]).toBe(0);
    expect(htfOf[1]).toBe(1);
    expect(htf[1].o).toBe(SCENARIO[1].o);
    expect(htf[1].h).toBe(Math.max(...SCENARIO.slice(1, 17).map((b) => b.h)));
  });

  it('finds the POI touch, the sweep, the shift and enters at the next open', () => {
    const r = runAlchemist(SCENARIO, { pois: [{ price: 100.5, side: 1 }], bias: false, premiumDiscount: false, entry: 'market', target: 'rr', rr: 3 });
    expect(r.setups.length).toBe(1);
    const s = r.setups[0];
    expect(s.dir).toBe(1);
    expect(s.iTouch).toBe(10);
    // The touch bar takes the minor swing low at 100.8 (bar 6) and price closes back above it: the sweep.
    expect(s.iSweep).toBe(10);
    expect(s.sweptLevel).toBeCloseTo(100.8, 9);
    // The later wick to 100.2 extends the sweep extreme.
    expect(s.sweepPrice).toBeCloseTo(100.2, 9);
    expect(s.shiftLevel).toBeCloseTo(103.5, 9);
    expect(s.iShift).toBe(16);
    expect(s.iFill).toBe(17);
    expect(s.entry).toBe(SCENARIO[17].o);
    // SL in swept: below the sweep low.
    expect(s.stop).toBeLessThan(100.2);
    expect(s.target).toBeCloseTo(s.entry + 3 * (s.entry - s.stop), 9);
    expect(s.outcome).toBe('win');
    expect(s.r).toBeCloseTo(3, 9);
  });

  it('RBS retest entry is a limit at the broken swing high', () => {
    const r = runAlchemist(SCENARIO, { pois: [{ price: 100.5, side: 1 }], bias: false, premiumDiscount: false, entry: 'rbs', target: 'rr' });
    expect(r.setups[0].entry).toBeCloseTo(103.5, 9);
    // Price never comes back to 103.5 and reaches the target first → cancelled, no trade.
    expect(['cancelled', 'pending']).toContain(r.setups[0].outcome);
  });

  it('the premium / discount filter blocks buys in premium', () => {
    // POI near the top of a range that goes up to ~106 → with the filter, buys need price below the midpoint.
    const r = runAlchemist(SCENARIO, { pois: [{ price: 100.5, side: 1 }], bias: false, premiumDiscount: true, drLen: 1, entry: 'market', target: 'rr' });
    // The closed HTF candle (bar 0 only) has range 105.9–106.1: price at 100.6 is in discount → allowed.
    expect(r.setups.length).toBe(1);
    const sells = runAlchemist(SCENARIO, { pois: [{ price: 100.5, side: -1 }], bias: false, premiumDiscount: true, drLen: 1, entry: 'market', target: 'rr' });
    expect(sells.setups.length).toBe(0);
  });

  it('kill zones use New York time', () => {
    expect(inKillzone(Date.UTC(2026, 0, 5, 13, 30))).toBe(true); // 08:30 New York (EST)
    expect(inKillzone(Date.UTC(2026, 0, 5, 18, 0))).toBe(false); // 13:00 New York
    expect(inKillzone(Date.UTC(2026, 6, 6, 12, 30))).toBe(true); // 08:30 New York (EDT)
  });

  it('runs the HTF MSNR scan on a random walk without errors or look-ahead in entries', () => {
    let s = 7;
    const r = () => ((s = (s * 1664525 + 1013904223) >>> 0) / 2 ** 31 - 1);
    const spec: Array<[number]> = [];
    let p = 100;
    for (let i = 0; i < 3000; i++) spec.push([(p += r() * 0.6 + 0.2 * Math.sin(i / 60))]);
    const b = mk(spec);
    const res = runAlchemist(b);
    expect(res.levels.length).toBeGreaterThan(0);
    for (const su of res.setups) {
      expect(su.iTouch).toBeLessThanOrEqual(su.iShift);
      if (su.iFill !== undefined) expect(su.iFill).toBeGreaterThan(su.iShift);
      expect(su.rr).toBeGreaterThanOrEqual(2 - 1e-9);
    }
  });
});
