import { describe, expect, it } from 'vitest';
import { CRT_DEFAULTS, CrtBar, crtOf, crtOrders, crtState, crtTpRates, resampleCrt, runCrtTf } from '../src/indicators/crt';

const M = 60_000;
const H = 3_600_000;
const T0 = Date.UTC(2026, 10, 12, 0, 0);

/** 1-minute bars whose closes follow `closes`, each opening at the previous close (wicks = the body). */
function path(t0: number, open: number, closes: number[]): CrtBar[] {
  let o = open;
  return closes.map((c, k) => {
    const b = { t: t0 + k * M, o, h: Math.max(o, c), l: Math.min(o, c), c };
    o = c;
    return b;
  });
}
const fill = (n: number, v: number) => new Array(n).fill(v) as number[];
/** The CRT Fibo zone as the sweep-leg retrace (the default is now the band beneath CRL; see tests/audit_crt.test.ts). */
const RET = { ...CRT_DEFAULTS, fibMode: 'retrace' as const };

/**
 * Hour 0 (mother): range 100–110. Hour 1 (sweep): down to 97, closes back inside at 101 → bull CRT.
 * Hour 2: dips to 98.5 (CRT Fibo limit 98.528), then rallies through TP1 105 to TP2 109.5.
 */
function scenario(after: number[]) {
  const h0 = path(T0, 105, [110, 100, ...fill(58, 105)]);
  const h1 = path(T0 + H, 105, [97, ...fill(58, 99), 101]);
  const h2 = path(T0 + 2 * H, 101, after);
  const bars = [...h0, ...h1, ...h2];
  const tfBars = resampleCrt(bars, H).slice(0, 2); // the two closed hour candles
  return { bars, tfBars };
}

describe('CRT detection and levels', () => {
  it('reproduces the reference alert: CRL 3996.40, CRH 4021.20 → TP1 4008.80, TP2 ≈ 4018.60 at 0.895, TP3 = CRH', () => {
    const c1 = { t: T0, o: 4000, h: 4021.2, l: 3996.4, c: 4005 };
    const c2 = { t: T0 + H, o: 4005, h: 4010, l: 3990.5, c: 4001 };
    const s = crtOf(c1, c2, H, 20, { ...CRT_DEFAULTS, tp2Lvl: 0.895 })!;
    expect(s.dir).toBe(1);
    expect(s.tp1).toBeCloseTo(4008.8, 9);
    expect(s.tp2).toBeCloseTo(4018.6, 1);
    expect(s.tp3).toBe(4021.2);
    expect(s.sl).toBeCloseTo(3990.5 - 0.05 * 20, 9);
    expect(s.tConf).toBe(T0 + 2 * H);
    // Default TP2 = 90 %.
    expect(crtOf(c1, c2, H, 20)!.tp2).toBeCloseTo(3996.4 + 0.9 * 24.8, 9);
  });

  it('needs a sweep AND a close back inside; both sides swept = none; bears mirror; quality rejects a deep sweep', () => {
    const c1 = { t: 0, o: 105, h: 110, l: 100, c: 105 };
    expect(crtOf(c1, { t: H, o: 105, h: 108, l: 101, c: 104 }, H, 5)).toBeUndefined(); // no sweep
    expect(crtOf(c1, { t: H, o: 105, h: 106, l: 97, c: 99 }, H, 5)).toBeUndefined(); // closed below CRL
    expect(crtOf(c1, { t: H, o: 105, h: 112, l: 98, c: 104 }, H, 5)).toBeUndefined(); // swept both sides
    const bear = crtOf(c1, { t: H, o: 105, h: 113, l: 104, c: 108 }, H, 5)!;
    expect(bear).toMatchObject({ dir: -1, tp1: 105, tp3: 100, sweep: 113 });
    expect(bear.tp2).toBeCloseTo(101, 9);
    // Quality: a sweep of 60 % of the range is rejected (max 50 %), a 30 % sweep passes.
    const q = { ...CRT_DEFAULTS, quality: true };
    expect(crtOf(c1, { t: H, o: 105, h: 106, l: 94, c: 104 }, H, 5, q)).toBeUndefined();
    expect(crtOf(c1, { t: H, o: 101, h: 106, l: 97, c: 104 }, H, 5, q)).toBeDefined();
  });
});

