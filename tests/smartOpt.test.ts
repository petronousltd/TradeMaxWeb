import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { BtTrade } from '../src/report/metrics';
import type { ParamAxis } from '../src/report/paramOpt';
import {
  axisValues,
  bootstrapTrades,
  inputImportance,
  pboCscv,
  plateauScore,
  rankBy,
  cholesky,
  dailyMatrix,
  deflatedSharpe,
  encoder,
  expectedImprovement,
  fitForest,
  fitGp,
  moments,
  neighbourhood,
  rankTrials,
  realityCheck,
  rng,
  smartSearch,
  stabilityGrid,
  surrogateOf,
  tradeCostR,
  type Pt,
  type SearchMethod,
} from '../src/report/smartOpt';
import { smartJobSteps, type SmartJob } from '../src/report/smartOptJob';
import type { ReportStrategy } from '../src/report/strategies';

const DAY = 86_400_000;
const mem = new Map<string, string>();
beforeAll(() => {
  (globalThis as { localStorage?: unknown }).localStorage = {
    getItem: (k: string) => mem.get(k) ?? null,
    setItem: (k: string, v: string) => void mem.set(k, String(v)),
    removeItem: (k: string) => void mem.delete(k),
  };
});
afterAll(() => {
  delete (globalThis as { localStorage?: unknown }).localStorage;
});

/** Standard normal draws from a seeded uniform (Box–Muller). */
const gauss = (seed: number) => {
  const u = rng(seed);
  return () => Math.sqrt(-2 * Math.log(1 - u())) * Math.cos(2 * Math.PI * u());
};
const store = (k: string): ParamAxis['target'] => ({ kind: 'store', key: 'test.smartOpt', path: '', k });
const AX: ParamAxis[] = [
  { label: 'len', values: axisValues(2, 22, 1), target: store('len') },
  { label: 'mult', values: axisValues(0, 4, 0.2), target: store('mult') },
];
/** Edge of a combination: one smooth peak at len 12, mult 2. */
const edge = (a: number, b: number) => 0.3 - 0.004 * (a - 12) ** 2 - 0.08 * (b - 2) ** 2;
/** 300 trades over 300 days; the noise sequence is the same for every combination (only the edge moves). */
const NOISE = (() => {
  const g = gauss(99);
  return Array.from({ length: 300 }, () => g());
})();
const synth = (values: unknown[]): Pt[] => NOISE.map((z, d) => ({ r: edge(Number(values[0]), Number(values[1])) + z, t: d * DAY }));

describe('costs', () => {
  it('turns fees and slippage into R by the trade’s risk, plus the flat part', () => {
    // 2 sides × (0.05 % + 0.05 %) of 100 = 0.2 price units, risk 1 → 0.2R, + 0.1R flat.
    expect(tradeCostR({ entry: 100, sl: 99 }, { feePct: 0.05, slipPct: 0.05, fixedR: 0.1 })).toBeCloseTo(0.3, 10);
    // A tighter stop pays more R for the same price costs.
    expect(tradeCostR({ entry: 100, sl: 99.5 }, { feePct: 0.05, slipPct: 0.05, fixedR: 0 })).toBeCloseTo(0.4, 10);
    expect(tradeCostR({ entry: 100, sl: 100 }, { feePct: 0.05, slipPct: 0, fixedR: 0.05 })).toBeCloseTo(0.05, 10);
  });
});

