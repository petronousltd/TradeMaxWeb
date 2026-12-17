import { describe, expect, it } from 'vitest';
import { analyzeSolo, bookWalls, findPools, kalmanFair, profileLevels, rollingZ, type SoloBar } from '../src/indicators/statSolo';

/** Seeded random (mulberry32) so the series are reproducible. */
function rng(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}
const gauss = (r: () => number) => Math.sqrt(-2 * Math.log(r() + 1e-12)) * Math.cos(2 * Math.PI * r());

function barsFrom(closes: number[], spread = 0.3, t0 = Date.UTC(2026, 0, 5)): SoloBar[] {
  return closes.map((c, i) => {
    const o = i ? closes[i - 1] : c;
    return { t: t0 + i * 60_000, o, h: Math.max(o, c) + spread, l: Math.min(o, c) - spread, c, v: 100, delta: c - o };
  });
}

/** Ornstein–Uhlenbeck around 100: strongly mean-reverting. */
function ou(n: number, seed: number, theta = 0.15, sigma = 0.6): number[] {
  const r = rng(seed);
  const out = [100];
  for (let i = 1; i < n; i++) out.push(out[i - 1] + theta * (100 - out[i - 1]) + sigma * gauss(r));
  return out;
}

describe('statSolo', () => {
  it('Kalman fair price follows a level shift and smooths noise', () => {
    const c = [...Array(100).fill(100), ...Array(200).fill(110)].map((v, i) => v + (i % 2 ? 0.2 : -0.2));
    const f = kalmanFair(c, 0.05);
    expect(f[99]).toBeCloseTo(100, 0);
    expect(f[299]).toBeGreaterThan(109);
    expect(Math.abs(f[50] - f[49])).toBeLessThan(0.4);
  });

  it('rolling z is causal (later values do not change earlier ones)', () => {
    const x = ou(400, 1);
    const a = rollingZ(x, 50);
    const b = rollingZ([...x.slice(0, 300), ...Array(100).fill(500)], 50);
    for (let i = 0; i < 300; i++) expect(b[i]).toBe(a[i]);
    expect(Number.isNaN(a[5])).toBe(true);
  });

  it('volume profile POC sits where most volume traded', () => {
    const bars = barsFrom([...Array(80).fill(100), ...Array(20).fill(105)], 0.2);
    const pr = profileLevels(bars, 0, bars.length - 1)!;
    expect(Math.abs(pr.poc - 100)).toBeLessThan(0.5);
    expect(pr.val).toBeLessThanOrEqual(pr.poc);
    expect(pr.vah).toBeGreaterThanOrEqual(pr.poc);
  });

  it('equal highs form a buy-side pool that is marked swept when taken', () => {
    const c: number[] = [];
    for (let k = 0; k < 4; k++) c.push(100, 101, 102, 103, 104, 103, 102, 101, 100);
    c.push(101, 103, 106, 103, 101);
    const bars = barsFrom(c, 0.1);
    const atrV = bars.map(() => 1);
    const pools = findPools(bars, atrV, { pivot: 2, poolTolAtr: 0.2 });
    const bs = pools.find((p) => p.side === 'buy-side');
    expect(bs).toBeDefined();
    expect(bs!.touches).toBeGreaterThanOrEqual(2);
    expect(bs!.sweptAt).toBe(c.length - 3);
  });

  it('mean-reverting data gives fades that win after costs', () => {
    const r = analyzeSolo(barsFrom(ou(3000, 7)), { costBps: 1 })!;
    expect(r).toBeDefined();
    expect(r.regime).toBe('reverting');
    expect(r.stats.fade.n).toBeGreaterThan(10);
    expect(r.stats.fade.avgBps).toBeGreaterThan(0);
    expect(r.stats.fade.hit).toBeGreaterThan(0.5);
    for (const t of r.trades) expect(t.exitI).toBeGreaterThan(t.i);
  });

  it('a steady trend is flagged trending and is not faded', () => {
    const r0 = rng(3);
    const c = [100];
    let d = 0;
    for (let i = 1; i < 1500; i++) {
      d = 0.8 * d + 0.05 + 0.1 * gauss(r0);
      c.push(c[i - 1] + d);
    }
    const r = analyzeSolo(barsFrom(c, 0.05))!;
    expect(r.regime).toBe('trending');
    expect(r.stats.fade.n).toBe(0);
  });

  it('a sweep of equal lows that closes back above is a long trap', () => {
    const c: number[] = [];
    const r0 = rng(11);
    for (let i = 0; i < 200; i++) c.push(100 + 0.3 * gauss(r0));
    for (let k = 0; k < 3; k++) c.push(99, 97.5, 99, 100.5, 101, 100.5);
    const bars = barsFrom(c, 0.1);
    const t = bars[bars.length - 1].t + 60_000;
    bars.push({ t, o: 99, h: 99.5, l: 96.5, c: 98.5, v: 300, delta: 50 });
    bars.push({ t: t + 60_000, o: 98.5, h: 100.6, l: 98.4, c: 100.5, v: 100, delta: 20 });
    for (let i = 0; i < 20; i++) bars.push({ t: t + (i + 2) * 60_000, o: 100.5, h: 100.8, l: 100.2, c: 100.5, v: 100, delta: 0 });
    const r = analyzeSolo(bars, { N: 60, regimeBars: 150, profileBars: 100 })!;
    const trap = r.trades.find((x) => x.kind === 'trap' && x.t === t);
    expect(trap).toBeDefined();
    expect(trap!.side).toBe(1);
    expect(trap!.netBps).toBeGreaterThan(0);
  });

  it('book walls are sizes well above the median', () => {
    const lv = [1, 1, 1.2, 0.9, 1.1, 8, 1, 0.8].map((size, i) => ({ price: 100 + i, size, side: (i < 4 ? 'bid' : 'ask') as 'bid' | 'ask' }));
    const w = bookWalls(lv, 3);
    expect(w).toHaveLength(1);
    expect(w[0].price).toBe(105);
    expect(w[0].mult).toBeGreaterThan(5);
  });

  it('needs enough bars', () => {
    expect(analyzeSolo(barsFrom(ou(50, 2)))).toBeUndefined();
  });
});
