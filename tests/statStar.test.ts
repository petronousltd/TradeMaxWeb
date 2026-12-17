import { describe, expect, it } from 'vitest';
import { autoSwitch, corrBreak, leadLag, metaLabel, normCdf, normInv, ouBands, ratioExtremes, rollingRegime, type MetaSample, type Regime } from '../src/indicators/statStar';

/** Deterministic pseudo-random normals. */
function rng(seed: number) {
  let s = seed >>> 0;
  const u = () => ((s = (s * 1664525 + 1013904223) >>> 0) + 0.5) / 4294967296;
  return () => Math.sqrt(-2 * Math.log(u())) * Math.cos(2 * Math.PI * u());
}
const M5 = 300_000;
const times = (n: number) => Array.from({ length: n }, (_, i) => 1.7e12 + i * M5);

describe('Stat* extra models', () => {
  it('regime: an AR(1) spread reads revert, a momentum walk reads trend', () => {
    const g = rng(1);
    const rev: number[] = [0];
    for (let i = 1; i < 1500; i++) rev.push(0.6 * rev[i - 1] + g());
    expect(rollingRegime(rev).regime.slice(-1)[0]).toBe('revert');
    const tr: number[] = [0];
    let d = 0;
    for (let i = 1; i < 1500; i++) {
      d = 0.6 * d + g();
      tr.push(tr[i - 1] + d);
    }
    expect(rollingRegime(tr).regime.slice(-1)[0]).toBe('trend');
  });

  it('auto-switch keeps fades only in revert and breakouts only in trend', () => {
    const at = (t: number): Regime => (t < 10 ? 'revert' : 'trend');
    const sw = autoSwitch(at, [{ t: 1, side: 1, bp: 5 }, { t: 20, side: 1, bp: -9 }], [{ t: 2, side: 1, bp: -7 }, { t: 30, side: -1, bp: 4 }]);
    expect(sw.auto.n).toBe(2);
    expect(sw.auto.sum).toBe(9);
    expect(sw.skipped).toBe(2);
  });

  it('lead-lag finds a planted 2-bar lead and profits out of sample', () => {
    const g = rng(2);
    const n = 3000;
    const rb = Array.from({ length: n }, () => g() * 10);
    const ra = rb.map((_, i) => (i >= 2 ? 0.8 * rb[i - 2] : 0) + g() * 4);
    const px = (r: number[]) => {
      let p = 100;
      return r.map((x) => (p *= Math.exp(x / 1e4)));
    };
    const ll = leadLag(px(ra), px(rb), times(n), 8, 0);
    expect(ll.leader).toBe('b');
    expect(ll.lag).toBe(2);
    expect(ll.test.n).toBeGreaterThan(20);
    expect(ll.test.avg).toBeGreaterThan(0);
  });

  it('calculated bands: chosen in-sample, the unseen record only uses the last 30 %', () => {
    const g = rng(3);
    const n = 2000;
    const lvl: number[] = [0];
    for (let i = 1; i < n; i++) lvl.push(0.9 * lvl[i - 1] + g() * 5);
    const t = times(n);
    const b = ouBands(lvl, lvl, t, { cost: 0 });
    expect(b.entry).toBeGreaterThanOrEqual(1);
    expect(b.entry).toBeLessThanOrEqual(3);
    expect(b.list.every((d) => d.t >= t[Math.floor(n * 0.7)])).toBe(true);
    expect(b.oos.avg).toBeGreaterThan(0); // a real OU spread: fading it pays before costs
  });

  it('meta-label: learns a signal that wins when its feature is high', () => {
    const g = rng(4);
    const S: MetaSample[] = Array.from({ length: 200 }, (_, i) => {
      const x = g();
      return { t: i, x: [x, g()], bp: x > 0 ? 5 : -5 };
    });
    const m = metaLabel(S, [2, 0]);
    expect(m.taken.avg).toBeGreaterThan(m.skipped.avg);
    expect(m.taken.hit).toBeGreaterThan(0.8);
    expect(m.p).toBeGreaterThan(0.8);
  });

  it('normal CDF / inverse round-trip', () => {
    for (const p of [0.01, 0.2, 0.5, 0.8, 0.99]) expect(normCdf(normInv(p))).toBeCloseTo(p, 5);
    expect(normCdf(1.959964)).toBeCloseTo(0.975, 4);
  });

  it('ratio extremes: a ratio at its top percentile is sold back toward the median', () => {
    const n = 800;
    const b = Array.from({ length: n }, () => 100);
    const a = Array.from({ length: n }, (_, i) => 100 * (1 + 0.01 * Math.sin(i / 20)));
    const r = ratioExtremes(a, b, times(n), { look: 200 });
    expect(r.rec.n).toBeGreaterThan(2);
    expect(r.rec.avg).toBeGreaterThan(0);
  });

  it('correlation break: fires when the pair decouples', () => {
    const g = rng(5);
    const n = 1200;
    const common = Array.from({ length: n }, () => g());
    const px = (f: (i: number) => number) => {
      let p = 100;
      return common.map((_, i) => (p *= Math.exp(f(i) / 1e4)));
    };
    const a = px((i) => common[i] * 10 + g());
    const b = px((i) => (i > n - 40 ? g() * 10 : common[i] * 10 + g()));
    const lvl = a.map((v, i) => 1e4 * Math.log(v / b[i]));
    const c = corrBreak(a, b, times(n), lvl);
    expect(c.breaking).toBe(true);
    expect(c.long).toBeGreaterThan(0.5);
  });
});
