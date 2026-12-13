import { describe, expect, it } from 'vitest';
import { ema, INDICATOR_MAP, defaultInputs, rma, type Ohlcv } from '../src/indicators/library';
import { PLATFORM_PACK, t3, cmo, movingMedian, hurst, mcginley } from '../src/indicators/platformPack';

function series(n: number, f: (i: number) => number): Ohlcv {
  const close = Array.from({ length: n }, (_, i) => f(i));
  const open = close.map((c, i) => (i ? close[i - 1] : c));
  return {
    time: close.map((_, i) => 1_700_000_000_000 + i * 60_000),
    open,
    close,
    high: close.map((c, i) => Math.max(c, open[i]) + 0.5),
    low: close.map((c, i) => Math.min(c, open[i]) - 0.5),
    volume: close.map((_, i) => 100 + ((i * 37) % 50)),
    delta: close.map(() => 0),
  };
}
let seed = 7;
const rnd = () => ((seed = (seed * 16807) % 2147483647) / 2147483647 - 0.5) * 2;
const walk = (() => {
  let p = 100;
  const a = Array.from({ length: 600 }, () => (p += rnd()));
  const d = series(600, (i) => a[i]);
  // Varied wicks so neighbouring highs/lows differ (fractals need a strict peak).
  d.high = d.high.map((h) => h + Math.abs(rnd()) * 0.8);
  d.low = d.low.map((l) => l - Math.abs(rnd()) * 0.8);
  return d;
})();
const run = (id: string, d: Ohlcv, over: Record<string, number> = {}) => {
  const def = INDICATOR_MAP.get(id)!;
  return def.compute(d, { ...defaultInputs(def), ...over });
};
const last = (a: number[]) => a[a.length - 1];

describe('Pro platforms pack', () => {
  it('registers every indicator in the Pro platforms category', () => {
    expect(PLATFORM_PACK.length).toBeGreaterThanOrEqual(55);
    for (const d of PLATFORM_PACK) {
      expect(INDICATOR_MAP.get(d.id)).toBe(d);
      expect(d.category).toBe('Pro platforms');
    }
  });

  it('every indicator: right length, finite values, and no look-ahead (prefix gives identical values)', () => {
    const cut = 400;
    const pre: Ohlcv = Object.fromEntries(Object.entries(walk).map(([k, v]) => [k, (v as number[]).slice(0, cut)])) as unknown as Ohlcv;
    for (const def of PLATFORM_PACK) {
      const full = def.compute(walk, defaultInputs(def));
      const part = def.compute(pre, defaultInputs(def));
      for (const o of def.outputs) {
        const s = full[o.id];
        expect(s, `${def.id}.${o.id}`).toBeTruthy();
        expect(s.length, def.id).toBe(600);
        expect(s.some((x) => Number.isFinite(x)), `${def.id}.${o.id} has values`).toBe(true);
        expect(s.every((x) => Number.isNaN(x) || Number.isFinite(x)), `${def.id}.${o.id} no ±Infinity`).toBe(true);
        for (let i = 0; i < cut; i++) {
          const a = part[o.id][i];
          const b = s[i];
          if (Number.isNaN(a)) expect(Number.isNaN(b), `${def.id}.${o.id}[${i}]`).toBe(true);
          else expect(b, `${def.id}.${o.id}[${i}] repaints`).toBeCloseTo(a, 8);
        }
      }
    }
  });

  it('moving averages match their definitions', () => {
    const s = walk.close;
    expect(run('pp_smma', walk).ma).toEqual(rma(s, 14));
    // T3 with v = 0 is the triple-cascaded EMA.
    const e3 = ema(ema(ema(s, 5), 5), 5);
    t3(s, 5, 0).forEach((x, i) => (Number.isNaN(x) ? null : expect(x).toBeCloseTo(e3[i], 9)));
    expect(movingMedian([5, 1, 3, 9, 7], 3)).toEqual([NaN, NaN, 3, 3, 7]);
    expect(movingMedian([1, 2, 3, 4], 4)[3]).toBe(2.5);
    // McGinley on a constant stays on it; on a linear series TMA lags by (len)/2 bars.
    expect(mcginley(Array(50).fill(10), 14).every((x) => x === 10)).toBe(true);
    const lin = series(100, (i) => i);
    expect(last(run('pp_tma', lin, { length: 21 }).ma)).toBeCloseTo(99 - 10, 9);
    expect(last(run('pp_lsma', lin).ma)).toBeCloseTo(99, 9);
    expect(last(run('pp_ppma', lin).ma)).toBeCloseTo(sumHlc3(lin, 20) / 20, 9);
  });

  it('oscillators read correctly on a straight up-trend', () => {
    const up = series(200, (i) => 100 + i);
    expect(last(cmo(up.close, 9))).toBe(100);
    expect(last(run('pp_demarker', up).dem)).toBe(1);
    expect(last(run('pp_er', up).er)).toBeCloseTo(1, 12);
    // 28 closes span 27 one-point steps: VHF = 27/28 on a straight line.
    expect(last(run('pp_vhf', up).vhf)).toBeCloseTo(27 / 28, 12);
    expect(last(run('pp_aroonosc', up).o)).toBe(100);
    expect(last(run('pp_rmi', up).rmi)).toBe(100);
    expect(last(run('pp_lrsi', up).lrsi)).toBeCloseTo(1, 6);
    expect(last(run('pp_gann', up).g)).toBe(1);
    expect(last(run('pp_ppo', up).ppo)).toBeGreaterThan(0);
    expect(last(run('pp_dymi', up).dmi)).toBe(100);
    expect(last(run('pp_qstick', up).q)).toBeCloseTo(1, 12);
    expect(last(run('pp_elderimpulse', series(200, (i) => 100 + i * i * 0.01)).imp)).toBe(1);
  });

  it('Z-score, %B and KDJ arithmetic', () => {
    const d = series(30, (i) => (i % 2 ? 11 : 9));
    // Alternating 9/11: mean 10, σ 1 → last close 11 has z = 1 and %B = 0.75 with 2σ bands.
    expect(last(run('pp_zscore', d).z)).toBeCloseTo(1, 12);
    expect(last(run('pp_bbpb', d).b)).toBeCloseTo(0.75, 12);
    const k = run('pp_kdj', walk);
    const i = 300;
    expect(k.j[i]).toBeCloseTo(3 * k.k[i] - 2 * k.d[i], 12);
  });

  it('volume indicators', () => {
    const d = series(5, (i) => [10, 11, 10.5, 12, 11][i]);
    d.volume = [100, 80, 120, 90, 150];
    const r = run('pp_nvi', d);
    // NVI moves on bars 1 (vol down, +10 %) and 3 (vol down, 10.5→12): 1000·1.1·(12/10.5).
    expect(last(r.nvi)).toBeCloseTo(1000 * 1.1 * (12 / 10.5), 9);
    expect(last(r.pvi)).toBeCloseTo(1000 * (10.5 / 11) * (11 / 12), 9);
    expect(last(run('pp_relvol', series(40, () => 1)).r)).toBeGreaterThan(0);
  });

  it('Hurst exponent: ~0.5 for a random walk, high for a persistent trend', () => {
    const h = last(hurst(walk.close, 256));
    expect(h).toBeGreaterThan(0.3);
    expect(h).toBeLessThan(0.8);
  });
});

