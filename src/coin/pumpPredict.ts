/**
 * Pump PREDICTION model with honestly measured accuracy. Probabilities, not promises: most meme coins go to zero.
 *
 * Label: did the token's peak reach ≥ 2× (and separately ≥ 3×) the close at time t within the horizon H (6 / 24 / 72 h),
 * measured on bars strictly after t only. Peak is measured on closes by default (single-trade wicks on thin pools
 * would otherwise inflate hits); `peakOn: 'high'` is available.
 *
 * 1. QUANTITATIVE layer (validated): an L2-regularised logistic regression (IRLS / Newton, standardised features) on
 *    hourly-OHLCV features computed from bars ≤ t only. Trained and evaluated on many pools' GeckoTerminal history with
 *    a purged, time-ordered walk-forward: every test row is strictly later than every training row's label window.
 *    Reported: AUC, Brier, log loss, base rate, precision@10/20 per cross-section, a reliability table, sample sizes.
 *    In-sample accuracy is never reported as accuracy.
 * 2. QUALITATIVE layer (NOT yet validated): socials, launchpad / curve, verified contract, LP lock, dev holding, launch
 *    fairness, snipers / bundles, paid boosts, CTO, smart money, regime, liquidity now. Historical values of these are
 *    not available for past bars, so they cannot be back-tested; they are applied as a transparent, conservative
 *    log-odds adjustment (documented weights below), shown separately and labelled "not yet validated".
 * 3. PREDICTION LEDGER: every live prediction is logged {token, time, probability, features}. After H elapses the
 *    outcome is resolved from real OHLCV and the ledger reports live hit rate per probability bucket, Brier, AUC,
 *    calibration and precision@k — this measures the FULL model (qualitative included) out of sample over time, and
 *    can refit the qualitative weights (shrunk toward the documented priors) once N is large enough.
 *
 * Pure maths + small injectable I/O helpers. Never trades. Not financial advice.
 */
import type { Candle, Security, TokenPair } from './parsers';
import { atr } from './pumpModel';
import { socialsOf } from './scoring';

const H_MS = 3_600_000;
const fin = (x: number) => Number.isFinite(x);
const clamp = (x: number, a: number, b: number) => Math.max(a, Math.min(b, x));
const sigmoid = (z: number) => (z >= 0 ? 1 / (1 + Math.exp(-z)) : Math.exp(z) / (1 + Math.exp(z)));
const logit = (p: number) => {
  const q = clamp(p, 1e-6, 1 - 1e-6);
  return Math.log(q / (1 - q));
};

export const NFA_TEXT = 'Probabilities, not promises. Most meme coins go to zero. Not financial advice.';
export type HorizonH = 6 | 24 | 72;
export const HORIZONS: readonly HorizonH[] = [6, 24, 72];

// ── Quantitative features (no look-ahead) ───────────────────────────────────────────────────────────────────────

export const QUANT_FEATURES: ReadonlyArray<{ id: string; label: string; help: string }> = [
  { id: 'logAge', label: 'Age', help: 'log(1 + hours since the pool was created / first bar)' },
  { id: 'volSurge', label: 'Volume surge', help: 'log of the last-6h average volume ÷ the trailing 24h average before it' },
  { id: 'mom6', label: 'Momentum 6h', help: 'log return over the last 6 bars' },
  { id: 'mom24', label: 'Momentum 24h', help: 'log return over the last 24 bars' },
  { id: 'accel', label: 'Acceleration', help: 'log return of the last 3 bars minus the 3 before' },
  { id: 'atrPct', label: 'Volatility (ATR%)', help: 'ATR(14) ÷ close' },
  { id: 'dd', label: 'Drawdown from high', help: '1 − close ÷ highest high of the last 24 bars' },
  { id: 'rangeComp', label: 'Range compression', help: 'log of the last-6-bar range ÷ the prior-24-bar range (negative = squeeze)' },
  { id: 'breakout', label: 'Breakout', help: 'log of the close ÷ the highest close of the prior 24 bars' },
  { id: 'buyShare', label: 'Buy-share proxy', help: 'share of the last 6 bars’ volume on up bars (close ≥ open)' },
  { id: 'logVol24', label: 'Volume 24h (size)', help: 'log10(1 + USD volume of the last 24 bars) — size / liquidity proxy' },
  { id: 'fromFirst', label: 'Distance from first price', help: 'log of the close ÷ the first known open (already ran?)' },
];
export const N_QUANT = QUANT_FEATURES.length;
/** Bars needed before the first feature row. */
export const WARMUP = 30;

/** Features at bar i using only c[0..i]. undefined when there is not enough history. */
export function quantFeaturesAt(c: readonly Candle[], i: number, createdAt = 0): number[] | undefined {
  if (i < WARMUP || i >= c.length) return undefined;
  const cl = c[i].c;
  if (!(cl > 0) || !(c[i - 6].c > 0) || !(c[i - 24].c > 0) || !(c[i - 3].c > 0) || !(c[0].o > 0 || c[0].c > 0)) return undefined;
  let v6 = 0;
  for (let k = i - 5; k <= i; k++) v6 += c[k].v;
  let vPrev = 0;
  for (let k = i - 29; k <= i - 6; k++) vPrev += c[k].v;
  let v24 = 0;
  for (let k = i - 23; k <= i; k++) v24 += c[k].v;
  let hi24 = 0;
  for (let k = i - 23; k <= i; k++) hi24 = Math.max(hi24, c[k].h);
  let rHi = 0;
  let rLo = Infinity;
  for (let k = i - 5; k <= i; k++) {
    rHi = Math.max(rHi, c[k].h);
    rLo = Math.min(rLo, c[k].l);
  }
  let pHi = 0;
  let pLo = Infinity;
  let pClose = 0;
  for (let k = i - 29; k <= i - 6; k++) {
    pHi = Math.max(pHi, c[k].h);
    pLo = Math.min(pLo, c[k].l);
  }
  for (let k = i - 24; k <= i - 1; k++) pClose = Math.max(pClose, c[k].c);
  let up = 0;
  for (let k = i - 5; k <= i; k++) if (c[k].c >= c[k].o) up += c[k].v;
  const rng = (h: number, l: number) => (h > 0 && l > 0 && fin(l) ? (h - l) / ((h + l) / 2) : 0);
  const a = atr(c, 14, i);
  const born = createdAt > 0 ? Math.min(createdAt, c[0].t) : c[0].t;
  const first = c[0].o > 0 ? c[0].o : c[0].c;
  const x = [
    Math.log1p(Math.max(0, (c[i].t + H_MS - born) / H_MS)),
    Math.log((v6 / 6 + 1) / (vPrev / 24 + 1)),
    Math.log(cl / c[i - 6].c),
    Math.log(cl / c[i - 24].c),
    Math.log(cl / c[i - 3].c) - Math.log(c[i - 3].c / c[i - 6].c),
    fin(a) ? a / cl : 0,
    hi24 > 0 ? clamp(1 - cl / hi24, 0, 1) : 0,
    Math.log((rng(rHi, rLo) + 1e-4) / (rng(pHi, pLo) + 1e-4)),
    pClose > 0 ? Math.log(cl / pClose) : 0,
    v6 > 0 ? up / v6 : 0.5,
    Math.log10(1 + v24),
    Math.log(cl / first),
  ];
  // Winsorise: thin pools produce absurd ratios; cap so one bad print cannot dominate the fit.
  const caps = [6, 5, 3, 4, 3, 1, 1, 6, 3, 1, 10, 8];
  return x.map((v, k) => (fin(v) ? clamp(v, -caps[k], caps[k]) : 0));
}

export interface LabelOpts {
  horizonBars: number;
  peakOn?: 'close' | 'high';
}

/** Peak multiple over bars strictly after i, up to i + horizonBars. undefined when the window is not complete. */
export function peakAfter(c: readonly Candle[], i: number, o: LabelOpts): number | undefined {
  if (i + o.horizonBars >= c.length) return undefined;
  const entry = c[i].c;
  if (!(entry > 0)) return undefined;
  let pk = 0;
  for (let k = i + 1; k <= i + o.horizonBars; k++) pk = Math.max(pk, o.peakOn === 'high' ? c[k].h : c[k].c);
  return pk / entry;
}

export interface Row {
  /** Series id (pool). */
  id: string;
  /** Bar time at which the features are known (ms; bar open time of bar i, the close is known one bar later). */
  t: number;
  x: number[];
  peak: number;
  y2: 0 | 1;
  y3: 0 | 1;
}

export interface Series {
  id: string;
  candles: readonly Candle[];
  createdAt?: number;
}

/** Feature / label rows from many series. `step` bars between rows (limits overlap / autocorrelation). */
export function buildDataset(series: readonly Series[], o: { horizonH: number; step?: number; peakOn?: 'close' | 'high' }): Row[] {
  const step = o.step ?? 6;
  const out: Row[] = [];
  for (const s of series) {
    const c = s.candles;
    for (let i = WARMUP; i < c.length; i += step) {
      const x = quantFeaturesAt(c, i, s.createdAt);
      if (!x) continue;
      const pk = peakAfter(c, i, { horizonBars: o.horizonH, peakOn: o.peakOn });
      if (pk === undefined) break;
      out.push({ id: s.id, t: c[i].t, x, peak: pk, y2: pk >= 2 ? 1 : 0, y3: pk >= 3 ? 1 : 0 });
    }
  }
  return out;
}

// ── Logistic regression (L2, standardised, IRLS) ────────────────────────────────────────────────────────────────