describe('surrogate models', () => {
  it('Cholesky reproduces the matrix', () => {
    const A = [
      [4, 2, 0.6],
      [2, 5, 1],
      [0.6, 1, 3],
    ];
    const L = cholesky(A)!;
    for (let i = 0; i < 3; i++) for (let j = 0; j < 3; j++) expect(L[i].reduce((s, v, k) => s + v * L[j][k], 0)).toBeCloseTo(A[i][j], 10);
    expect(
      cholesky([
        [1, 2],
        [2, 1],
      ]),
    ).toBeUndefined();
  });

  it('Gaussian process interpolates and is unsure far from the data', () => {
    const X = Array.from({ length: 12 }, (_, i) => [i / 22]);
    const y = X.map(([x]) => Math.sin(6 * x));
    const gp = fitGp(X, y);
    for (let i = 0; i < X.length; i++) expect(gp.predict(X[i]).mu).toBeCloseTo(y[i], 1);
    expect(gp.predict([5.5 / 22]).mu).toBeCloseTo(Math.sin(6 * (5.5 / 22)), 1);
    // Data covers [0, 0.5]: at 1.0 the model knows much less.
    expect(gp.predict([1]).sd).toBeGreaterThan(3 * gp.predict([5.5 / 22]).sd);
  });

  it('random forest learns a step and is unsure where the trees disagree', () => {
    const X = Array.from({ length: 60 }, (_, i) => [i / 59]);
    const y = X.map(([x]) => (x < 0.5 ? 0 : 1));
    const rf = fitForest(X, y, { seed: 1 });
    expect(rf.predict([0.1]).mu).toBeLessThan(0.1);
    expect(rf.predict([0.9]).mu).toBeGreaterThan(0.9);
    expect(rf.predict([0.5]).sd).toBeGreaterThan(rf.predict([0.1]).sd);
  });

  it('expected improvement rewards a higher mean and, below the best, uncertainty', () => {
    expect(expectedImprovement(1.2, 0.1, 1)).toBeGreaterThan(expectedImprovement(1.0, 0.1, 1));
    expect(expectedImprovement(0.8, 0.5, 1)).toBeGreaterThan(expectedImprovement(0.8, 0.05, 1));
    expect(expectedImprovement(0.5, 0, 1)).toBe(0);
  });

  it('encodes numbers to [0, 1], switches 0 / 1, choices one-hot', () => {
    const enc = encoder([
      { label: 'n', values: [10, 20, 30], target: store('n') },
      { label: 'b', values: [true, false], target: store('b') },
      { label: 's', values: ['a', 'b', 'c'], target: store('s') },
    ]);
    expect(enc([20, true, 'c'])).toEqual([0.5, 1, 0, 0, 1]);
  });
});

