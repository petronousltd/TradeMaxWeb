import { describe, expect, it } from 'vitest';
import {
  SA_DEFAULTS,
  alignSeries,
  analyze,
  backtest,
  bp,
  closedPct,
  depthH,
  depthQ,
  entryAlert,
  errAbs,
  hedgeRatio,
  leadLagArea,
  leader,
  legPnl,
  olsFromSums,
  percentileLinear,
  saStats,
  shareSmaller,
  type SBar,
  type SaParams,
} from '../src/indicators/statArb';

// Every number below is from the video's overlays (PROMPT_StatArb_Residual_Reversion.md §8).
describe('stat arb — video acceptance numbers', () => {
  it('β from XᵀX and Xᵀy', () => {
    const b = olsFromSums(
      [
        [25944, -1549],
        [-1549, 1875],
      ],
      [34009, -2182],
    )!;
    expect(b[0]).toBeCloseTo(1.306, 3);
    expect(b[1]).toBeCloseTo(-0.085, 3);
  });

  it('fair value and gap', () => {
    const fair = 1.306 * 5.07 - 0.085 * 1.38;
    expect(fair).toBeCloseTo(6.5, 2);
    expect(1.5 - fair).toBeCloseTo(-5.0, 2);
  });

  it('P90 at rank 596.8 = 4.45 and 618 of 663 smaller = 93 %', () => {
    const v: number[] = [];
    for (let i = 0; i < 595; i++) v.push(1 + (i / 595) * 3);
    v.push(4.45, 4.45);
    for (let i = 0; i < 21; i++) v.push(4.5 + i * 0.02);
    for (let i = 0; i < 45; i++) v.push(5.1 + i * 0.1);
    expect(v.length).toBe(663);
    expect(1 + 0.9 * (663 - 1)).toBeCloseTo(596.8, 6);
    expect(percentileLinear(v, 0.9)).toBeCloseTo(4.45, 6);
    const s = shareSmaller(v, -5.0);
    expect(Math.round(s * 663)).toBe(618);
    expect(Math.round(s * 100)).toBe(93);
  });

  it('depth H and Q', () => {
    expect(Math.round(depthH(23051, 17.811, 331))).toBe(963);
    expect(Math.round(depthH(4630, 4.831, -219))).toBe(1177);
    const q = depthQ(963, 1177, 1.59, 3.36);
    expect(q).toBeCloseTo(-0.024, 3);
    expect(-5.0 * q).toBeCloseTo(0.12, 2);
  });

  it('error check', () => {
    expect(errAbs(-5.0027, -0.9911)).toBeCloseTo(4.012, 3);
    expect(errAbs(-5.0027, -1.0153)).toBeCloseTo(3.987, 3);
  });

  it('hedge 1.89 → 2 ES', () => {
    const h = hedgeRatio(1.306, 500613, 1, 345344, 1);
    expect(h).toBeCloseTo(1.89, 2);
    expect(Math.round(h)).toBe(2);
  });

  it('pair P&L −$360 + $625 = +$265', () => {
    const nq = legPnl(1, 25031, 25013, 20);
    const es = legPnl(-2, 6906.75, 6900.5, 50);
    expect(nq).toBe(-360);
    expect(es).toBe(625);
    expect(nq + es).toBe(265);
  });

  it('closed 90.7 %', () => {
    expect(closedPct(-5.003, [-6.94, 12.29, 0.12])).toBeCloseTo(0.907, 3);
  });

  it('lead-lag: A < 0 when the hedge leg moves first', () => {
    const a = leadLagArea([3, 2, 0, 0], [0, 0, 1, 1]);
    expect(a).toBeLessThan(0);
    expect(leader(a, 5, 2)).toBe('hedge');
    expect(leader(leadLagArea([0, 0, 3, 2], [1, 1, 0, 0]), 5, 2)).toBe('target');
  });

  it('alert JSON in the video format', () => {
    const j = JSON.parse(entryAlert({ signal: 1, gap: -5.0027, thr: 4.45, share: 0.932, beta: [1.3058, -0.085] } as never, { y: 'NQ', x: 'ES' }, 1, -2, 1.893));
    expect(j).toEqual({ event: 'PAIR_ENTRY', side: 'long_nq_short_es', gap_bp: -5, p90: 4.45, pct: 0.93, beta: [1.306, -0.085], hedge: 1.89, nq_qty: 1, es_qty: 2 });
  });
});

