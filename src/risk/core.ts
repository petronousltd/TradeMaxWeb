/**
 * Portfolio risk maths shared by the Option and Coin risk desks — the measures bank / hedge-fund risk systems report:
 *   • Historical-simulation VaR and Expected Shortfall (ES 97.5 % is the Basel FRTB capital measure).
 *   • Parametric (normal) and Cornish-Fisher (skew / kurtosis adjusted) VaR.
 *   • Euler component VaR: each position's additive share of portfolio VaR (Σ components = total).
 *   • EWMA (RiskMetrics λ = 0.94) covariance.
 *   • Position sizing: Kelly (capped), volatility-target and max-loss sizing.
 * Conventions: P&L arrays are profit (+) / loss (−) in currency; every VaR / ES returned is a positive loss amount.
 */
import { covarianceMatrix } from '../quant/stats';
import { normInv } from '../report/optimizer';

export { normInv };

/** p-quantile of an ascending-sorted array, linear interpolation between order statistics (Hyndman–Fan type 7). */
export function quantileSorted(sorted: readonly number[], p: number): number {
  const n = sorted.length;
  if (!n) return NaN;
  const h = (n - 1) * Math.min(1, Math.max(0, p));
  const lo = Math.floor(h);
  const hi = Math.ceil(h);
  return sorted[lo] + (h - lo) * (sorted[hi] - sorted[lo]);
}

export interface TailRisk {
  /** Value at Risk at `conf` (positive loss). */
  var: number;
  /** Expected Shortfall: mean loss in the worst (1 − conf) share of outcomes (positive). */
  es: number;
  /** Scenarios used. */
  n: number;
}

/** Historical-simulation VaR / ES from a P&L sample (profit +). */
export function historicalTail(pnl: readonly number[], conf: number): TailRisk {
  const xs = pnl.filter(Number.isFinite).sort((a, b) => a - b);
  if (!xs.length) return { var: NaN, es: NaN, n: 0 };
  const q = quantileSorted(xs, 1 - conf);
  const k = Math.max(1, Math.ceil(xs.length * (1 - conf) - 1e-9));
  let s = 0;
  for (let i = 0; i < k; i++) s += xs[i];
  return { var: Math.max(0, -q), es: Math.max(0, -s / k), n: xs.length };
}

export interface Moments {
  mean: number;
  sd: number;
  /** Sample skewness. */
  skew: number;
  /** Excess kurtosis (0 for a normal). */
  exKurt: number;
}

export function moments(x: readonly number[]): Moments {
  const xs = x.filter(Number.isFinite);
  const n = xs.length;
  if (n < 2) return { mean: xs[0] ?? NaN, sd: NaN, skew: NaN, exKurt: NaN };
  const m = xs.reduce((a, b) => a + b, 0) / n;
  let m2 = 0;
  let m3 = 0;
  let m4 = 0;
  for (const v of xs) {
    const d = v - m;
    m2 += d * d;
    m3 += d * d * d;
    m4 += d * d * d * d;
  }
  const pop2 = m2 / n;
  return { mean: m, sd: Math.sqrt(m2 / (n - 1)), skew: pop2 > 0 ? m3 / n / pop2 ** 1.5 : 0, exKurt: pop2 > 0 ? m4 / n / pop2 ** 2 - 3 : 0 };
}

/** Normal VaR / ES for a P&L with mean `mu` and s.d. `sigma` (positive losses). */
export function parametricTail(mu: number, sigma: number, conf: number): { var: number; es: number } {
  const z = normInv(conf);
  const pdf = Math.exp((-z * z) / 2) / Math.sqrt(2 * Math.PI);
  return { var: Math.max(0, z * sigma - mu), es: Math.max(0, (sigma * pdf) / (1 - conf) - mu) };
}

/** Cornish-Fisher VaR: the normal quantile corrected for skew and excess kurtosis (fat tails). */
export function cornishFisherVar(m: Moments, conf: number): number {
  const z = normInv(1 - conf); // left tail, negative
  const s = Number.isFinite(m.skew) ? m.skew : 0;
  const k = Number.isFinite(m.exKurt) ? m.exKurt : 0;
  const zcf = z + ((z * z - 1) * s) / 6 + ((z ** 3 - 3 * z) * k) / 24 - ((2 * z ** 3 - 5 * z) * s * s) / 36;
  return Math.max(0, -(m.mean + zcf * m.sd));
}