describe('search', () => {
  const opts = (method: SearchMethod, budget = 40) => ({ method, budget, by: 'expectancy' as const, minTrades: 30, split: 0.7, from: 0, to: 300 * DAY, current: [4, 0.4], seed: 7 });

  it('the Bayesian (GP) and forest models find the peak with a fraction of the grid', () => {
    expect(AX[0].values.length * AX[1].values.length).toBe(21 * 21);
    for (const m of ['gp', 'rf'] as const) {
      const res = smartSearch(AX, synth, opts(m, 45));
      expect(res.tested).toBe(45);
      const best = rankTrials(res)[0];
      expect(Math.abs(Number(best.values[0]) - 12)).toBeLessThanOrEqual(3);
      expect(Math.abs(Number(best.values[1]) - 2)).toBeLessThanOrEqual(0.6);
      expect(res.rows.filter((r) => r.via === 'model').length).toBeGreaterThan(20);
      // The best-so-far line never goes down.
      for (let i = 1; i < res.trace.length; i++) expect(res.trace[i]).toBeGreaterThanOrEqual(res.trace[i - 1]);
    }
  });

  it('the model beats random search with the same budget (median over seeds)', () => {
    const gap = (v: unknown[]) => edge(12, 2) - edge(Number(v[0]), Number(v[1]));
    const run = (m: SearchMethod, seed: number) => gap(rankTrials(smartSearch(AX, synth, { ...opts(m, 30), seed }))[0].values);
    const med = (xs: number[]) => xs.sort((a, b) => a - b)[Math.floor(xs.length / 2)];
    const seeds = [1, 2, 3, 4, 5];
    expect(med(seeds.map((s) => run('gp', s)))).toBeLessThanOrEqual(med(seeds.map((s) => run('random', s))));
  });

  it('the reinforcement-learning policy learns its way to the peak and never repeats a combination', () => {
    const res = smartSearch(AX, synth, opts('rl', 80));
    expect(res.tested).toBe(80);
    expect(new Set(res.rows.map((r) => JSON.stringify(r.values))).size).toBe(80);
    expect(res.rows.filter((r) => r.via === 'policy').length).toBe(79);
    const best = rankTrials(res)[0];
    expect(Math.abs(Number(best.values[0]) - 12)).toBeLessThanOrEqual(3);
    expect(Math.abs(Number(best.values[1]) - 2)).toBeLessThanOrEqual(0.6);
    // It learns: the later half of its tries scores better on average than the first half.
    const fin = res.rows.slice(1).map((r) => r.y).map((y) => (Number.isFinite(y) ? y : -1));
    const mean = (xs: number[]) => xs.reduce((x, v) => x + v, 0) / xs.length;
    expect(mean(fin.slice(40))).toBeGreaterThan(mean(fin.slice(0, 40)));
    // and it beats random search with the same budget (median over seeds).
    const gap = (v: unknown[]) => edge(12, 2) - edge(Number(v[0]), Number(v[1]));
    const run = (m: SearchMethod, seed: number) => gap(rankTrials(smartSearch(AX, synth, { ...opts(m, 40), seed }))[0].values);
    const med = (xs: number[]) => xs.sort((a, b) => a - b)[Math.floor(xs.length / 2)];
    const seeds = [1, 2, 3, 4, 5];
    expect(med(seeds.map((x) => run('rl', x)))).toBeLessThanOrEqual(med(seeds.map((x) => run('random', x))));
  });

  it('splits in-sample / out-of-sample at the split and tries the current settings first', () => {
    const res = smartSearch(AX, synth, opts('random', 10));
    expect(res.splitAt).toBe(0.7 * 300 * DAY);
    expect(res.rows[0].current).toBe(true);
    expect(res.rows[0].values).toEqual([4, 0.4]);
    for (const r of res.rows) {
      expect(r.is.n).toBe(210);
      expect(r.oos.n).toBe(90);
      expect(r.is.n + r.oos.n).toBe(r.all.n);
      expect(r.pts.every((p, i) => i === 0 || p.t >= r.pts[i - 1].t)).toBe(true);
      // Out-of-sample trades are never in the in-sample stats.
      expect(r.pts.filter((p) => p.t >= res.splitAt).length).toBe(r.oos.n);
    }
    expect(new Set(res.rows.map((r) => JSON.stringify(r.values))).size).toBe(res.rows.length);
  });

  it('never ranks combinations under the minimum trade count', () => {
    // len < 8 trades only every 10th day: 21 in-sample trades, under 30.
    const sparse = (v: unknown[]) => synth(v).filter((_, i) => Number(v[0]) >= 8 || i % 10 === 0);
    const res = smartSearch(AX, sparse, { ...opts('grid', 200), minTrades: 30 });
    const thin = res.rows.filter((r) => Number(r.values[0]) < 8);
    expect(thin.length).toBeGreaterThan(0);
    for (const r of thin) expect(r.y).toBe(-Infinity);
    expect(rankTrials(res).every((r) => r.is.n >= 30)).toBe(true);
  });

  it('grid search covers the whole space when the budget allows', () => {
    const small: ParamAxis[] = [
      { label: 'a', values: [1, 2, 3], target: store('a') },
      { label: 'b', values: [true, false], target: store('b') },
    ];
    const res = smartSearch(small, () => [{ r: 1, t: 0 }], { ...opts('grid', 100), current: [2, true], minTrades: 1 });
    expect(res.tested).toBe(6);
  });
});