// ── engine ──

function rng(seed: number) {
  let s = seed >>> 0;
  return () => {
    s = (s * 1664525 + 1013904223) >>> 0;
    return s / 2 ** 32;
  };
}
const gauss = (r: () => number) => Math.sqrt(-2 * Math.log(r() + 1e-12)) * Math.cos(2 * Math.PI * r());

/** y = 1.3·x₁ − 0.1·x₂ + noise in bp, with the residual reverting the next bar. */
function synth(n: number, seed = 7) {
  const r = rng(seed);
  const T0 = Date.UTC(2026, 0, 5, 15, 0);
  const step = 300_000;
  const mk = () => ({ c: 100, out: [] as SBar[] });
  const Y = mk();
  const X1 = mk();
  const X2 = mk();
  let lastRes = 0;
  for (let i = 0; i < n; i++) {
    const t = T0 + i * step;
    const r1 = 5 * gauss(r);
    const r2 = 2 * gauss(r);
    const res = 2 * gauss(r) - 0.7 * lastRes;
    lastRes = res;
    const ry = 1.3 * r1 - 0.1 * r2 + res;
    const push = (o: { c: number; out: SBar[] }, mv: number, d: number) => {
      const c = o.c * Math.exp(mv / 1e4);
      o.out.push({ t, o: o.c, h: Math.max(o.c, c), l: Math.min(o.c, c), c, delta: d });
      o.c = c;
    };
    push(Y, ry, 100 * ry + 50 * gauss(r));
    push(X1, r1, 100 * r1 + 50 * gauss(r));
    push(X2, r2, 10 * gauss(r));
  }
  return { y: Y.out, x1: X1.out, x2: X2.out };
}

const P: SaParams = { ...SA_DEFAULTS, N: 200, useQ: false, useErr: false };

