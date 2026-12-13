import { describe, expect, it } from 'vitest';
import { alignCandles, alignFunding, sliceAligned } from '../src/quant/data';
import {
  applyVolTarget,
  defaults,
  ercWeights,
  insufficient,
  neutralize,
  Params,
  quantileWeights,
  riskContributions,
  scanPairs,
  STRATEGIES,
  strategyById,
} from '../src/quant/strategies';
import { covarianceMatrix } from '../src/quant/stats';
import { syntheticPanel } from './quantFixtures';

/** Parameter overrides so every strategy is active within the synthetic panel. */
const OVERRIDES: Record<string, Params> = {
  pairs: { formation: 90, reform: 15, entry: 1.5, pMax: 0.2 },
  leadlag: { window: 60, zMin: 1.5 },
  seasonality: { minObs: 4, tMin: 0.3 },
  brentwti: { window: 20, entry: 1.5 },
  crack: { window: 20, entry: 1.5 },
};

describe('quant strategies: no look-ahead', () => {
  const full = syntheticPanel(320, 7);
  const cut = 230;
  const part = sliceAligned(full, 0, cut);

  for (const def of STRATEGIES) {
    it(`${def.id}: weights up to t are unchanged when future rows are appended`, () => {
      const p = { ...defaults(def), ...(OVERRIDES[def.id] ?? {}) };
      expect(insufficient(def, full, p)).toBeUndefined();
      const wf = def.run(full, p);
      const wp = def.run(part, p);
      expect(wf.length).toBe(full.times.length);
      expect(wp.length).toBe(cut);
      for (let t = 0; t < cut; t++) for (let j = 0; j < full.assets.length; j++) expect(wp[t][j]).toBeCloseTo(wf[t][j], 12);
      // Not vacuous: the strategy takes some position.
      const active = wf.some((row) => row.some((x) => Math.abs(x) > 1e-9));
      expect(active).toBe(true);
      for (const row of wf) for (const x of row) expect(Number.isFinite(x)).toBe(true);
    });
  }

  it('vol-target overlay is causal too', () => {
    const def = strategyById('tsmom')!;
    const a = applyVolTarget(def.run(full, defaults(def)), full, 0.1, 20, 3);
    const b = applyVolTarget(def.run(part, defaults(def)), part, 0.1, 20, 3);
    for (let t = 0; t < cut; t++) for (let j = 0; j < full.assets.length; j++) expect(b[t][j]).toBeCloseTo(a[t][j], 12);
  });
});

describe('quant strategies: building blocks', () => {
  it('quantile weights are dollar-neutral with gross 1', () => {
    const w = quantileWeights([5, 1, 3, 2, 4, NaN], 0.4);
    expect(w.reduce((a, x) => a + x, 0)).toBeCloseTo(0, 12);
    expect(w.reduce((a, x) => a + Math.abs(x), 0)).toBeCloseTo(1, 12);
    expect(w[0]).toBeGreaterThan(0);
    expect(w[1]).toBeLessThan(0);
    expect(w[5]).toBe(0);
  });

  it('neutralize removes dollar and beta exposure', () => {
    const beta = [0.5, 1, 1.5, 2, 0.8];
    const w = neutralize([1, -2, 0.5, 3, -1], beta);
    expect(w.reduce((a, x) => a + x, 0)).toBeCloseTo(0, 10);
    expect(w.reduce((a, x, i) => a + x * beta[i], 0)).toBeCloseTo(0, 10);
  });

  it('risk parity (ERC) equalises risk contributions', () => {
    const d = syntheticPanel(300, 3);
    const cols = d.assets.map((_, j) => d.rets.slice(1).map((r) => r[j]));
    const cov = covarianceMatrix(cols);
    const w = ercWeights(cov);
    expect(w.reduce((a, x) => a + x, 0)).toBeCloseTo(1, 10);
    for (const x of w) expect(x).toBeGreaterThan(0);
    const rc = riskContributions(w, cov);
    const avg = rc.reduce((a, x) => a + x, 0) / rc.length;
    for (const x of rc) expect(Math.abs(x - avg) / avg).toBeLessThan(1e-6);
  });

  it('risk parity strategy weights sum to 1 once warmed up', () => {
    const d = syntheticPanel(200, 4);
    const def = strategyById('riskparity')!;
    const w = def.run(d, defaults(def));
    expect(w[30].every((x) => x === 0)).toBe(true);
    expect(w[150].reduce((a, x) => a + x, 0)).toBeCloseTo(1, 8);
  });

  it('pairs scanner ranks the planted cointegrated pairs first', () => {
    const d = syntheticPanel(320, 7);
    const rows = scanPairs(d, 200);
    const top = rows.slice(0, 4).map((r) => `${r.a}|${r.b}`);
    expect(top).toContain('BTC|ETH');
    expect(top).toContain('xyz:CL|xyz:HO');
    expect(rows.find((r) => r.a === 'xyz:BRENTOIL' && r.b === 'xyz:CL')!.cointegrated).toBe(true);
    const btcEth = rows.find((r) => r.a === 'BTC' && r.b === 'ETH')!;
    expect(btcEth.cointegrated).toBe(true);
    expect(btcEth.halfLife).toBeLessThan(30);
  });

  it('funding carry is long the most negative funding and short the most positive', () => {
    const d = syntheticPanel(120, 7);
    const def = strategyById('carry')!;
    const w = def.run(d, { lookback: 5, quantile: 0.25 });
    const t = 100;
    const avg = d.assets.map((_, j) => d.funding!.slice(t - 4, t + 1).reduce((a, r) => a + r[j], 0));
    const lo = avg.indexOf(Math.min(...avg));
    const hi = avg.indexOf(Math.max(...avg));
    expect(w[t][lo]).toBeGreaterThan(0);
    expect(w[t][hi]).toBeLessThan(0);
  });

  it('carry skips assets whose funding history failed to load', () => {
    const d = syntheticPanel(120, 7);
    const fundingOk = d.assets.map((_, j) => j !== 0 && j !== 11);
    const w = strategyById('carry')!.run({ ...d, fundingOk }, { lookback: 5, quantile: 0.4 });
    for (const row of w) {
      expect(row[0]).toBe(0);
      expect(row[11]).toBe(0);
    }
  });

  it('FX carry proxy only trades FX assets', () => {
    const d = syntheticPanel(120, 7);
    const w = strategyById('fxcarry')!.run(d, { lookback: 5 });
    for (const row of w) row.forEach((x, j) => (d.cls[j] !== 'fx' ? expect(x).toBe(0) : undefined));
  });

  it('insufficient-data messages', () => {
    const d = syntheticPanel(120, 7);
    const sub = { ...d, assets: d.assets.slice(0, 3) };
    expect(insufficient(strategyById('brentwti')!, sub)).toMatch(/Missing/);
    expect(insufficient(strategyById('carry')!, { ...d, funding: undefined })).toMatch(/Funding/);
    expect(insufficient(strategyById('tsmom')!, null)).toMatch(/No aligned/);
  });
});