export interface LogReg {
  mean: number[];
  std: number[];
  /** Weights on standardised features. */
  w: number[];
  b: number;
  lambda: number;
  n: number;
  pos: number;
}

/** Solve A x = y (A symmetric positive definite) by Cholesky. */
function solveSpd(A: number[][], y: number[]): number[] {
  const n = y.length;
  const L = A.map(() => new Array<number>(n).fill(0));
  for (let i = 0; i < n; i++) {
    for (let j = 0; j <= i; j++) {
      let s = A[i][j];
      for (let k = 0; k < j; k++) s -= L[i][k] * L[j][k];
      L[i][j] = i === j ? Math.sqrt(Math.max(s, 1e-12)) : s / L[j][j];
    }
  }
  const z = new Array<number>(n).fill(0);
  for (let i = 0; i < n; i++) {
    let s = y[i];
    for (let k = 0; k < i; k++) s -= L[i][k] * z[k];
    z[i] = s / L[i][i];
  }
  const x = new Array<number>(n).fill(0);
  for (let i = n - 1; i >= 0; i--) {
    let s = z[i];
    for (let k = i + 1; k < n; k++) s -= L[k][i] * x[k];
    x[i] = s / L[i][i];
  }
  return x;
}

export interface FitOpts {
  lambda?: number;
  iters?: number;
  /** Per-row additive logit offset (used to fit the qualitative layer on top of the quantitative model). */
  offset?: readonly number[];
  /** Ridge target for w (default 0): the penalty is λ‖w − prior‖². */
  prior?: readonly number[];
  /** Skip standardisation (indicator features). */
  raw?: boolean;
}

/** Fit P(y=1|x) = σ(b + w·z + offset), z = standardised x, minimising log loss + λ‖w − prior‖² (bias unpenalised). */
export function fitLogReg(X: readonly number[][], y: readonly number[], o: FitOpts = {}): LogReg {
  const n = X.length;
  const d = X[0]?.length ?? 0;
  const lambda = o.lambda ?? 1;
  const mean = new Array<number>(d).fill(0);
  const std = new Array<number>(d).fill(1);
  if (!o.raw && n) {
    for (let j = 0; j < d; j++) {
      let s = 0;
      for (const r of X) s += r[j];
      mean[j] = s / n;
      let v = 0;
      for (const r of X) v += (r[j] - mean[j]) ** 2;
      std[j] = Math.sqrt(v / n) || 1;
    }
  }
  const Z = X.map((r) => r.map((v, j) => (v - mean[j]) / std[j]));
  const prior = o.prior ?? new Array<number>(d).fill(0);
  const pos = y.reduce<number>((s, v) => s + v, 0);
  const w = [...prior];
  let b = n ? logit(clamp((pos + 0.5) / (n + 1), 1e-4, 1 - 1e-4)) : 0;
  for (let it = 0; it < (o.iters ?? 30); it++) {
    // Gradient and Hessian over θ = [b, w].
    const g = new Array<number>(d + 1).fill(0);
    const Hm = Array.from({ length: d + 1 }, () => new Array<number>(d + 1).fill(0));
    for (let i = 0; i < n; i++) {
      const z = Z[i];
      let s = b + (o.offset?.[i] ?? 0);
      for (let j = 0; j < d; j++) s += w[j] * z[j];
      const p = sigmoid(s);
      const r = p - y[i];
      const ww = Math.max(p * (1 - p), 1e-9);
      g[0] += r;
      Hm[0][0] += ww;
      for (let j = 0; j < d; j++) {
        g[j + 1] += r * z[j];
        Hm[0][j + 1] += ww * z[j];
        for (let k = 0; k <= j; k++) Hm[j + 1][k + 1] += ww * z[j] * z[k];
      }
    }
    for (let j = 0; j < d; j++) {
      g[j + 1] += 2 * lambda * (w[j] - prior[j]);
      Hm[j + 1][j + 1] += 2 * lambda;
      Hm[j + 1][0] = Hm[0][j + 1];
      for (let k = 0; k < j; k++) Hm[k + 1][j + 1] = Hm[j + 1][k + 1];
    }
    Hm[0][0] += 1e-6;
    const step = solveSpd(Hm, g);
    let mx = 0;
    b -= step[0];
    for (let j = 0; j < d; j++) {
      w[j] -= step[j + 1];
      mx = Math.max(mx, Math.abs(step[j + 1]));
    }
    if (Math.max(mx, Math.abs(step[0])) < 1e-7) break;
  }
  return { mean, std, w, b, lambda, n, pos };
}

export function logRegLogit(m: Pick<LogReg, 'mean' | 'std' | 'w' | 'b'>, x: readonly number[]): number {
  let s = m.b;
  for (let j = 0; j < m.w.length; j++) s += m.w[j] * ((x[j] - m.mean[j]) / m.std[j]);
  return s;
}
export const logRegProb = (m: Pick<LogReg, 'mean' | 'std' | 'w' | 'b'>, x: readonly number[]) => sigmoid(logRegLogit(m, x));

// ── Metrics ─────────────────────────────────────────────────────────────────────────────────────────────────────

/** ROC AUC (Mann–Whitney, ties count ½). NaN when only one class is present. */
export function auc(p: readonly number[], y: readonly number[]): number {
  const idx = p.map((_, i) => i).sort((a, b) => p[a] - p[b]);
  let pos = 0;
  let rankSum = 0;
  let i = 0;
  while (i < idx.length) {
    let j = i;
    while (j + 1 < idx.length && p[idx[j + 1]] === p[idx[i]]) j++;
    const avg = (i + j) / 2 + 1;
    for (let k = i; k <= j; k++) if (y[idx[k]]) {
      pos++;
      rankSum += avg;
    }
    i = j + 1;
  }
  const neg = p.length - pos;
  if (!pos || !neg) return NaN;
  return (rankSum - (pos * (pos + 1)) / 2) / (pos * neg);
}

export const brier = (p: readonly number[], y: readonly number[]) => (p.length ? p.reduce((s, v, i) => s + (v - y[i]) ** 2, 0) / p.length : NaN);
export const logLoss = (p: readonly number[], y: readonly number[]) => (p.length ? -p.reduce((s, v, i) => s + (y[i] ? Math.log(clamp(v, 1e-9, 1)) : Math.log(clamp(1 - v, 1e-9, 1))), 0) / p.length : NaN);

export interface CalBin {
  lo: number;
  hi: number;
  n: number;
  meanP: number;
  hitRate: number;
}

/** Reliability table: equal-count bins over sorted predictions (`bins` bins; ties kept together). */
export function calibration(p: readonly number[], y: readonly number[], bins = 10): CalBin[] {
  const idx = p.map((_, i) => i).sort((a, b) => p[a] - p[b]);
  const out: CalBin[] = [];
  const size = Math.max(1, Math.ceil(idx.length / bins));
  let i = 0;
  while (i < idx.length) {
    let j = Math.min(idx.length, i + size);
    while (j < idx.length && p[idx[j]] === p[idx[j - 1]]) j++;
    const sl = idx.slice(i, j);
    out.push({ lo: p[sl[0]], hi: p[sl[sl.length - 1]], n: sl.length, meanP: sl.reduce((s, k) => s + p[k], 0) / sl.length, hitRate: sl.reduce((s, k) => s + y[k], 0) / sl.length });
    i = j;
  }
  return out;
}

/** Expected calibration error (count-weighted |meanP − hitRate|). */
export const ece = (bins: readonly CalBin[]) => {
  const n = bins.reduce((s, b) => s + b.n, 0);
  return n ? bins.reduce((s, b) => s + b.n * Math.abs(b.meanP - b.hitRate), 0) / n : NaN;
};

/** Hit rate of the top-k by p. */
export function precisionAtK(p: readonly number[], y: readonly number[], k: number): number {
  const idx = p.map((_, i) => i).sort((a, b) => p[b] - p[a]).slice(0, k);
  return idx.length ? idx.reduce((s, i) => s + y[i], 0) / idx.length : NaN;
}

/**
 * Cross-sectional precision@k: group rows by time (same bar), rank each group, take its top k; only groups with
 * at least 2k rows count. Returns the pooled hit rate of the picks and the base rate of those same groups.
 */
export function crossSectionPrecision(t: readonly number[], p: readonly number[], y: readonly number[], k: number): { precision: number; base: number; groups: number; picks: number } {
  const by = new Map<number, number[]>();
  t.forEach((tt, i) => by.set(tt, [...(by.get(tt) ?? []), i]));
  let hits = 0;
  let picks = 0;
  let yAll = 0;
  let nAll = 0;
  let groups = 0;
  for (const ids of by.values()) {
    if (ids.length < 2 * k) continue;
    groups++;
    const top = [...ids].sort((a, b) => p[b] - p[a]).slice(0, k);
    for (const i of top) hits += y[i];
    picks += top.length;
    for (const i of ids) yAll += y[i];
    nAll += ids.length;
  }
  return { precision: picks ? hits / picks : NaN, base: nAll ? yAll / nAll : NaN, groups, picks };
}

/** λ grid searched by `chooseLambda`. */
export const LAMBDA_GRID = [1, 3, 10, 30, 100, 300];

/**
 * Pick λ using ONLY the given (training) rows: inner purged time split (last 30% of their time span = validation),
 * lowest validation log loss wins. Falls back to the largest λ when the inner split has one class only.
 */