describe('multiple-testing corrections', () => {
  it('moments of a known sample', () => {
    const m = moments([1, 2, 3, 4, 5]);
    expect(m.mean).toBe(3);
    expect(m.sd).toBeCloseTo(Math.sqrt(2.5), 10);
    expect(m.skew).toBeCloseTo(0, 10);
    expect(m.kurt).toBeCloseTo(1.7, 10);
  });

  it('deflated Sharpe: the best of many noise rules fails, a real edge passes', () => {
    // 200 rules with no edge, 150 trades each: the luckiest looks good on its own.
    const rules = Array.from({ length: 200 }, (_, k) => {
      const g = gauss(1000 + k);
      return Array.from({ length: 150 }, () => g());
    });
    const srs = rules.map((r) => moments(r).mean / moments(r).sd);
    const bestIdx = srs.indexOf(Math.max(...srs));
    const luck = deflatedSharpe(rules[bestIdx], srs);
    expect(luck.psr).toBeGreaterThan(0.9);
    expect(luck.dsr).toBeLessThan(0.95);
    expect(luck.sr0).toBeGreaterThan(0.1);
    const g = gauss(5);
    const real = Array.from({ length: 400 }, () => 0.4 + g());
    expect(deflatedSharpe(real, srs).dsr).toBeGreaterThan(0.95);
    // One trial: nothing to deflate.
    expect(deflatedSharpe(real, [0.4]).sr0).toBe(0);
  });

  it("White's Reality Check: noise rules are not significant, a strong rule is", () => {
    const noise = Array.from({ length: 30 }, (_, k) => {
      const g = gauss(2000 + k);
      return Array.from({ length: 250 }, () => g());
    });
    expect(realityCheck(noise, { boots: 300 }).p).toBeGreaterThan(0.05);
    const g = gauss(7);
    const strong = [...noise, Array.from({ length: 250 }, () => 0.5 + g())];
    expect(realityCheck(strong, { boots: 300 }).p).toBeLessThan(0.05);
  });

  it('daily matrix aligns rows by day (0 on days without trades)', () => {
    const m = dailyMatrix(
      [
        {
          pts: [
            { r: 1, t: 0 },
            { r: 2, t: DAY / 2 },
            { r: -1, t: 2 * DAY + 5 },
          ],
        },
      ],
      0,
      3 * DAY,
    );
    expect(m).toEqual([[3, 0, -1]]);
  });
});

describe('stability', () => {
  const base = { by: 'expectancy' as const, minTrades: 30, split: 0.7, from: 0, to: 300 * DAY };
  it('a smooth peak is a plateau; the heatmap marks tested and estimated cells', () => {
    const res = smartSearch(AX, synth, { ...base, method: 'grid', budget: 500, current: [12, 2] });
    const best = rankTrials(res)[0];
    const nb = neighbourhood(res, best);
    expect(nb.n).toBe(8);
    expect(nb.keep).toBeGreaterThan(0.8);
    const g = stabilityGrid(res, 0, 1);
    expect(g.xs.length).toBe(21);
    expect(g.cell.flat().every((v) => v !== undefined)).toBe(true);
    // Sparse search + model: untried cells are the model's estimates, tried ones are backtests.
    const sparse = smartSearch(AX, synth, { ...base, method: 'rf', budget: 25, current: [4, 0.4] });
    const g2 = stabilityGrid(sparse, 0, 1, surrogateOf(sparse));
    expect(g2.est.flat().filter(Boolean).length).toBe(21 * 21 - g2.tested.flat().filter((n) => n > 0).length);
    expect(g2.cell.flat().every((v) => v !== undefined)).toBe(true);
  });

  it('a lone spike is not a plateau', () => {
    const spike = (v: unknown[]) => NOISE.map((z, d) => ({ r: (Number(v[0]) === 12 && Number(v[1]) === 2 ? 1 : -0.2) + 0.1 * z, t: d * DAY }));
    const res = smartSearch(AX, spike, { ...base, method: 'grid', budget: 500, current: [12, 2] });
    const nb = neighbourhood(res, rankTrials(res)[0]);
    expect(nb.keep).toBeLessThan(0);
    expect(nb.positive).toBe(0);
  });

  it('axis values stay on the step and widen it by whole multiples past the cap', () => {
    expect(axisValues(5, 20, 5)).toEqual([5, 10, 15, 20]);
    expect(axisValues(0.1, 0.5, 0.1)).toEqual([0.1, 0.2, 0.3, 0.4, 0.5]);
    const wide = axisValues(1, 200, 1, 40);
    expect(wide.length).toBeLessThanOrEqual(40);
    expect(wide.every((v) => Number.isInteger(v))).toBe(true);
  });
});

