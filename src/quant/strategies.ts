/**
 * Strategy Lab strategies. Each one is a pure function (aligned panel, params) → target weights[t][j].
 * No look-ahead: weights[t] only read rows 0…t, and the backtester applies them to the return of bar t+1.
 * Weights are fractions of equity (positive long, negative short); the backtester caps gross leverage.
 */
import { Aligned, column, INTERVAL_MS } from './data';
import {
  adfTest,
  correlation,
  covarianceMatrix,
  csRank,
  engleGranger,
  ewmaVol,
  firstPrincipalComponent,
  halfLife,
  hurst,
  mean,
  std,
} from './stats';

export type ParamValue = number | string;
export type Params = Record<string, ParamValue>;

export interface ParamSpec {
  key: string;
  label: string;
  type: 'number' | 'select' | 'text';
  default: ParamValue;
  min?: number;
  max?: number;
  step?: number;
  options?: string[];
  /** Values tried by the walk-forward / grid search (first two numeric params with a grid are used). */
  grid?: ParamValue[];
}

export interface StrategyDef {
  id: string;
  name: string;
  family: string;
  /** Plain-language trading rules shown in the UI. */
  rules: string;
  params: ParamSpec[];
  needsFunding?: boolean;
  /** Preset universe id that suits it. */
  universe?: string;
  /** Coins that must be in the panel. */
  requires?: string[];
  minAssets?: number;
  run(d: Aligned, p: Params): number[][];
}

const n = (p: Params, k: string, def: number): number => {
  const v = Number(p[k]);
  return Number.isFinite(v) ? v : def;
};
const s = (p: Params, k: string, def: string): string => (p[k] === undefined || p[k] === '' ? def : String(p[k]));
const zeros = (d: Aligned): number[][] => d.times.map(() => d.assets.map(() => 0));
const logCol = (d: Aligned, j: number): number[] => d.closes.map((r) => Math.log(r[j]));

export const defaults = (def: StrategyDef): Params => Object.fromEntries(def.params.map((x) => [x.key, x.default]));

/** Long the top quantile, short the bottom (gross 1, net 0). NaN scores are skipped. */
export function quantileWeights(scores: readonly number[], q: number, longOnly = false): number[] {
  const idx = scores.map((v, i) => [v, i] as const).filter(([v]) => Number.isFinite(v));
  const w = scores.map(() => 0);
  if (idx.length < 2) return w;
  idx.sort((a, b) => b[0] - a[0]);
  const k = Math.max(1, Math.min(Math.floor(idx.length / 2), Math.round(q * idx.length)));
  for (let i = 0; i < k; i++) w[idx[i][1]] += longOnly ? 1 / k : 0.5 / k;
  if (!longOnly) for (let i = 0; i < k; i++) w[idx[idx.length - 1 - i][1]] -= 0.5 / k;
  return w;
}

/** Scales each date's weights so the strategy's trailing realised vol ≈ target (causal, capped). */
export function applyVolTarget(w: number[][], d: Aligned, targetVol = 0.15, window = 30, maxLev = 3): number[][] {
  const port: number[] = [0];
  for (let t = 1; t < d.times.length; t++) port.push(w[t - 1].reduce((a, x, j) => a + x * (Math.exp(d.rets[t][j]) - 1), 0));
  return w.map((row, t) => {
    if (t < window) return row.map(() => 0);
    const vol = std(port.slice(t - window + 1, t + 1)) * Math.sqrt(d.periodsPerYear);
    const k = vol > 0 ? Math.min(maxLev, targetVol / vol) : 0;
    return row.map((x) => x * k);
  });
}

// ── Trend / momentum ─────────────────────────────────────────────────────────

function tsmom(d: Aligned, p: Params): number[][] {
  const lbs = s(p, 'lookbacks', '20,60,120').split(',').map(Number).filter((x) => x > 0);
  const tv = n(p, 'targetVol', 0.15);
  const N = d.assets.length;
  const vols = d.assets.map((_, j) => ewmaVol(column(d.rets, j).slice(1), 0.94, d.periodsPerYear));
  return d.times.map((_, t) =>
    d.assets.map((__, j) => {
      const usable = lbs.filter((L) => t - L >= 0);
      const vol = vols[j][t - 1];
      if (!usable.length || !(vol > 0)) return 0;
      const sig = mean(usable.map((L) => Math.sign(Math.log(d.closes[t][j] / d.closes[t - L][j]))));
      return (sig * tv) / vol / Math.sqrt(N);
    }),
  );
}