export function chooseLambda(rows: readonly Row[], target: 2 | 3, horizonMs: number, grid: readonly number[] = LAMBDA_GRID): number {
  const ts = rows.map((r) => r.t);
  const cut = quantile(ts, 0.7);
  const { train, test } = timeSplit(rows, cut, horizonMs);
  const yOf = (r: Row) => (target === 3 ? r.y3 : r.y2);
  const ty = train.map(yOf);
  const vy = test.map(yOf);
  const tp = ty.reduce<number>((s, v) => s + v, 0);
  if (train.length < 50 || !tp || tp === ty.length || !vy.some(Boolean)) return grid[grid.length - 1];
  let best = grid[grid.length - 1];
  let bestLoss = Infinity;
  for (const l of grid) {
    const m = fitLogReg(
      train.map((r) => r.x),
      ty,
      { lambda: l },
    );
    const loss = logLoss(
      test.map((r) => logRegProb(m, r.x)),
      vy,
    );
    if (loss < bestLoss - 1e-9) {
      bestLoss = loss;
      best = l;
    }
  }
  return best;
}

// ── Time split / walk-forward ───────────────────────────────────────────────────────────────────────────────────

/**
 * Purged time split: test = rows with t ≥ cut; train = rows whose whole label window ends before the cut
 * (t + horizon ≤ cut). So every test row is strictly later than every training row and no label overlaps.
 */
export function timeSplit<R extends { t: number }>(rows: readonly R[], cut: number, horizonMs: number, testEnd = Infinity): { train: R[]; test: R[] } {
  return { train: rows.filter((r) => r.t + horizonMs <= cut), test: rows.filter((r) => r.t >= cut && r.t < testEnd) };
}

export interface FoldReport {
  cut: number;
  end: number;
  trainN: number;
  testN: number;
  testPos: number;
  auc: number;
}

export interface EvalReport {
  target: 2 | 3;
  horizonH: number;
  /** Pooled out-of-sample (walk-forward test folds only). */
  n: number;
  pos: number;
  baseRate: number;
  auc: number;
  brier: number;
  /** Brier of always predicting the training base rate (the bar to beat). */
  brierBase: number;
  logLoss: number;
  ece: number;
  calibration: CalBin[];
  p10: { precision: number; base: number; groups: number; picks: number };
  p20: { precision: number; base: number; groups: number; picks: number };
  /** Pooled top decile hit rate. */
  topDecile: number;
  folds: FoldReport[];
  /** λ per fold (chosen on that fold's training rows only). */
  lambdas?: number[];
  series: number;
  from: number;
  to: number;
}

function quantile(xs: readonly number[], q: number): number {
  const s = [...xs].sort((a, b) => a - b);
  return s[Math.min(s.length - 1, Math.max(0, Math.floor(q * (s.length - 1))))];
}

/**
 * Expanding-window walk-forward: cuts at the given quantiles of row time; fold k trains on rows whose labels end
 * before cut k and tests on [cut k, cut k+1). Every prediction scored here is out of sample.
 */
export function walkForward(rows: readonly Row[], o: { target: 2 | 3; horizonH: number; cuts?: number[]; lambda?: number; minTrain?: number; bucketMs?: number }): EvalReport {
  const bucket = o.bucketMs ?? 6 * H_MS;
  const cutsQ = o.cuts ?? [0.5, 0.625, 0.75, 0.875];
  const ts = rows.map((r) => r.t);
  const cuts = cutsQ.map((q) => quantile(ts, q));
  const hMs = o.horizonH * H_MS;
  const yOf = (r: Row) => (o.target === 3 ? r.y3 : r.y2);
  const P: number[] = [];
  const Y: number[] = [];
  const T: number[] = [];
  const PB: number[] = [];
  const folds: FoldReport[] = [];
  const lambdas: number[] = [];
  for (let k = 0; k < cuts.length; k++) {
    const end = k + 1 < cuts.length ? cuts[k + 1] : Infinity;
    const { train, test } = timeSplit(rows, cuts[k], hMs, end);
    const ty = train.map(yOf);
    const tpos = ty.reduce<number>((s, v) => s + v, 0);
    if (train.length < (o.minTrain ?? 50) || !tpos || tpos === train.length || !test.length) continue;
    const m = fitLogReg(
      train.map((r) => r.x),
      ty,
      { lambda: o.lambda ?? chooseLambda(train, o.target, hMs) },
    );
    const base = tpos / train.length;
    const fp: number[] = [];
    const fy: number[] = [];
    for (const r of test) {
      const p = logRegProb(m, r.x);
      fp.push(p);
      fy.push(yOf(r));
      P.push(p);
      Y.push(yOf(r));
      T.push(Math.floor(r.t / bucket));
      PB.push(base);
    }
    lambdas.push(m.lambda);
    folds.push({ cut: cuts[k], end: Math.min(end, Math.max(...test.map((r) => r.t))), trainN: train.length, testN: test.length, testPos: fy.reduce<number>((s, v) => s + v, 0), auc: auc(fp, fy) });
  }
  const pos = Y.reduce<number>((s, v) => s + v, 0);
  const cal = calibration(P, Y, 8);
  return {
    target: o.target,
    horizonH: o.horizonH,
    n: P.length,
    pos,
    baseRate: P.length ? pos / P.length : NaN,
    auc: auc(P, Y),
    brier: brier(P, Y),
    brierBase: brier(PB, Y),
    logLoss: logLoss(P, Y),
    ece: ece(cal),
    calibration: cal,
    p10: crossSectionPrecision(T, P, Y, 10),
    p20: crossSectionPrecision(T, P, Y, 20),
    topDecile: precisionAtK(P, Y, Math.max(1, Math.round(P.length / 10))),
    folds,
    lambdas,
    series: new Set(rows.map((r) => r.id)).size,
    from: rows.length ? Math.min(...ts) : 0,
    to: rows.length ? Math.max(...ts) : 0,
  };
}

// ── Trained model (serialisable) ────────────────────────────────────────────────────────────────────────────────

export interface QuantModel {
  v: 1;
  horizonH: number;
  trainedAt: number;
  features: string[];
  m2: Pick<LogReg, 'mean' | 'std' | 'w' | 'b' | 'n' | 'pos'>;
  m3: Pick<LogReg, 'mean' | 'std' | 'w' | 'b' | 'n' | 'pos'>;
  eval2: EvalReport;
  eval3: EvalReport;
  /** Hit rates by pump phase (pumpRadar.phaseStudy) on the same history: rule-based, so out of sample. */
  phaseStudy?: Array<{ phase: string; n: number; hit2: number; hit3: number; rate2: number; rate3: number }>;
  /** Where the training data came from (e.g. 'GeckoTerminal hourly, 118 pools, 4 chains'). */
  source: string;
}

const slim = (m: LogReg) => ({ mean: m.mean.map(r6), std: m.std.map(r6), w: m.w.map(r6), b: r6(m.b), n: m.n, pos: m.pos });
function r6(x: number): number {
  return Number(x.toPrecision(6));
}

/** Walk-forward evaluation (reported) + a final fit on all rows (used live). */
export function trainModel(series: readonly Series[], o: { horizonH: number; step?: number; lambda?: number; source?: string; now?: number }): QuantModel | undefined {
  const rows = buildDataset(series, { horizonH: o.horizonH, step: o.step });
  if (rows.length < 100) return undefined;
  const X = rows.map((r) => r.x);
  const y2 = rows.map((r) => r.y2);
  const y3 = rows.map((r) => r.y3);
  if (!y2.some(Boolean) || !y3.some(Boolean)) return undefined;
  const hMs = o.horizonH * H_MS;
  const l2 = o.lambda ?? chooseLambda(rows, 2, hMs);
  const l3 = o.lambda ?? chooseLambda(rows, 3, hMs);
  return {
    v: 1,
    horizonH: o.horizonH,
    trainedAt: o.now ?? Date.now(),
    features: QUANT_FEATURES.map((f) => f.id),
    m2: slim(fitLogReg(X, y2, { lambda: l2 })),
    m3: slim(fitLogReg(X, y3, { lambda: l3 })),
    eval2: walkForward(rows, { target: 2, horizonH: o.horizonH, lambda: o.lambda }),
    eval3: walkForward(rows, { target: 3, horizonH: o.horizonH, lambda: o.lambda }),
    source: o.source ?? `${new Set(rows.map((r) => r.id)).size} pools`,
  };
}

// ── Qualitative adjustment layer (NOT yet validated) ────────────────────────────────────────────────────────────

export interface QualInput {
  website?: boolean;
  x?: boolean;
  telegram?: boolean;
  launchpad?: string;
  onCurve?: boolean;
  migrated?: boolean;
  verified?: boolean;
  lpLockedPct?: number;
  devHoldPct?: number;
  launchVerdict?: 'fair' | 'mixed' | 'unfair' | 'unknown';
  /** Share of supply bought by snipers / same-block bundles at launch, percent. */
  sniperPct?: number;
  boosts?: number;
  cto?: boolean;
  /** Tracked smart wallets that bought recently. */
  smartWallets?: number;
  regime?: 'risk-on' | 'neutral' | 'risk-off' | 'unknown';
  liquidityUsd?: number;
  /** Liquidity change over the last hour, percent (DexScreener snapshots). */
  liqChangePct?: number;
  mcapLiq?: number;
  top10Pct?: number;
  honeypot?: boolean;
  cannotSell?: boolean;
  /** Early-pump radar score 0..100 (pumpRadar.ts), when the token is on the radar. */
  radar?: number;
}

