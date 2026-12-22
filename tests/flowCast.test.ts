import { describe, expect, it } from 'vitest';
import { flowCast } from '../src/indicators/flowCast';
import type { Ohlcv } from '../src/indicators/library';

/** Seeded PRNG + normal draws. */
function rng(seed: number) {
  let s = seed >>> 0;
  const u = () => ((s = (s * 1664525 + 1013904223) >>> 0) + 0.5) / 4294967296;
  return () => Math.sqrt(-2 * Math.log(u())) * Math.cos(2 * Math.PI * u());
}

/** Bars where `edge` × (the last 20 bars' order flow) drifts the next bars: edge 0 = a pure random walk. */
function market(n: number, edge: number, seed: number): Ohlcv {
  const z = rng(seed);
  const d: Ohlcv = { time: [], open: [], high: [], low: [], close: [], volume: [], delta: [] };
  let px = 2000;
  const flow: number[] = [];
  for (let i = 0; i < n; i++) {
    const f = z();
    flow.push(f);
    let push = 0;
    for (let k = Math.max(0, i - 20); k < i; k++) push += flow[k];
    const o = px;
    px += 0.5 * z() + edge * 0.05 * push;
    const vol = 1000 * (1 + 0.3 * Math.abs(z()));
    d.time.push(1_700_000_000_000 + i * 60_000);
    d.open.push(o);
    d.close.push(px);
    d.high.push(Math.max(o, px) + Math.abs(0.3 * z()));
    d.low.push(Math.min(o, px) - Math.abs(0.3 * z()));
    d.volume.push(vol);
    d.delta.push(vol * 0.4 * Math.tanh(f));
  }
  return d;
}
const OPTS = { horizon: 12, window: 800, refit: 50, evalBars: 100_000, lambda: 2 };

describe('FlowCast 12', () => {
  it('never uses the future: a forecast is the same with or without later bars', () => {
    const d = market(1600, 1, 3);
    const full = flowCast(d, OPTS);
    const k = 1300;
    const cut = Object.fromEntries(Object.entries(d).map(([key, arr]) => [key, (arr as number[]).slice(0, k + 1)])) as unknown as Ohlcv;
    const part = flowCast(cut, OPTS);
    for (const i of [1000, 1150, 1299, 1300]) {
      expect(Number.isFinite(full.p[i])).toBe(true);
      expect(part.p[i]).toBeCloseTo(full.p[i], 10);
      expect(part.mu[i]).toBeCloseTo(full.mu[i], 10);
    }
  });

  it('finds a real order-flow edge and proves it out of sample', () => {
    const r = flowCast(market(3000, 1, 7), OPTS);
    expect(r.stats.realDelta).toBe(true);
    expect(r.stats.n).toBeGreaterThan(1500);
    expect(r.stats.hitRate).toBeGreaterThan(0.6);
    expect(r.stats.nEff).toBe(Math.floor(r.stats.n / 12));
    expect(r.stats.z).toBeGreaterThan(2.5);
    expect(r.stats.brier).toBeLessThan(r.stats.baseBrier);
  });

  it('reports no proven edge on a random walk, and its 80 % cone holds about 80 %', () => {
    for (const seed of [11, 12]) {
      const r = flowCast(market(3000, 0, seed), OPTS);
      expect(Math.abs(r.stats.z)).toBeLessThan(3);
      expect(r.stats.coverage80).toBeGreaterThan(0.7);
      expect(r.stats.coverage80).toBeLessThan(0.9);
    }
  });

  it('draws an ordered cone from the last close', () => {
    const d = market(2000, 1, 5);
    const r = flowCast(d, OPTS);
    const L = d.close.length - 1;
    for (let k = 0; k < 5; k++) expect(r.cone[k][0]).toBeCloseTo(d.close[L], 9);
    for (let h = 1; h <= 12; h++) {
      expect(r.cone[0][h]).toBeLessThanOrEqual(r.cone[2][h]);
      expect(r.cone[2][h]).toBeLessThanOrEqual(r.cone[4][h]);
    }
    expect(r.cone[4][12] - r.cone[0][12]).toBeGreaterThan(r.cone[4][1] - r.cone[0][1]);
  });
});