describe('optimizer job (the worker’s code)', () => {
  it('runs the strategy with each combination, takes costs off, restores storage, and adds the checks', () => {
    mem.set('test.smartOpt', JSON.stringify({ len: 6, mult: 1, keep: 'x' }));
    const st = {
      id: 'fake',
      name: 'Fake',
      run: () => {
        const p = JSON.parse(localStorage.getItem('test.smartOpt') ?? '{}') as { len: number; mult: number };
        return NOISE.map((z, d): BtTrade => ({ symbol: 'X', venue: 'V', dir: 1, entry: 100, sl: 99, r: edge(p.len, p.mult) + z, how: 'target', tFill: d * DAY, tExit: d * DAY + 1 }));
      },
    } as unknown as ReportStrategy;
    const job: SmartJob = {
      strategyId: 'fake',
      axes: AX,
      markets: [{ bars: [], symbol: 'X', venue: 'V', tf: 60_000 }],
      opts: { method: 'gp', budget: 20, by: 'sharpe', minTrades: 30, split: 0.7, from: 0, to: 300 * DAY, current: [6, 1] },
      costs: { feePct: 0.05, slipPct: 0, fixedR: 0 },
      folds: 3,
      boots: 100,
    };
    const g = smartJobSteps(job, [st]);
    let x = g.next();
    let steps = 0;
    while (!x.done) {
      steps++;
      x = g.next();
    }
    const out = x.value;
    expect(steps).toBeGreaterThanOrEqual(20);
    expect(JSON.parse(mem.get('test.smartOpt')!)).toEqual({ len: 6, mult: 1, keep: 'x' });
    const cur = out.res.rows[0];
    // 2 × 0.05 % of 100 over a 1-point risk = 0.1R a trade, 300 trades.
    expect(cur.grossR - cur.all.sumR).toBeCloseTo(0.1 * 300, 6);
    expect(out.dsr?.trials).toBe(20);
    expect(out.rc?.rules).toBe(20);
    expect(out.wf?.wfR.length).toBe(3);
    expect(out.errors).toEqual([]);
    expect(out.pbo?.splits).toBe(70);
    expect(out.boot?.runs).toBe(1000);
    expect(out.importance?.length).toBe(2);
    expect(out.sim).toBeUndefined();
  });
});