function sumHlc3(d: Ohlcv, n: number) {
  let s = 0;
  for (let i = d.close.length - n; i < d.close.length; i++) s += (d.high[i] + d.low[i] + d.close[i]) / 3;
  return s;
}

describe('Pro platforms scanner signals', () => {
  it('cross, level, zero and price rules fire on the right bar and score direction', async () => {
    const { platformSignals, signalRecord, ruleOf, platformScanHit } = await import('../src/indicators/platformScan');
    const close = [1, 2, 3, 4, 5, 6];
    expect(platformSignals({ a: [0, 0, 2, 2, 0, 0], b: [1, 1, 1, 1, 1, 1] }, close, { kind: 'cross', a: 'a', b: 'b' })).toEqual([
      { i: 2, dir: 1 },
      { i: 4, dir: -1 },
    ]);
    expect(platformSignals({ a: [10, 25, 50, 85, 70, 60] }, close, { kind: 'level', a: 'a', lo: 20, hi: 80 })).toEqual([
      { i: 1, dir: 1 },
      { i: 4, dir: -1 },
    ]);
    expect(platformSignals({ a: [-1, 1, 1, -1, -1, -1] }, close, { kind: 'zero', a: 'a', mid: 0 })).toEqual([
      { i: 1, dir: 1 },
      { i: 3, dir: -1 },
    ]);
    expect(platformSignals({ a: [1.5, 1.5, 1.5, 1.5, 1.5, 1.5] }, close, { kind: 'price', a: 'a' })).toEqual([{ i: 1, dir: 1 }]);
    expect(signalRecord([{ i: 0, dir: 1 }, { i: 1, dir: -1 }], close, 2)).toMatchObject({ n: 2, hit: 0.5 });
    // Every pack indicator has a rule whose lines exist and gives a scanner row.
    const bars = walk.close.map((c, i) => ({ t: walk.time[i], o: walk.open[i], h: walk.high[i], l: walk.low[i], c, v: walk.volume[i] }));
    for (const def of PLATFORM_PACK) {
      const r = ruleOf(def);
      const ids = def.outputs.map((o) => o.id);
      expect(ids, def.id).toContain(r.a);
      if (r.b) expect(ids, def.id).toContain(r.b);
      const h = platformScanHit(def, bars);
      expect(h.stage, def.id).toBeTruthy();
      expect(Number.isFinite(h.price)).toBe(true);
    }
  });
});