describe('quant data: alignment', () => {
  const asset = (coin: string) => ({ coin, label: coin, cls: 'crypto' as const });
  const day = 86_400_000;
  const series = (start: number, n: number, skip: number[] = []) =>
    Array.from({ length: n }, (_, i) => ({ t: (start + i) * day, c: 100 + i })).filter((_, i) => !skip.includes(i));

  it('aligns on common timestamps, forward-fills short gaps and drops short assets', () => {
    const r = alignCandles(
      [
        { asset: asset('A'), candles: series(0, 100) },
        { asset: asset('B'), candles: series(10, 90, [20, 21]) },
        { asset: asset('C'), candles: series(0, 100) },
        { asset: asset('D'), candles: series(95, 5) },
      ],
      '1d',
      { minBars: 30 },
    );
    expect(r.data).not.toBeNull();
    expect(r.data!.assets).toEqual(['A', 'B', 'C']);
    expect(r.data!.times[0]).toBe(10 * day);
    expect(r.data!.times.length).toBe(90);
    // gap at B's index 20/21 (day 30/31) is forward-filled with day 29's close
    const k = r.data!.times.indexOf(30 * day);
    expect(r.data!.closes[k][1]).toBe(r.data!.closes[k - 1][1]);
    expect(r.dropped.map((x) => x.coin)).toEqual(['D']);
  });

  it('drops a young listing that would cut the common history', () => {
    const r = alignCandles(
      [
        { asset: asset('A'), candles: series(0, 300) },
        { asset: asset('B'), candles: series(0, 300) },
        { asset: asset('C'), candles: series(0, 300) },
        { asset: asset('Y'), candles: series(240, 60) },
      ],
      '1d',
      { minBars: 30 },
    );
    expect(r.data!.assets).toEqual(['A', 'B', 'C']);
    expect(r.data!.times.length).toBe(300);
    expect(r.dropped[0].coin).toBe('Y');
  });

  it('returns null with too few assets', () => {
    expect(alignCandles([{ asset: asset('A'), candles: series(0, 100) }], '1d', { minBars: 30 }).data).toBeNull();
  });

  it('funding is summed into (close[t−1], close[t]] buckets (times are open times)', () => {
    const times = [0, 10, 20];
    const f = alignFunding(times, [[{ time: 5, rate: 1 }, { time: 10, rate: 2 }, { time: 15, rate: 4 }, { time: 20, rate: 8 }, { time: 25, rate: 16 }, { time: 35, rate: 32 }], undefined], 10);
    // ≤10 precedes the first bar's close; (10,20] → row 1; (20,30] → row 2; 35 is past the last close.
    expect(f.map((r) => r[0])).toEqual([0, 12, 16]);
    expect(f.map((r) => r[1])).toEqual([0, 0, 0]);
  });
});
