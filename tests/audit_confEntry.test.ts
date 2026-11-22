import { describe, expect, it } from 'vitest';
import { CE_DEFAULTS, CeBar, ceFibLevel, ceLegPos, ceRR, runConfEntry } from '../src/indicators/confEntry';

// Audit of Pack 12 (Confirmation Entry OB, @vantegemtradinghub) against src/indicators/confEntry.ts.

const H = 900_000;
function run(out: CeBar[], from: number, to: number, n: number): void {
  let o = out.length ? out[out.length - 1].c : from;
  for (let m = 0; m < n; m++) {
    const c = from + ((to - from) * (m + 1)) / n;
    out.push({ t: out.length * H, o, h: Math.max(o, c) + 0.1, l: Math.min(o, c) - 0.1, c });
    o = c;
  }
}
const bar = (out: CeBar[], o: number, h: number, l: number, c: number) => out.push({ t: out.length * H, o, h, l, c });
/** Lower high → lower low, a bearish OB at the lower high (engulf, FVG, BOS) — then `after` decides the rest. */
function setup(after: (b: CeBar[]) => void, engulfClose = 105.5): { b: CeBar[]; k: number } {
  const b: CeBar[] = [];
  run(b, 102, 104, 3);
  run(b, 104, 110, 4);
  run(b, 110, 100, 5);
  run(b, 100, 106.3, 4);
  const k = b.length;
  bar(b, 106.3, 108, 106.2, 107.8); // OB: up-close candle at the lower high
  bar(b, 107.8, 107.9, 105.2, engulfClose); // the next candle: bigger range, closes below the OB
  bar(b, engulfClose, 105.6, 103.6, 103.8); // FVG: 105.6 < OB low 106.2
  bar(b, 103.8, 104, 100.8, 101);
  bar(b, 101, 101.2, 99, 99.2); // BOS: close below the swing low
  after(b);
  return { b, k };
}
const P = { ...CE_DEFAULTS, pivot: 2 };
const find = (b: CeBar[], k: number, p = P, opts = {}) => runConfEntry(b, p, opts).obs.find((o) => o.dir === -1 && o.i === k)!;

describe('Pack 12 audit: numbers read from the videos', () => {
  it('Fib 1.33967 → 1.33368: 0.5 = 1.33667 (rounded to 5 dp); premium = 0.5 → 1', () => {
    // (1.33967 + 1.33368) / 2 = 1.336675; TradingView shows it as 1.33667.
    expect(Math.abs(ceFibLevel(1.33967, 1.33368, 0.5) - 1.33667)).toBeLessThanOrEqual(0.000005 + 1e-12);
    expect(ceFibLevel(1.33967, 1.33368, 0.5)).toBeCloseTo(1.336675, 9);
    expect(ceFibLevel(1.33967, 1.33368, 1)).toBeCloseTo(1.33967, 9);
    expect(ceFibLevel(1.33967, 1.33368, 0)).toBeCloseTo(1.33368, 9);
    const leg = { dir: -1 as const, hi: 1.33967, lo: 1.33368, hiI: 0, loI: 1 };
    expect(ceLegPos(leg, 1.338)).toBeGreaterThan(0.5); // premium
    expect(ceLegPos(leg, 1.335)).toBeLessThan(0.5); // discount
  });

  it('frame results: 9.0-pip stop / 34.9 → RR 3.88; 9.0 / 35.9 → 3.99; 12.6 / 14.2 → 1.13; XAU 36.178 / 79.957 → 2.21', () => {
    const e = 1.3372;
    expect(ceRR(e, e + 0.0009, e - 0.00349)).toBeCloseTo(3.88, 2);
    expect(ceRR(e, e + 0.0009, e - 0.00359)).toBeCloseTo(3.99, 2);
    expect(ceRR(e, e + 0.00126, e - 0.00142)).toBeCloseTo(1.13, 2);
    expect(ceRR(4000, 4000 - 36.178, 4000 + 79.957)).toBeCloseTo(2.21, 2);
  });

  it('defaults: pivot 5, FVG in 3 candles ≥ 0.1 ATR, BOS within 20, entry at the OB edge, stop 0.1 ATR beyond, Fib 0 target, fixed R 3, min RR 2', () => {
    expect(CE_DEFAULTS).toMatchObject({ pivot: 5, bosByClose: true, fvgLook: 3, minFvgAtr: 0.1, bosWindow: 20, engulf: 'strict', inZone: 'edge', obBody: false, entry: 'edge', bufAtr: 0.1, tpMode: 'fib0', fixedR: 3, minRR: 2 });
  });
});