export interface QualRule {
  id: string;
  label: string;
  /** Log-odds added when the rule fires. Conservative by design (|w| ≤ 0.4); total clamped to ±1. */
  w: number;
  why: string;
  test: (q: QualInput) => boolean;
}

/**
 * Documented prior weights. Rationale: absent validation, every weight is small (odds × 0.7 … × 1.35) and signs
 * follow widely reported meme-coin failure modes (unlocked LP, concentrated / dev supply, sniped launches, thin pools)
 * or broad interest (socials, smart money, risk-on). Refit from the ledger once N is large enough.
 */
export const QUAL_RULES: readonly QualRule[] = [
  { id: 'socialsAll', label: 'Website + X + Telegram', w: 0.1, why: 'Full social presence (weak positive: cheap to fake).', test: (q) => !!(q.website && q.x && q.telegram) },
  { id: 'socialsNone', label: 'No socials', w: -0.25, why: 'No website / X / Telegram: little community to bring buyers.', test: (q) => q.website === false && q.x === false && q.telegram === false },
  { id: 'onCurve', label: 'On bonding curve', w: -0.05, why: 'Still on the launchpad curve: most never graduate.', test: (q) => !!q.onCurve },
  { id: 'migrated', label: 'Graduated / migrated', w: 0.1, why: 'Completed the launchpad curve and migrated to a DEX pool.', test: (q) => !!q.migrated },
  { id: 'verified', label: 'Verified contract', w: 0.05, why: 'Source verified on the explorer (EVM).', test: (q) => q.verified === true },
  { id: 'lpLocked', label: 'LP locked / burned ≥ 90%', w: 0.1, why: 'Liquidity cannot be pulled easily.', test: (q) => (q.lpLockedPct ?? -1) >= 90 },
  { id: 'lpUnlocked', label: 'LP mostly unlocked', w: -0.3, why: 'Under 50% of LP locked: rug risk.', test: (q) => q.lpLockedPct !== undefined && q.lpLockedPct < 50 },
  { id: 'devHeavy', label: 'Dev holds > 10%', w: -0.25, why: 'Creator / owner holds a large share and can dump.', test: (q) => (q.devHoldPct ?? 0) > 10 },
  { id: 'top10Heavy', label: 'Top 10 hold > 50%', w: -0.2, why: 'Concentrated supply caps rallies.', test: (q) => (q.top10Pct ?? 0) > 50 },
  { id: 'fairLaunch', label: 'Fair launch', w: 0.1, why: 'Launch forensics: no heavy snipers / bundles / dev selling.', test: (q) => q.launchVerdict === 'fair' },
  { id: 'unfairLaunch', label: 'Unfair launch', w: -0.3, why: 'Launch forensics flagged snipers / bundles / insiders.', test: (q) => q.launchVerdict === 'unfair' },
  { id: 'sniped', label: 'Snipers / bundles > 30%', w: -0.25, why: 'A large early share sits with snipers or bundled wallets.', test: (q) => (q.sniperPct ?? 0) > 30 },
  { id: 'boosted', label: 'Paid boosts / promotion', w: 0.05, why: 'Paid DexScreener boosts bring attention (and exit liquidity).', test: (q) => (q.boosts ?? 0) > 0 },
  { id: 'cto', label: 'Community takeover', w: 0.1, why: 'Community took over after the dev left (CTO listing).', test: (q) => !!q.cto },
  { id: 'smartMoney', label: 'Smart-money buys', w: 0.25, why: '≥ 2 tracked smart wallets bought recently.', test: (q) => (q.smartWallets ?? 0) >= 2 },
  { id: 'riskOn', label: 'Market risk-on', w: 0.15, why: 'Majors and the meme sector are rising.', test: (q) => q.regime === 'risk-on' },
  { id: 'riskOff', label: 'Market risk-off', w: -0.2, why: 'Majors / memes falling: pumps are rarer.', test: (q) => q.regime === 'risk-off' },
  { id: 'thinLiq', label: 'Liquidity < $10k', w: -0.3, why: 'Thin pools rug and wick; exits are costly.', test: (q) => q.liquidityUsd !== undefined && q.liquidityUsd < 10_000 },
  { id: 'liqAdded', label: 'Liquidity added (1h)', w: 0.1, why: 'Liquidity rose > 20% in the last hour (price-adjusted not guaranteed).', test: (q) => (q.liqChangePct ?? 0) > 20 },
  { id: 'liqPulled', label: 'Liquidity pulled (1h)', w: -0.4, why: 'Liquidity fell > 30% in the last hour.', test: (q) => (q.liqChangePct ?? 0) < -30 },
  { id: 'capFarAboveLiq', label: 'Cap ≫ liquidity', w: -0.15, why: 'Cap over 25× the pool: the quoted cap could not be sold.', test: (q) => (q.mcapLiq ?? 0) > 25 },
  { id: 'radarHot', label: 'Early-pump radar ≥ 60', w: 0.15, why: 'Live swap flow is accelerating right now (radar).', test: (q) => (q.radar ?? 0) >= 60 },
];

export type QualWeights = Record<string, number>;
export const PRIOR_WEIGHTS: QualWeights = Object.fromEntries(QUAL_RULES.map((r) => [r.id, r.w]));
export const QUAL_CLAMP = 1;

/** 0/1 indicator per rule (the ledger stores this so the weights can be refit later). */
export const qualVector = (q: QualInput): number[] => QUAL_RULES.map((r) => (r.test(q) ? 1 : 0));

export interface QualPart {
  id: string;
  label: string;
  logOdds: number;
  why: string;
}

export function qualAdjust(q: QualInput | undefined, weights: QualWeights = PRIOR_WEIGHTS): { logit: number; parts: QualPart[]; blocked?: string } {
  if (!q) return { logit: 0, parts: [] };
  if (q.honeypot || q.cannotSell) return { logit: 0, parts: [], blocked: q.honeypot ? 'Honeypot flagged' : 'Cannot sell' };
  const parts: QualPart[] = [];
  for (const r of QUAL_RULES) if (r.test(q)) parts.push({ id: r.id, label: r.label, logOdds: weights[r.id] ?? r.w, why: r.why });
  const raw = parts.reduce((s, p) => s + p.logOdds, 0);
  return { logit: clamp(raw, -QUAL_CLAMP, QUAL_CLAMP), parts };
}

/** Qualitative inputs from what the app already knows about a token (all optional). */
export function qualFromToken(
  p: Pick<TokenPair, 'websites' | 'socials' | 'launchpad' | 'curve' | 'boosts' | 'liquidityUsd' | 'mcap' | 'fdv' | 'origins'>,
  extra: { sec?: Security; verified?: boolean; launch?: { verdict?: QualInput['launchVerdict']; bundlePct?: number; devHoldPct?: number }; smartWallets?: number; regime?: QualInput['regime']; liqChangePct?: number; radar?: number } = {},
): QualInput {
  const s = socialsOf(p);
  const cap = p.mcap || p.fdv;
  const sec = extra.sec;
  return {
    website: !!s.website,
    x: !!s.x,
    telegram: !!s.telegram,
    launchpad: p.launchpad,
    onCurve: !!p.curve && !p.curve.complete,
    migrated: !!p.curve?.complete || !!p.curve?.migratedTo,
    verified: extra.verified ?? sec?.openSource,
    lpLockedPct: sec?.lpLockedPct,
    devHoldPct: extra.launch?.devHoldPct ?? sec?.creatorPct,
    top10Pct: sec?.top10Pct,
    launchVerdict: extra.launch?.verdict,
    sniperPct: extra.launch?.bundlePct,
    boosts: p.boosts,
    cto: (p.origins ?? []).some((o) => /takeover|cto/i.test(o)),
    smartWallets: extra.smartWallets,
    regime: extra.regime,
    liquidityUsd: p.liquidityUsd,
    liqChangePct: extra.liqChangePct,
    mcapLiq: p.liquidityUsd > 0 && cap > 0 ? cap / p.liquidityUsd : undefined,
    honeypot: sec?.isHoneypot,
    cannotSell: sec?.cannotSell,
    radar: extra.radar,
  };
}

// ── Prediction ──────────────────────────────────────────────────────────────────────────────────────────────────

export interface Driver {
  label: string;
  /** Log-odds contribution vs an average token (quant: w·z; qual: rule weight). */
  logOdds: number;
  kind: 'quant' | 'qual';
  validated: boolean;
  why: string;
}

export interface PumpPrediction {
  pump2x: number;
  pump3x: number;
  horizonH: number;
  /** Quantitative-only (validated layer). */
  /** Quantitative layer, calibrated on the out-of-sample reliability table (validated). */
  base: { pump2x: number; pump3x: number };
  /** Uncalibrated logistic output of the quantitative model. */
  raw: { pump2x: number; pump3x: number };
  /** Qualitative log-odds adjustment applied to both targets (not yet validated). */
  qualLogit: number;
  qual: QualPart[];
  qualValidated: boolean;
  blocked?: string;
  /** Features outside the model's training range (|z| > OOD_Z): the logit used them clamped, confidence is low. */
  ood?: string[];
  confidence: {
    level: 'low' | 'medium' | 'high';
    /** Out-of-sample test rows behind the model's accuracy numbers. */
    testN: number;
    auc2: number;
    auc3: number;
    /** Reliability bin (2× model) that contains this probability. */
    bucket?: CalBin;
    note: string;
  };
  topDrivers: Driver[];
  earlyRadarScore?: number;
  features: number[];
  qualVec: number[];
  at: number;
}