function xsmom(d: Aligned, p: Params): number[][] {
  const L = n(p, 'lookback', 60);
  const skip = n(p, 'skip', 5);
  const q = n(p, 'quantile', 0.3);
  return d.times.map((_, t) => {
    if (t - L < 0 || skip >= L) return d.assets.map(() => 0);
    return quantileWeights(d.assets.map((__, j) => Math.log(d.closes[t - skip][j] / d.closes[t - L][j])), q);
  });
}

// ── Mean reversion ───────────────────────────────────────────────────────────

/** Stateful z-score fade: enter at ±entry, exit inside ±exit, stop beyond ±stop. Returns −1/0/+1. */
function fadePositions(z: readonly number[], entry: number, exit: number, stop = Infinity): number[] {
  let pos = 0;
  let blocked = false;
  return z.map((v) => {
    if (!Number.isFinite(v)) return (pos = 0);
    if (blocked && Math.abs(v) < entry) blocked = false;
    if (pos !== 0) {
      // Stop when the move keeps widening; exit near the mean or once z has crossed to the other side.
      if (Math.abs(v) > stop) (pos = 0), (blocked = true);
      else if (Math.abs(v) < exit || Math.sign(v) === pos) pos = 0;
    }
    if (pos === 0 && !blocked && Math.abs(v) >= entry && Math.abs(v) <= stop) pos = -Math.sign(v);
    return pos;
  });
}

function rollingZ(x: readonly number[], window: number): number[] {
  return x.map((_, t) => {
    if (t < window - 1) return NaN;
    const w = x.slice(t - window + 1, t + 1);
    const sd = std(w);
    return sd > 0 ? (x[t] - mean(w)) / sd : 0;
  });
}

function meanReversion(d: Aligned, p: Params): number[][] {
  const W = n(p, 'window', 20);
  const N = d.assets.length;
  const pos = d.assets.map((_, j) => fadePositions(rollingZ(logCol(d, j), W), n(p, 'entry', 1.5), n(p, 'exit', 0.25), n(p, 'stop', 4)));
  return d.times.map((_, t) => d.assets.map((__, j) => pos[j][t] / N));
}

// ── Pairs ────────────────────────────────────────────────────────────────────

export interface PairRow {
  a: string;
  b: string;
  ia: number;
  ib: number;
  beta: number;
  alpha: number;
  adfStat: number;
  crit5: number;
  p: number;
  halfLife: number;
  hurst: number;
  corr: number;
  /** Latest z-score of the spread vs the window's residual std. */
  z: number;
  cointegrated: boolean;
}

/** Engle-Granger screen of every pair over the last `window` rows ending at `end` (inclusive). */
export function scanPairs(d: Aligned, window = 120, end = d.times.length - 1, lags = 1): PairRow[] {
  const from = Math.max(0, end - window + 1);
  const logs = d.assets.map((_, j) => logCol(d, j).slice(from, end + 1));
  const rows: PairRow[] = [];
  for (let a = 0; a < d.assets.length; a++)
    for (let b = a + 1; b < d.assets.length; b++) {
      const eg = engleGranger(logs[a], logs[b], lags);
      if (!Number.isFinite(eg.adf.stat)) continue;
      const sd = std(eg.resid);
      rows.push({
        a: d.assets[a],
        b: d.assets[b],
        ia: a,
        ib: b,
        beta: eg.beta,
        alpha: eg.alpha,
        adfStat: eg.adf.stat,
        crit5: eg.adf.crit['5%'],
        p: eg.adf.pApprox,
        halfLife: halfLife(eg.resid),
        hurst: hurst(eg.resid),
        corr: correlation(logs[a].slice(1).map((v, i) => v - logs[a][i]), logs[b].slice(1).map((v, i) => v - logs[b][i])),
        z: sd > 0 ? eg.resid[eg.resid.length - 1] / sd : 0,
        cointegrated: eg.cointegrated,
      });
    }
  return rows.sort((x, y) => x.adfStat - y.adfStat);
}

