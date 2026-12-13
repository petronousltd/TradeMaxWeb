/**
 * Statistics toolkit for the Strategy Lab (pure functions, no I/O).
 * Conventions: series are plain number arrays, oldest first. Rolling outputs have the same length as
 * their input and hold NaN until the window is full. Annualisation uses `periodsPerYear`. Non-finite values
 * (NaN gaps) are skipped like mean() does; paired functions skip a pair when either side is non-finite.
 */
import { minOf } from '../core/arrayStats';
import { normCdf } from '../report/metrics';

export const mean = (x: readonly number[]): number => {
  let s = 0;
  let n = 0;
  for (const v of x) if (Number.isFinite(v)) (s += v), n++;
  return n ? s / n : NaN;
};

/** Sample standard deviation (n − 1). */
export const std = (x: readonly number[]): number => {
  const m = mean(x);
  let s = 0;
  let n = 0;
  for (const v of x) if (Number.isFinite(v)) (s += (v - m) ** 2), n++;
  return n > 1 ? Math.sqrt(s / (n - 1)) : NaN;
};

export function logReturns(prices: readonly number[]): number[] {
  const out: number[] = [];
  for (let i = 1; i < prices.length; i++) out.push(prices[i] > 0 && prices[i - 1] > 0 ? Math.log(prices[i] / prices[i - 1]) : 0);
  return out;
}

export function simpleReturns(prices: readonly number[]): number[] {
  const out: number[] = [];
  for (let i = 1; i < prices.length; i++) out.push(prices[i - 1] ? prices[i] / prices[i - 1] - 1 : 0);
  return out;
}

/** Rolling sample standard deviation over `window` points (NaN until full). */
export function rollingStd(x: readonly number[], window: number): number[] {
  const out = new Array<number>(x.length).fill(NaN);
  for (let i = window - 1; i < x.length; i++) out[i] = std(x.slice(i - window + 1, i + 1));
  return out;
}

/** Rolling annualised volatility of a return series. */
export function rollingVol(rets: readonly number[], window: number, periodsPerYear = 365): number[] {
  return rollingStd(rets, window).map((v) => v * Math.sqrt(periodsPerYear));
}

/**
 * EWMA (RiskMetrics-style) annualised volatility: σ²_t = λσ²_{t−1} + (1−λ)r²_t, seeded with the
 * mean square of the first `seed` returns. NaN before the seed is complete.
 */
export function ewmaVol(rets: readonly number[], lambda = 0.94, periodsPerYear = 365, seed = 10): number[] {
  const out = new Array<number>(rets.length).fill(NaN);
  if (rets.length < seed) return out;
  let v = 0;
  for (let i = 0; i < seed; i++) v += rets[i] ** 2;
  v /= seed;
  out[seed - 1] = Math.sqrt(v * periodsPerYear);
  for (let i = seed; i < rets.length; i++) {
    v = lambda * v + (1 - lambda) * rets[i] ** 2;
    out[i] = Math.sqrt(v * periodsPerYear);
  }
  return out;
}

/** Rolling z-score of x against its own trailing mean/std (window includes the current point). */
export function zscore(x: readonly number[], window: number): number[] {
  const out = new Array<number>(x.length).fill(NaN);
  for (let i = window - 1; i < x.length; i++) {
    const w = x.slice(i - window + 1, i + 1);
    const s = std(w);
    if (!Number.isFinite(x[i]) || !Number.isFinite(s)) continue; // gap, or too few finite points in the window
    out[i] = s > 0 ? (x[i] - mean(w)) / s : 0;
  }
  return out;
}

export interface OlsResult {
  alpha: number;
  beta: number;
  r2: number;
  resid: number[];
  /** Standard error of beta. */
  seBeta: number;
}

