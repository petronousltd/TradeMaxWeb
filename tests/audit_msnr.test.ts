import { describe, expect, it } from 'vitest';
import { MSNR_COLORS, MSNR_DEFAULTS, MSNR_NAMES, MsnrBar, runMsnr } from '../src/indicators/msnr';

/**
 * Audit of src/indicators/msnr.ts against the user's Pack 11 (PROMPT_MSNR_Levels.md + reference frames): colours,
 * defaults and the pack's section-7 unit checks with exact prices.
 */
const H = 3_600_000;
const P = { ...MSNR_DEFAULTS, pivot: 2 };

/** Zig-zag through `points`, `n` bars a leg: each bar opens at the previous close; wicks 0.1 beyond the body. */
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
const bar = (i: number, o: number, h: number, l: number, c: number): MsnrBar => ({ t: i * H, o, h, l, c });
const push = (b: MsnrBar[], o: number, h: number, l: number, c: number) => b.push(bar(b.length, o, h, l, c));

describe('Pack 11 colours, labels and defaults', () => {
  it('overview / section-2 colours and line labels', () => {
    expect(MSNR_COLORS).toMatchObject({ A: '#ff5c8a', V: '#a78bfa', QML: '#5eead4', RBS: '#4ade80', SBR: '#fde047', OCL: '#c084fc', CE: '#f43f5e' });
    expect(MSNR_NAMES).toMatchObject({ A: 'A-Level', V: 'V-Level', QML: 'QML', RBS: 'RBS', SBR: 'SBR', OCL: 'OCL', CE: 'Wick 50%' });
  });
  it('defaults: pivot 5, A/V tol 0.25 ATR, OCL tol 0.02 ATR, CE wick ≥ 1.5 × body, rejection body 40 %, lookback 500, MSS by close', () => {
    expect(MSNR_DEFAULTS).toMatchObject({ pivot: 5, bodyMode: 'junction', eqTol: 0.25, oclTol: 0.02, ceMinWick: 1.5, rejectBody: 0.4, lookback: 500, qmlMssClose: true });
  });
});

describe('Pack 11 unit checks (section 7)', () => {
  it('A shape → one A-Level at max(bull close, bear open), not the wick', () => {
    const b = zig([100, 110, 104, 110, 103]);
    b[4] = { ...b[4], o: 110.05, h: 110.15 }; // the bear candle at the first peak opens above the bull close
    const a = runMsnr(b, P).levels.filter((L) => L.type === 'A');
    expect(a).toHaveLength(1);
    expect(a[0].price).toBeCloseTo(110.05, 9); // the junction, not 110.15 (wick)
    expect(a[0].side).toBe(-1); // resistance → sells
  });

  it('H-HH-break → QML at the first high body (110, not the 110.1 wick) + MSS at the broken low; box from the head down to the QML', () => {
    const r = runMsnr(zig([100, 110, 104, 114, 100, 110, 96]), P);
    const q = r.levels.find((L) => L.type === 'QML' && L.side === -1)!;
    expect(q.price).toBe(110);
    expect(q.qm!.mssPrice).toBeCloseTo(103.9, 9);
    expect(q.qm!.head).toBeCloseTo(114.1, 9);
    expect(q.qm!.head).toBeGreaterThan(q.price);
  });

  it('break + retest → RBS (support, "now support" at the first retest)', () => {
    const r = runMsnr(zig([100, 106, 102, 110, 106, 112]), P);
    const rbs = r.levels.find((L) => L.type === 'RBS' && L.price === 106)!;
    expect(rbs.side).toBe(1);
    expect(rbs.retestI).toBe(rbs.signals[0].i);
    expect(rbs.signals[0]).toMatchObject({ kind: 'retest', dir: 1 });
  });

  it('OCL needs open = previous close within 0.02 × ATR', () => {
    const base: MsnrBar[] = Array.from({ length: 20 }, (_, i) => bar(i, 100, 100.6, 99.4, i % 2 ? 100.3 : 99.7));
    const run = (o21: number) =>
      runMsnr([...base, bar(20, 100.4, 100.6, 99.8, 100), bar(21, o21, 104, 99.9, 103.8), bar(22, 103.8, 104, 103, 103.5)], P).levels.filter((L) => L.type === 'OCL');
    expect(run(100)).toHaveLength(1);
    expect(run(100)[0].price).toBe(100);
    expect(run(100.2)).toHaveLength(0); // 0.2 apart ≫ 0.02 ATR: not an open/close level
  });

  it('sweep wick → CE at exactly (body bottom + low) ÷ 2, with the swept level; short wick = none', () => {
    const b = zig([110, 100, 106]); // swing low at 100 (wick 99.9)
    push(b, 101, 101.5, 98, 101.4); // sweeps 99.9, closes back above; wick 3 ≥ 1.5 × body 0.4
    const ce = runMsnr(b, P).levels.find((L) => L.type === 'CE')!;
    expect(ce).toMatchObject({ side: 1, price: 99.5 });
    expect(ce.swept).toBeCloseTo(99.9, 9);
    // Mirror for highs: swing high 110 (wick 110.1), sweep to 112, close 108.6 → CE (109 + 112) ÷ 2 = 110.5.
    const h = zig([100, 110, 104]);
    push(h, 109, 112, 108.5, 108.6);
    expect(runMsnr(h, P).levels.find((L) => L.type === 'CE')).toMatchObject({ side: -1, price: 110.5 });
    // Sweeps 99.9 but wick 1.2 < 1.5 × body 1.0: no CE.
    const s = zig([110, 100, 106]);
    push(s, 100.8, 101.9, 99.6, 101.8);
    expect(runMsnr(s, P).levels.some((L) => L.type === 'CE')).toBe(false);
  });
});

describe('Pack 11 lifecycle (section 3)', () => {
  it('fresh → tested on a wick touch → broken only on a BODY close through the level', () => {
    const b = zig([110, 100, 106]);
    push(b, 101, 101.5, 98, 101.4); // CE support at 99.5
    push(b, 102, 102.6, 101.9, 102.5); // no touch
    const ce = (bs: MsnrBar[]) => runMsnr(bs, P).levels.find((L) => L.type === 'CE' && L.price === 99.5)!;
    expect(ce(b).state).toBe('fresh');
    push(b, 100.5, 101.6, 99.5, 101.5); // wick touches 99.5, closes back above, body 1.0 / range 2.1 ≥ 40 % → BUY
    let L = ce(b);
    expect(L.state).toBe('tested');
    expect(L.signals[0]).toMatchObject({ dir: 1, kind: 'reject', fresh: true });
    push(b, 100.4, 100.6, 99.2, 100.2); // wick through, body stays above: still tested
    expect(ce(b).state).toBe('tested');
    push(b, 100.2, 100.3, 97.5, 97.8); // body closes well below → broken
    L = ce(b);
    expect(L.state).toBe('broken');
    expect(L.iBroken).toBe(b.length - 1);
  });

  it('a touch with a small body (< 40 % of the candle) is not a rejection', () => {
    const b = zig([110, 100, 106]);
    push(b, 101, 101.5, 98, 101.4);
    push(b, 102, 102.6, 101.9, 102.5);
    push(b, 100.6, 101.6, 99.5, 100.9); // touch + close above, body 0.3 / range 2.1
    const L = runMsnr(b, P).levels.find((x) => x.type === 'CE' && x.price === 99.5)!;
    expect(L.state).toBe('tested');
    expect(L.signals).toHaveLength(0);
  });
});