function pairs(d: Aligned, p: Params): number[][] {
  const F = n(p, 'formation', 120);
  const every = Math.max(1, n(p, 'reform', 20));
  const K = Math.max(1, n(p, 'topK', 3));
  const pMax = n(p, 'pMax', 0.1);
  const entry = n(p, 'entry', 2);
  const exit = n(p, 'exit', 0.5);
  const stop = n(p, 'stop', 4);
  const logs = d.assets.map((_, j) => logCol(d, j));
  const w = zeros(d);
  type Active = { ia: number; ib: number; beta: number; alpha: number; sd: number; pos: number; blocked: boolean };
  let active: Active[] = [];
  for (let t = 0; t < d.times.length; t++) {
    if (t >= F - 1 && (t - (F - 1)) % every === 0) {
      const picks = scanPairs(d, F, t).filter((r) => r.p <= pMax && r.beta > 0 && Number.isFinite(r.halfLife) && r.halfLife < F / 2).slice(0, K);
      active = picks.map((r) => {
        const prev = active.find((x) => x.ia === r.ia && x.ib === r.ib);
        // Keep an open position's hedge so it is closed on the ratio it was opened with.
        if (prev && prev.pos !== 0) return prev;
        return { ia: r.ia, ib: r.ib, beta: r.beta, alpha: r.alpha, sd: std(logs[r.ia].slice(t - F + 1, t + 1).map((v, i) => v - r.alpha - r.beta * logs[r.ib][t - F + 1 + i])), pos: 0, blocked: false };
      });
    }
    for (const a of active) {
      const z = a.sd > 0 ? (logs[a.ia][t] - a.alpha - a.beta * logs[a.ib][t]) / a.sd : 0;
      if (a.blocked && Math.abs(z) < exit) a.blocked = false;
      if (a.pos !== 0 && Math.abs(z) > stop) (a.pos = 0), (a.blocked = true);
      else if (a.pos !== 0 && (Math.abs(z) < exit || Math.sign(z) === a.pos)) a.pos = 0;
      if (a.pos === 0 && !a.blocked && Math.abs(z) >= entry && Math.abs(z) <= stop) a.pos = -Math.sign(z);
      if (a.pos !== 0) {
        const g = 1 / K / (1 + Math.abs(a.beta));
        w[t][a.ia] += a.pos * g;
        w[t][a.ib] -= a.pos * a.beta * g;
      }
    }
  }
  return w;
}

// ── Statistical arbitrage basket ─────────────────────────────────────────────

/** Removes the components of w along 1 and β (dollar- and beta-neutral). */
export function neutralize(w: number[], beta: number[]): number[] {
  const dot = (a: number[], b: number[]) => a.reduce((x, v, i) => x + v * b[i], 0);
  const u1 = w.map(() => 1 / Math.sqrt(w.length));
  let u2 = beta.map((b, i) => b - dot(beta, u1) * u1[i]);
  const nu2 = Math.hypot(...u2);
  u2 = nu2 > 1e-9 ? u2.map((x) => x / nu2) : u2.map(() => 0);
  const a1 = dot(w, u1);
  const a2 = dot(w, u2);
  return w.map((x, i) => x - a1 * u1[i] - a2 * u2[i]);
}

function statArb(d: Aligned, p: Params): number[][] {
  const W = n(p, 'window', 60);
  const L = n(p, 'residLookback', 5);
  const factor = s(p, 'factor', 'pca');
  const N = d.assets.length;
  return d.times.map((_, t) => {
    if (t < W || N < 4) return d.assets.map(() => 0);
    const rows = d.rets.slice(t - W + 1, t + 1);
    const cols = d.assets.map((__, j) => rows.map((r) => r[j]));
    const v = factor === 'mean' ? d.assets.map(() => 1 / N) : firstPrincipalComponent(covarianceMatrix(cols));
    const f = rows.map((r) => r.reduce((a, x, j) => a + x * v[j], 0));
    const vf = std(f) ** 2;
    const beta = cols.map((c) => (vf > 0 ? covarianceMatrix([c, f])[0][1] / vf : 0));
    const score = cols.map((c, j) => {
      const e = c.map((x, i) => x - beta[j] * f[i]);
      const sd = std(e);
      const recent = e.slice(-L).reduce((a, x) => a + x, 0);
      return sd > 0 ? recent / (sd * Math.sqrt(L)) : 0;
    });
    const w = neutralize(score.map((x) => -x), beta);
    const gross = w.reduce((a, x) => a + Math.abs(x), 0);
    return gross > 0 ? w.map((x) => x / gross) : w;
  });
}

// ── Carry ────────────────────────────────────────────────────────────────────