export interface PredictInput {
  /** Quantitative feature vector (quantFeaturesAt) — or candles to compute it from. */
  x?: number[];
  candles?: readonly Candle[];
  createdAt?: number;
  qual?: QualInput;
  radar?: number;
  now?: number;
}

/** A feature this many training standard deviations away is out of distribution (the fit never saw such a token). */
export const OOD_Z = 4;
/** Clamp each feature to ±3 training SDs and name the ones that were beyond OOD_Z (e.g. a 12-hour-old coin vs a model
 * trained on two-week-old pools). Keeps a young coin from being pushed into the top bucket by extrapolation alone. */
export function oodClamp(m: Pick<LogReg, 'mean' | 'std'>, x: readonly number[]): { x: number[]; ood: number[] } {
  const ood: number[] = [];
  const out = x.map((v, j) => {
    const sd = m.std[j] > 0 ? m.std[j] : 1;
    const z = (v - m.mean[j]) / sd;
    if (Math.abs(z) > OOD_Z) ood.push(j);
    return Math.abs(z) > 3 ? m.mean[j] + Math.sign(z) * 3 * sd : v;
  });
  return { x: out, ood };
}
/** A fit that diverged (huge intercept / non-finite weights) is not used. */
export const usableFit = (m: Pick<LogReg, 'w' | 'b'>) => fin(m.b) && Math.abs(m.b) < 50 && m.w.every((w) => fin(w) && Math.abs(w) < 50);

function bucketOf(bins: readonly CalBin[], p: number): CalBin | undefined {
  if (!bins.length) return undefined;
  return bins.find((b) => p <= b.hi) ?? bins[bins.length - 1];
}

/** P(≥2×), P(≥3×) within the model's horizon. Pure. Returns undefined when there is not enough candle history. */
export function predict(input: PredictInput, model: QuantModel, weights: QualWeights = PRIOR_WEIGHTS, validatedQual = false): PumpPrediction | undefined {
  const c = input.candles;
  const x0 = input.x ?? (c && c.length > WARMUP ? quantFeaturesAt(c, c.length - 1, input.createdAt) : undefined);
  if (!x0) return undefined;
  const { x, ood } = oodClamp(model.m2, x0);
  const q = input.qual ? { ...input.qual, radar: input.radar ?? input.qual.radar } : input.radar !== undefined ? { radar: input.radar } : undefined;
  const l2 = logRegLogit(model.m2, x);
  const ok3 = usableFit(model.m3);
  // A diverged 3× fit falls back to the 2× score scaled by the ratio of base rates.
  const l3 = ok3 ? logRegLogit(model.m3, x) : logit(Math.min(0.999, sigmoid(l2) * (fin(model.eval3.baseRate) && model.eval2.baseRate > 0 ? model.eval3.baseRate / model.eval2.baseRate : 0.5)));
  const adj = qualAdjust(q, weights);
  // Calibrate on the walk-forward reliability table: the probability shown is what past, unseen tokens with a
  // similar score actually did (bin hit rate, shrunk toward the base rate by 20 pseudo-observations).
  const cal = (e: EvalReport, p: number) => {
    const b = bucketOf(e.calibration, p);
    return b && fin(e.baseRate) ? (b.hitRate * b.n + e.baseRate * 20) / (b.n + 20) : p;
  };
  const c2 = cal(model.eval2, sigmoid(l2));
  const c3 = Math.min(cal(model.eval3, sigmoid(l3)), c2);
  const p2 = adj.blocked ? 0 : sigmoid(logit(c2) + adj.logit);
  const p3 = adj.blocked ? 0 : Math.min(sigmoid(logit(c3) + adj.logit), p2); // ≥3× implies ≥2×
  const drivers: Driver[] = x.map((v, j) => ({
    label: QUANT_FEATURES[j].label,
    logOdds: model.m2.w[j] * ((v - model.m2.mean[j]) / model.m2.std[j]),
    kind: 'quant' as const,
    validated: true,
    why: QUANT_FEATURES[j].help,
  }));
  for (const pq of adj.parts) drivers.push({ label: pq.label, logOdds: pq.logOdds, kind: 'qual', validated: validatedQual, why: pq.why });
  drivers.sort((a, b) => Math.abs(b.logOdds) - Math.abs(a.logOdds));
  const e2 = model.eval2;
  const bucket = bucketOf(e2.calibration, sigmoid(l2));
  // high needs: big OOS sample, AUC ≥ 0.7, every fold ≥ 0.6, Brier better than the base rate; low: small / weak.
  const foldsOk = e2.folds.length > 0 && e2.folds.every((f) => !fin(f.auc) || f.auc >= 0.6);
  const level: PumpPrediction['confidence']['level'] =
    ood.length || !(e2.brier < e2.brierBase) || e2.n < 300 || !(e2.auc >= 0.65) || (bucket?.n ?? 0) < 30 || e2.pos < 20 ? 'low' : e2.n >= 2000 && e2.auc >= 0.7 && foldsOk && e2.brier < e2.brierBase && (bucket?.n ?? 0) >= 100 ? 'high' : 'medium';
  return {
    pump2x: p2,
    pump3x: p3,
    horizonH: model.horizonH,
    base: { pump2x: c2, pump3x: c3 },
    raw: { pump2x: sigmoid(l2), pump3x: Math.min(sigmoid(l3), sigmoid(l2)) },
    qualLogit: adj.logit,
    qual: adj.parts,
    qualValidated: validatedQual,
    blocked: adj.blocked,
    ...(ood.length ? { ood: ood.map((j) => QUANT_FEATURES[j].label) } : {}),
    confidence: {
      level,
      testN: e2.n,
      auc2: e2.auc,
      auc3: model.eval3.auc,
      bucket,
      note: `Out-of-sample AUC ${fin(e2.auc) ? e2.auc.toFixed(2) : '—'} on ${e2.n} later rows; tokens scored like this one hit ≥2× ${bucket ? `${(bucket.hitRate * 100).toFixed(0)}% of the time (N = ${bucket.n})` : '— (no bucket)'}. Qualitative adjustment ${validatedQual ? 'refit from the ledger' : 'not yet validated'}.${ood.length ? ` Outside the training range (${ood.map((j) => QUANT_FEATURES[j].label).join(', ')}): the model never saw a token like this, so treat the number as a rough guess.` : ''}${!(e2.brier < e2.brierBase) ? ' Its probabilities are not better calibrated than the base rate.' : ''}${ok3 ? '' : ' The 3× fit diverged; 3× is scaled from the 2× model.'}`,
    },
    topDrivers: drivers.filter((d) => Math.abs(d.logOdds) > 0.02).slice(0, 6),
    earlyRadarScore: input.radar ?? input.qual?.radar,
    features: x0,
    qualVec: q ? qualVector(q) : QUAL_RULES.map(() => 0),
    at: input.now ?? Date.now(),
  };
}

// ── Prediction ledger ───────────────────────────────────────────────────────────────────────────────────────────

export const LEDGER_KEY = 'trademax.coin.pumpPredict.ledger.v1';
export const MODEL_KEY = 'trademax.coin.pumpPredict.model.v1';
export const LEDGER_MAX = 1500;
/** Minimum resolved entries (and positives) before the qualitative weights are refit from the ledger. */
export const REFIT_MIN_N = 200;
export const REFIT_MIN_POS = 15;

export interface LedgerEntry {
  /** Resolution impossible: the candles available no longer cover the prediction window (never counted). */
  uncovered?: boolean;
  id: string;
  chainId: string;
  address: string;
  pool: string;
  symbol: string;
  t: number;
  horizonH: number;
  price0: number;
  p2: number;
  p3: number;
  /** Quantitative-only probabilities (validated layer) at prediction time. */
  b2: number;
  b3: number;
  qualLogit: number;
  x: number[];
  q: number[];
  radar?: number;
  outcome?: { at: number; peak: number; hit2: boolean; hit3: boolean; bars: number };
}

export interface LedgerState {
  v: 1;
  entries: LedgerEntry[];
  /** Weights refit from resolved entries (undefined until N ≥ REFIT_MIN_N). */
  qualWeights?: QualWeights;
  refitN?: number;
  refitAt?: number;
}

export interface KV {
  getItem(k: string): string | null;
  setItem(k: string, v: string): void;
}

const r4 = (x: number) => Math.round(x * 1e4) / 1e4;

