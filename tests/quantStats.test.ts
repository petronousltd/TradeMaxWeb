import { describe, expect, it } from 'vitest';
import {
  adfTest,
  calmar,
  correlation,
  correlationMatrix,
  crossCorrelation,
  csRank,
  engleGranger,
  ewmaVol,
  halfLife,
  hurst,
  logReturns,
  mackinnonCrit,
  maxDrawdown,
  ols,
  rollingBeta,
  rollingVol,
  sharpe,
  sortino,
  turnover,
  zscore,
} from '../src/quant/stats';
import { rng } from '../src/quant/portfolioBacktest';
import { gauss } from './quantFixtures';

function ar1(n: number, phi: number, seed: number, sigma = 1): number[] {
  const g = gauss(rng(seed));
  const x = [0];
  for (let i = 1; i < n; i++) x.push(phi * x[i - 1] + sigma * g());
  return x;
}

describe('quant stats: basics', () => {
  it('log returns and rolling / EWMA vol', () => {
    expect(logReturns([100, 110, 99])).toEqual([Math.log(1.1), Math.log(0.9)]);
    const g = gauss(rng(1));
    const r = Array.from({ length: 2000 }, () => 0.01 * g());
    const rv = rollingVol(r, 500, 365);
    expect(rv[498]).toBeNaN();
    expect(rv[1999]).toBeGreaterThan(0.01 * Math.sqrt(365) * 0.85);
    expect(rv[1999]).toBeLessThan(0.01 * Math.sqrt(365) * 1.15);
    const ev = ewmaVol(r, 0.97, 365);
    expect(ev[1999]).toBeGreaterThan(0.01 * Math.sqrt(365) * 0.6);
    expect(ev[1999]).toBeLessThan(0.01 * Math.sqrt(365) * 1.4);
  });

  it('z-score of the last point', () => {
    const z = zscore([1, 2, 3, 4, 10], 5);
    expect(z[3]).toBeNaN();
    expect(z[4]).toBeGreaterThan(1.5);
  });

  it('OLS recovers beta and intercept; rolling beta tracks it', () => {
    const g = gauss(rng(3));
    const x = Array.from({ length: 400 }, () => g());
    const y = x.map((v) => 1 + 2 * v + 0.05 * g());
    const r = ols(y, x);
    expect(r.beta).toBeCloseTo(2, 1);
    expect(r.alpha).toBeCloseTo(1, 1);
    expect(r.r2).toBeGreaterThan(0.99);
    const rb = rollingBeta(y, x, 50);
    expect(rb[48]).toBeNaN();
    expect(rb[399]).toBeCloseTo(2, 1);
  });

  it('ranks with ties', () => {
    expect(csRank([3, 1, 2, NaN, 2])).toEqual([1, 0, 0.5, NaN, 0.5]);
  });
});

describe('quant stats: unit roots & cointegration', () => {
  it('MacKinnon critical values are ordered and near the asymptotic ones', () => {
    const c = mackinnonCrit(500);
    expect(c['1%']).toBeLessThan(c['5%']);
    expect(c['5%']).toBeLessThan(c['10%']);
    expect(c['5%']).toBeCloseTo(-2.867, 2);
    expect(mackinnonCrit(500, 2)['5%']).toBeLessThan(c['5%']);
  });

  it('ADF rejects a unit root on a stationary AR(1)', () => {
    for (const seed of [11, 12, 13]) {
      const r = adfTest(ar1(500, 0.5, seed));
      expect(r.stationary).toBe(true);
      expect(r.stat).toBeLessThan(r.crit['1%']);
      expect(r.pApprox).toBeLessThan(0.05);
    }
  });

  it('ADF does not reject on a random walk', () => {
    let accepted = 0;
    for (const seed of [21, 22, 23, 24, 25]) if (!adfTest(ar1(500, 1, seed)).stationary) accepted++;
    expect(accepted).toBeGreaterThanOrEqual(4);
  });

  it('Engle-Granger finds a cointegrated pair and rejects independent walks', () => {
    const x = ar1(500, 1, 31);
    const noise = ar1(500, 0.6, 32, 0.5);
    const y = x.map((v, i) => 3 + 1.5 * v + noise[i]);
    const eg = engleGranger(y, x);
    expect(eg.cointegrated).toBe(true);
    expect(eg.beta).toBeCloseTo(1.5, 1);
    const z = ar1(500, 1, 33);
    expect(engleGranger(z, x).cointegrated).toBe(false);
  });

  it('half-life recovers the OU speed', () => {
    const phi = 0.9;
    const hl = halfLife(ar1(4000, phi, 41));
    const truth = -Math.LN2 / Math.log(phi); // ≈ 6.58 bars
    expect(Math.abs(hl - truth) / truth).toBeLessThan(0.25);
    expect(halfLife(ar1(500, 1.02, 42))).toBe(Infinity);
  });

  it('Hurst: ~0.5 for a random walk, low for a mean-reverting series', () => {
    const rw = hurst(ar1(3000, 1, 51));
    expect(rw).toBeGreaterThan(0.4);
    expect(rw).toBeLessThan(0.6);
    expect(hurst(ar1(3000, 0.3, 52))).toBeLessThan(0.25);
  });
});