function carryOn(d: Aligned, p: Params, include: (j: number) => boolean): number[][] {
  const L = n(p, 'lookback', 7);
  const q = n(p, 'quantile', 0.3);
  const start = d.fundingFrom ?? 0;
  const idx = d.assets.map((_, j) => j).filter((j) => include(j) && (d.fundingOk?.[j] ?? true));
  return d.times.map((_, t) => {
    const w = d.assets.map(() => 0);
    if (!d.funding || idx.length < 2 || t - L + 1 < start + 1) return w;
    // Score = −(average funding) so the most negative funding (shorts pay longs) ranks highest → long.
    const sc = idx.map((j) => -mean(d.funding!.slice(t - L + 1, t + 1).map((r) => r[j])));
    const sub = quantileWeights(sc, q);
    idx.forEach((j, k) => (w[j] = sub[k]));
    return w;
  });
}

const carry = (d: Aligned, p: Params) => carryOn(d, p, () => true);
const fxCarry = (d: Aligned, p: Params) => carryOn(d, p, (j) => d.cls[j] === 'fx');

// ── Factors / rotation / allocation ──────────────────────────────────────────

function factorScores(d: Aligned, p: Params, t: number): number[] {
  const mL = n(p, 'momLookback', 90);
  const skip = n(p, 'skip', 5);
  const vW = n(p, 'volWindow', 60);
  const rL = n(p, 'revLookback', 5);
  const which = s(p, 'factor', 'composite');
  const mom = d.assets.map((_, j) => (t - mL >= 0 ? Math.log(d.closes[t - skip][j] / d.closes[t - mL][j]) : NaN));
  const lowVol = d.assets.map((_, j) => (t >= vW ? -std(d.rets.slice(t - vW + 1, t + 1).map((r) => r[j])) : NaN));
  const rev = d.assets.map((_, j) => (t - rL >= 0 ? -Math.log(d.closes[t][j] / d.closes[t - rL][j]) : NaN));
  if (which === 'momentum') return mom;
  if (which === 'lowvol') return lowVol;
  if (which === 'reversal') return rev;
  const ranks = [csRank(mom), csRank(lowVol), csRank(rev)];
  return d.assets.map((_, j) => {
    const r = ranks.map((x) => x[j]).filter(Number.isFinite);
    return r.length === 3 ? mean(r) : NaN;
  });
}

function factorTilt(d: Aligned, p: Params): number[][] {
  const q = n(p, 'quantile', 0.3);
  const lo = s(p, 'longOnly', 'no') === 'yes';
  return d.times.map((_, t) => quantileWeights(factorScores(d, p, t), q, lo));
}

function sectorRotation(d: Aligned, p: Params): number[][] {
  const L = n(p, 'lookback', 60);
  const K = Math.max(1, n(p, 'topSectors', 2));
  const groups = new Map<string, number[]>();
  d.assets.forEach((a, j) => {
    const g = d.sectors[j] ?? a;
    if (!groups.has(g)) groups.set(g, []);
    groups.get(g)!.push(j);
  });
  return d.times.map((_, t) => {
    const w = d.assets.map(() => 0);
    if (t - L < 0) return w;
    const rs = [...groups.entries()].map(([g, js]) => ({ g, js, r: mean(js.map((j) => Math.log(d.closes[t][j] / d.closes[t - L][j]))) }));
    rs.sort((a, b) => b.r - a.r);
    const top = rs.slice(0, Math.min(K, rs.length)).filter((x) => s(p, 'absFilter', 'yes') === 'no' || x.r > 0);
    for (const x of top) for (const j of x.js) w[j] = 1 / Math.min(K, rs.length) / x.js.length;
    return w;
  });
}

/** Risk contributions RC_i = w_i (Σw)_i / √(wᵀΣw). */
export function riskContributions(w: readonly number[], cov: readonly number[][]): number[] {
  const sw = cov.map((row) => row.reduce((a, c, j) => a + c * w[j], 0));
  const vol = Math.sqrt(Math.max(0, w.reduce((a, x, i) => a + x * sw[i], 0)));
  return w.map((x, i) => (vol > 0 ? (x * sw[i]) / vol : 0));
}

/**
 * Equal-risk-contribution weights (long-only, sum 1) by cyclical coordinate descent:
 * each x_i solves Σ_ii x_i² + (Σ_{j≠i} Σ_ij x_j) x_i − b = 0, then x is normalised.
 */
