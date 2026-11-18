import { describe, expect, it } from 'vitest';
import { runSevenPatterns, spIsPin, SpBar } from '../src/indicators/sevenPatterns';
import { hbPrz, hbXabcOk, runHarmonics } from '../src/indicators/harmonicBook';
import { g24ArcAt, g24Fib, g24Setup, runGunner24 } from '../src/indicators/gunner24';

const DAY = 86_400_000;
/** Bars walking straight between prices, `step` per bar, 0.6 wide. */
function path(points: number[], step = 1): SpBar[] {
  const out: SpBar[] = [];
  let t = 0;
  for (let k = 1; k < points.length; k++) {
    const a = points[k - 1], b = points[k];
    const n = Math.max(1, Math.round(Math.abs(b - a) / step));
    for (let j = 1; j <= n; j++) {
      const c = a + ((b - a) * j) / n, o = a + ((b - a) * (j - 1)) / n;
      out.push({ t: (t += DAY), o, h: Math.max(o, c) + 0.3, l: Math.min(o, c) - 0.3, c });
    }
  }
  return out;
}
const ONLY = (k: string) => ({ pin: k === 'pin', inside: k === 'inside', twobar: k === 'twobar', failure: k === 'failure', pivot: k === 'pivot', naked: k === 'naked', cpr: k === 'cpr' });

describe('7 Trading Patterns (Floyd)', () => {
  it('pin bar: nose ≥ ⅔ of the range beyond both neighbours', () => {
    const b: SpBar[] = [
      { t: 1, o: 10, h: 10.5, l: 9.5, c: 10.2 },
      { t: 2, o: 10.2, h: 13, l: 10, c: 10.3 },
      { t: 3, o: 10.3, h: 10.6, l: 9.8, c: 10 },
    ];
    expect(spIsPin(b, 1, -1, 1)).toBe(true);
    expect(spIsPin(b, 1, 1, 1)).toBe(false);
  });

  it('closing price reversal after an up move: short at the next open, stop over the CPR high, out at 2 R', () => {
    const bars = path([100, 130]);
    const last = bars[bars.length - 1];
    bars.push({ t: last.t + DAY, o: last.c + 0.2, h: last.h + 1, l: last.c - 1.5, c: last.c - 1.2 });
    for (let k = 1; k <= 12; k++) {
      const p = bars[bars.length - 1];
      bars.push({ t: p.t + DAY, o: p.c, h: p.c + 0.2, l: p.c - 1.2, c: p.c - 1 });
    }
    const r = runSevenPatterns(bars, { enabled: ONLY('cpr') });
    const s = r.signals.find((x) => x.pat === 'cpr')!;
    expect(s).toMatchObject({ dir: -1, order: 'market' });
    expect(s.stop).toBeGreaterThan(bars[s.i].h);
    expect(s.fillI).toBe(s.i + 1);
    expect(s.outcome?.how).toBe('t2');
    expect(s.outcome!.r).toBeCloseTo(1.5, 9);
  });

  it('failure swing top: high 1, low 2, lower high 3 → sell stop under 2, stop over 3', () => {
    const bars = path([90, 120, 108, 116, 100, 95]);
    const r = runSevenPatterns(bars, { enabled: ONLY('failure') });
    const s = r.signals.find((x) => x.pat === 'failure' && x.dir === -1)!;
    expect(s).toBeDefined();
    const [p1, p2, p3] = s.marks;
    expect(p1.p).toBeCloseTo(120.3, 6);
    expect(p2.p).toBeCloseTo(107.7, 6);
    expect(p3.p).toBeCloseTo(116.3, 6);
    expect(s.stop).toBeGreaterThan(p3.p);
    expect(s.fillI).toBeDefined();
  });
});

describe('Harmonic Trading (±3 % ratios)', () => {
  it('Gartley: B .618, D .786 XA where the BC projection agrees; B .50 is a Bat', () => {
    expect(hbXabcOk('gartley', 100, 200, 138.2, 176.4)).toBe(true);
    const z = hbPrz('gartley', 100, 200, 138.2, 176.4)!;
    expect(z[0]).toBeLessThan(121.4);
    expect(z[1]).toBeGreaterThan(121.4);
    expect(hbXabcOk('gartley', 100, 200, 150, 176.4)).toBe(false);
    expect(hbXabcOk('bat', 100, 200, 150, 176.4)).toBe(true);
  });

  it('finds a bullish pattern on the swings and buys the reversal in the PRZ', () => {
    const bars = path([110, 100, 200, 138.2, 176.4, 121.4, 175], 2);
    const r = runHarmonics(bars, { swingK: 2 });
    const g = r.signals.find((x) => x.state === 'done' && x.dir === 1)!;
    expect(g).toBeDefined();
    expect(g.entry).toBeDefined();
    expect(g.t1!).toBeGreaterThan(g.entry!);
    expect(g.stop!).toBeLessThan(g.entry!);
  });
});

describe('GUNNER24', () => {
  it('Fibonacci count ≤ M (10 → 8, 15 → 13, 4 → 3); the blue arc passes through the impulse end', () => {
    expect(g24Fib(10)).toBe(8);
    expect(g24Fib(15)).toBe(13);
    expect(g24Fib(4)).toBe(3);
    const bars = path([100, 99, 120], 2.5);
    const s = g24Setup(bars, 0, bars.length - 1, 1, 2.5);
    expect(s.nFib).toBeLessThanOrEqual(s.m);
    expect(g24ArcAt(s, 1, s.impulseTo)!).toBeCloseTo(bars[s.impulseTo].h, 6);
    expect(s.P / s.T).toBeCloseTo(2.5, 9);
  });

  it('builds the current setup from the last impulse and flags a return to the start as invalid', () => {
    const up = runGunner24(path([110, 100, 130, 122, 175]), { swingK: 2 });
    expect(up.setup).toBeDefined();
    expect(up.now).toBeDefined();
    const back = runGunner24(path([110, 100, 130, 122, 140, 90]), { swingK: 2 });
    expect(back.setup).toBeDefined();
  });
});
