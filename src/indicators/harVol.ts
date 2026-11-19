/**
 * HAR volatility forecast — after Djanga, Cucuringu & Zhang (SSRN 5048674): intraday realised variance from OHLC bars,
 * a heterogeneous-autoregressive (HAR) regression on realised variance averaged over several look-back horizons,
 * refit on a rolling window, and a "filter" that compares the forecast with current volatility.
 *  - Per-bar variance: Garman–Klass, ½·ln(H/L)² − (2ln2 − 1)·ln(C/O)² (clamped ≥ 0).
 *  - Features at t: the mean per-bar variance over the last L bars for each lag L (e.g. 1, 2, 12, 24, 48, 336 bars of
 *    30 minutes = 30 min … 1 week, as the paper's intraday HAR).
 *  - Target: the mean per-bar variance over the next h bars. Ridge OLS on the trailing `train` samples whose target is
 *    already known at t (no look-ahead), refit every `retrain` bars.
 *  - Vol figures are annualised: √(variance · bars per year) · 100.
 *  - filter = (forecast − current) / current; signal +1 (expansion) / −1 (contraction) when dMin < |filter| ≤ dMax.
 *    The paper compares its forecast with option-implied volatility to pick straddles; no implied vol here, so the
 *    filter is against realised vol [proxy]. The paper's straddle profits came mostly from short-volatility trades.
 *  - Regime: percentile of current vol in its trailing history (low < regLo ≤ normal < regHi ≤ high).
 */

export interface HarBars {
  time: number[];
  open: number[];
  high: number[];
  low: number[];
  close: number[];
}

export interface HarParams {
  lags: number[];
  horizon: number;
  train: number;
  retrain: number;
  ridge: number;
  /** Trading days per year for annualising (365 for crypto, 252 for markets that close). */
  annDays: number;
  dMin: number;
  dMax: number;
  regLo: number;
  regHi: number;
  regWin: number;
}
export const HAR_DEFAULTS: HarParams = { lags: [1, 2, 12, 24, 48, 336], horizon: 12, train: 1500, retrain: 24, ridge: 1e-6, annDays: 365, dMin: 0.1, dMax: 5, regLo: 45, regHi: 90, regWin: 1000 };

export const HAR_LAG_PRESETS: Record<string, number[]> = {
  'intraday (1,2,12,24,48,336)': [1, 2, 12, 24, 48, 336],
  'classic daily (1,5,22)': [1, 5, 22],
  'hourly (1,6,24,168)': [1, 6, 24, 168],
  'short (1,3,10,30)': [1, 3, 10, 30],
};

export interface HarResult {
  /** Per-bar Garman–Klass variance. */
  v: number[];
  /** Current annualised vol (%), over the last `horizon` bars. */
  rv: number[];
  /** Forecast annualised vol (%) for the next `horizon` bars (NaN until the first fit). */
  fc: number[];
  filter: number[];
  signal: number[];
  /** Percentile 0–100 of rv in its trailing history; regime 0 low / 1 normal / 2 high. */
  pct: number[];
  regime: number[];
  /** Coefficients of the latest fit: [intercept, lag1, lag2, …]; and its in-sample R². */
  coef: number[];
  r2: number;
  barsPerYear: number;
}

export function gkVariance(o: number, h: number, l: number, c: number): number {
  if (!(o > 0 && h > 0 && l > 0 && c > 0)) return NaN;
  const hl = Math.log(h / l), co = Math.log(c / o);
  return Math.max(0, 0.5 * hl * hl - (2 * Math.LN2 - 1) * co * co);
}

/** Solve (XᵀX + λI) β = Xᵀy by Gaussian elimination (intercept not penalised). */
export function ridgeFit(X: number[][], y: number[], lambda: number): number[] {
  const k = X[0]?.length ?? 0;
  const A = Array.from({ length: k }, () => new Array<number>(k + 1).fill(0));
  for (let r = 0; r < X.length; r++) {
    const x = X[r];
    for (let i = 0; i < k; i++) {
      for (let j = 0; j < k; j++) A[i][j] += x[i] * x[j];
      A[i][k] += x[i] * y[r];
    }
  }
  // Relative ridge: each feature's own diagonal (features can be ~1e-6 while the intercept's is n).
  for (let i = 1; i < k; i++) A[i][i] = A[i][i] * (1 + lambda) + 1e-300;
  for (let c = 0; c < k; c++) {
    let p = c;
    for (let r = c + 1; r < k; r++) if (Math.abs(A[r][c]) > Math.abs(A[p][c])) p = r;
    [A[c], A[p]] = [A[p], A[c]];
    const piv = A[c][c];
    if (Math.abs(piv) < 1e-300) return new Array<number>(k).fill(0);
    for (let r = 0; r < k; r++) {
      if (r === c) continue;
      const f = A[r][c] / piv;
      for (let j = c; j <= k; j++) A[r][j] -= f * A[c][j];
    }
  }
  return A.map((row, i) => row[k] / row[i]);
}