export function ercWeights(cov: readonly number[][], iters = 500, tol = 1e-10): number[] {
  const N = cov.length;
  const b = 1 / N;
  let x = cov.map((row, i) => 1 / Math.sqrt(Math.max(row[i], 1e-18)));
  for (let k = 0; k < iters; k++) {
    let delta = 0;
    for (let i = 0; i < N; i++) {
      const sii = Math.max(cov[i][i], 1e-18);
      let c = 0;
      for (let j = 0; j < N; j++) if (j !== i) c += cov[i][j] * x[j];
      const xi = (-c + Math.sqrt(c * c + 4 * sii * b)) / (2 * sii);
      delta = Math.max(delta, Math.abs(xi - x[i]));
      x[i] = xi;
    }
    if (delta < tol) break;
  }
  const sum = x.reduce((a, v) => a + v, 0);
  x = x.map((v) => v / sum);
  return x;
}

function riskParity(d: Aligned, p: Params): number[][] {
  const W = n(p, 'window', 60);
  const mode = s(p, 'mode', 'erc');
  return d.times.map((_, t) => {
    if (t < W) return d.assets.map(() => 0);
    const cols = d.assets.map((__, j) => d.rets.slice(t - W + 1, t + 1).map((r) => r[j]));
    if (mode === 'inverse') {
      const iv = cols.map((c) => 1 / Math.max(std(c), 1e-9));
      const sum = iv.reduce((a, v) => a + v, 0);
      return iv.map((v) => v / sum);
    }
    return ercWeights(covarianceMatrix(cols));
  });
}

const equalWeight = (d: Aligned): number[][] => d.times.map(() => d.assets.map(() => 1 / d.assets.length));

function volTargetEq(d: Aligned, p: Params): number[][] {
  return applyVolTarget(equalWeight(d), d, n(p, 'targetVol', 0.15), n(p, 'window', 30), n(p, 'maxLev', 2));
}

// ── Spreads ──────────────────────────────────────────────────────────────────

/** Mean-reversion on the $ spread multA·A − multB·B; legs are sized by their notionals (1:1 units). */
export function spreadMeanReversion(d: Aligned, coinA: string, multA: number, coinB: string, multB: number, p: Params): number[][] {
  const w = zeros(d);
  const ia = d.assets.indexOf(coinA);
  const ib = d.assets.indexOf(coinB);
  if (ia < 0 || ib < 0) return w;
  const spread = d.closes.map((r) => multA * r[ia] - multB * r[ib]);
  const pos = fadePositions(rollingZ(spread, n(p, 'window', 30)), n(p, 'entry', 2), n(p, 'exit', 0.5), n(p, 'stop', 4));
  pos.forEach((x, t) => {
    if (!x) return;
    const na = multA * d.closes[t][ia];
    const nb = multB * d.closes[t][ib];
    w[t][ia] = (x * na) / (na + nb);
    w[t][ib] = (-x * nb) / (na + nb);
  });
  return w;
}

// ── Lead-lag ─────────────────────────────────────────────────────────────────

/** Rolling corr(leader_{s−lag}, follower_s) over the window ending at t, plus its t-like score ρ√n. */
export function leadLagAt(d: Aligned, il: number, ifo: number, t: number, window: number, lag = 1): { rho: number; score: number } {
  const a: number[] = [];
  const b: number[] = [];
  for (let s2 = Math.max(lag + 1, t - window + 1); s2 <= t; s2++) {
    a.push(d.rets[s2 - lag][il]);
    b.push(d.rets[s2][ifo]);
  }
  const rho = correlation(a, b);
  return { rho, score: Number.isFinite(rho) ? rho * Math.sqrt(a.length) : 0 };
}

function leadLag(d: Aligned, p: Params): number[][] {
  const w = zeros(d);
  const il = d.assets.indexOf(s(p, 'leader', 'xyz:SP500'));
  const ifo = d.assets.indexOf(s(p, 'follower', 'BTC'));
  if (il < 0 || ifo < 0 || il === ifo) return w;
  const W = n(p, 'window', 90);
  const lag = Math.max(1, n(p, 'lag', 1));
  const zMin = n(p, 'zMin', 2);
  for (let t = W; t < d.times.length; t++) {
    const { rho, score } = leadLagAt(d, il, ifo, t, W, lag);
    // Signal for bar t+1 uses the leader's return at t+1−lag (≤ t), so it is known now.
    if (Math.abs(score) >= zMin) w[t][ifo] = Math.sign(rho) * Math.sign(d.rets[t + 1 - lag][il]);
  }
  return w;
}