describe('CRT tracking and entry models on the chart candles', () => {
  it('tracks TP1 → TP2 before the SL; the CRT Fibo entry takes 50 % at TP1 and the rest at TP2', () => {
    const { bars, tfBars } = scenario([100, 99, 98.5, 100, 102, 104, 106, 108, 109.5, ...fill(20, 109)]);
    const r = runCrtTf(H, tfBars, bars, RET);
    expect(r.setups).toHaveLength(1);
    const s = r.setups[0];
    expect(s).toMatchObject({ dir: 1, crl: 100, crh: 110, sweep: 97, c2c: 101, tracked: true });
    expect(s.hit.tp1).toBe(T0 + 2 * H + 6 * M);
    expect(s.hit.tp2).toBe(T0 + 2 * H + 8 * M);
    expect(s.hit.tp3).toBeUndefined();
    expect(s.hit.sl).toBeUndefined();
    const fibo = s.entries.find((e) => e.model === 'fibo')!;
    expect(fibo.limit).toBeCloseTo(101 - 0.618 * 4, 9);
    expect(fibo.tFill).toBe(T0 + 2 * H + 2 * M);
    const risk = fibo.limit - s.sl;
    const want = 0.5 * ((105 - fibo.limit) / risk) + 0.5 * ((s.tp2 - fibo.limit) / risk);
    expect(fibo.how).toBe('tp2');
    expect(fibo.r).toBeCloseTo(want, 9);
    // Golden Zone: 0.5–0.618 of the sweep candle's swing 97 → 105 (it opened at 105): limit 101, filled on hour 2's
    // first bar (low 100).
    const gz = s.entries.find((e) => e.model === 'golden')!;
    expect(gz.swing).toEqual({ from: 97, to: 105 });
    expect(gz.limit).toBeCloseTo(101, 9);
    expect(gz.tFill).toBe(T0 + 2 * H);
    expect(crtState(r, T0 + 2 * H + 30 * M).state).toBe('TP2');
  });

  it('back to the entry after TP1 = break-even with half the TP1 profit; straight to the stop = −1R', () => {
    const be = scenario([100, 99, 98.5, 100, 103, 105.5, 102, 99, 98.4, ...fill(10, 98.4)]);
    const s = runCrtTf(H, be.tfBars, be.bars, RET).setups[0];
    const f = s.entries.find((e) => e.model === 'fibo')!;
    expect(f.how).toBe('be');
    expect(f.r).toBeCloseTo(0.5 * ((105 - f.limit) / (f.limit - s.sl)), 9);
    const sl = scenario([100, 99, 98.5, 97.5, 96.5, ...fill(10, 96.5)]);
    const r2 = runCrtTf(H, sl.tfBars, sl.bars, RET);
    expect(r2.setups[0].hit.sl).toBe(T0 + 2 * H + 4 * M);
    expect(r2.setups[0].endHow).toBe('sl');
    expect(r2.setups[0].entries.find((e) => e.model === 'fibo')!).toMatchObject({ how: 'sl', r: -1 });
  });

  it('demand zone = the first bullish FVG after the sweep, order at its top; an order TP2 outruns is dropped', () => {
    const { bars, tfBars } = scenario([100, 102, 104.5, 106, 110.5, ...fill(5, 110)]);
    const s = runCrtTf(H, tfBars, bars).setups[0];
    // Hour 2's first bar (low 100) left a gap over hour 1's flat 99s: zone 99–100, retested by the next bar.
    const dz = s.entries.find((e) => e.model === 'demand')!;
    expect(dz).toMatchObject({ bot: 99, top: 100, limit: 100, tFill: T0 + 2 * H + M, how: 'tp2' });
    const risk = 100 - s.sl;
    expect(dz.r).toBeCloseTo(0.5 * (5 / risk) + 0.5 * ((s.tp2 - 100) / risk), 9);
    // The CRT Fibo limit (98.528) is never reached before TP2: dropped, not counted.
    const fibo = s.entries.find((e) => e.model === 'fibo')!;
    expect(fibo.dropped).toBe(true);
    expect(fibo.tFill).toBeUndefined();
    expect(fibo.r).toBeUndefined();
    expect(s.endHow).toBe('tp3');
  });
});

describe('CRT live state and stats', () => {
  it('a forming candle that swept the last closed candle and is back inside = unconfirmed, never counted', () => {
    const h0 = path(T0, 105, [110, 100, ...fill(58, 105)]);
    const h1 = path(T0 + H, 105, [97, ...fill(10, 101)]);
    const bars = [...h0, ...h1];
    const tf = resampleCrt(bars, H);
    const r = runCrtTf(H, tf.slice(0, 1), bars, CRT_DEFAULTS, tf[1]);
    expect(r.setups).toHaveLength(0);
    expect(r.unconfirmed).toMatchObject({ dir: 1, confirmed: false, sweep: 97 });
    expect(r.unconfirmed!.entries.map((e) => e.model)).toEqual(['fibo']);
    expect(crtState(r, T0 + H + 10 * M).state).toBe('Unconfirmed');
    expect(crtTpRates(r).n).toBe(0);
  });

  it('TP rates count closed confirmed setups; order results sum the realised R', () => {
    const { bars, tfBars } = scenario([100, 99, 98.5, 100, 102, 104, 106, 108, 109.5, 110.5, ...fill(5, 110)]);
    const r = runCrtTf(H, tfBars, bars);
    expect(r.setups[0].endHow).toBe('tp3');
    expect(crtTpRates(r)).toEqual({ n: 1, tp1: 100, tp2: 100, tp3: 100 });
    const o = crtOrders([r]);
    const closed = r.setups[0].entries.filter((e) => e.r !== undefined);
    expect(o.orders).toBe(closed.length);
    expect(o.totalR).toBeCloseTo(closed.reduce((a, e) => a + e.r!, 0), 9);
    expect(o.win).toBe(100);
  });
});