/** Simple OLS y = α + βx + ε. Pairs with a non-finite side are skipped (their resid is NaN, index kept). */
export function ols(y: readonly number[], x: readonly number[]): OlsResult {
  const len = Math.min(y.length, x.length);
  const ok = (i: number) => Number.isFinite(x[i]) && Number.isFinite(y[i]);
  let n = 0;
  let mx = 0;
  let my = 0;
  for (let i = 0; i < len; i++) if (ok(i)) (mx += x[i]), (my += y[i]), n++;
  mx /= n;
  my /= n;
  let sxx = 0;
  let sxy = 0;
  let syy = 0;
  for (let i = 0; i < len; i++) {
    if (!ok(i)) continue;
    sxx += (x[i] - mx) ** 2;
    sxy += (x[i] - mx) * (y[i] - my);
    syy += (y[i] - my) ** 2;
  }
  const beta = sxx > 0 ? sxy / sxx : 0;
  const alpha = my - beta * mx;
  const resid: number[] = [];
  let sse = 0;
  for (let i = 0; i < len; i++) {
    if (!ok(i)) {
      resid.push(NaN);
      continue;
    }
    const e = y[i] - alpha - beta * x[i];
    resid.push(e);
    sse += e * e;
  }
  const seBeta = n > 2 && sxx > 0 ? Math.sqrt(sse / (n - 2) / sxx) : NaN;
  return { alpha, beta, r2: syy > 0 ? 1 - sse / syy : 0, resid, seBeta };
}

/** Rolling OLS beta (hedge ratio) of y on x over `window` points. */
export function rollingBeta(y: readonly number[], x: readonly number[], window: number): number[] {
  const out = new Array<number>(y.length).fill(NaN);
  for (let i = window - 1; i < y.length; i++) out[i] = ols(y.slice(i - window + 1, i + 1), x.slice(i - window + 1, i + 1)).beta;
  return out;
}

/**
 * Multiple regression y = Xb + e via normal equations (Gaussian elimination with partial pivoting).
 * Returns coefficients, their standard errors and residuals. X rows are observations.
 */
export function multiOls(y: readonly number[], X: readonly number[][]): { b: number[]; se: number[]; resid: number[] } {
  const n = y.length;
  const k = X[0]?.length ?? 0;
  const xtx = Array.from({ length: k }, () => new Array<number>(k).fill(0));
  const xty = new Array<number>(k).fill(0);
  for (let r = 0; r < n; r++) {
    const row = X[r];
    for (let i = 0; i < k; i++) {
      xty[i] += row[i] * y[r];
      for (let j = 0; j < k; j++) xtx[i][j] += row[i] * row[j];
    }
  }
  const inv = invert(xtx);
  const b = inv.map((row) => row.reduce((s, v, j) => s + v * xty[j], 0));
  const resid: number[] = [];
  let sse = 0;
  for (let r = 0; r < n; r++) {
    const e = y[r] - X[r].reduce((s, v, j) => s + v * b[j], 0);
    resid.push(e);
    sse += e * e;
  }
  const s2 = n > k ? sse / (n - k) : NaN;
  return { b, se: inv.map((row, i) => Math.sqrt(Math.max(0, row[i] * s2))), resid };
}

/** Matrix inverse (Gauss-Jordan). Singular pivots get a tiny ridge so callers never see Infinity. */
export function invert(a: readonly number[][]): number[][] {
  const n = a.length;
  const m = a.map((row, i) => [...row, ...Array.from({ length: n }, (_, j) => (i === j ? 1 : 0))]);
  for (let c = 0; c < n; c++) {
    let p = c;
    for (let r = c + 1; r < n; r++) if (Math.abs(m[r][c]) > Math.abs(m[p][c])) p = r;
    [m[c], m[p]] = [m[p], m[c]];
    let piv = m[c][c];
    if (Math.abs(piv) < 1e-12) piv = m[c][c] = 1e-12;
    for (let j = 0; j < 2 * n; j++) m[c][j] /= piv;
    for (let r = 0; r < n; r++) {
      if (r === c) continue;
      const f = m[r][c];
      if (f) for (let j = 0; j < 2 * n; j++) m[r][j] -= f * m[c][j];
    }
  }
  return m.map((row) => row.slice(n));
}

// ── Unit-root / cointegration ────────────────────────────────────────────────

export interface CriticalValues {
  '1%': number;
  '5%': number;
  '10%': number;
}

export interface AdfResult {
  /** t-statistic of γ in Δy_t = a + γ y_{t−1} + Σφ_i Δy_{t−i} + e. */
  stat: number;
  gamma: number;
  lags: number;
  nobs: number;
  crit: CriticalValues;
  /** MacKinnon (1994) asymptotic p-value from the response surface (as statsmodels' mackinnonp). */
  pApprox: number;
  /** Unit root rejected at 5% (series looks stationary). */
  stationary: boolean;
}