describe('stat arb — engine', () => {
  it('recovers β from data', () => {
    const d = synth(600);
    const pts = analyze(d.y, [d.x1, d.x2], P);
    const last = pts[pts.length - 1];
    expect(last.beta[0]).toBeCloseTo(1.3, 1);
    // β₂ standard error ≈ 2.5 ÷ (2 × √200) ≈ 0.09 on this window.
    expect(Math.abs(last.beta[1] + 0.1)).toBeLessThan(0.3);
  });

  it('no look-ahead: β and P90 at bar t ignore bar t and later', () => {
    const d = synth(500);
    const a = analyze(d.y, [d.x1, d.x2], P);
    const y2 = d.y.map((b, i) => (i === d.y.length - 1 ? { ...b, c: b.c * 1.05 } : b));
    const b = analyze(y2, [d.x1, d.x2], P);
    expect(b.length).toBe(a.length);
    for (let i = 0; i < a.length - 1; i++) {
      expect(b[i].beta).toEqual(a[i].beta);
      expect(b[i].thr).toBe(a[i].thr);
      expect(b[i].signal).toBe(a[i].signal);
    }
    expect(b[b.length - 1].beta).toEqual(a[a.length - 1].beta);
    expect(b[b.length - 1].thr).toBe(a[a.length - 1].thr);
  });

  it('shifting the data by one bar shifts the signals by exactly one bar', () => {
    const d = synth(500);
    const a = analyze(d.y, [d.x1, d.x2], P);
    // One extra bar in front: every window then holds the same returns, one index later.
    const pre = (s: SBar[]) => [{ ...s[0], t: s[0].t - 300_000, c: s[0].c * 0.999 }, ...s];
    const b = analyze(pre(d.y), [pre(d.x1), pre(d.x2)], P);
    expect(b.length).toBe(a.length + 1);
    const tail = b.slice(1);
    expect(tail.map((p) => p.i - 1)).toEqual(a.map((p) => p.i));
    expect(tail.map((p) => p.signal)).toEqual(a.map((p) => p.signal));
    expect(a.some((p) => p.signal)).toBe(true);
  });

  it('session gaps are not spliced into a return', () => {
    const d = synth(300);
    const cut = (s: SBar[]) => s.map((b, i) => (i >= 150 ? { ...b, t: b.t + 3 * 864e5 } : b));
    const pts = analyze(cut(d.y), [cut(d.x1), cut(d.x2)], { ...P, N: 100 });
    expect(pts.some((p) => p.i === 150)).toBe(false);
  });

  it('backtest: earns on a reverting residual, costs charged per spec, direction per gap', () => {
    const d = synth(3000);
    const p: SaParams = { ...P, multY: 20, multX: 50, commission: 2.25, slipTicks: 1, tickY: 0.25, tickX: 0.25 };
    const pts = analyze(d.y, [d.x1, d.x2], p);
    const tr = backtest(d.y, [d.x1, d.x2], pts, p);
    expect(tr.length).toBeGreaterThan(50);
    const st = saStats(tr);
    expect(st.gross).toBeGreaterThan(0);
    for (const t of tr) {
      const want = Math.abs(t.qtyY) * (4.5 + 0.25 * 20) + Math.abs(t.qtyX) * (4.5 + 0.25 * 50);
      expect(t.cost).toBeCloseTo(want, 9);
      expect(Math.sign(t.qtyY)).toBe(t.gap < 0 ? 1 : -1);
    }
    // 1 NQ + 2 ES round trip = $13.50 commission + $30 slippage.
    expect(1 * (4.5 + 5) + 2 * (4.5 + 12.5)).toBe(43.5);
    expect(st.closedHalf).toBeGreaterThan(0.4);
  });

  it('alignSeries keeps only shared timestamps', () => {
    const a: SBar[] = [1, 2, 3, 4].map((t) => ({ t, o: 1, h: 1, l: 1, c: 1 }));
    const b: SBar[] = [2, 4, 5].map((t) => ({ t, o: 1, h: 1, l: 1, c: 1 }));
    const [x, y] = alignSeries([a, b]);
    expect(x.map((q) => q.t)).toEqual([2, 4]);
    expect(y.map((q) => q.t)).toEqual([2, 4]);
    expect(bp(101, 100)).toBeCloseTo(99.5, 1);
  });
});

