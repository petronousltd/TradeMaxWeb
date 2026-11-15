import { describe, expect, it } from 'vitest';
import { CE_DEFAULTS, CeBar, ceFibLevel, ceLegPos, ceRR, ceSwings, runConfEntry } from '../src/indicators/confEntry';

const H = 900_000;
/** A straight run from → to over n candles (each opens at the previous close, wicks 0.1 beyond the body). */
function run(out: CeBar[], from: number, to: number, n: number): void {
  let o = out.length ? out[out.length - 1].c : from;
  for (let m = 0; m < n; m++) {
    const c = from + ((to - from) * (m + 1)) / n;
    out.push({ t: out.length * H, o, h: Math.max(o, c) + 0.1, l: Math.min(o, c) - 0.1, c });
    o = c;
  }
}
const bar = (out: CeBar[], o: number, h: number, l: number, c: number) => out.push({ t: out.length * H, o, h, l, c });

/**
 * Bearish confirmation entry: high 110, low 100, lower high 108 made by the OB (an up candle), an engulfing down
 * candle, an FVG, a close below 100 (BOS), back up into the OB, then down to the leg's low.
 */
function bearish(opts: { engulf?: boolean } = {}): { b: CeBar[]; k: number } {
  const b: CeBar[] = [];
  run(b, 102, 104, 3);
  run(b, 104, 110, 4);
  run(b, 110, 100, 5);
  run(b, 100, 106.3, 4);
  const k = b.length;
  bar(b, 106.3, 108, 106.2, 107.8); // the OB: an up candle at the lower high
  if (opts.engulf === false) bar(b, 107.8, 107.85, 106.3, 106.4); // a small down candle, no engulf
  else bar(b, 107.8, 107.9, 105.2, 105.5); // engulfs: bigger range, closes below the OB low
  bar(b, 105.5, 105.6, 103.6, 103.8); // FVG: its high 105.6 < the OB low 106.2
  bar(b, 103.8, 104, 100.8, 101);
  bar(b, 101, 101.2, 99, 99.2); // BOS: closes below the swing low (99.9)
  run(b, 99.2, 106.4, 4); // back up into the OB (its low 106.2)
  run(b, 106.4, 97, 6); // and down through the leg's low
  run(b, 97, 98, 3);
  return { b, k };
}
const P = { ...CE_DEFAULTS, pivot: 2 };

describe('Confirmation Entry: acceptance numbers', () => {
  it('Fib 1.33967 → 1.33368 has its 0.5 at 1.33667; a 9-pip stop with a 34.9-pip target is RR 3.88', () => {
    expect(ceFibLevel(1.33967, 1.33368, 0.5)).toBeCloseTo(1.336675, 9);
    expect(ceRR(1.3372, 1.3381, 1.3372 - 0.00349)).toBeCloseTo(3.88, 2);
    expect(ceLegPos({ dir: -1, hi: 1.33967, lo: 1.33368, hiI: 0, loI: 1 }, 1.33799)).toBeCloseTo(0.72, 2);
  });
});