/** EWMA covariance (RiskMetrics): Σ_t = λΣ_{t−1} + (1−λ) r_t r_tᵀ, seeded with the sample covariance of the first `seed` rows. */
export function ewmaCovariance(cols: readonly number[][], lambda = 0.94, seed = 20): number[][] {
  const k = cols.length;
  const n = cols[0]?.length ?? 0;
  if (!k || n < 2) return [];
  const s0 = Math.min(n, Math.max(2, seed));
  const cov = covarianceMatrix(cols.map((c) => c.slice(0, s0)));
  for (let t = s0; t < n; t++)
    for (let i = 0; i < k; i++)
      for (let j = 0; j <= i; j++) {
        const v = lambda * cov[i][j] + (1 - lambda) * cols[i][t] * cols[j][t];
        cov[i][j] = v;
        cov[j][i] = v;
      }
  return cov;
}

export interface ComponentRisk {
  /** Portfolio P&L s.d. for the covariance's horizon (currency). */
  sigma: number;
  /** Portfolio VaR at conf (normal, positive). */
  var: number;
  /** Per position: marginal VaR (∂VaR/∂w) and component VaR (w · marginal); components sum to `var`. */
  marginal: number[];
  component: number[];
}

/**
 * Euler allocation of normal VaR for exposures `w` (currency, signed) and a return covariance `cov`:
 * σ_p = √(wᵀΣw), marginal_i = z (Σw)_i / σ_p, component_i = w_i · marginal_i.
 */
export function componentVar(w: readonly number[], cov: readonly number[][], conf: number): ComponentRisk {
  const z = normInv(conf);
  const sw = w.map((_, i) => w.reduce((a, wj, j) => a + (cov[i]?.[j] ?? 0) * wj, 0));
  const v = w.reduce((a, wi, i) => a + wi * sw[i], 0);
  const sigma = Math.sqrt(Math.max(0, v));
  const marginal = sw.map((x) => (sigma > 0 ? (z * x) / sigma : 0));
  return { sigma, var: z * sigma, marginal, component: w.map((wi, i) => wi * marginal[i]) };
}

/**
 * Kelly fraction of capital for a bet that wins `win` per unit risked with probability p and loses `loss` per unit
 * (f* = p/loss − (1−p)/win). 0 for a negative edge; `cap` limits it (½-Kelly or less is the usual desk practice).
 */
export function kellyFraction(p: number, win: number, loss = 1, cap = 0.25): number {
  if (!(p > 0 && p < 1) || !(win > 0) || !(loss > 0)) return 0;
  return Math.max(0, Math.min(cap, p / loss - (1 - p) / win));
}

/** Notional that makes the one-period VaR at `conf` equal `budget`, given the asset's one-period return s.d. */
export function volTargetNotional(budget: number, sigmaPeriod: number, conf: number): number {
  const z = normInv(conf);
  return sigmaPeriod > 0 && z > 0 ? budget / (z * sigmaPeriod) : 0;
}

/** Whole units such that hitting the stop loses at most `riskBudget` (max-loss sizing). */
export function maxLossUnits(riskBudget: number, lossPerUnit: number): number {
  return lossPerUnit > 0 && riskBudget > 0 ? Math.floor(riskBudget / lossPerUnit + 1e-9) : 0;
}

/** Log returns of a price series (non-positive prices skipped). */
export function logReturns(px: readonly number[]): number[] {
  const out: number[] = [];
  for (let i = 1; i < px.length; i++) if (px[i] > 0 && px[i - 1] > 0) out.push(Math.log(px[i] / px[i - 1]));
  return out;
}

/** Aligns {t, close} series on their common timestamps: one log-return column per series (oldest first). */
export function alignedReturns(series: ReadonlyArray<ReadonlyArray<{ t: number; close: number }>>): { t: number[]; cols: number[][] } {
  if (!series.length) return { t: [], cols: [] };
  const maps = series.map((s) => new Map(s.filter((b) => b.close > 0).map((b) => [b.t, b.close])));
  const ts = [...maps[0].keys()].filter((t) => maps.every((m) => m.has(t))).sort((a, b) => a - b);
  return { t: ts.slice(1), cols: maps.map((m) => logReturns(ts.map((t) => m.get(t)!))) };
}

/** OLS beta of `y` on `x`; NaN with fewer than 10 pairs. */
export function beta(y: readonly number[], x: readonly number[]): number {
  const n = Math.min(y.length, x.length);
  if (n < 10) return NaN;
  let mx = 0;
  let my = 0;
  for (let i = 0; i < n; i++) (mx += x[i]), (my += y[i]);
  mx /= n;
  my /= n;
  let sxy = 0;
  let sxx = 0;
  for (let i = 0; i < n; i++) (sxy += (x[i] - mx) * (y[i] - my)), (sxx += (x[i] - mx) ** 2);
  return sxx > 0 ? sxy / sxx : NaN;
}
