/**
 * Smart parameter search for one indicator / strategy (Indicators → 🎛 Optimizer; src/ui/paramOptimizerMount.ts).
 *
 * Pure maths, no DOM and no storage: the caller passes `evaluate(values)` (the strategy's closed trades in R, after
 * costs, for one combination of its inputs). Used in a Web Worker (src/workers/paramOpt.worker.ts) and, where workers
 * are unavailable, on the main thread in slices (src/report/smartOptJob.ts).
 *
 * - Search: grid, random, or a model of the score surface that decides what to try next — a Gaussian process
 *   (Bayesian optimisation, expected improvement) or a random forest of regression trees (its spread across trees is
 *   the uncertainty). Every model choice is ranked on the in-sample part of the period only.
 * - Guards against fooling yourself: trades include fees, slippage and a fixed cost; combinations with fewer than
 *   `minTrades` in-sample trades are never ranked; the out-of-sample part (never used to choose) is reported apart;
 *   the deflated Sharpe ratio (Bailey & López de Prado) and White's Reality Check (bootstrap) correct for how many
 *   combinations were tried; the stability grid shows whether the best sits on a plateau or a lone spike.
 *
 * Nothing here predicts profit: the best in-sample row is, by construction, partly luck.
 */
import { normCdf } from './metrics';
import { normInv, statsOf } from './optimizer';
import { combos, rankValue, type ParamAxis, type ParamRank, type ParamResult, type ParamRow } from './paramOpt';

export type SearchMethod = 'grid' | 'random' | 'gp' | 'rf' | 'rl';
export const SEARCH_METHODS: Array<[SearchMethod, string, string]> = [
  ['rl', 'Reinforcement learning (self-learning policy)', 'Learns by itself: a policy over every input’s values is sampled, each backtest is its reward, and the policy moves towards what scored best (cross-entropy policy search) while it keeps exploring'],
  ['gp', 'Bayesian (Gaussian process)', 'Statistical model: a Gaussian process fitted to the scores so far picks the combination with the highest expected improvement'],
  ['rf', 'ML: random forest surrogate', 'Machine-learning model: a forest of regression trees predicts the score; the spread between trees is its uncertainty'],
  ['random', 'Random search', 'Combinations drawn at random from the ranges'],
  ['grid', 'Grid search', 'Every combination (sampled evenly when there are more than the budget)'],
];

// ── Costs ────────────────────────────────────────────────────────────────────

/** Trading costs, taken off every trade. Percentages are of the entry price, per side (in and out). */
export interface Costs {
  feePct: number;
  slipPct: number;
  /** A flat cost per trade in R (spread, commission you think of in R). */
  fixedR: number;
}
export const DEFAULT_COSTS: Costs = { feePct: 0.02, slipPct: 0.01, fixedR: 0.02 };

/** The cost of one round trip in R: price costs ÷ the trade's risk (entry to stop), plus the flat part. */
export function tradeCostR(t: { entry: number; sl: number }, c: Costs): number {
  const risk = Math.abs(t.entry - t.sl);
  const pct = (2 * (Math.max(0, c.feePct) + Math.max(0, c.slipPct))) / 100;
  return Math.max(0, c.fixedR) + (risk > 0 && pct > 0 ? (pct * Math.abs(t.entry)) / risk : 0);
}

// ── Random numbers, encoding ─────────────────────────────────────────────────