describe('FlowCast live updates', () => {
  it('a forming-bar tick reuses the fits and matches a full recompute', async () => {
    const { flowCastLive } = await import('../src/indicators/flowCast');
    const d = market(3000, 1, 9);
    flowCastLive(d, OPTS);
    const L = d.close.length - 1;
    const tick = { ...d, close: d.close.slice(), high: d.high.slice() };
    tick.close[L] += 0.7;
    tick.high[L] = Math.max(tick.high[L], tick.close[L]);
    const t = performance.now();
    const live = flowCastLive(tick, OPTS);
    const ms = performance.now() - t;
    const fresh = flowCast(tick, OPTS);
    expect(live.p[L]).toBeCloseTo(fresh.p[L], 6);
    expect(live.cone[2][12]).toBeCloseTo(fresh.cone[2][12], 4);
    expect(ms).toBeLessThan(150);
  });
});

describe('FlowCast institutional target', () => {
  it('scores how often the pool the flow points at is reached, and draws a path ending there', async () => {
    const { FLOWCAST } = await import('../src/indicators/flowCast');
    const r = flowCast(market(3000, 1, 7), OPTS);
    expect(r.stats.tgtN).toBeGreaterThan(500);
    expect(r.stats.tgtHits).toBeGreaterThan(r.stats.oppHits);
    const d = market(3000, 1, 7);
    const inp = Object.fromEntries(FLOWCAST.inputs.map((x) => [x.id, x.default])) as Record<string, string | number | boolean>;
    const out = FLOWCAST.compute(d, { ...inp, horizon: 50 });
    const L = d.close.length - 1;
    expect(out._path).toHaveLength(51);
    expect(out._path[0]).toBeCloseTo(d.close[L], 9);
    expect(out._path[50]).toBeCloseTo(out._tgt[3], 9);
    expect(out._tgt[4] > 0 ? out._tgt[3] > d.close[L] : out._tgt[3] < d.close[L]).toBe(true);
    // Ghost candles: real shapes around the path, ending on it; opens join the previous close; wicks contain the body.
    expect(out._gC).toHaveLength(51);
    expect(out._gC[50]).toBeCloseTo(out._path[50], 9);
    const ups = out._gC.slice(1).filter((x: number, k: number) => x > out._gO[k + 1]).length;
    expect(ups).toBeGreaterThan(5);
    expect(ups).toBeLessThan(45);
    for (let h = 1; h <= 50; h++) {
      expect(out._gO[h]).toBeCloseTo(h === 1 ? d.close[L] : out._gC[h - 1], 9);
      expect(out._gH[h]).toBeGreaterThanOrEqual(Math.max(out._gO[h], out._gC[h]));
      expect(out._gL[h]).toBeLessThanOrEqual(Math.min(out._gO[h], out._gC[h]));
    }
    const wicks = out._gH.slice(1).map((x: number, k: number) => x - out._gL[k + 1]);
    expect(Math.max(...wicks) / Math.min(...wicks)).toBeGreaterThan(2);
  });
});

describe('FlowCast 12 (classic)', () => {
  it('keeps the original 12-candle cone view: no ghost candles, no target path', async () => {
    const { FLOWCAST_CLASSIC } = await import('../src/indicators/flowCast');
    const d = market(2500, 1, 4);
    const inp = Object.fromEntries(FLOWCAST_CLASSIC.inputs.map((x) => [x.id, x.default])) as Record<string, string | number | boolean>;
    expect(inp.horizon).toBe(12);
    expect('ghost' in inp || 'path' in inp).toBe(false);
    const out = FLOWCAST_CLASSIC.compute(d, inp);
    expect(out._cone50).toHaveLength(13);
    expect(out._meta[11]).toBe(12);
    expect(out._meta[13]).toBe(0);
    expect(out._gC ?? out._path ?? out._tgt).toBeUndefined();
  });
});