// ── Seasonality ──────────────────────────────────────────────────────────────

function seasonality(d: Aligned, p: Params): number[][] {
  const minObs = n(p, 'minObs', 8);
  const tMin = n(p, 'tMin', 1);
  const step = INTERVAL_MS[d.interval];
  const key = (ts: number) => (d.interval === '1d' ? new Date(ts).getUTCDay() : new Date(ts).getUTCHours());
  const N = d.assets.length;
  const acc = d.assets.map(() => new Map<number, number[]>());
  return d.times.map((ts, t) => {
    if (t > 0) d.assets.forEach((_, j) => {
      const k = key(ts);
      if (!acc[j].has(k)) acc[j].set(k, []);
      acc[j].get(k)!.push(d.rets[t][j]);
    });
    const next = key(ts + step);
    return d.assets.map((_, j) => {
      const xs = acc[j].get(next) ?? [];
      if (xs.length < minObs) return 0;
      const sd = std(xs);
      const tt = sd > 0 ? (mean(xs) / sd) * Math.sqrt(xs.length) : 0;
      return Math.abs(tt) >= tMin ? Math.sign(tt) / N : 0;
    });
  });
}

// ── Registry ─────────────────────────────────────────────────────────────────

const num = (key: string, label: string, def: number, extra: Partial<ParamSpec> = {}): ParamSpec => ({ key, label, type: 'number', default: def, ...extra });
const sel = (key: string, label: string, def: string, options: string[]): ParamSpec => ({ key, label, type: 'select', default: def, options });
const spreadParams = [num('window', 'Z window', 30, { grid: [20, 30, 60] }), num('entry', 'Entry |z|', 2, { step: 0.1, grid: [1.5, 2, 2.5] }), num('exit', 'Exit |z|', 0.5, { step: 0.1 }), num('stop', 'Stop |z|', 4, { step: 0.5 })];