/**
 * MacKinnon (2010) response-surface coefficients, constant / no trend: cv(T) = b0 + b1/T + b2/T² + b3/T³.
 * N = 1 is the plain ADF case; N = 2 is the Engle-Granger residual test with one regressor.
 * Values are the published approximations, so treat results near the boundary as indicative.
 */
const MACKINNON: Record<1 | 2, Record<keyof CriticalValues, [number, number, number, number]>> = {
  1: { '1%': [-3.43035, -6.5393, -16.786, -79.433], '5%': [-2.86154, -2.8903, -4.234, -40.04], '10%': [-2.56677, -1.5384, -2.809, 0] },
  2: { '1%': [-3.89644, -10.9519, -33.527, 0], '5%': [-3.33613, -6.1101, -6.823, 0], '10%': [-3.04445, -4.2412, -2.72, 0] },
};

export function mackinnonCrit(nobs: number, nVars: 1 | 2 = 1): CriticalValues {
  const c = MACKINNON[nVars];
  const f = ([b0, b1, b2, b3]: [number, number, number, number]) => b0 + b1 / nobs + b2 / nobs ** 2 + b3 / nobs ** 3;
  return { '1%': f(c['1%']), '5%': f(c['5%']), '10%': f(c['10%']) };
}

/**
 * MacKinnon (1994) approximate asymptotic p-value of a (A)DF / Engle-Granger t-statistic, constant case:
 * p = Φ(Σ γ_k τ^k) with the small-p polynomial for τ ≤ τ*, the large-p one above it (coefficients as in statsmodels).
 */
const MACKINNON_P: Record<1 | 2, { max: number; min: number; star: number; small: number[]; large: number[] }> = {
  1: { max: 2.74, min: -18.83, star: -1.61, small: [2.1659, 1.4412, 0.038269], large: [1.7339, 0.93202, -0.12745, -0.010368] },
  2: { max: 0.92, min: -18.86, star: -2.62, small: [2.92, 1.5012, 0.039796], large: [2.1945, 0.64695, -0.29198, -0.042377] },
};

export function mackinnonP(stat: number, nVars: 1 | 2 = 1): number {
  if (!Number.isFinite(stat)) return NaN;
  const c = MACKINNON_P[nVars];
  if (stat > c.max) return 1;
  if (stat < c.min) return 0;
  const k = stat <= c.star ? c.small : c.large;
  let z = 0;
  for (let i = k.length - 1; i >= 0; i--) z = z * stat + k[i];
  return normCdf(z);
}

/**
 * Augmented Dickey-Fuller test with `lags` lagged differences, with a constant ('c') or without one ('n': the
 * Engle-Granger residual test, as statsmodels' coint). Critical values / p-value use the constant tables for N = nVars.
 */
export function adfTest(series: readonly number[], lags = 1, nVars: 1 | 2 = 1, regression: 'c' | 'n' = 'c'): AdfResult {
  const dy = series.slice(1).map((v, i) => v - series[i]);
  const y: number[] = [];
  const X: number[][] = [];
  for (let t = lags; t < dy.length; t++) {
    const row = regression === 'c' ? [1, series[t]] : [series[t]];
    for (let i = 1; i <= lags; i++) row.push(dy[t - i]);
    y.push(dy[t]);
    X.push(row);
  }
  const nobs = y.length;
  if (nobs < lags + 5) {
    const crit = mackinnonCrit(Math.max(nobs, 10), nVars);
    return { stat: NaN, gamma: NaN, lags, nobs, crit, pApprox: NaN, stationary: false };
  }
  const { b, se } = multiOls(y, X);
  const g = regression === 'c' ? 1 : 0;
  const stat = se[g] > 0 ? b[g] / se[g] : NaN;
  const crit = mackinnonCrit(nobs, nVars);
  return { stat, gamma: b[g], lags, nobs, crit, pApprox: mackinnonP(stat, nVars), stationary: stat < crit['5%'] };
}

export interface CointResult {
  /** Hedge ratio: spread = y − α − βx. */
  beta: number;
  alpha: number;
  adf: AdfResult;
  resid: number[];
  cointegrated: boolean;
}

/** Engle-Granger two-step: OLS y on x, then ADF (no constant) on the residuals with EG (N = 2) critical values. */
export function engleGranger(y: readonly number[], x: readonly number[], lags = 1): CointResult {
  const r = ols(y, x);
  const adf = adfTest(r.resid, lags, 2, 'n');
  return { beta: r.beta, alpha: r.alpha, adf, resid: r.resid, cointegrated: adf.stationary };
}