export class PumpLedger {
  state: LedgerState;
  constructor(
    private readonly kv?: KV,
    private readonly key = LEDGER_KEY,
  ) {
    this.state = { v: 1, entries: [] };
    try {
      const raw = kv?.getItem(key);
      const j = raw ? (JSON.parse(raw) as LedgerState) : undefined;
      if (j && Array.isArray(j.entries)) this.state = { v: 1, entries: j.entries.filter((e) => e && typeof e.t === 'number'), qualWeights: j.qualWeights, refitN: j.refitN, refitAt: j.refitAt };
    } catch {
      /* corrupt: start empty */
    }
  }
  save(): void {
    try {
      this.kv?.setItem(this.key, JSON.stringify(this.state));
    } catch {
      /* quota */
    }
  }
  /**
   * Log a live prediction. De-duped: one open entry per token per horizon per quarter-horizon window.
   * Returns the entry (or undefined when de-duped).
   */
  log(tok: { chainId: string; address: string; pool?: string; symbol?: string; price: number }, pr: PumpPrediction): LedgerEntry | undefined {
    if (!(tok.price > 0) || pr.blocked) return undefined;
    const minGap = (pr.horizonH * H_MS) / 4;
    const dup = this.state.entries.find((e) => e.chainId === tok.chainId && e.address.toLowerCase() === tok.address.toLowerCase() && e.horizonH === pr.horizonH && Math.abs(pr.at - e.t) < minGap);
    if (dup) return undefined;
    const e: LedgerEntry = {
      id: `${tok.chainId}:${tok.address}:${pr.horizonH}:${pr.at}`,
      chainId: tok.chainId,
      address: tok.address,
      pool: tok.pool ?? '',
      symbol: tok.symbol ?? '',
      t: pr.at,
      horizonH: pr.horizonH,
      price0: tok.price,
      p2: r6(Math.max(1e-6, pr.pump2x)),
      p3: r6(Math.max(1e-6, pr.pump3x)),
      b2: r6(Math.max(1e-6, pr.base.pump2x)),
      b3: r6(Math.max(1e-6, pr.base.pump3x)),
      qualLogit: r4(pr.qualLogit),
      x: pr.features.map(r4),
      q: pr.qualVec,
      radar: pr.earlyRadarScore,
    };
    this.state.entries.push(e);
    if (this.state.entries.length > LEDGER_MAX) {
      // Drop the oldest resolved entries first, then the oldest open ones.
      const res = this.state.entries.filter((x) => x.outcome);
      const drop = new Set((res.length ? res : this.state.entries).slice(0, this.state.entries.length - LEDGER_MAX).map((x) => x.id));
      this.state.entries = this.state.entries.filter((x) => !drop.has(x.id));
    }
    this.save();
    return e;
  }
  /** Open entries whose horizon has elapsed. */
  due(now = Date.now()): LedgerEntry[] {
    return this.state.entries.filter((e) => !e.outcome && !e.uncovered && e.t + e.horizonH * H_MS <= now);
  }
  /**
   * Resolve an entry from candles: peak over bars that START strictly after the prediction time and no later than
   * t + H (future bars only). A token with no trades in the window (dead pool) resolves as a miss.
   */
  resolve(id: string, candles: readonly Candle[], now = Date.now(), peakOn: 'close' | 'high' = 'close'): LedgerEntry | undefined {
    const e = this.state.entries.find((x) => x.id === id);
    if (!e || e.outcome || e.t + e.horizonH * H_MS > now) return undefined;
    const end = e.t + e.horizonH * H_MS;
    // The candles fetched late may no longer reach back to the prediction: that is missing data, not a miss
    // (scoring it as a miss would bias the refit). A pool with bars around the window but none in it is dead → miss.
    if (!candles.length || candles[0].t > e.t + H_MS) {
      e.uncovered = true;
      this.save();
      return undefined;
    }
    const win = candles.filter((c) => c.t > e.t && c.t <= end);
    const pk = win.reduce((m, c) => Math.max(m, peakOn === 'high' ? c.h : c.c), 0);
    const peak = pk > 0 ? pk / e.price0 : 0;
    e.outcome = { at: now, peak: r4(peak), hit2: peak >= 2, hit3: peak >= 3, bars: win.length };
    this.save();
    return e;
  }
  resolved(): LedgerEntry[] {
    return this.state.entries.filter((e) => e.outcome);
  }
  /** Refit the qualitative weights from resolved entries (shrunk toward the priors). undefined while N is too small. */
  refit(minN = REFIT_MIN_N, now = Date.now()): QualWeights | undefined {
    const res = this.resolved().filter((e) => e.q.length === QUAL_RULES.length);
    const y = res.map((e) => (e.outcome!.hit2 ? 1 : 0));
    const pos = y.reduce<number>((s, v) => s + v, 0);
    if (res.length < minN || pos < REFIT_MIN_POS || pos === res.length) return undefined;
    const m = fitLogReg(
      res.map((e) => e.q),
      y,
      { raw: true, lambda: 5, iters: 80, offset: res.map((e) => clamp(logit(e.b2), -8, 8)), prior: QUAL_RULES.map((r) => r.w) },
    );
    // The fit has its own intercept: fold the drift of the base model into it is not wanted, keep only rule weights.
    const w: QualWeights = Object.fromEntries(QUAL_RULES.map((r, j) => [r.id, r6(clamp(m.w[j], -1, 1))]));
    this.state.qualWeights = w;
    this.state.refitN = res.length;
    this.state.refitAt = now;
    this.save();
    return w;
  }
}

export interface LedgerStats {
  open: number;
  resolved: number;
  hits2: number;
  hits3: number;
  /** Full model (qualitative included). */
  brier2: number;
  brier3: number;
  auc2: number;
  auc3: number;
  /** Quantitative-only, same entries (does the qualitative layer help?). */
  brierBase2: number;
  aucBase2: number;
  calibration2: CalBin[];
  /** Hit rate of the k highest-probability resolved predictions. */
  p10: number;
  p20: number;
  baseRate2: number;
  byHorizon: Record<string, { n: number; hit2: number; meanP2: number }>;
}

export function ledgerStats(entries: readonly LedgerEntry[]): LedgerStats {
  const res = entries.filter((e) => e.outcome);
  const p2 = res.map((e) => e.p2);
  const p3 = res.map((e) => e.p3);
  const b2 = res.map((e) => e.b2);
  const y2 = res.map((e) => (e.outcome!.hit2 ? 1 : 0));
  const y3 = res.map((e) => (e.outcome!.hit3 ? 1 : 0));
  const byHorizon: LedgerStats['byHorizon'] = {};
  for (const e of res) {
    const k = `${e.horizonH}h`;
    const b = (byHorizon[k] ??= { n: 0, hit2: 0, meanP2: 0 });
    b.n++;
    b.hit2 += e.outcome!.hit2 ? 1 : 0;
    b.meanP2 += (e.p2 - b.meanP2) / b.n;
  }
  const hits2 = y2.reduce<number>((s, v) => s + v, 0);
  return {
    open: entries.length - res.length,
    resolved: res.length,
    hits2,
    hits3: y3.reduce<number>((s, v) => s + v, 0),
    brier2: brier(p2, y2),
    brier3: brier(p3, y3),
    auc2: auc(p2, y2),
    auc3: auc(p3, y3),
    brierBase2: brier(b2, y2),
    aucBase2: auc(b2, y2),
    calibration2: calibration(p2, y2, 5),
    p10: precisionAtK(p2, y2, 10),
    p20: precisionAtK(p2, y2, 20),
    baseRate2: res.length ? hits2 / res.length : NaN,
    byHorizon,
  };
}

// ── Live helpers (injectable I/O) ───────────────────────────────────────────────────────────────────────────────

export interface PredictDeps {
  pairs: (chainId: string, address: string) => Promise<TokenPair[]>;
  ohlcv: (chainId: string, pool: string) => Promise<Candle[]>;
  model: (horizonH: number) => QuantModel | undefined;
  /** Optional extras (cached deep scan, launch forensics, smart money, regime, radar score). */
  extras?: (p: TokenPair) => Parameters<typeof qualFromToken>[1] | undefined;
  weights?: () => { w: QualWeights; validated: boolean };
  ledger?: PumpLedger;
  now?: () => number;
}

/** Fetch the best pair + hourly candles, then predict (and log to the ledger when one is injected). */
export async function predictTokenWith(deps: PredictDeps, chainId: string, address: string, horizonH: number = 24): Promise<(PumpPrediction & { pair: TokenPair; candles: Candle[] }) | undefined> {
  const model = deps.model(horizonH);
  if (!model) return undefined;
  const pairs = (await deps.pairs(chainId, address)).filter((p) => p.address.toLowerCase() === address.toLowerCase() || p.pairAddress.toLowerCase() === address.toLowerCase());
  const pair = [...pairs].sort((a, b) => b.liquidityUsd - a.liquidityUsd)[0];
  if (!pair) return undefined;
  const candles = await deps.ohlcv(chainId, pair.pairAddress);
  const ex = deps.extras?.(pair);
  const qual = qualFromToken(pair, ex ?? {});
  const wt = deps.weights?.() ?? { w: PRIOR_WEIGHTS, validated: false };
  const now = deps.now?.() ?? Date.now();
  const pr = predict({ candles, createdAt: pair.createdAt, qual, radar: ex?.radar, now }, model, wt.w, wt.validated);
  if (!pr) return undefined;
  const last = candles[candles.length - 1];
  deps.ledger?.log({ chainId, address: pair.address, pool: pair.pairAddress, symbol: pair.symbol, price: last?.c || pair.priceUsd }, pr);
  return { ...pr, pair, candles };
}

/** Resolve every due ledger entry (one OHLCV call each, capped per run to stay rate-limit friendly). */
export async function resolveDue(ledger: PumpLedger, ohlcv: (chainId: string, pool: string) => Promise<Candle[]>, now = Date.now(), maxPerRun = 6): Promise<number> {
  let n = 0;
  for (const e of ledger.due(now).slice(0, maxPerRun)) {
    if (!e.pool) continue;
    try {
      const c = await ohlcv(e.chainId, e.pool);
      if (ledger.resolve(e.id, c, now)) n++;
    } catch {
      /* try again next run */
    }
  }
  return n;
}

/** Parse a stored model (or undefined). */
export function parseModel(raw: string | null | undefined): QuantModel | undefined {
  try {
    const j = raw ? (JSON.parse(raw) as QuantModel) : undefined;
    return j && j.v === 1 && Array.isArray(j.m2?.w) && j.m2.w.length === N_QUANT && j.eval2 ? j : undefined;
  } catch {
    return undefined;
  }
}