describe('advanced checks', () => {
  const base = { by: 'expectancy' as const, minTrades: 30, split: 0.7, from: 0, to: 300 * DAY };

  it('PBO: noise rules overfit about half the time, a real edge rarely', () => {
    const noise = Array.from({ length: 40 }, (_, k) => {
      const g = gauss(3000 + k);
      return Array.from({ length: 320 }, () => g());
    });
    const pn = pboCscv(noise, 8);
    expect(pn.splits).toBe(70);
    expect(pn.pbo).toBeGreaterThan(0.25);
    const g = gauss(11);
    const withEdge = [...noise, Array.from({ length: 320 }, () => 0.6 + g())];
    expect(pboCscv(withEdge, 8).pbo).toBeLessThan(0.1);
    expect(Number.isNaN(pboCscv([[1, 2, 3]], 8).pbo)).toBe(true);
  });

  it('plateau pick prefers a broad region over a lone spike', () => {
    // A tall spike at (4, 0.4) and a broad, lower hill at (16, 3).
    const r = (v: unknown[]) => {
      const a = Number(v[0]);
      const b = Number(v[1]);
      const spike = a === 4 && b === 0.4 ? 0.6 : -0.3;
      const hill = 0.35 - 0.01 * (a - 16) ** 2 - 0.1 * (b - 3) ** 2;
      return Math.max(spike, hill);
    };
    const res = smartSearch(AX, (v) => NOISE.map((z, d) => ({ r: r(v) + 0.2 * z, t: d * DAY })), { ...base, method: 'grid', budget: 500, current: [10, 1] });
    expect(rankBy(res, 'peak')[0].values).toEqual([4, 0.4]);
    const robust = rankBy(res, 'plateau')[0];
    expect(Math.abs(Number(robust.values[0]) - 16)).toBeLessThanOrEqual(1);
    expect(plateauScore(res, robust)).toBeGreaterThan(plateauScore(res, rankBy(res, 'peak')[0]));
  });

  it('ML importance finds the input that drives the score', () => {
    const only = (v: unknown[]) => NOISE.map((z, d) => ({ r: 0.3 - 0.01 * (Number(v[0]) - 12) ** 2 + 0.1 * z, t: d * DAY }));
    const res = smartSearch(AX, only, { ...base, method: 'random', budget: 80, current: [4, 0.4] });
    const imp = inputImportance(res);
    expect(imp.map((x) => x.label)).toEqual(['len', 'mult']);
    expect(imp[0].share).toBeGreaterThan(0.8);
  });

  it('Monte Carlo of trades: percentiles in order, an edge rarely loses', () => {
    const g = gauss(4);
    const rs = Array.from({ length: 200 }, () => 0.3 + g());
    const b = bootstrapTrades(rs, 500);
    expect(b.net[0]).toBeLessThanOrEqual(b.net[1]);
    expect(b.net[1]).toBeLessThanOrEqual(b.net[2]);
    expect(b.dd[0]).toBeLessThanOrEqual(b.dd[1]);
    expect(b.lossShare).toBeLessThan(0.05);
    expect(bootstrapTrades([]).runs).toBe(0);
  });

  it('sim trade: the chosen and current settings are traded on an account', () => {
    mem.set('test.smartOpt', JSON.stringify({ len: 6, mult: 1 }));
    const st = {
      id: 'fake',
      run: () => {
        const p = JSON.parse(localStorage.getItem('test.smartOpt') ?? '{}') as { len: number; mult: number };
        return NOISE.map((z, d): BtTrade => ({ symbol: 'X', venue: 'V', dir: 1, entry: 100, sl: 99, r: edge(p.len, p.mult) + 0.5 * z, how: 'target', tFill: d * DAY, tExit: d * DAY + 3_600_000 }));
      },
    } as unknown as ReportStrategy;
    const job: SmartJob = {
      strategyId: 'fake',
      axes: AX,
      markets: [{ bars: [], symbol: 'X', venue: 'V', tf: 60_000 }],
      opts: { method: 'rf', budget: 25, by: 'expectancy', minTrades: 30, split: 0.7, from: 0, to: 300 * DAY, current: [6, 1] },
      costs: { feePct: 0, slipPct: 0, fixedR: 0 },
      folds: 3,
      boots: 0,
      sim: { balance: 10_000, sizing: 'fixed', risk: 100, maxOpen: 1 },
    };
    const g = smartJobSteps(job, [st]);
    let x = g.next();
    while (!x.done) x = g.next();
    const sim = x.value.sim!;
    expect(sim.best.all.k.trades).toBe(300);
    expect(sim.best.oos.k.trades).toBe(90);
    expect(sim.best.all.k.start).toBe(10_000);
    // Fixed $100 a trade, no costs: net = 100 × the chosen row's R.
    const best = x.value.res.rows[x.value.bestIndex!];
    expect(sim.best.all.k.net).toBeCloseTo(100 * best.all.sumR, 4);
    expect(sim.current?.all.k.net).toBeCloseTo(100 * x.value.res.rows[0].all.sumR, 4);
    expect(sim.best.all.k.net).toBeGreaterThan(sim.current!.all.k.net);
    expect(sim.best.all.curve.length).toBeGreaterThan(10);
  });
});

describe('optimizer strategy list', () => {
  it('CRT Pro has inputs and every trading strategy is optimisable', async () => {
    const { REPORT_STRATEGIES } = await import('../src/report/strategies');
    const { inputsOf } = await import('../src/report/strategyInputs');
    expect(inputsOf('crt-pro')?.groups.length).toBe(1);
    const missing = REPORT_STRATEGIES.filter((x) => !x.secondaryOnly && !x.state && !(inputsOf(x.id)?.groups.length ?? 0)).map((x) => x.id);
    expect(missing).toEqual([]);
  });
});