describe('Pack 12 audit: the method', () => {
  it('Fib from the lower high (1.0) to the lower low (0.0); OB in premium; entry at the OB low; stop = OB high + 0.1 ATR; TP2 = Fib 0', () => {
    const { b, k } = setup((x) => {
      run(x, 99.2, 106.4, 4);
      run(x, 106.4, 97, 6);
    });
    const r = runConfEntry(b, P);
    const ob = r.obs.find((o) => o.dir === -1 && o.i === k)!;
    expect(ob.valid).toBe(true);
    expect(ob.leg).toMatchObject({ dir: -1, hi: 108, hiI: k, lo: 99 });
    expect(ob.bot).toBeGreaterThanOrEqual(ceFibLevel(108, 99, 0.5));
    expect(ob.entry).toBe(106.2);
    expect(ob.stop).toBeCloseTo(108 + 0.1 * r.atr[ob.vI], 12);
    expect(ob.tp2).toBe(99);
    expect(ob.state).toBe('entered');
    expect(ob.fill).toBe(106.2);
    expect(r.trend[ob.vI]).toBe(-1);
  });

  it('an OB below the 0.5 of the leg is not in premium → invalid with that reason', () => {
    const { b, k } = setup((x) => run(x, 99.2, 98, 3));
    // A user Fib 120 → 99: 0.5 = 109.5, above the OB (106.2–108).
    const ob = find(b, k, P, { drawn: { dir: -1, hi: 120, lo: 99, hiI: 0, loI: 1 } });
    expect(ob.checks).toMatchObject({ fvg: true, bos: true, engulf: true, zone: false });
    expect(ob).toMatchObject({ valid: false, reason: 'not in premium' });
  });

  it('engulf: strict needs a close below the OB low, loose below the OB open', () => {
    // next candle closes at 106.25: below the OB open (106.3) but above its low (106.2)
    const { b, k } = setup((x) => run(x, 99.2, 98, 3), 106.25);
    expect(find(b, k).checks.engulf).toBe(false);
    expect(find(b, k, { ...P, engulf: 'loose' }).checks.engulf).toBe(true);
  });

  it('a close through the OB high before the touch invalidates it', () => {
    const { b, k } = setup((x) => {
      run(x, 99.2, 106, 3); // highs ≤ 106.1, no touch of 106.2
      bar(x, 106, 109, 105.9, 108.8); // closes above the OB high 108
      run(x, 108.8, 104, 3);
    });
    const ob = find(b, k);
    expect(ob.valid).toBe(true);
    expect(ob.state).toBe('invalid');
    expect(ob.entryI).toBeUndefined();
  });

  it('RR below min RR (e.g. the 1.13 example) is skipped', () => {
    const { b, k } = setup((x) => {
      run(x, 99.2, 106.4, 4);
      run(x, 106.4, 97, 6);
    });
    const ob = find(b, k, { ...P, tpMode: 'r', fixedR: 1.13 });
    expect(ob.rr).toBeCloseTo(1.13, 9);
    expect(ob.state).toBe('lowrr');
  });

  it('mirror: bullish = higher low → higher high, OB in discount, buy at the OB high, stop below the OB low', () => {
    const { b } = setup((x) => {
      run(x, 99.2, 106.4, 4);
      run(x, 106.4, 97, 6);
    });
    const m = b.map((x) => ({ t: x.t, o: 200 - x.o, h: 200 - x.l, l: 200 - x.h, c: 200 - x.c }));
    const r = runConfEntry(m, P);
    const ob = r.obs.find((o) => o.dir === 1 && o.valid)!;
    expect(ob.leg).toMatchObject({ dir: 1, lo: 92, hi: 101 });
    expect(ob.top).toBeLessThanOrEqual(ceFibLevel(101, 92, 0.5));
    expect(ob.entry).toBeCloseTo(93.8, 9);
    expect(ob.stop).toBeCloseTo(92 - 0.1 * r.atr[ob.vI], 9);
    expect(ob.tp2).toBe(101);
  });
});