export const STRATEGIES: StrategyDef[] = [
  {
    id: 'tsmom',
    name: 'Time-series momentum (trend CTA)',
    family: 'Trend & momentum',
    rules: 'Per asset: average sign of the log return over each lookback; size = sign × target vol ÷ EWMA vol ÷ √N.',
    params: [{ key: 'lookbacks', label: 'Lookbacks (bars)', type: 'text', default: '20,60,120' }, num('targetVol', 'Target vol (ann.)', 0.15, { step: 0.01, grid: [0.1, 0.15, 0.2] })],
    universe: 'multi',
    run: tsmom,
  },
  {
    id: 'xsmom',
    name: 'Cross-sectional momentum',
    family: 'Trend & momentum',
    rules: 'Rank by return from t−lookback to t−skip; long the top quantile, short the bottom (gross 1, net 0).',
    params: [num('lookback', 'Lookback', 60, { grid: [30, 60, 90] }), num('skip', 'Skip recent', 5, { grid: [0, 5] }), num('quantile', 'Quantile', 0.3, { step: 0.05 })],
    universe: 'crypto',
    minAssets: 4,
    run: xsmom,
  },
  {
    id: 'meanrev',
    name: 'Mean reversion (z-score fade)',
    family: 'Mean reversion & stat-arb',
    rules: 'Z of log price vs its rolling mean; short above +entry, long below −entry, flat inside ±exit, stop beyond ±stop. 1/N per asset.',
    params: [num('window', 'Window', 20, { grid: [10, 20, 40] }), num('entry', 'Entry |z|', 1.5, { step: 0.1, grid: [1, 1.5, 2] }), num('exit', 'Exit |z|', 0.25, { step: 0.05 }), num('stop', 'Stop |z|', 4, { step: 0.5 })],
    universe: 'crypto',
    run: meanReversion,
  },
  {
    id: 'pairs',
    name: 'Pairs trading (cointegration)',
    family: 'Mean reversion & stat-arb',
    rules: 'Every `reform` bars, Engle-Granger screen all pairs on the formation window; trade the top K (p ≤ pMax, β > 0, half-life < window/2) on spread z: enter ±entry, exit ±exit, stop ±stop.',
    params: [
      num('formation', 'Formation window', 120, { grid: [90, 120, 180] }),
      num('reform', 'Re-screen every', 20),
      num('topK', 'Pairs held', 3),
      num('pMax', 'Max p-value', 0.1, { step: 0.01 }),
      num('entry', 'Entry |z|', 2, { step: 0.1, grid: [1.5, 2, 2.5] }),
      num('exit', 'Exit |z|', 0.5, { step: 0.1 }),
      num('stop', 'Stop |z|', 4, { step: 0.5 }),
    ],
    universe: 'crypto',
    minAssets: 2,
    run: pairs,
  },
  {
    id: 'statarb',
    name: 'Stat-arb basket (PCA residuals)',
    family: 'Mean reversion & stat-arb',
    rules: 'Regress returns on the first principal component (or equal-weight market); fade the recent cumulative residual; dollar- and beta-neutral, gross 1.',
    params: [num('window', 'Factor window', 60, { grid: [40, 60, 90] }), num('residLookback', 'Residual lookback', 5, { grid: [3, 5, 10] }), sel('factor', 'Factor', 'pca', ['pca', 'mean'])],
    universe: 'crypto',
    minAssets: 4,
    run: statArb,
  },
  {
    id: 'carry',
    name: 'Funding carry (perps)',
    family: 'Carry & macro',
    rules: 'Average hourly funding over the lookback; long the most negative (shorts pay you), short the most positive. Funding is charged as P&L.',
    params: [num('lookback', 'Funding lookback (bars)', 7, { grid: [3, 7, 14] }), num('quantile', 'Quantile', 0.3, { step: 0.05 })],
    needsFunding: true,
    universe: 'crypto',
    minAssets: 4,
    run: carry,
  },
  {
    id: 'fxcarry',
    name: 'FX carry PROXY (xyz EUR/JPY/GBP funding)',
    family: 'Carry & macro',
    rules: 'Same funding-carry rule on xyz FX perps only. PROXY: perp funding reflects perp demand, not the true interest-rate differential.',
    params: [num('lookback', 'Funding lookback (bars)', 7, { grid: [3, 7, 14] }), num('quantile', 'Quantile', 0.34, { step: 0.05 })],
    needsFunding: true,
    universe: 'fx',
    minAssets: 2,
    run: fxCarry,
  },
  {
    id: 'factor',
    name: 'Factor tilts (momentum / low-vol / reversal / composite)',
    family: 'Factor & allocation',
    rules: 'Cross-sectional scores: momentum (t−skip vs t−L), low volatility (−σ), short-term reversal (−r over 5); composite = mean rank. Long top, short bottom quantile (or long-only).',
    params: [
      sel('factor', 'Factor', 'composite', ['composite', 'momentum', 'lowvol', 'reversal']),
      num('momLookback', 'Momentum lookback', 90, { grid: [60, 90, 120] }),
      num('skip', 'Momentum skip', 5),
      num('volWindow', 'Vol window', 60),
      num('revLookback', 'Reversal lookback', 5),
      num('quantile', 'Quantile', 0.3, { step: 0.05, grid: [0.2, 0.3] }),
      sel('longOnly', 'Long only', 'no', ['no', 'yes']),
    ],
    universe: 'stocks',
    minAssets: 4,
    run: factorTilt,
  },
  {
    id: 'sector',
    name: 'Sector rotation (relative strength)',
    family: 'Factor & allocation',
    rules: 'Average lookback return per sector; hold the top K sectors equal-weight (members equal-weight), long-only; optional absolute filter keeps cash when RS ≤ 0.',
    params: [num('lookback', 'RS lookback', 60, { grid: [20, 60, 90] }), num('topSectors', 'Sectors held', 2, { grid: [1, 2, 3] }), sel('absFilter', 'Absolute filter', 'yes', ['yes', 'no'])],
    universe: 'stocks',
    minAssets: 3,
    run: sectorRotation,
  },
  {
    id: 'riskparity',
    name: 'Risk parity (ERC / inverse-vol)',
    family: 'Factor & allocation',
    rules: 'Long-only, fully invested. ERC: equal risk contributions from the rolling covariance (coordinate descent); inverse: weights ∝ 1/σ.',
    params: [num('window', 'Cov window', 60, { grid: [30, 60, 120] }), sel('mode', 'Mode', 'erc', ['erc', 'inverse'])],
    universe: 'multi',
    run: riskParity,
  },
  {
    id: 'voltarget',
    name: 'Volatility targeting (equal-weight base)',
    family: 'Factor & allocation',
    rules: 'Equal-weight long book scaled each bar so trailing realised vol ≈ target (capped). The same overlay can be ticked on any strategy.',
    params: [num('targetVol', 'Target vol', 0.15, { step: 0.01, grid: [0.1, 0.15, 0.2] }), num('window', 'Vol window', 30, { grid: [20, 30, 60] }), num('maxLev', 'Max leverage', 2, { step: 0.5 })],
    universe: 'multi',
    run: volTargetEq,
  },
  {
    id: 'brentwti',
    name: 'Brent–WTI location spread',
    family: 'Mean reversion & stat-arb',
    rules: 'Z-score of Brent − WTI ($/bbl); short Brent / long WTI above +entry, the reverse below −entry; 1:1 barrels.',
    params: spreadParams,
    universe: 'energy',
    requires: ['xyz:BRENTOIL', 'xyz:CL'],
    run: (d, p) => spreadMeanReversion(d, 'xyz:BRENTOIL', 1, 'xyz:CL', 1, p),
  },
  {
    id: 'crack',
    name: 'Heating-oil crack spread proxy (HO×42 − CL)',
    family: 'Mean reversion & stat-arb',
    rules: '1:1 crack in $/bbl (HO is $/gal × 42); fade z extremes: short HO / long CL when the crack is rich, the reverse when cheap.',
    params: spreadParams,
    universe: 'energy',
    requires: ['xyz:HO', 'xyz:CL'],
    run: (d, p) => spreadMeanReversion(d, 'xyz:HO', 42, 'xyz:CL', 1, p),
  },
  {
    id: 'leadlag',
    name: 'Cross-asset lead-lag (e.g. SP500 → BTC)',
    family: 'Trend & momentum',
    rules: 'Rolling corr(leader_{t−lag}, follower_t); when |ρ|·√n ≥ zMin, hold the follower in the direction sign(ρ)·sign(leader’s last return). Otherwise flat.',
    params: [
      { key: 'leader', label: 'Leader coin', type: 'text', default: 'xyz:SP500' },
      { key: 'follower', label: 'Follower coin', type: 'text', default: 'BTC' },
      num('window', 'Corr window', 90, { grid: [60, 90, 120] }),
      num('lag', 'Lag (bars)', 1),
      num('zMin', 'Min |ρ|√n', 2, { step: 0.1, grid: [1.5, 2] }),
    ],
    universe: 'multi',
    run: leadLag,
  },
  {
    id: 'seasonality',
    name: 'Seasonality (weekday / hour-of-day)',
    family: 'Trend & momentum',
    rules: 'Expanding mean return per weekday (daily bars) or UTC hour (intraday) for each asset; hold the sign for the next bar’s bucket when its t-stat ≥ tMin.',
    params: [num('minObs', 'Min samples', 8), num('tMin', 'Min t-stat', 1, { step: 0.1, grid: [0.5, 1, 1.5] })],
    universe: 'crypto',
    run: seasonality,
  },
  {
    id: 'eqw',
    name: 'Benchmark: equal-weight buy & hold',
    family: 'Factor & allocation',
    rules: '1/N long in every asset, rebalanced on schedule.',
    params: [],
    run: equalWeight,
  },
];