/**
 * Ornstein-Uhlenbeck half-life in bars from Δy_t = a + λ y_{t−1}: −ln 2 / ln(1 + λ) (Infinity if λ ≥ 0 — no mean
 * reversion; 0 if λ ≤ −1 — the whole deviation is gone, or overshot, within one bar).
 */
export function halfLife(series: readonly number[]): number {
  if (series.length < 4) return NaN;
  const lag = series.slice(0, -1);
  const d = series.slice(1).map((v, i) => v - series[i]);
  const { beta } = ols(d, lag);
  if (beta <= -1) return 0;
  return beta < 0 ? -Math.LN2 / Math.log(1 + beta) : Infinity;
}

/**
 * Hurst exponent from the scaling of lagged differences: std(x_{t+τ} − x_t) ∝ τ^H.
 * Pass a level series (e.g. log prices). ~0.5 random walk, < 0.5 mean-reverting, > 0.5 trending.
 */
export function hurst(series: readonly number[], maxLag = 20): number {
  const xs: number[] = [];
  const ys: number[] = [];
  for (let lag = 2; lag <= Math.min(maxLag, Math.floor(series.length / 4)); lag++) {
    const d: number[] = [];
    for (let i = lag; i < series.length; i++) d.push(series[i] - series[i - lag]);
    const s = std(d);
    if (s > 0) xs.push(Math.log(lag)), ys.push(Math.log(s));
  }
  return xs.length >= 3 ? ols(ys, xs).beta : NaN;
}

// ── Correlation ──────────────────────────────────────────────────────────────

/** Pearson correlation over the pairs where both sides are finite (NaN if fewer than 3 such pairs). */
export function correlation(a: readonly number[], b: readonly number[]): number {
  const len = Math.min(a.length, b.length);
  const ok = (i: number) => Number.isFinite(a[i]) && Number.isFinite(b[i]);
  let n = 0;
  let ma = 0;
  let mb = 0;
  for (let i = 0; i < len; i++) if (ok(i)) (ma += a[i]), (mb += b[i]), n++;
  if (n < 3) return NaN;
  ma /= n;
  mb /= n;
  let sab = 0;
  let saa = 0;
  let sbb = 0;
  for (let i = 0; i < len; i++) {
    if (!ok(i)) continue;
    sab += (a[i] - ma) * (b[i] - mb);
    saa += (a[i] - ma) ** 2;
    sbb += (b[i] - mb) ** 2;
  }
  return saa > 0 && sbb > 0 ? sab / Math.sqrt(saa * sbb) : 0;
}

/** Correlation matrix of column series (cols[j] is one asset's returns). */
export function correlationMatrix(cols: readonly number[][]): number[][] {
  return cols.map((a, i) => cols.map((b, j) => (i === j ? 1 : correlation(a, b))));
}

/** Sample covariance matrix of column series. */
export function covarianceMatrix(cols: readonly number[][]): number[][] {
  const ms = cols.map((c) => mean(c));
  const n = cols[0]?.length ?? 0;
  return cols.map((a, i) =>
    cols.map((b, j) => {
      let s = 0;
      for (let t = 0; t < n; t++) s += (a[t] - ms[i]) * (b[t] - ms[j]);
      return n > 1 ? s / (n - 1) : 0;
    }),
  );
}

export interface LagCorr {
  lag: number;
  corr: number;
}

/**
 * Lead-lag cross-correlation for lags −k…k: corr(x_t, y_{t+lag}). A significant positive-lag value
 * means x leads y. Significance band for white noise ≈ ±2/√n.
 */
export function crossCorrelation(x: readonly number[], y: readonly number[], maxLag: number): LagCorr[] {
  const out: LagCorr[] = [];
  const n = Math.min(x.length, y.length);
  for (let lag = -maxLag; lag <= maxLag; lag++) {
    const a: number[] = [];
    const b: number[] = [];
    for (let t = 0; t < n; t++) {
      const u = t + lag;
      if (u < 0 || u >= n) continue;
      a.push(x[t]);
      b.push(y[u]);
    }
    out.push({ lag, corr: correlation(a, b) });
  }
  return out;
}