describe('stat arb — advanced statistics', () => {
  it('Kalman β tracks a β that changes, using only earlier bars', async () => {
    const { kalmanBetas } = await import('../src/indicators/statArb');
    const r = rng(3);
    const X: number[][] = [];
    const Y: number[] = [];
    for (let i = 0; i < 2000; i++) {
      const x = 5 * gauss(r);
      const b = i < 1000 ? 1.0 : 2.0;
      X.push([x]);
      Y.push(b * x + 0.5 * gauss(r));
    }
    const k = kalmanBetas(Y, X, 1e-3);
    expect(k[0]).toEqual([0]);
    expect(k[990][0]).toBeCloseTo(1, 1);
    expect(k[1990][0]).toBeCloseTo(2, 1);
    // Prior at t does not depend on y[t].
    const Y2 = Y.slice();
    Y2[1500] += 100;
    expect(kalmanBetas(Y2, X, 1e-3)[1500]).toEqual(k[1500]);
  });

  it('half-life of an AR(1) with φ = 0.5 is 1 bar', async () => {
    const { halfLife } = await import('../src/indicators/statArb');
    const r = rng(5);
    const x = [0];
    for (let i = 1; i < 20000; i++) x.push(0.5 * x[i - 1] + gauss(r));
    const h = halfLife(x);
    expect(h.phi).toBeCloseTo(0.5, 1);
    expect(h.halfLife).toBeCloseTo(1, 0);
  });

  it('Engle–Granger: cointegrated pair passes, two random walks fail', async () => {
    const { engleGranger } = await import('../src/indicators/statArb');
    const r = rng(11);
    const a: number[] = [0];
    const c: number[] = [0];
    for (let i = 1; i < 3000; i++) {
      a.push(a[i - 1] + gauss(r));
      c.push(c[i - 1] + gauss(r));
    }
    const y = a.map((v) => 0.8 * v + gauss(r));
    expect(engleGranger(y, [a]).coint).toBe(true);
    expect(engleGranger(y, [a])!.beta[1]).toBeCloseTo(0.8, 1);
    // Independent random walks: a 5 % test may reject by chance on one draw, so count over several.
    let falsePos = 0;
    for (const seed of [12, 13, 14, 15, 16, 17, 18, 19]) {
      const q = rng(seed);
      const u = [0];
      const w = [0];
      for (let i = 1; i < 2000; i++) {
        u.push(u[i - 1] + gauss(q));
        w.push(w[i - 1] + gauss(q));
      }
      if (engleGranger(w, [u]).coint) falsePos++;
    }
    expect(falsePos).toBeLessThanOrEqual(2);
    expect(c.length).toBe(3000);
  });

  it('variance ratio < 1 for mean-reverting returns, ≈ 1 for noise', async () => {
    const { varianceRatio } = await import('../src/indicators/statArb');
    const r = rng(9);
    const noise = Array.from({ length: 5000 }, () => gauss(r));
    const mr = noise.map((v, i) => v - 0.6 * (noise[i - 1] ?? 0));
    expect(Math.abs(varianceRatio(noise, 5).vr - 1)).toBeLessThan(0.1);
    expect(varianceRatio(mr, 5).vr).toBeLessThan(0.7);
  });

  it('robustness: t-stat, bootstrap CI around the mean, DSR falls with more trials', async () => {
    const { robustness } = await import('../src/indicators/statArb');
    const r = rng(13);
    const tr = Array.from({ length: 400 }, (_, i) => ({ t: Date.UTC(2026, 0, 1) + i * 864e5 / 4, net: 10 + 50 * gauss(r) })) as never[];
    const a = robustness(tr, 1);
    const mean = (tr as Array<{ net: number }>).reduce((s, x) => s + x.net, 0) / 400;
    expect(a.ci[0]).toBeLessThan(mean);
    expect(a.ci[1]).toBeGreaterThan(mean);
    expect(a.t).toBeGreaterThan(2);
    expect(robustness(tr, 100).dsr).toBeLessThan(a.dsr);
    expect(a.months).toBeGreaterThan(2);
  });

  it('engine: Kalman mode, R² and news filters, daily loss limit', () => {
    const d = synth(2500);
    const base: SaParams = { ...P, multY: 20, multX: 50, commission: 2.25 };
    const k = analyze(d.y, [d.x1, d.x2], { ...base, betaModel: 'kalman', kalmanDelta: 1e-4 });
    expect(k[k.length - 1].beta[0]).toBeCloseTo(1.3, 1);
    expect(k.every((p) => p.r2 > 0.5 && p.r2 <= 1)).toBe(true);
    const strict = analyze(d.y, [d.x1, d.x2], { ...base, minR2: 0.999 });
    expect(strict.some((p) => p.signal)).toBe(false);
    const news = analyze(d.y, [d.x1, d.x2], { ...base, newsMult: 1 });
    const plain = analyze(d.y, [d.x1, d.x2], base);
    expect(news.filter((p) => p.signal).length).toBeLessThan(plain.filter((p) => p.signal).length);
    const lim = { ...base, maxLossDay: 1 };
    const tr = backtest(d.y, [d.x1, d.x2], plain, lim);
    const byDay = new Map<number, number[]>();
    for (const t of tr) byDay.set(Math.floor(t.t / 864e5), [...(byDay.get(Math.floor(t.t / 864e5)) ?? []), t.net]);
    for (const nets of byDay.values()) {
      let cum = 0;
      for (let i = 0; i < nets.length - 1; i++) {
        cum += nets[i];
        expect(cum).toBeGreaterThan(-1);
      }
    }
  });
});