describe('Confirmation Entry: structure, Fib, valid OB, entry', () => {
  it('a bearish OB with FVG + BOS + engulf in the premium is valid, touched and runs to Fib 0', () => {
    const { b, k } = bearish();
    const sw = ceSwings(b, 2);
    expect(sw.filter((s) => s.kind === 'H').map((s) => s.price)).toEqual(expect.arrayContaining([110.1, 108]));
    const r = runConfEntry(b, P);
    const ob = r.obs.find((o) => o.dir === -1 && o.i === k)!;
    expect(ob).toBeDefined();
    expect(ob.checks).toEqual({ fvg: true, bos: true, engulf: true, zone: true });
    expect(ob.valid).toBe(true);
    expect(ob).toMatchObject({ top: 108, bot: 106.2, entry: 106.2, fvgI: k + 2, bosI: k + 4 });
    // Fib at validation: 1.0 at the lower high 108, 0.0 at the low 99 → 0.5 = 103.5; the OB (106.2–108) is premium.
    expect(ob.leg).toMatchObject({ dir: -1, hi: 108, lo: 99 });
    expect(ob.tp2).toBe(99);
    expect(ob.stop).toBeGreaterThan(108);
    expect(ob.rr).toBeGreaterThan(3);
    expect(r.trend[k + 4]).toBe(-1); // bearish after the close below 99.9 with a lower high
    expect(r.bos.some((x) => x.dir === -1 && x.i === k + 4)).toBe(true);
    expect(ob.state).toBe('entered');
    expect(ob.outcome).toMatchObject({ how: 'tp2' });
    expect(ob.outcome!.r).toBeGreaterThan(3);
  });

  it('dropping any one rule makes it invalid, with that rule as the reason', () => {
    const { b, k } = bearish();
    // (a) no FVG: a gap of at least 50 ATR is required (none is that big).
    const noFvg = runConfEntry(b, { ...P, minFvgAtr: 50 }).obs.find((o) => o.dir === -1 && o.i === k)!;
    expect(noFvg).toMatchObject({ valid: false, reason: 'no FVG' });
    // (b) no BOS: the break must come within 2 candles (it comes at the 4th).
    const noBos = runConfEntry(b, { ...P, bosWindow: 2 }).obs.find((o) => o.dir === -1 && o.i === k)!;
    expect(noBos).toMatchObject({ valid: false, reason: 'no BOS' });
    // (c) no engulf: a small down candle after the OB.
    const ne = bearish({ engulf: false });
    const noEng = runConfEntry(ne.b, P).obs.find((o) => o.dir === -1 && o.i === ne.k)!;
    expect(noEng).toMatchObject({ valid: false, reason: 'no engulf' });
    expect(noEng.entryI).toBeUndefined(); // candidates are not traded
  });

  it('while the OB waits, a new lower low moves Fib 0 (the target) with it instead of expiring the setup', () => {
    const b: CeBar[] = [];
    run(b, 102, 104, 3);
    run(b, 104, 110, 4);
    run(b, 110, 100, 5);
    run(b, 100, 106.3, 4);
    const k = b.length;
    bar(b, 106.3, 108, 106.2, 107.8);
    bar(b, 107.8, 107.9, 105.2, 105.5);
    bar(b, 105.5, 105.6, 103.6, 103.8);
    bar(b, 103.8, 104, 100.8, 101);
    bar(b, 101, 101.2, 99, 99.2); // BOS → valid, Fib 0 = 99
    run(b, 99.2, 97.6, 3); // the leg extends to 97.5 before the return
    run(b, 97.6, 106.4, 5); // back up into the OB
    run(b, 106.4, 95, 6); // down through the new low
    const ob = runConfEntry(b, P).obs.find((o) => o.dir === -1 && o.i === k)!;
    expect(ob.valid).toBe(true);
    expect(ob.tp2).toBeCloseTo(97.5, 9);
    expect(ob.leg?.lo).toBeCloseTo(97.5, 9);
    expect(ob.state).toBe('entered');
    expect(ob.outcome!.how).toBe('tp2');
  });

  it('min RR skips the trade; a fixed-R target replaces Fib 0', () => {
    const { b, k } = bearish();
    const hi = runConfEntry(b, { ...P, minRR: 10 }).obs.find((o) => o.i === k && o.dir === -1)!;
    expect(hi.state).toBe('lowrr');
    expect(hi.reason).toMatch(/RR .* < 10/);
    const fr = runConfEntry(b, { ...P, tpMode: 'r', fixedR: 3 }).obs.find((o) => o.i === k && o.dir === -1)!;
    expect(fr.tp2).toBeCloseTo(fr.entry - 3 * (fr.stop - fr.entry), 9);
    expect(fr.rr).toBeCloseTo(3, 9);
  });

  it('the bullish mirror: discount OB, buy on the return', () => {
    const { b } = bearish();
    const m = b.map((x) => ({ t: x.t, o: 200 - x.o, h: 200 - x.l, l: 200 - x.h, c: 200 - x.c }));
    const r = runConfEntry(m, P);
    const ob = r.obs.find((o) => o.dir === 1 && o.valid)!;
    expect(ob).toBeDefined();
    expect(ob.leg).toMatchObject({ dir: 1, lo: 92, hi: 101 });
    expect(ob.entry).toBeCloseTo(93.8, 9);
    expect(ob.state).toBe('entered');
    expect(ob.outcome!.how).toBe('tp2');
  });
});