/** First principal component (unit vector) of a covariance matrix by power iteration. */
export function firstPrincipalComponent(cov: readonly number[][], iters = 100): number[] {
  const n = cov.length;
  let v = new Array<number>(n).fill(1 / Math.sqrt(n || 1));
  for (let k = 0; k < iters; k++) {
    const w = cov.map((row) => row.reduce((s, c, j) => s + c * v[j], 0));
    const norm = Math.hypot(...w);
    if (!(norm > 0)) break;
    v = w.map((x) => x / norm);
  }
  // Orient so the loadings are mostly positive (a "market" factor).
  return v.reduce((s, x) => s + x, 0) < 0 ? v.map((x) => -x) : v;
}

// ── Performance ──────────────────────────────────────────────────────────────

export function sharpe(rets: readonly number[], periodsPerYear = 365): number {
  const s = std(rets);
  return s > 0 ? (mean(rets) / s) * Math.sqrt(periodsPerYear) : 0;
}

export function sortino(rets: readonly number[], periodsPerYear = 365): number {
  let dd = 0;
  for (const r of rets) if (r < 0) dd += r * r;
  const down = Math.sqrt(dd / Math.max(1, rets.length));
  return down > 0 ? (mean(rets) / down) * Math.sqrt(periodsPerYear) : 0;
}

/** Drawdown series (≤ 0) of an equity curve. */
export function drawdowns(equity: readonly number[]): number[] {
  let peak = -Infinity;
  return equity.map((e) => {
    peak = Math.max(peak, e);
    return peak > 0 ? e / peak - 1 : 0;
  });
}

/** Maximum drawdown as a positive fraction. */
export function maxDrawdown(equity: readonly number[]): number {
  return -minOf(drawdowns(equity), 0); // no spread: Math.min(...a) throws past ~100k points
}

export function cagr(equity: readonly number[], periodsPerYear = 365): number {
  if (equity.length < 2 || !(equity[0] > 0)) return 0;
  const years = (equity.length - 1) / periodsPerYear;
  const end = equity[equity.length - 1];
  return end > 0 && years > 0 ? (end / equity[0]) ** (1 / years) - 1 : -1;
}

export function calmar(equity: readonly number[], periodsPerYear = 365): number {
  const mdd = maxDrawdown(equity);
  return mdd > 0 ? cagr(equity, periodsPerYear) / mdd : 0;
}

/** Average one-way turnover per period: mean over t of Σ|w_t − w_{t−1}| / 2. */
export function turnover(weights: readonly number[][]): number {
  if (weights.length < 2) return 0;
  let s = 0;
  for (let t = 1; t < weights.length; t++) {
    let d = 0;
    for (let j = 0; j < weights[t].length; j++) d += Math.abs((weights[t][j] || 0) - (weights[t - 1][j] || 0));
    s += d / 2;
  }
  return s / (weights.length - 1);
}

/** Cross-sectional ranks scaled to [0, 1] (NaN entries stay NaN; ties get the average rank). */
export function csRank(values: readonly number[]): number[] {
  const idx = values.map((v, i) => [v, i] as const).filter(([v]) => Number.isFinite(v));
  idx.sort((a, b) => a[0] - b[0]);
  const out = new Array<number>(values.length).fill(NaN);
  const n = idx.length;
  let i = 0;
  while (i < n) {
    let j = i;
    while (j + 1 < n && idx[j + 1][0] === idx[i][0]) j++;
    const r = n > 1 ? (i + j) / 2 / (n - 1) : 0.5;
    for (let k = i; k <= j; k++) out[idx[k][1]] = r;
    i = j + 1;
  }
  return out;
}

/** Average return by UTC weekday (0 = Sunday) or hour, from bar open times and per-bar returns. */
export function seasonalityProfile(times: readonly number[], rets: readonly number[], by: 'weekday' | 'hour'): Array<{ key: number; mean: number; n: number }> {
  const buckets = new Map<number, number[]>();
  times.forEach((t, i) => {
    if (!Number.isFinite(rets[i])) return;
    const d = new Date(t);
    const k = by === 'weekday' ? d.getUTCDay() : d.getUTCHours();
    if (!buckets.has(k)) buckets.set(k, []);
    buckets.get(k)!.push(rets[i]);
  });
  return [...buckets.entries()].sort((a, b) => a[0] - b[0]).map(([key, v]) => ({ key, mean: mean(v), n: v.length }));
}