export const strategyById = (id: string): StrategyDef | undefined => STRATEGIES.find((x) => x.id === id);

/** Why a strategy cannot run on this panel (undefined when it can). */
export function insufficient(def: StrategyDef, d: Aligned | null, p: Params = defaults(def)): string | undefined {
  if (!d) return 'No aligned data.';
  if (def.minAssets && d.assets.length < def.minAssets) return `Needs at least ${def.minAssets} assets (have ${d.assets.length}).`;
  const req = def.id === 'leadlag' ? [String(p.leader), String(p.follower)] : def.requires ?? [];
  const missing = req.filter((c) => !d.assets.includes(c));
  if (missing.length) return `Missing ${missing.join(', ')} in this universe (or dropped for short history).`;
  if (def.id === 'fxcarry' && d.cls.filter((c) => c === 'fx').length < 2) return 'Needs at least 2 FX assets (use the FX preset).';
  if (def.needsFunding && !d.funding) return 'Funding history not loaded.';
  if (def.needsFunding && d.fundingOk && d.fundingOk.filter(Boolean).length < 2) return 'Funding history loaded for fewer than 2 assets (rate-limited? try again).';
  if (d.times.length < 40) return `Only ${d.times.length} aligned bars.`;
  return undefined;
}

/** ADF on one log-price column (for quick UI diagnostics). */
export const adfOnAsset = (d: Aligned, j: number) => adfTest(logCol(d, j));