// ── Bundled default models (filled from the real GeckoTerminal walk-forward run) ──
export const DEFAULT_MODELS: Partial<Record<number, QuantModel>> = {"6":{"v":1,"horizonH":6,"trainedAt":1797300000000,"features":["logAge","volSurge","mom6","mom24","accel","atrPct","dd","rangeComp","breakout","buyShare","logVol24","fromFirst"],"m2":{"mean":[5.9693,-0.13015,0.00077135,0.0042238,-0.000048817,0.032734,0.079415,-0.75711,-0.064265,0.49039,5.8008,-0.078857],"std":[0.21212,0.77837,0.094072,0.18321,0.089478,0.045377,0.093695,0.65385,0.11342,0.23758,1.0705,0.53706],"w":[-0.15845,0.030605,-0.0049423,0.056886,0.12526,0.14866,0.1788,0.047549,-0.032135,-0.10397,-0.087547,-0.03879],"b":-6.5824,"n":10048,"pos":19},"m3":{"mean":[5.9693,-0.13015,0.00077135,0.0042238,-0.000048817,0.032734,0.079415,-0.75711,-0.064265,0.49039,5.8008,-0.078857],"std":[0.21212,0.77837,0.094072,0.18321,0.089478,0.045377,0.093695,0.65385,0.11342,0.23758,1.0705,0.53706],"w":[-1.4959,-0.5308,-1.6442,0.4321,0.82459,2.379,2.4233,-0.53712,-1.986,-1.2419,-0.69342,-0.7596],"b":-907460000,"n":10048,"pos":6},"eval2":{"target":2,"horizonH":6,"n":5027,"pos":15,"baseRate":0.0029839,"auc":0.59368,"brier":0.0029868,"brierBase":0.0029794,"logLoss":0.022492,"ece":0.0017522,"calibration":[{"lo":1.8112e-8,"hi":0.00050904,"n":629,"meanP":0.000306,"hitRate":0.0063593},{"lo":0.00050964,"hi":0.0007235,"n":629,"meanP":0.00065137,"hitRate":0},{"lo":0.0007245,"hi":0.00079124,"n":629,"meanP":0.00076803,"hitRate":0},{"lo":0.00079124,"hi":0.00080978,"n":629,"meanP":0.00079937,"hitRate":0.0015898},{"lo":0.00080981,"hi":0.0008938,"n":629,"meanP":0.00083891,"hitRate":0.0015898},{"lo":0.00089384,"hi":0.0014613,"n":629,"meanP":0.0011234,"hitRate":0.0031797},{"lo":0.0014618,"hi":0.0021862,"n":629,"meanP":0.0017877,"hitRate":0.0015898},{"lo":0.0021936,"hi":0.27833,"n":624,"meanP":0.0068579,"hitRate":0.0096154}],"p10":{"precision":0.00875,"base":0.0029851,"groups":80,"picks":800},"p20":{"precision":0.004375,"base":0.0029851,"groups":80,"picks":1600},"topDecile":0.0099404,"folds":[{"cut":1795600000000,"end":1796000000000,"trainN":5005,"testN":1257,"testPos":1,"auc":0.044586},{"cut":1796000000000,"end":1796500000000,"trainN":6223,"testN":1229,"testPos":3,"auc":0.75421},{"cut":1796500000000,"end":1796900000000,"trainN":7493,"testN":1245,"testPos":0,"auc":NaN},{"cut":1796900000000,"end":1797300000000,"trainN":8739,"testN":1296,"testPos":11,"auc":0.50449}],"lambdas":[3,300,30,30],"series":74,"from":1792600000000,"to":1797300000000},"eval3":{"target":3,"horizonH":6,"n":5027,"pos":5,"baseRate":0.00099463,"auc":0.19777,"brier":0.00099442,"brierBase":0.00099443,"logLoss":0.0091623,"ece":0.0010562,"calibration":[{"lo":0.000099258,"hi":0.0001142,"n":629,"meanP":0.00011362,"hitRate":0.0015898},{"lo":0.0001142,"hi":0.00011729,"n":629,"meanP":0.00011498,"hitRate":0.0047695},{"lo":0.0001173,"hi":0.00013319,"n":629,"meanP":0.00013188,"hitRate":0.0015898},{"lo":0.00013319,"hi":0.00013608,"n":629,"meanP":0.00013389,"hitRate":0},{"lo":0.00013618,"hi":0.00016058,"n":629,"meanP":0.00015902,"hitRate":0},{"lo":0.00016058,"hi":0.00019174,"n":629,"meanP":0.00016219,"hitRate":0},{"lo":0.00019297,"hi":0.0001993,"n":629,"meanP":0.00019857,"hitRate":0},{"lo":0.0001993,"hi":0.00021306,"n":624,"meanP":0.00020082,"hitRate":0}],"p10":{"precision":0.00375,"base":0.00099502,"groups":80,"picks":800},"p20":{"precision":0.001875,"base":0.00099502,"groups":80,"picks":1600},"topDecile":0,"folds":[{"cut":1795600000000,"end":1796000000000,"trainN":5005,"testN":1257,"testPos":0,"auc":NaN},{"cut":1796000000000,"end":1796500000000,"trainN":6223,"testN":1229,"testPos":0,"auc":NaN},{"cut":1796500000000,"end":1796900000000,"trainN":7493,"testN":1245,"testPos":0,"auc":NaN},{"cut":1796900000000,"end":1797300000000,"trainN":8739,"testN":1296,"testPos":5,"auc":0.76933}],"lambdas":[300,300,300,300],"series":74,"from":1792600000000,"to":1797300000000},"source":"GeckoTerminal hourly OHLCV, 74 pools (solana, base, bsc, eth), collected 2026-12-15","phaseStudy":[{"phase":"pre-pump","n":2169,"hit2":0,"hit3":0,"rate2":0,"rate3":0},{"phase":"early","n":148,"hit2":0,"hit3":0,"rate2":0,"rate3":0},{"phase":"mid","n":583,"hit2":0,"hit3":0,"rate2":0,"rate3":0},{"phase":"late","n":66,"hit2":1,"hit3":0,"rate2":0.015152,"rate3":0},{"phase":"exhausted","n":65,"hit2":0,"hit3":0,"rate2":0,"rate3":0},{"phase":"none","n":7017,"hit2":18,"hit3":6,"rate2":0.0025652,"rate3":0.00085507}]},"24":{"v":1,"horizonH":24,"trainedAt":1797300000000,"features":["logAge","volSurge","mom6","mom24","accel","atrPct","dd","rangeComp","breakout","buyShare","logVol24","fromFirst"],"m2":{"mean":[5.9727,-0.13665,0.0004051,0.00092011,-0.00039493,0.031962,0.078312,-0.76264,-0.063116,0.4903,5.7953,-0.088148],"std":[0.19989,0.7745,0.085621,0.16436,0.082488,0.042996,0.091398,0.65249,0.10986,0.23796,1.0753,0.51297],"w":[-0.14448,0.00056794,0.087392,0.15737,0.018177,0.18367,0.22764,-0.017818,-0.045865,0.010842,-0.1604,-0.075593],"b":-4.8639,"n":9827,"pos":97},"m3":{"mean":[5.9727,-0.13665,0.0004051,0.00092011,-0.00039493,0.031962,0.078312,-0.76264,-0.063116,0.4903,5.7953,-0.088148],"std":[0.19989,0.7745,0.085621,0.16436,0.082488,0.042996,0.091398,0.65249,0.10986,0.23796,1.0753,0.51297],"w":[6.4834,-0.019925,0.029473,0.05468,0.0095338,-0.73283,0.80449,0.031402,0.311,0.0020297,0.22539,0.20562],"b":-4.8252,"n":9827,"pos":40},"eval2":{"target":2,"horizonH":24,"n":4928,"pos":66,"baseRate":0.013393,"auc":0.81634,"brier":0.013848,"brierBase":0.013265,"logLoss":0.070104,"ece":0.0085206,"calibration":[{"lo":0.00056806,"hi":0.0039184,"n":616,"meanP":0.0029936,"hitRate":0},{"lo":0.0039188,"hi":0.0046632,"n":616,"meanP":0.0043447,"hitRate":0.0048701},{"lo":0.0046633,"hi":0.0050971,"n":616,"meanP":0.0048834,"hitRate":0.0064935},{"lo":0.0050975,"hi":0.005377,"n":616,"meanP":0.0052388,"hitRate":0},{"lo":0.0053774,"hi":0.0057509,"n":616,"meanP":0.0055441,"hitRate":0.0016234},{"lo":0.0057514,"hi":0.0064553,"n":616,"meanP":0.0060602,"hitRate":0.019481},{"lo":0.0064563,"hi":0.008329,"n":616,"meanP":0.0072315,"hitRate":0.011364},{"lo":0.0083298,"hi":0.99695,"n":616,"meanP":0.026988,"hitRate":0.063312}],"p10":{"precision":0.049367,"base":0.013398,"groups":79,"picks":790},"p20":{"precision":0.032278,"base":0.013398,"groups":79,"picks":1580},"topDecile":0.073022,"folds":[{"cut":1795500000000,"end":1796000000000,"trainN":4701,"testN":1209,"testPos":5,"auc":0.8613},{"cut":1796000000000,"end":1796400000000,"trainN":5915,"testN":1260,"testPos":7,"auc":0.34466},{"cut":1796400000000,"end":1796800000000,"trainN":7126,"testN":1192,"testPos":10,"auc":0.80939},{"cut":1796800000000,"end":1797200000000,"trainN":8358,"testN":1267,"testPos":44,"auc":0.85715}],"lambdas":[30,300,100,300],"series":72,"from":1792600000000,"to":1797200000000},"eval3":{"target":3,"horizonH":24,"n":4928,"pos":32,"baseRate":0.0064935,"auc":0.63724,"brier":0.006477,"brierBase":0.0064783,"logLoss":0.043434,"ece":0.0052191,"calibration":[{"lo":0.0001561,"hi":0.001272,"n":616,"meanP":0.0010081,"hitRate":0.0032468},{"lo":0.0012721,"hi":0.001303,"n":616,"meanP":0.0012892,"hitRate":0},{"lo":0.0013031,"hi":0.0013284,"n":616,"meanP":0.0013148,"hitRate":0.0081169},{"lo":0.0013284,"hi":0.0013655,"n":616,"meanP":0.0013451,"hitRate":0.0016234},{"lo":0.0013656,"hi":0.0014233,"n":616,"meanP":0.0013927,"hitRate":0.0064935},{"lo":0.0014238,"hi":0.001526,"n":616,"meanP":0.0014704,"hitRate":0.011364},{"lo":0.0015269,"hi":0.0017815,"n":616,"meanP":0.0016321,"hitRate":0.011364},{"lo":0.0017816,"hi":0.093964,"n":616,"meanP":0.0033212,"hitRate":0.0097403}],"p10":{"precision":0.022785,"base":0.0064961,"groups":79,"picks":790},"p20":{"precision":0.015823,"base":0.0064961,"groups":79,"picks":1580},"topDecile":0.010142,"folds":[{"cut":1795500000000,"end":1796000000000,"trainN":4701,"testN":1209,"testPos":2,"auc":0.54225},{"cut":1796000000000,"end":1796400000000,"trainN":5915,"testN":1260,"testPos":1,"auc":0.00079428},{"cut":1796400000000,"end":1796800000000,"trainN":7126,"testN":1192,"testPos":0,"auc":NaN},{"cut":1796800000000,"end":1797200000000,"trainN":8358,"testN":1267,"testPos":29,"auc":0.8787}],"lambdas":[10,300,100,300],"series":72,"from":1792600000000,"to":1797200000000},"source":"GeckoTerminal hourly OHLCV, 74 pools (solana, base, bsc, eth), collected 2026-12-15","phaseStudy":[{"phase":"pre-pump","n":2140,"hit2":4,"hit3":0,"rate2":0.0018692,"rate3":0},{"phase":"early","n":144,"hit2":2,"hit3":0,"rate2":0.013889,"rate3":0},{"phase":"mid","n":552,"hit2":7,"hit3":3,"rate2":0.012681,"rate3":0.0054348},{"phase":"late","n":62,"hit2":3,"hit3":3,"rate2":0.048387,"rate3":0.048387},{"phase":"exhausted","n":58,"hit2":1,"hit3":0,"rate2":0.017241,"rate3":0},{"phase":"none","n":6871,"hit2":80,"hit3":34,"rate2":0.011643,"rate3":0.0049483}]},"72":{"v":1,"horizonH":72,"trainedAt":1797300000000,"features":["logAge","volSurge","mom6","mom24","accel","atrPct","dd","rangeComp","breakout","buyShare","logVol24","fromFirst"],"m2":{"mean":[5.9809,-0.13538,-0.00050233,-0.0014728,-0.0001535,0.031031,0.077121,-0.76536,-0.062202,0.48866,5.7912,-0.10318],"std":[0.15891,0.76502,0.078196,0.15557,0.074657,0.040614,0.088194,0.64928,0.1048,0.23867,1.0834,0.46016],"w":[-0.1244,0.019932,0.061753,0.12585,0.0090237,0.15311,0.21431,0.014124,-0.12284,0.010249,-0.15775,-0.10497],"b":-3.6712,"n":9263,"pos":269},"m3":{"mean":[5.9809,-0.13538,-0.00050233,-0.0014728,-0.0001535,0.031031,0.077121,-0.76536,-0.062202,0.48866,5.7912,-0.10318],"std":[0.15891,0.76502,0.078196,0.15557,0.074657,0.040614,0.088194,0.64928,0.1048,0.23867,1.0834,0.46016],"w":[-0.16039,0.015035,0.050099,0.079797,0.0096284,0.11237,0.146,-0.0036413,-0.086555,0.0028372,-0.099013,-0.10051],"b":-4.3013,"n":9263,"pos":139},"eval2":{"target":2,"horizonH":72,"n":4667,"pos":161,"baseRate":0.034498,"auc":0.8068,"brier":0.032828,"brierBase":0.033507,"logLoss":0.14231,"ece":0.015036,"calibration":[{"lo":0.0034622,"hi":0.012905,"n":584,"meanP":0.011054,"hitRate":0.0017123},{"lo":0.012908,"hi":0.014246,"n":584,"meanP":0.013567,"hitRate":0.005137},{"lo":0.014248,"hi":0.015674,"n":584,"meanP":0.014926,"hitRate":0.0017123},{"lo":0.015675,"hi":0.01747,"n":584,"meanP":0.016566,"hitRate":0.017123},{"lo":0.01747,"hi":0.019422,"n":584,"meanP":0.018377,"hitRate":0.017123},{"lo":0.019427,"hi":0.023538,"n":584,"meanP":0.021239,"hitRate":0.058219},{"lo":0.023544,"hi":0.033251,"n":584,"meanP":0.027443,"hitRate":0.039384},{"lo":0.033278,"hi":0.99986,"n":579,"meanP":0.097671,"hitRate":0.13644}],"p10":{"precision":0.10132,"base":0.034298,"groups":76,"picks":760},"p20":{"precision":0.080263,"base":0.034298,"groups":76,"picks":1520},"topDecile":0.14133,"folds":[{"cut":1795400000000,"end":1795800000000,"trainN":3916,"testN":1154,"testPos":10,"auc":0.9528},{"cut":1795800000000,"end":1796300000000,"trainN":5067,"testN":1195,"testPos":30,"auc":0.72134},{"cut":1796300000000,"end":1796700000000,"trainN":6225,"testN":1115,"testPos":26,"auc":0.69439},{"cut":1796700000000,"end":1797100000000,"trainN":7368,"testN":1203,"testPos":95,"auc":0.86019}],"lambdas":[100,300,300,300],"series":68,"from":1792600000000,"to":1797100000000},"eval3":{"target":3,"horizonH":72,"n":4667,"pos":94,"baseRate":0.020141,"auc":0.72132,"brier":0.021561,"brierBase":0.019884,"logLoss":0.10376,"ece":0.0095122,"calibration":[{"lo":0.0014721,"hi":0.0062303,"n":584,"meanP":0.0052471,"hitRate":0.0034247},{"lo":0.0062324,"hi":0.0067131,"n":584,"meanP":0.0064769,"hitRate":0.0017123},{"lo":0.0067139,"hi":0.007207,"n":584,"meanP":0.006965,"hitRate":0.005137},{"lo":0.0072081,"hi":0.0078125,"n":584,"meanP":0.0074973,"hitRate":0.02226},{"lo":0.0078133,"hi":0.0085212,"n":584,"meanP":0.0081467,"hitRate":0.02226},{"lo":0.0085221,"hi":0.0098212,"n":584,"meanP":0.0090848,"hitRate":0.034247},{"lo":0.0098329,"hi":0.012891,"n":584,"meanP":0.011132,"hitRate":0.023973},{"lo":0.012897,"hi":0.99638,"n":579,"meanP":0.047631,"hitRate":0.048359}],"p10":{"precision":0.043421,"base":0.019936,"groups":76,"picks":760},"p20":{"precision":0.042105,"base":0.019936,"groups":76,"picks":1520},"topDecile":0.053533,"folds":[{"cut":1795400000000,"end":1795800000000,"trainN":3916,"testN":1154,"testPos":5,"auc":0.89974},{"cut":1795800000000,"end":1796300000000,"trainN":5067,"testN":1195,"testPos":7,"auc":0.72415},{"cut":1796300000000,"end":1796700000000,"trainN":6225,"testN":1115,"testPos":15,"auc":0.65982},{"cut":1796700000000,"end":1797100000000,"trainN":7368,"testN":1203,"testPos":67,"auc":0.7745}],"lambdas":[100,300,300,300],"series":68,"from":1792600000000,"to":1797100000000},"source":"GeckoTerminal hourly OHLCV, 74 pools (solana, base, bsc, eth), collected 2026-12-15","phaseStudy":[{"phase":"pre-pump","n":2043,"hit2":32,"hit3":17,"rate2":0.015663,"rate3":0.0083211},{"phase":"early","n":125,"hit2":5,"hit3":2,"rate2":0.04,"rate3":0.016},{"phase":"mid","n":504,"hit2":19,"hit3":4,"rate2":0.037698,"rate3":0.0079365},{"phase":"late","n":53,"hit2":6,"hit3":4,"rate2":0.11321,"rate3":0.075472},{"phase":"exhausted","n":50,"hit2":7,"hit3":4,"rate2":0.14,"rate3":0.08},{"phase":"none","n":6488,"hit2":200,"hit3":108,"rate2":0.030826,"rate3":0.016646}]}} as unknown as Partial<Record<number, QuantModel>>;