/** Seeded uniform [0, 1) (mulberry32): the same seed always searches the same way. */
export function rng(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const keyOf = (v: unknown) => JSON.stringify(v);

/**
 * Feature vector of a combination for the models, each feature in [0, 1]: numbers scaled by their range, switches
 * 0 / 1, choices one-hot.
 */
export function encoder(axes: readonly ParamAxis[]): (values: readonly unknown[]) => number[] {
  const parts = axes.map((ax) => {
    const nums = ax.values.every((v) => typeof v === 'number');
    if (nums && ax.values.length) {
      const xs = ax.values as number[];
      const lo = Math.min(...xs);
      const hi = Math.max(...xs);
      return (v: unknown) => [hi > lo ? (Number(v) - lo) / (hi - lo) : 0.5];
    }
    if (ax.values.every((v) => typeof v === 'boolean')) return (v: unknown) => [v === true ? 1 : 0];
    const keys = ax.values.map(keyOf);
    return (v: unknown) => {
      const k = keyOf(v);
      return keys.map((x) => (x === k ? 1 : 0));
    };
  });
  return (values) => parts.flatMap((f, i) => f(values[i]));
}

/** The combination at a row-major index of the axes' value lists. */
export function comboAt(axes: readonly ParamAxis[], idx: number): unknown[] {
  const out: unknown[] = [];
  let r = idx;
  for (let a = axes.length - 1; a >= 0; a--) {
    const n = Math.max(1, axes[a].values.length);
    out[a] = axes[a].values[r % n];
    r = Math.floor(r / n);
  }
  return out;
}
export const spaceSize = (axes: readonly ParamAxis[]): number => axes.reduce((s, a) => s * Math.max(1, a.values.length), 1);

/** Each axis' value index of a combination (−1 where the value is not on the axis). */
export function indexOf(axes: readonly ParamAxis[], values: readonly unknown[]): number[] {
  return axes.map((ax, a) => ax.values.findIndex((v) => keyOf(v) === keyOf(values[a])));
}

// ── Surrogate models ─────────────────────────────────────────────────────────

export interface Surrogate {
  kind: 'gp' | 'rf';
  predict(x: readonly number[]): { mu: number; sd: number };
}

const sq = (a: readonly number[], b: readonly number[]) => {
  let s = 0;
  for (let i = 0; i < a.length; i++) s += (a[i] - b[i]) ** 2;
  return s;
};

/** Lower-triangular Cholesky factor of a symmetric positive-definite matrix (undefined when it is not). */
export function cholesky(A: readonly number[][]): number[][] | undefined {
  const n = A.length;
  const L = Array.from({ length: n }, () => new Array<number>(n).fill(0));
  for (let i = 0; i < n; i++)
    for (let j = 0; j <= i; j++) {
      let s = A[i][j];
      for (let k = 0; k < j; k++) s -= L[i][k] * L[j][k];
      if (i === j) {
        if (!(s > 0)) return undefined;
        L[i][i] = Math.sqrt(s);
      } else L[i][j] = s / L[j][j];
    }
  return L;
}
const fwd = (L: number[][], b: readonly number[]) => {
  const n = b.length;
  const x = new Array<number>(n);
  for (let i = 0; i < n; i++) {
    let s = b[i];
    for (let k = 0; k < i; k++) s -= L[i][k] * x[k];
    x[i] = s / L[i][i];
  }
  return x;
};
const back = (L: number[][], b: readonly number[]) => {
  const n = b.length;
  const x = new Array<number>(n);
  for (let i = n - 1; i >= 0; i--) {
    let s = b[i];
    for (let k = i + 1; k < n; k++) s -= L[k][i] * x[k];
    x[i] = s / L[i][i];
  }
  return x;
};

/**
 * Gaussian-process regression with a squared-exponential kernel on standardised scores. The length scale and noise
 * are chosen by the highest log marginal likelihood over a small grid (or fixed via `hyper`).
 */
export function fitGp(X: readonly number[][], y: readonly number[], hyper?: { ls: number; noise: number }): Surrogate & { ls: number; noise: number; logml: number } {
  const n = y.length;
  const m = n ? y.reduce((s, v) => s + v, 0) / n : 0;
  const s0 = n > 1 ? Math.sqrt(y.reduce((s, v) => s + (v - m) ** 2, 0) / (n - 1)) : 0;
  const s = s0 > 1e-12 ? s0 : 1;
  const z = y.map((v) => (v - m) / s);
  const D = X.map((a) => X.map((b) => sq(a, b)));
  let best: { ls: number; noise: number; L: number[][]; alpha: number[]; logml: number } | undefined;
  const grid = hyper ? [hyper] : [0.08, 0.15, 0.25, 0.4, 0.7, 1.2].flatMap((ls) => [1e-4, 1e-2, 0.1, 0.3].map((noise) => ({ ls, noise })));
  for (const h of grid) {
    const K = D.map((row, i) => row.map((d, j) => Math.exp(-d / (2 * h.ls * h.ls)) + (i === j ? h.noise + 1e-9 : 0)));
    const L = cholesky(K);
    if (!L) continue;
    const alpha = back(L, fwd(L, z));
    let logdet = 0;
    for (let i = 0; i < n; i++) logdet += Math.log(L[i][i]);
    const logml = -0.5 * z.reduce((acc, v, i) => acc + v * alpha[i], 0) - logdet - 0.5 * n * Math.log(2 * Math.PI);
    if (!best || logml > best.logml) best = { ...h, L, alpha, logml };
  }
  if (!best) return { kind: 'gp', ls: 1, noise: 1, logml: -Infinity, predict: () => ({ mu: m, sd: s }) };
  const { L, alpha, ls, noise, logml } = best;
  return {
    kind: 'gp',
    ls,
    noise,
    logml,
    predict(x) {
      if (!n) return { mu: m, sd: s };
      const k = X.map((a) => Math.exp(-sq(a, x) / (2 * ls * ls)));
      const mu = k.reduce((acc, v, i) => acc + v * alpha[i], 0);
      const v = fwd(L, k);
      const varLatent = Math.max(1e-12, 1 - v.reduce((acc, q) => acc + q * q, 0));
      return { mu: mu * s + m, sd: Math.sqrt(varLatent) * s };
    },
  };
}

interface TreeNode {
  f: number;
  thr: number;
  left?: TreeNode;
  right?: TreeNode;
  value: number;
}

function buildTree(X: readonly number[][], y: readonly number[], idx: number[], depth: number, o: { maxDepth: number; minLeaf: number; mtry: number }, rnd: () => number): TreeNode {
  let mean = 0;
  for (const i of idx) mean += y[i];
  mean /= Math.max(1, idx.length);
  if (depth >= o.maxDepth || idx.length < 2 * o.minLeaf) return { f: -1, thr: 0, value: mean };
  const d = X[0]?.length ?? 0;
  const feats = Array.from({ length: d }, (_, i) => i);
  for (let i = feats.length - 1; i > 0; i--) {
    const j = Math.floor(rnd() * (i + 1));
    [feats[i], feats[j]] = [feats[j], feats[i]];
  }
  let bestSse = Infinity;
  let bf = -1;
  let bt = 0;
  for (const f of feats.slice(0, Math.max(1, o.mtry))) {
    const sorted = idx.slice().sort((a, b) => X[a][f] - X[b][f]);
    let sumL = 0;
    let sqL = 0;
    let sumR = 0;
    let sqR = 0;
    for (const i of sorted) {
      sumR += y[i];
      sqR += y[i] * y[i];
    }
    for (let k = 0; k < sorted.length - 1; k++) {
      const v = y[sorted[k]];
      sumL += v;
      sqL += v * v;
      sumR -= v;
      sqR -= v * v;
      const nl = k + 1;
      const nr = sorted.length - nl;
      if (nl < o.minLeaf || nr < o.minLeaf) continue;
      const a = X[sorted[k]][f];
      const b = X[sorted[k + 1]][f];
      if (a === b) continue;
      const sse = sqL - (sumL * sumL) / nl + (sqR - (sumR * sumR) / nr);
      if (sse < bestSse - 1e-12) {
        bestSse = sse;
        bf = f;
        bt = (a + b) / 2;
      }
    }
  }
  if (bf < 0) return { f: -1, thr: 0, value: mean };
  const li = idx.filter((i) => X[i][bf] <= bt);
  const ri = idx.filter((i) => X[i][bf] > bt);
  return { f: bf, thr: bt, value: mean, left: buildTree(X, y, li, depth + 1, o, rnd), right: buildTree(X, y, ri, depth + 1, o, rnd) };
}
const treePredict = (t: TreeNode, x: readonly number[]): number => {
  let n = t;
  while (n.f >= 0 && n.left && n.right) n = x[n.f] <= n.thr ? n.left : n.right;
  return n.value;
};

/** Random forest regressor: bootstrap samples, random feature subsets; prediction = mean, uncertainty = spread. */
export function fitForest(X: readonly number[][], y: readonly number[], o: { trees?: number; maxDepth?: number; minLeaf?: number; seed?: number } = {}): Surrogate {
  const rnd = rng(o.seed ?? 11);
  const n = y.length;
  const d = X[0]?.length ?? 0;
  const opts = { maxDepth: o.maxDepth ?? 8, minLeaf: o.minLeaf ?? 2, mtry: Math.max(1, Math.ceil(d * 0.7)) };
  const trees: TreeNode[] = [];
  for (let t = 0; t < (o.trees ?? 40) && n; t++) {
    const idx = Array.from({ length: n }, () => Math.floor(rnd() * n));
    trees.push(buildTree(X, y, idx, 0, opts, rnd));
  }
  const m = n ? y.reduce((s, v) => s + v, 0) / n : 0;
  return {
    kind: 'rf',
    predict(x) {
      if (!trees.length) return { mu: m, sd: 1 };
      const ps = trees.map((t) => treePredict(t, x));
      const mu = ps.reduce((s, v) => s + v, 0) / ps.length;
      const sd = Math.sqrt(ps.reduce((s, v) => s + (v - mu) ** 2, 0) / ps.length);
      return { mu, sd };
    },
  };
}

/** Expected improvement over `best` (maximising), with exploration margin `xi`. */
export function expectedImprovement(mu: number, sd: number, best: number, xi = 0.01): number {
  const imp = mu - best - xi;
  if (!(sd > 1e-12)) return Math.max(0, imp);
  const z = imp / sd;
  return imp * normCdf(z) + (sd * Math.exp(-0.5 * z * z)) / Math.sqrt(2 * Math.PI);
}

// ── The search ───────────────────────────────────────────────────────────────

export interface SmartOpts {
  method: SearchMethod;
  /** Combinations to backtest (including the current settings). */
  budget: number;
  /** Random starting points before the model takes over (Bayesian / forest). */
  init?: number;
  seed?: number;
  by: ParamRank;
  minTrades: number;
  /** Share of the period that is in-sample (ranked on); the rest is out-of-sample. */
  split: number;
  from: number;
  to: number;
  current: unknown[];
  markets?: number;
}
export interface Trial extends ParamRow {
  /** The in-sample score the search maximised (−Infinity below the minimum trade count). */
  y: number;
  /** How it was chosen. */
  via: 'current' | 'grid' | 'random' | 'model' | 'policy';
  /** Order tried (0 = first). */
  order: number;
  /** Sum of R before costs over the whole period (the rows' stats are after costs). */
  grossR: number;
}
export interface SmartResult extends ParamResult {
  rows: Trial[];
  method: SearchMethod;
  by: ParamRank;
  minTrades: number;
  /** Best in-sample score so far after each trial (for the convergence line). */
  trace: number[];
}
export type Pt = { r: number; t: number; g?: number };

/** A score the models can fit: finite, profit factor capped (a few lucky wins should not be "infinite"). */
export function scoreOf(row: Pick<ParamRow, 'is'>, by: ParamRank, minTrades: number): number {
  if (row.is.n < minTrades) return -Infinity;
  const v = rankValue(row.is, by);
  if (by === 'pf') return Math.min(10, Number.isFinite(v) ? v : 10);
  return Number.isFinite(v) ? Math.max(-1e6, Math.min(1e6, v)) : 0;
}

/** Model targets: rows under the trade minimum get a value just below the worst ranked one (a soft wall). */
function targets(rows: readonly Trial[]): number[] {
  const ok = rows.map((r) => r.y).filter((v) => Number.isFinite(v));
  const lo = ok.length ? Math.min(...ok) : 0;
  const hi = ok.length ? Math.max(...ok) : 1;
  const pen = lo - Math.max(0.25 * (hi - lo), 1e-3 + Math.abs(lo) * 0.1);
  return rows.map((r) => (Number.isFinite(r.y) ? r.y : pen));
}

/**
 * The search as steps (one combination each), for a worker that reports progress, or a UI loop that yields.
 * `evaluate` returns the combination's closed trades after costs (`g` = R before costs), any order.
 */
export function* smartSearchSteps(
  axes: readonly ParamAxis[],
  evaluate: (values: unknown[]) => Pt[],
  o: SmartOpts,
): Generator<{ done: number; total: number; best: number }, SmartResult> {
  const rnd = rng(o.seed ?? 7);
  const space = spaceSize(axes);
  const budget = Math.max(1, Math.min(o.budget, space + 1));
  const splitAt = o.from + (o.to - o.from) * Math.min(0.95, Math.max(0.05, o.split));
  const enc = encoder(axes);
  const rows: Trial[] = [];
  const seen = new Set<string>();
  const trace: number[] = [];
  const curKey = keyOf(o.current);
  let bestY = -Infinity;

  const run = (values: unknown[], via: Trial['via']): Trial => {
    const pts = evaluate(values)
      .filter((p) => p.t >= o.from && p.t < o.to && Number.isFinite(p.r))
      .sort((a, b) => a.t - b.t);
    const isPts = pts.filter((p) => p.t < splitAt);
    const oosPts = pts.filter((p) => p.t >= splitAt);
    const base = { values, is: statsOf(isPts, Infinity), oos: statsOf(oosPts, -Infinity), all: statsOf(pts, splitAt), current: keyOf(values) === curKey, pts: pts.map((p) => ({ r: p.r, t: p.t })) };
    const t: Trial = { ...base, y: scoreOf(base, o.by, o.minTrades), via, order: rows.length, grossR: pts.reduce((s, p) => s + (p.g ?? p.r), 0) };
    seen.add(keyOf(values));
    rows.push(t);
    if (t.y > bestY) bestY = t.y;
    trace.push(bestY);
    return t;
  };
  const randomUnseen = (): unknown[] | undefined => {
    for (let k = 0; k < 200; k++) {
      const c = comboAt(axes, Math.floor(rnd() * space));
      if (!seen.has(keyOf(c))) return c;
    }
    if (space <= 20000)
      for (let i = 0; i < space; i++) {
        const c = comboAt(axes, i);
        if (!seen.has(keyOf(c))) return c;
      }
    return undefined;
  };

  // The current settings first: every result is compared with them.
  run(o.current.slice(), 'current');
  yield { done: 1, total: budget, best: bestY };

  if (o.method === 'rl') {
    // Reinforcement learning, cross-entropy policy search: a policy (one probability per value of each input) is
    // sampled in batches; every backtest is a reward (the in-sample score; under the trade minimum = a penalty). After
    // each batch the policy moves towards the values of the best-rewarded tries (the elite), a little probability
    // leaks to neighbouring values (a good region usually continues) and a floor keeps exploring.
    const P = axes.map((ax) => ax.values.map(() => 1 / Math.max(1, ax.values.length)));
    const cur = indexOf(axes, o.current);
    // Start leaning a little towards the current settings (they are a sensible prior, not the answer).
    P.forEach((p, a) => {
      if (cur[a] >= 0 && p.length > 1) {
        for (let j = 0; j < p.length; j++) p[j] = j === cur[a] ? 0.25 + 0.75 / p.length : (0.75 / p.length);
      }
    });
    const draw = (p: number[]) => {
      let u = rnd();
      for (let j = 0; j < p.length; j++) if ((u -= p[j]) <= 0) return j;
      return p.length - 1;
    };
    const batch = Math.max(4, Math.min(16, Math.round(budget / 8)));
    const lr = 0.35;
    while (rows.length < budget) {
      for (let k = 0; k < batch && rows.length < budget; k++) {
        let c: unknown[] | undefined;
        for (let tries = 0; tries < 40 && !c; tries++) {
          const x = axes.map((ax, a) => ax.values[draw(P[a])]);
          if (!seen.has(keyOf(x))) c = x;
        }
        c ??= randomUnseen();
        if (!c) break;
        run(c, 'policy');
        yield { done: rows.length, total: budget, best: bestY };
      }
      if (rows.length >= space) break;
      // Policy update from the elite (top quarter of every try so far, at least 2).
      const y = targets(rows);
      const order = rows.map((_, i) => i).sort((p, q) => y[q] - y[p]);
      const elite = order.slice(0, Math.max(2, Math.ceil(rows.length * 0.25)));
      axes.forEach((ax, a) => {
        const n = ax.values.length;
        if (n < 2) return;
        const freq = new Array<number>(n).fill(0);
        for (const i of elite) {
          const j = indexOf(axes, rows[i].values)[a];
          if (j < 0) continue;
          freq[j] += 0.7;
          if (j > 0) freq[j - 1] += 0.15;
          if (j < n - 1) freq[j + 1] += 0.15;
        }
        const tot = freq.reduce((x, v) => x + v, 0) || 1;
        const floor = 0.05 / n;
        let sum = 0;
        for (let j = 0; j < n; j++) {
          P[a][j] = Math.max(floor, (1 - lr) * P[a][j] + (lr * freq[j]) / tot);
          sum += P[a][j];
        }
        for (let j = 0; j < n; j++) P[a][j] /= sum;
      });
    }
  } else if (o.method === 'grid') {
    const { list } = combos(axes, budget, o.current, o.seed ?? 7);
    for (const c of list) {
      if (rows.length >= budget) break;
      if (seen.has(keyOf(c))) continue;
      run(c, 'grid');
      yield { done: rows.length, total: budget, best: bestY };
    }
  } else {
    const init = o.method === 'random' ? budget : Math.min(budget, Math.max(5, o.init ?? Math.round(budget * 0.25)));
    while (rows.length < init) {
      const c = randomUnseen();
      if (!c) break;
      run(c, 'random');
      yield { done: rows.length, total: budget, best: bestY };
    }
    let gpHyper: { ls: number; noise: number } | undefined;
    while (rows.length < budget) {
      // Fit the model to what has been tried (in-sample scores only), then try the candidate it expects most from.
      const y = targets(rows);
      const X = rows.map((r) => enc(r.values));
      let model: Surrogate;
      if (o.method === 'gp') {
        // Re-tune the kernel every 5 trials (the full grid is the slow part); cap the training set for speed.
        const keep = rows.length > 250 ? rows.map((_, i) => i).sort((a, b) => y[b] - y[a]).slice(0, 250) : rows.map((_, i) => i);
        const gp = fitGp(keep.map((i) => X[i]), keep.map((i) => y[i]), rows.length % 5 === 0 ? undefined : gpHyper);
        gpHyper = { ls: gp.ls, noise: gp.noise };
        model = gp;
      } else model = fitForest(X, y, { seed: (o.seed ?? 7) + rows.length });
      const yBest = Math.max(...y);
      const pool: unknown[][] = [];
      const poolSeen = new Set<string>();
      const add = (c: unknown[]) => {
        const k = keyOf(c);
        if (!seen.has(k) && !poolSeen.has(k)) {
          poolSeen.add(k);
          pool.push(c);
        }
      };
      if (space <= 3000) for (let i = 0; i < space; i++) add(comboAt(axes, i));
      else {
        for (let k = 0; k < 1500; k++) add(comboAt(axes, Math.floor(rnd() * space)));
        // Neighbours of the best five (one step on one axis): where a good surface usually continues.
        const top = rows
          .map((_, i) => i)
          .sort((a, b) => y[b] - y[a])
          .slice(0, 5);
        for (const i of top) {
          const ix = indexOf(axes, rows[i].values);
          for (let a = 0; a < axes.length; a++)
            for (const d of [-1, 1]) {
              const j = ix[a] + d;
              if (ix[a] < 0 || j < 0 || j >= axes[a].values.length) continue;
              const c = rows[i].values.slice();
              c[a] = axes[a].values[j];
              add(c);
            }
        }
      }
      if (!pool.length) break;
      let pick = pool[0];
      let bestEi = -Infinity;
      for (const c of pool) {
        const p = model.predict(enc(c));
        const ei = expectedImprovement(p.mu, p.sd, yBest);
        if (ei > bestEi) {
          bestEi = ei;
          pick = c;
        }
      }
      run(pick, 'model');
      yield { done: rows.length, total: budget, best: bestY };
    }
  }
  return { axes: axes.slice(), rows, tested: rows.length, space, splitAt, from: o.from, to: o.to, markets: o.markets ?? 1, method: o.method, by: o.by, minTrades: o.minTrades, trace };
}

export function smartSearch(axes: readonly ParamAxis[], evaluate: (values: unknown[]) => Pt[], o: SmartOpts): SmartResult {
  const g = smartSearchSteps(axes, evaluate, o);
  for (;;) {
    const x = g.next();
    if (x.done) return x.value;
  }
}

/** Rows ranked by the in-sample score (ranked rows only: at least `minTrades` in-sample trades). */
export const rankTrials = (res: SmartResult): Trial[] => res.rows.filter((r) => Number.isFinite(r.y)).sort((a, b) => b.y - a.y || b.is.n - a.is.n);

// ── Multiple-testing corrections ─────────────────────────────────────────────

export interface Moments {
  n: number;
  mean: number;
  sd: number;
  skew: number;
  /** Kurtosis (not excess: 3 for a normal distribution). */
  kurt: number;
}
export function moments(xs: readonly number[]): Moments {
  const n = xs.length;
  const mean = n ? xs.reduce((s, v) => s + v, 0) / n : 0;
  let m2 = 0;
  let m3 = 0;
  let m4 = 0;
  for (const x of xs) {
    const d = x - mean;
    m2 += d * d;
    m3 += d * d * d;
    m4 += d * d * d * d;
  }
  m2 /= Math.max(1, n);
  m3 /= Math.max(1, n);
  m4 /= Math.max(1, n);
  const sd = Math.sqrt(m2);
  return { n, mean, sd: n > 1 ? Math.sqrt((m2 * n) / (n - 1)) : 0, skew: sd > 0 ? m3 / sd ** 3 : 0, kurt: sd > 0 ? m4 / sd ** 4 : 3 };
}

export interface Deflated {
  /** Per-trade Sharpe of the chosen row (in-sample). */
  sr: number;
  /** The Sharpe the best of `trials` random strategies with no edge would show (the bar to beat). */
  sr0: number;
  /** Probability the true Sharpe is above 0 (probabilistic Sharpe ratio). */
  psr: number;
  /** Probability it is above sr0 (deflated Sharpe ratio): ≥ 0.95 is the usual bar. */
  dsr: number;
  trials: number;
  T: number;
  skew: number;
  kurt: number;
  varSr: number;
}

/** Probabilistic Sharpe ratio: P(true SR > sr0) given T observations and the returns' skew / kurtosis. */
export function psrOf(sr: number, sr0: number, T: number, skew: number, kurt: number): number {
  if (T < 2) return 0;
  const den = 1 - skew * sr + ((kurt - 1) / 4) * sr * sr;
  if (!(den > 0)) return sr > sr0 ? 1 : 0;
  return normCdf(((sr - sr0) * Math.sqrt(T - 1)) / Math.sqrt(den));
}

/**
 * Deflated Sharpe ratio (Bailey & López de Prado, 2014): `returns` are the chosen row's in-sample per-trade R,
 * `trialSrs` the in-sample per-trade Sharpe of every combination tried. The expected maximum Sharpe of N trials with no
 * edge is sqrt(V)·((1−γ)Φ⁻¹(1−1/N) + γΦ⁻¹(1−1/(N·e))).
 */
export function deflatedSharpe(returns: readonly number[], trialSrs: readonly number[]): Deflated {
  const mo = moments(returns);
  const sr = mo.sd > 0 ? mo.mean / mo.sd : 0;
  const srs = trialSrs.filter((v) => Number.isFinite(v));
  const N = Math.max(1, srs.length);
  const ms = moments(srs);
  const varSr = ms.sd * ms.sd;
  const g = 0.5772156649;
  const sr0 = N > 1 ? Math.sqrt(varSr) * ((1 - g) * normInv(1 - 1 / N) + g * normInv(1 - 1 / (N * Math.E))) : 0;
  return { sr, sr0, psr: psrOf(sr, 0, mo.n, mo.skew, mo.kurt), dsr: psrOf(sr, sr0, mo.n, mo.skew, mo.kurt), trials: N, T: mo.n, skew: mo.skew, kurt: mo.kurt, varSr };
}

/** Daily R sums of a row's trades over [from, to) (0 on days without trades): aligned returns across rows. */
export function dailyMatrix(rows: ReadonlyArray<Pick<ParamRow, 'pts'>>, from: number, to: number, dayMs = 86_400_000): number[][] {
  const days = Math.max(1, Math.ceil((to - from) / dayMs));
  return rows.map((r) => {
    const out = new Array<number>(days).fill(0);
    for (const p of r.pts) if (p.t >= from && p.t < to) out[Math.min(days - 1, Math.floor((p.t - from) / dayMs))] += p.r;
    return out;
  });
}

export interface RealityCheck {
  /** P-value: how often the best of these rules beats "no trade" this much when none really has an edge. */
  p: number;
  stat: number;
  boots: number;
  rules: number;
  days: number;
}

/**
 * White's Reality Check (2000) with the stationary bootstrap (Politis & Romano): `matrix[k][d]` = rule k's return on
 * day d; the benchmark is not trading (0). Small p = the best rule's edge is unlikely to be data-snooping luck.
 */
export function realityCheck(matrix: readonly number[][], o: { boots?: number; block?: number; seed?: number } = {}): RealityCheck {
  const K = matrix.length;
  const n = matrix[0]?.length ?? 0;
  const B = o.boots ?? 500;
  if (!K || n < 2) return { p: 1, stat: 0, boots: 0, rules: K, days: n };
  const means = matrix.map((r) => r.reduce((s, v) => s + v, 0) / n);
  const sqn = Math.sqrt(n);
  const stat = Math.max(...means.map((m) => sqn * m));
  const rnd = rng(o.seed ?? 3);
  const pStay = 1 - 1 / Math.max(1, o.block ?? 5);
  const idx = new Int32Array(n);
  let hits = 0;
  for (let b = 0; b < B; b++) {
    let i = Math.floor(rnd() * n);
    for (let t = 0; t < n; t++) {
      if (t > 0) i = rnd() < pStay ? (i + 1) % n : Math.floor(rnd() * n);
      idx[t] = i;
    }
    let vmax = -Infinity;
    for (let k = 0; k < K; k++) {
      const row = matrix[k];
      let s = 0;
      for (let t = 0; t < n; t++) s += row[idx[t]];
      const v = sqn * (s / n - means[k]);
      if (v > vmax) vmax = v;
    }
    if (vmax >= stat) hits++;
  }
  return { p: (hits + 1) / (B + 1), stat, boots: B, rules: K, days: n };
}

// ── Stability ────────────────────────────────────────────────────────────────

export interface StabilityGrid {
  xs: unknown[];
  ys: unknown[];
  /** cell[y][x]: the best in-sample score tested there (other inputs free), or the model's estimate. */
  cell: Array<Array<number | undefined>>;
  /** True where the cell is the model's estimate (nothing tested there). */
  est: boolean[][];
  tested: number[][];
}

/**
 * Two inputs against each other: each cell the best in-sample score among tried rows with those two values. With a
 * model, untried cells get its estimate at the best row's other values (shown apart: a guess, not a backtest).
 */
export function stabilityGrid(res: SmartResult, xa: number, ya: number, model?: Surrogate): StabilityGrid {
  const xs = res.axes[xa]?.values ?? [];
  const ys = res.axes[ya]?.values ?? [];
  const cell = ys.map(() => xs.map((): number | undefined => undefined));
  const est = ys.map(() => xs.map(() => false));
  const tested = ys.map(() => xs.map(() => 0));
  const xk = xs.map(keyOf);
  const yk = ys.map(keyOf);
  for (const r of res.rows) {
    const i = xk.indexOf(keyOf(r.values[xa]));
    const j = yk.indexOf(keyOf(r.values[ya]));
    if (i < 0 || j < 0) continue;
    tested[j][i]++;
    if (!Number.isFinite(r.y)) continue;
    const c = cell[j][i];
    if (c === undefined || r.y > c) cell[j][i] = r.y;
  }
  const best = rankTrials(res)[0];
  if (model && best) {
    const enc = encoder(res.axes);
    for (let j = 0; j < ys.length; j++)
      for (let i = 0; i < xs.length; i++) {
        if (tested[j][i]) continue;
        const v = best.values.slice();
        v[xa] = xs[i];
        v[ya] = ys[j];
        cell[j][i] = model.predict(enc(v)).mu;
        est[j][i] = true;
      }
  }
  return { xs, ys, cell, est, tested };
}

/** Fit the search's model (a forest for grid / random) to a finished search: for the stability grid's estimates. */
export function surrogateOf(res: SmartResult): Surrogate | undefined {
  if (res.rows.length < 5) return undefined;
  const enc = encoder(res.axes);
  const X = res.rows.map((r) => enc(r.values));
  const y = targets(res.rows);
  return res.method === 'gp' ? fitGp(X, y) : fitForest(X, y, { seed: 5 });
}

/**
 * The best row's neighbourhood: rows at most one value step away on every axis. A plateau keeps most of the best's
 * score; a lone spike does not.
 */
export function neighbourhood(res: SmartResult, row: Trial): { n: number; mean: number; keep: number; positive: number } {
  const ix = indexOf(res.axes, row.values);
  const near = res.rows.filter((r) => {
    if (r === row) return false;
    const jx = indexOf(res.axes, r.values);
    return jx.every((j, a) => j >= 0 && Math.abs(j - ix[a]) <= 1);
  });
  const ys = near.map((r) => r.y).filter((v) => Number.isFinite(v));
  const mean = ys.length ? ys.reduce((s, v) => s + v, 0) / ys.length : NaN;
  return { n: near.length, mean, keep: row.y > 0 && ys.length ? mean / row.y : NaN, positive: near.filter((r) => r.is.sumR > 0).length };
}

/** Values from `from` to `to` (inclusive) on `step`; with more than `cap`, the step widens by whole multiples. */
export function axisValues(from: number, to: number, step: number, cap = 40): number[] {
  if (!(step > 0) || !Number.isFinite(from) || !Number.isFinite(to)) return [from];
  const lo = Math.min(from, to);
  const hi = Math.max(from, to);
  // Decimals of the step itself (0.25 → 2): rounding to ceil(−log10 step) turned 1.25 into 1.3.
  const dec = Math.max(0, Math.min(8, Math.max(Math.ceil(-Math.log10(step) + 1e-9), (step.toFixed(8).replace(/0+$/, '').split('.')[1] ?? '').length)));
  const n = Math.floor((hi - lo) / step + 1e-9) + 1;
  const mult = Math.max(1, Math.ceil(n / cap));
  const out: number[] = [];
  for (let k = 0; lo + k * step * mult <= hi + step / 1e6 && out.length < cap; k++) out.push(Number((lo + k * step * mult).toFixed(dec)));
  return out;
}

// ── Advanced checks ──────────────────────────────────────────────────────────

/**
 * Plateau score of a row: the mean in-sample score of the row and its tried neighbours (at most one step on every
 * axis). Picking by it prefers a broad good region over a lone lucky peak (rows below the trade minimum count as
 * the worst score, so a thin neighbourhood is not rewarded).
 */
export function plateauScore(res: SmartResult, row: Trial): number {
  if (!Number.isFinite(row.y)) return -Infinity;
  const ix = indexOf(res.axes, row.values);
  const ok = res.rows.map((r) => r.y).filter((v) => Number.isFinite(v));
  const floor = ok.length ? Math.min(...ok) : 0;
  let s = 0;
  let n = 0;
  for (const r of res.rows) {
    const jx = indexOf(res.axes, r.values);
    if (!jx.every((j, a) => j >= 0 && ix[a] >= 0 && Math.abs(j - ix[a]) <= 1)) continue;
    s += Number.isFinite(r.y) ? r.y : floor;
    n++;
  }
  return n ? s / n : row.y;
}

export type PickMode = 'peak' | 'plateau';
/** Ranked rows by the peak score or the plateau score (ranked rows only). */
export function rankBy(res: SmartResult, mode: PickMode): Trial[] {
  if (mode === 'peak') return rankTrials(res);
  const ps = new Map(res.rows.map((r) => [r, plateauScore(res, r)]));
  return rankTrials(res).sort((a, b) => ps.get(b)! - ps.get(a)! || b.y - a.y);
}

export interface Pbo {
  /** Probability of backtest overfitting: the share of splits where the in-sample best is below the median out-of-sample. */
  pbo: number;
  splits: number;
  blocks: number;
  rules: number;
  /** Mean out-of-sample rank (0 worst … 1 best) of the in-sample winner. */
  meanRank: number;
}

/**
 * Probability of Backtest Overfitting by combinatorially symmetric cross-validation (Bailey, Borwein, López de Prado
 * & Zhu, 2017): the days are cut into `blocks` equal blocks; for every way of choosing half of them as training, the
 * rule with the best training mean is ranked on the other half. PBO = share of splits where it lands in the worse half.
 */
export function pboCscv(matrix: readonly number[][], blocks = 8): Pbo {
  const K = matrix.length;
  const T = matrix[0]?.length ?? 0;
  const S = Math.max(2, blocks - (blocks % 2));
  if (K < 2 || T < S) return { pbo: NaN, splits: 0, blocks: S, rules: K, meanRank: NaN };
  const size = Math.floor(T / S);
  // Per rule, per block: the sum of returns.
  const bs = matrix.map((r) => Array.from({ length: S }, (_, b) => r.slice(b * size, (b + 1) * size).reduce((s, v) => s + v, 0)));
  let below = 0;
  let splits = 0;
  let rankSum = 0;
  const pick = (start: number, left: number, cur: number[], out: number[][]) => {
    if (!left) return void out.push(cur.slice());
    for (let i = start; i <= S - left; i++) {
      cur.push(i);
      pick(i + 1, left - 1, cur, out);
      cur.pop();
    }
  };
  const sets: number[][] = [];
  pick(0, S / 2, [], sets);
  for (const train of sets) {
    const inTrain = new Set(train);
    let best = 0;
    let bv = -Infinity;
    const test = new Array<number>(K);
    for (let k = 0; k < K; k++) {
      let tr = 0;
      let te = 0;
      for (let b = 0; b < S; b++) (inTrain.has(b) ? (tr += bs[k][b]) : (te += bs[k][b]));
      test[k] = te;
      if (tr > bv) {
        bv = tr;
        best = k;
      }
    }
    // Relative rank of the training winner among all rules on the test half (ties count half).
    let lower = 0;
    let equal = 0;
    for (let k = 0; k < K; k++) {
      if (k === best) continue;
      if (test[k] < test[best]) lower++;
      else if (test[k] === test[best]) equal++;
    }
    const w = (lower + 0.5 * equal + 0.5) / K;
    rankSum += w;
    if (w <= 0.5) below++;
    splits++;
  }
  return { pbo: below / splits, splits, blocks: S, rules: K, meanRank: rankSum / splits };
}

export interface Importance {
  label: string;
  /** Share of the model's explained variation lost when this input is shuffled (0…1, all inputs sum to ≤ ~1). */
  share: number;
}

/**
 * Which inputs matter: permutation importance on a random forest fitted to the search (ranked rows). Each input's
 * column is shuffled; the rise in squared error, as a share of the total rise, is its importance.
 */
export function inputImportance(res: SmartResult, seed = 3): Importance[] {
  const rows = res.rows.filter((r) => Number.isFinite(r.y));
  if (rows.length < 8) return [];
  const enc = encoder(res.axes);
  const y = rows.map((r) => r.y);
  const X = rows.map((r) => enc(r.values));
  const model = fitForest(X, y, { seed });
  const mse = (Xs: number[][]) => Xs.reduce((s, x, i) => s + (model.predict(x).mu - y[i]) ** 2, 0) / Xs.length;
  const base = mse(X);
  const rnd = rng(seed);
  const rises = res.axes.map((_, a) => {
    let rise = 0;
    for (let rep = 0; rep < 3; rep++) {
      const perm = rows.map((_, i) => i);
      for (let i = perm.length - 1; i > 0; i--) {
        const j = Math.floor(rnd() * (i + 1));
        [perm[i], perm[j]] = [perm[j], perm[i]];
      }
      const Xp = rows.map((r, i) => {
        const v = r.values.slice();
        v[a] = rows[perm[i]].values[a];
        return enc(v);
      });
      rise += Math.max(0, mse(Xp) - base);
    }
    return rise / 3;
  });
  const tot = rises.reduce((s, v) => s + v, 0);
  return res.axes.map((ax, a) => ({ label: ax.label, share: tot > 0 ? rises[a] / tot : 0 }));
}

export interface Bootstrap {
  /** 5th / 50th / 95th percentile of the net R over the same number of trades, trades resampled. */
  net: [number, number, number];
  /** 50th / 95th percentile of the max drawdown (R). */
  dd: [number, number];
  /** Share of resamples that lose. */
  lossShare: number;
  runs: number;
}

/** Monte Carlo of a trade list: resample with replacement, `runs` times (what the order and luck of trades can do). */
export function bootstrapTrades(rs: readonly number[], runs = 1000, seed = 21): Bootstrap {
  const n = rs.length;
  if (!n) return { net: [0, 0, 0], dd: [0, 0], lossShare: 0, runs: 0 };
  const rnd = rng(seed);
  const nets: number[] = [];
  const dds: number[] = [];
  for (let b = 0; b < runs; b++) {
    let cum = 0;
    let peak = 0;
    let dd = 0;
    for (let i = 0; i < n; i++) {
      cum += rs[Math.floor(rnd() * n)];
      if (cum > peak) peak = cum;
      if (peak - cum > dd) dd = peak - cum;
    }
    nets.push(cum);
    dds.push(dd);
  }
  nets.sort((a, b) => a - b);
  dds.sort((a, b) => a - b);
  const q = (xs: number[], p: number) => xs[Math.min(xs.length - 1, Math.floor(p * xs.length))];
  return { net: [q(nets, 0.05), q(nets, 0.5), q(nets, 0.95)], dd: [q(dds, 0.5), q(dds, 0.95)], lossShare: nets.filter((v) => v < 0).length / runs, runs };
}