export function harVol(d: HarBars, params: Partial<HarParams> = {}): HarResult {
  const P: HarParams = { ...HAR_DEFAULTS, ...params };
  const n = d.close.length;
  const lags = [...new Set(P.lags.map((x) => Math.max(1, Math.round(x))))].sort((a, b) => a - b);
  const h = Math.max(1, Math.round(P.horizon));
  const nan = () => new Array<number>(n).fill(NaN);
  const v = d.close.map((c, i) => gkVariance(d.open[i], d.high[i], d.low[i], c));
  // Prefix sums (NaN → 0 with a count) for O(1) window means.
  const ps = new Array<number>(n + 1).fill(0), pc = new Array<number>(n + 1).fill(0);
  for (let i = 0; i < n; i++) {
    const ok = Number.isFinite(v[i]);
    ps[i + 1] = ps[i] + (ok ? v[i] : 0);
    pc[i + 1] = pc[i] + (ok ? 1 : 0);
  }
  /** Mean variance over bars from..to (inclusive). */
  const meanV = (from: number, to: number) => {
    if (from < 0 || to >= n || to < from) return NaN;
    const c = pc[to + 1] - pc[from];
    return c > 0 ? (ps[to + 1] - ps[from]) / c : NaN;
  };
  // Bars per year from the median bar spacing.
  const gaps: number[] = [];
  for (let i = 1; i < n; i++) if (d.time[i] > d.time[i - 1]) gaps.push(d.time[i] - d.time[i - 1]);
  gaps.sort((a, b) => a - b);
  const gap = gaps.length ? gaps[Math.floor(gaps.length / 2)] : 86_400_000;
  const bpy = Math.max(1, (P.annDays * 86_400_000) / Math.max(1, gap));
  const ann = (x: number) => (Number.isFinite(x) && x >= 0 ? Math.sqrt(x * bpy) * 100 : NaN);
  const maxLag = lags[lags.length - 1];
  const feat = (t: number) => {
    if (t - maxLag + 1 < 0) return undefined;
    const f = [1];
    for (const L of lags) {
      const m = meanV(t - L + 1, t);
      if (!Number.isFinite(m)) return undefined;
      f.push(m);
    }
    return f;
  };
  const rv = nan(), fc = nan(), filter = nan(), signal = new Array<number>(n).fill(0), pct = nan(), regime = nan();
  let coef: number[] = [];
  let r2 = NaN;
  let lastFit = -Infinity;
  const minSamples = Math.max(30, 5 * (lags.length + 1));
  for (let t = 0; t < n; t++) {
    rv[t] = t - h + 1 >= 0 ? ann(meanV(t - h + 1, t)) : NaN;
    // Refit: samples s with target window s+1..s+h ≤ t.
    if (t - lastFit >= P.retrain) {
      const X: number[][] = [], y: number[] = [];
      for (let s = Math.max(maxLag - 1, t - h - P.train + 1); s <= t - h; s++) {
        const f = feat(s);
        const tg = meanV(s + 1, s + h);
        if (f && Number.isFinite(tg)) {
          X.push(f);
          y.push(tg);
        }
      }
      if (X.length >= minSamples) {
        coef = ridgeFit(X, y, P.ridge);
        const my = y.reduce((a, b) => a + b, 0) / y.length;
        let sse = 0, sst = 0;
        X.forEach((x, r) => {
          const p = x.reduce((a, xi, i) => a + xi * coef[i], 0);
          sse += (y[r] - p) ** 2;
          sst += (y[r] - my) ** 2;
        });
        r2 = sst > 0 ? 1 - sse / sst : NaN;
        lastFit = t;
      }
    }
    if (coef.length) {
      const f = feat(t);
      if (f) fc[t] = ann(Math.max(0, f.reduce((a, xi, i) => a + xi * coef[i], 0)));
    }
    if (Number.isFinite(fc[t]) && rv[t] > 0) {
      filter[t] = (fc[t] - rv[t]) / rv[t];
      const a = Math.abs(filter[t]);
      if (a > P.dMin && a <= P.dMax) signal[t] = filter[t] > 0 ? 1 : -1;
    }
    // Regime: percentile of rv in its trailing window.
    if (Number.isFinite(rv[t])) {
      let below = 0, cnt = 0;
      for (let j = Math.max(0, t - P.regWin); j < t; j++) if (Number.isFinite(rv[j])) {
        cnt++;
        if (rv[j] <= rv[t]) below++;
      }
      if (cnt >= 50) {
        pct[t] = (100 * below) / cnt;
        regime[t] = pct[t] < P.regLo ? 0 : pct[t] < P.regHi ? 1 : 2;
      }
    }
  }
  return { v, rv, fc, filter, signal, pct, regime, coef, r2, barsPerYear: bpy };
}
