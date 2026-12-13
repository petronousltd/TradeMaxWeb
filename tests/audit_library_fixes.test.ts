import { describe, expect, it } from 'vitest';
import { defaultInputs, INDICATOR_MAP, Ohlcv, sma, supertrend, zigzag } from '../src/indicators/library';

// Regression tests for the library accuracy audit. Expected values come from independent Python references
// written from the Pine / TradingView definitions (not from this code); "before" values are what the old code gave.

const mk = (o: number[], h: number[], l: number[], c: number[], v?: number[]): Ohlcv => ({
  time: c.map((_, i) => i * 60_000),
  open: o,
  high: h,
  low: l,
  close: c,
  volume: v ?? c.map(() => 100),
  delta: c.map(() => 0),
});
const run = (id: string, d: Ohlcv) => {
  const def = INDICATOR_MAP.get(id)!;
  return def.compute(d, defaultInputs(def));
};

describe('sma / sum: exact window sums (no running-sum residue)', () => {
  // 6 varied bars, then 16 identical flat bars (high = low = close).
  const c = [100, 101.5, 99.25, 102.75, 98.5, 103, ...Array<number>(16).fill(100)];
  const o = [100, 100, 101.5, 99.25, 102.75, 98.5, ...Array<number>(16).fill(100)];
  const h = c.map((x, i) => (i < 6 ? Math.max(x, o[i]) + 0.5 : 100));
  const l = c.map((x, i) => (i < 6 ? Math.min(x, o[i]) - 0.5 : 100));
  const v = [1200, 3400, 5600, 7800, 9100, 2300, ...Array<number>(16).fill(500)];
  const d = mk(o, h, l, c, v);

  it('RVGI is na once the 10-bar window of SWMA(high − low) is all zero (was −0.0667)', () => {
    const r = run('rvgi', d).rvi;
    expect(r[17]).toBeCloseTo(0.8181818181818182, 12); // reference
    for (const i of [18, 19, 20, 21]) expect(r[i]).toBeNaN(); // reference na; before: −0.06666666666666667
  });

  it('MFI: 0 with only negative flow, na when the window has no flow at all', () => {
    const m = run('mfi', d).mfi;
    expect(m[13]).toBeCloseTo(47.601974358906055, 10);
    expect(m[19]).toBe(0);
    expect(m[20]).toBeNaN();
    expect(m[21]).toBeNaN();
  });

  it('a window of zeros averages to exactly 0 (before: 3.7e-17)', () => {
    const s = sma([0.1, 0.2, 0.3, 0, 0, 0], 3);
    expect(s[5]).toBe(0);
    expect(s[4]).toBeCloseTo(0.1, 15);
  });
});

describe('meanDev / CCI: a constant window is na, not rounding noise', () => {
  it('CCI on 20 identical hlc3 values is na (before: 333.33 here, −66.67 on the audit dataset)', () => {
    const c = [...Array.from({ length: 10 }, (_, i) => 50 + Math.sin(i) * 2), ...Array<number>(25).fill(51.3075)];
    const d = mk(c, c, c, c);
    const r = run('cci', d).cci;
    // bars 10..34 are flat → windows 29..34 are constant
    for (let i = 29; i < 35; i++) expect(r[i]).toBeNaN();
    expect(Number.isFinite(r[28])).toBe(true);
  });
});

describe('Vortex: ΣTR = 0 is na, not Infinity', () => {
  it('flat window right after a gap', () => {
    // bar 2 rallies to close 103, then 14 flat bars at 103: |high − low[1]| > 0 on bar 3 but every TR in bars 3..16 is 0.
    const c = [100, 101, 103, ...Array<number>(14).fill(103)];
    const o = [100, 100, 101, ...Array<number>(14).fill(103)];
    const h = c.map((x, i) => (i < 3 ? Math.max(x, o[i]) + 0.5 : 103));
    const l = c.map((x, i) => (i < 3 ? Math.min(x, o[i]) - 0.5 : 103));
    const r = run('vortex', mk(o, h, l, c));
    expect(r.plus[16]).toBeNaN(); // before: Infinity
    expect(r.minus[16]).toBeNaN(); // before: Infinity
    expect(Number.isFinite(r.plus[15])).toBe(true);
  });
});

describe('SuperTrend follows ta.supertrend exactly', () => {
  it('starts in a down-trend and ratchets the band when close[1] equals it', () => {
    // period 1, factor 0.5: bar 3 closes exactly on the up-band (10.5), bar 4's fresh band (9.5) is lower.
    const s = supertrend(mk([10, 10, 11, 12, 10.5], [11, 11, 13, 12, 11], [9, 9, 11, 10.5, 9.5], [10, 10, 12, 10.5, 10]), 0.5, 1);
    // Pine reference (TS dir +1 = up): dir 1..4 = −1, +1, +1, −1; line 11, 10.5, 10.5, 11.
    expect(s.dir.slice(1)).toEqual([-1, 1, 1, -1]); // before: [1, 1, 1, 1]
    expect(s.dn[1]).toBe(11);
    expect(s.up[2]).toBe(10.5);
    expect(s.up[3]).toBe(10.5);
    expect(s.up[4]).toBeNaN(); // before: 9.5 (no flip)
    expect(s.dn[4]).toBe(11);
  });

  it('first ATR bar is a down-trend (ta.supertrend sets direction := 1 while atr[1] is na)', () => {
    const c = Array.from({ length: 30 }, (_, i) => 100 + i * 0.1);
    const d = mk(c, c.map((x) => x + 1), c.map((x) => x - 1), c);
    const s = supertrend(d, 3, 10);
    expect(s.dir[9]).toBe(-1); // before: +1
    expect(Number.isNaN(s.dn[9])).toBe(false);
  });
});

describe('ZigZag vertices sit on the true extreme of each leg', () => {
  it('keeps the deepest low reached while the depth rule delays the reversal', () => {
    const H = [100, 104, 107, 110, 106, 103, 104, 105, 106, 108, 111, 113, 116, 114, 112, 110, 109, 108, 107, 106];
    const L = [98, 101, 104, 107, 103, 101, 102, 103, 104, 105, 108, 110, 113, 111, 109, 107, 106, 105, 104, 103];
    const zz = zigzag(mk(H, H, L, H.map((x, i) => (x + L[i]) / 2)), 5, 10);
    const pts = zz.map((x, i) => [i, x]).filter(([, x]) => !Number.isNaN(x));
    // Definition: high 110 @3 → low 101 @5 (−8.2 %) → high 116 @12 → provisional low 103 @19.
    expect(pts).toEqual([[0, 99], [3, 110], [5, 101], [12, 116], [19, 103]]); // before: …[8, 104], [13, 114]…
  });
});