describe('quant stats: correlation & performance', () => {
  it('correlation matrix and lead-lag peak', () => {
    const g = gauss(rng(61));
    const x = Array.from({ length: 1000 }, () => g());
    const y = x.map((_, i) => (i >= 2 ? 0.8 * x[i - 2] : 0) + 0.3 * g());
    const m = correlationMatrix([x, y, x]);
    expect(m[0][0]).toBe(1);
    expect(m[0][2]).toBeCloseTo(1, 6);
    const cc = crossCorrelation(x, y, 4);
    expect(cc.length).toBe(9);
    const best = cc.reduce((a, b) => (b.corr > a.corr ? b : a));
    expect(best.lag).toBe(2);
    expect(best.corr).toBeGreaterThan(0.8);
  });

  it('Sharpe, Sortino, drawdown, Calmar, turnover', () => {
    const r = [0.01, -0.005, 0.02, -0.01, 0.015];
    expect(sharpe(r, 365)).toBeGreaterThan(0);
    expect(sortino(r, 365)).toBeGreaterThan(sharpe(r, 365));
    expect(maxDrawdown([1, 1.2, 0.9, 1.3, 1.04])).toBeCloseTo(0.25, 10);
    expect(calmar([1, 1.1, 1.0, 1.2], 3)).toBeGreaterThan(0);
    expect(turnover([[0, 0], [1, 0], [0, 1]])).toBeCloseTo((0.5 + 1) / 2, 10);
  });
});

describe('quant stats: robustness', () => {
  it('maxDrawdown handles very long curves (no argument spread)', () => {
    const eq = Array.from({ length: 300_000 }, (_, i) => 100 + Math.sin(i / 1000) * 10);
    expect(maxDrawdown(eq)).toBeCloseTo(20 / 110, 3);
  });

  it('halfLife is 0 (not NaN) when the deviation is fully gone or overshot within one bar', () => {
    const alt = Array.from({ length: 50 }, (_, i) => (i % 2 ? 1 : -1) * (1 + 0.01 * i)); // λ ≈ −2
    expect(halfLife(alt)).toBe(0);
    expect(halfLife(Array.from({ length: 50 }, (_, i) => 1.05 ** i))).toBe(Infinity); // λ > 0: explosive
  });

  it('correlation / ols / zscore skip non-finite pairs like mean()', () => {
    const a = [1, 2, NaN, 4, 5, 6];
    const b = [2, 4, 6, Infinity, 10, 12];
    expect(correlation(a, b)).toBeCloseTo(1, 12);
    const r = ols(b, a);
    expect(r.beta).toBeCloseTo(2, 12);
    expect(r.alpha).toBeCloseTo(0, 12);
    expect(r.resid[2]).toBeNaN();
    expect(r.resid[3]).toBeNaN();
    const z = zscore([1, 2, 3, NaN, 5, 6], 3);
    expect(z[3]).toBeNaN();
    expect(Number.isFinite(z[4])).toBe(true);
  });
});
