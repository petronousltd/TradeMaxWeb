/**
 * Walk-forward parameter optimizer for the setup detectors (src/setups/registry.ts).
 *
 * Honest by construction:
 *  - Objective = robust expectancy, NOT win rate: the lower confidence bound of the mean R per trade
 *    (mean − z·sd/√n), minus a drawdown penalty, minus a penalty for too few trades. A 90 % win rate with a bad
 *    reward:risk has a negative mean R and scores below a 40 % win rate with a positive one.
 *  - Walk-forward: the usable bars are cut into folds + 1 chunks; fold k fits on its in-sample (IS) window and is
 *    scored on the next out-of-sample (OOS) chunk. IS trades must have EXITED inside the IS window, so an IS score
 *    only depends on bars before the OOS chunk (the replay itself never looks ahead). The OOS aggregate of the
 *    per-fold winners is what the verdict uses, compared with the defaults and the coin-flip baseline on exactly
 *    the same OOS trades window.
 *  - Neighbourhood robustness: a candidate's selection score is the average of its own score and the mean score of
 *    its evaluated grid neighbours (one step away in one parameter), so a lonely peak loses to a broad plateau.
 *  - Recommendation only when OOS beats the defaults by a margin AND beats the coin flip; otherwise
 *    "keep defaults — no robust improvement".
 *  - Search: exhaustive when the grid is small, else seeded random search + coordinate refinement around the best
 *    candidates of every fold (deterministic for a given seed).
 *  - Speed: ONE full replay per candidate gives every fold's IS and OOS trades (trades are split by bar index);
 *    replays share precomputed per-bar windows (prepareFrames) so the detectors' indicator caches hit.
 */
import { backtestDetector, BacktestOptions, BtTrade, prepareFrames, ReplayFrames } from './backtest';
import { rStats, RStats } from './sim';
import { defaults, Detector, ParamDef, Params, SBar } from './types';

// ── Search space ─────────────────────────────────────────────────────────────

export type ParamValue = number | boolean | string;

export interface SearchDim {
  key: string;
  type: ParamDef['type'];
  /** Ordered candidate values (numbers ascending); always contains the default. */
  values: ParamValue[];
  /** Index of the default in `values`. */
  def: number;
}

/** Max distinct values per numeric dimension (wider ranges are thinned evenly, keeping the default). */
export const MAX_VALUES_PER_DIM = 25;

const round = (x: number) => Number(x.toPrecision(10));

function numericValues(p: ParamDef, maxValues: number): { values: number[]; def: number } {
  const d = Number(p.default);
  const isInt = Number.isInteger(d) && (p.step === undefined || Number.isInteger(p.step));
  let lo = p.min;
  let hi = p.max;
  // Missing range: ×0.5 … ×2 around the default (integer when the default is).
  if (lo === undefined || hi === undefined) {
    const a = d === 0 ? -1 : d * 0.5;
    const b = d === 0 ? 1 : d * 2;
    lo ??= Math.min(a, b);
    hi ??= Math.max(a, b);
    if (isInt) {
      lo = Math.floor(lo);
      hi = Math.ceil(hi);
    }
  }
  if (hi < lo) [lo, hi] = [hi, lo];
  let step = p.step && p.step > 0 ? p.step : isInt ? Math.max(1, Math.round((hi - lo) / 20)) : (hi - lo) / 20;
  if (!(step > 0)) step = 1;
  let vals: number[] = [];
  const n = Math.floor((hi - lo) / step + 1e-9) + 1;
  for (let k = 0; k < n && k < 100_000; k++) vals.push(round(lo + k * step));
  if (vals.length > maxValues) {
    const out: number[] = [];
    for (let k = 0; k < maxValues; k++) out.push(vals[Math.round((k * (vals.length - 1)) / (maxValues - 1))]);
    vals = out;
  }
  if (Number.isFinite(d) && !vals.some((v) => Math.abs(v - d) < 1e-12)) vals.push(d);
  vals = [...new Set(vals)].sort((a, b) => a - b);
  return { values: vals, def: Math.max(0, vals.findIndex((v) => Math.abs(v - d) < 1e-12)) };
}

/** Search space from a detector's ParamDefs (numbers: min/max/step or ×0.5…×2 around the default; booleans; selects). */
export function searchSpace(params: readonly ParamDef[], maxValues = MAX_VALUES_PER_DIM): SearchDim[] {
  return params.map((p) => {
    if (p.type === 'boolean') {
      const values = [false, true];
      return { key: p.key, type: p.type, values, def: p.default === true || p.default === 'true' ? 1 : 0 };
    }
    if (p.type === 'select') {
      const values: ParamValue[] = [...(p.options ?? [])];
      if (!values.includes(String(p.default))) values.unshift(String(p.default));
      return { key: p.key, type: p.type, values, def: values.indexOf(String(p.default)) };
    }
    const { values, def } = numericValues(p, maxValues);
    return { key: p.key, type: p.type, values, def };
  });
}

/** Number of distinct parameter combinations (capped at 1e12). */
export function spaceSize(dims: readonly SearchDim[]): number {
  return dims.reduce((a, d) => Math.min(1e12, a * d.values.length), 1);
}

export const idxKey = (idx: readonly number[]) => idx.join(',');
export const defaultIdx = (dims: readonly SearchDim[]) => dims.map((d) => d.def);

export function paramsAt(dims: readonly SearchDim[], idx: readonly number[]): Params {
  const out: Params = {};
  dims.forEach((d, k) => (out[d.key] = d.values[idx[k]]));
  return out;
}

/** Grid neighbours: one step up / down in one dimension. */
export function neighbours(dims: readonly SearchDim[], idx: readonly number[]): number[][] {
  const out: number[][] = [];
  dims.forEach((d, k) => {
    for (const s of [-1, 1]) {
      const j = idx[k] + s;
      if (j < 0 || j >= d.values.length) continue;
      const n = idx.slice();
      n[k] = j;
      out.push(n);
    }
  });
  return out;
}

/** Deterministic PRNG (mulberry32). */
export function seeded(seed: number): () => number {
  let a = seed >>> 0 || 0x9e3779b9;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

// ── Objective ────────────────────────────────────────────────────────────────

export interface ObjectiveOptions {
  /** Trades below this get a penalty (default 20 in-sample). */
  minTrades: number;
  /** z of the one-sided confidence bound (default 1 ≈ 84 %). */
  z?: number;
  /** R of penalty per (max drawdown R ÷ trades) (default 0.25). */
  ddWeight?: number;
}

export interface ScoredStats extends RStats {
  /** Robust score (higher = better). */
  score: number;
  /** Lower confidence bound of expectancy in R. */
  lcb: number;
}

/**
 * Robust score of a series of R results: LCB(expectancy) − ddWeight · maxDD/n − shortfall penalty.
 * Expectancy is what makes money; the win rate alone is never maximised.
 */
export function robustScore(rs: readonly number[], o: ObjectiveOptions): ScoredStats {
  const st = rStats(rs);
  const n = rs.length;
  const z = o.z ?? 1;
  const ddW = o.ddWeight ?? 0.25;
  if (!n) return { ...st, lcb: 0, score: -1 };
  // sd floored at 0.5R: a handful of identical results must not look certain.
  const sd = Math.max(0.5, n > 1 ? Math.sqrt(rs.reduce((a, r) => a + (r - st.avgR) ** 2, 0) / (n - 1)) : 1);
  const lcb = st.avgR - (z * sd) / Math.sqrt(n);
  const short = n < o.minTrades ? (o.minTrades - n) / o.minTrades : 0;
  const score = lcb - (ddW * st.maxDrawdownR) / Math.max(n, o.minTrades) - short;
  return { ...st, lcb, score };
}

// ── Walk-forward folds ───────────────────────────────────────────────────────

export interface Fold {
  isFrom: number;
  /** Exclusive. */
  isTo: number;
  oosFrom: number;
  /** Exclusive. */
  oosTo: number;
}

/**
 * Anchored (IS grows from `start`) or rolling (IS = one chunk) folds over bar indices [start, n): the range is cut
 * into folds + 1 chunks, fold k fits on chunks ≤ k (anchored) or chunk k (rolling) and tests on chunk k + 1.
 * OOS ranges never overlap their own IS range.
 */
export function walkForwardFolds(n: number, start: number, folds = 4, mode: 'anchored' | 'rolling' = 'anchored'): Fold[] {
  const k = Math.max(1, Math.floor(folds));
  const s = Math.max(0, Math.min(start, n));
  const chunk = Math.floor((n - s) / (k + 1));
  if (chunk < 2) return [];
  const out: Fold[] = [];
  for (let f = 0; f < k; f++) {
    const isTo = s + (f + 1) * chunk;
    out.push({ isFrom: mode === 'rolling' ? s + f * chunk : s, isTo, oosFrom: isTo, oosTo: f === k - 1 ? n : isTo + chunk });
  }
  return out;
}

/** Compact trades of one replay: signal / exit bar indices and R. */
export interface EvalTrades {
  sig: Int32Array;
  exit: Int32Array;
  r: Float64Array;
}

export function compactTrades(trades: readonly BtTrade[]): EvalTrades {
  const n = trades.length;
  const sig = new Int32Array(n);
  const exit = new Int32Array(n);
  const r = new Float64Array(n);
  trades.forEach((t, i) => {
    sig[i] = t.signalIndex;
    exit[i] = t.exitIndex;
    r[i] = t.resultR;
  });
  return { sig, exit, r };
}

/** R results of the trades that are fully inside an in-sample window (signal ≥ from, exit < to): no later bar is used. */
export function isTradesR(t: EvalTrades, from: number, to: number): number[] {
  const out: number[] = [];
  for (let i = 0; i < t.r.length; i++) if (t.sig[i] >= from && t.exit[i] < to) out.push(t.r[i]);
  return out;
}

/** R results of the trades signalled inside an out-of-sample window (from ≤ signal < to). */
export function oosTradesR(t: EvalTrades, from: number, to: number): number[] {
  const out: number[] = [];
  for (let i = 0; i < t.r.length; i++) if (t.sig[i] >= from && t.sig[i] < to) out.push(t.r[i]);
  return out;
}

// ── Selection with neighbourhood robustness ──────────────────────────────────

export interface Cand {
  idx: number[];
  score: number;
}

/**
 * Picks the candidate with the best neighbourhood-smoothed score: 0.5 × own + 0.5 × mean of evaluated neighbours
 * (a candidate with no evaluated neighbour is treated as a lonely peak: neighbour mean = min(own, 0)).
 * Ties go to the defaults, then to the earlier candidate.
 */
export function selectBest(cands: readonly Cand[], dims: readonly SearchDim[]): { best: Cand; smooth: number; neighbourMean: number; neighboursSeen: number; plateau: number } | undefined {
  if (!cands.length) return undefined;
  const by = new Map<string, Cand>();
  for (const c of cands) by.set(idxKey(c.idx), c);
  const defKey = idxKey(defaultIdx(dims));
  let best: { best: Cand; smooth: number; neighbourMean: number; neighboursSeen: number; plateau: number } | undefined;
  for (const c of cands) {
    const ns = neighbours(dims, c.idx)
      .map((n) => by.get(idxKey(n)))
      .filter((x): x is Cand => !!x);
    const nm = ns.length ? ns.reduce((a, x) => a + x.score, 0) / ns.length : Math.min(c.score, 0);
    const smooth = 0.5 * c.score + 0.5 * nm;
    const better = !best || smooth > best.smooth + 1e-12 || (Math.abs(smooth - best.smooth) <= 1e-12 && idxKey(c.idx) === defKey);
    const tol = 0.1 + 0.25 * Math.abs(c.score);
    if (better) best = { best: c, smooth, neighbourMean: nm, neighboursSeen: ns.length, plateau: ns.length ? ns.filter((x) => x.score >= c.score - tol).length / ns.length : 0 };
  }
  return best;
}

// ── Optimizer ────────────────────────────────────────────────────────────────

export interface OptimizeOptions {
  /** Evaluations (full replays) per detector, including the defaults. Default 100. */
  budget?: number;
  folds?: number;
  mode?: 'anchored' | 'rolling';
  /** Minimum trades in each in-sample window (penalised below). Default 20. */
  minIsTrades?: number;
  /** Minimum out-of-sample trades (aggregate over folds) for a verdict. Default 8. */
  minOosTrades?: number;
  /** Optimised OOS expectancy must beat the defaults' by this many R per trade. Default 0.05. */
  margin?: number;
  seed?: number;
  /** Share of the budget spent on random search (rest = coordinate refinement). Default 0.5. */
  randomShare?: number;
  z?: number;
  ddWeight?: number;
  /** Optimise order-flow (delta) detectors even when most bars are approximate. Default false. */
  allowApproxDelta?: boolean;
  /** Rebuild the shared replay windows every N evaluations (bounds indicator-cache memory). Default 40. */
  framesRefresh?: number;
}

export const OPT_DEFAULTS: Required<Omit<OptimizeOptions, 'seed'>> & { seed: number } = {
  budget: 100,
  folds: 4,
  mode: 'anchored',
  minIsTrades: 20,
  minOosTrades: 8,
  margin: 0.05,
  seed: 1,
  randomShare: 0.5,
  z: 1,
  ddWeight: 0.25,
  allowApproxDelta: false,
  framesRefresh: 40,
};

/** Stats kept in results / localStorage (no trade lists; PF capped at 999 so JSON keeps it). */
export interface StatsLite {
  trades: number;
  winRate: number;
  avgR: number;
  expectancyR: number;
  avgWinR: number;
  avgLossR: number;
  profitFactor: number;
  maxDrawdownR: number;
  totalR: number;
  score: number;
}

export function lite(s: ScoredStats): StatsLite {
  return {
    trades: s.trades,
    winRate: s.winRate,
    avgR: s.avgR,
    expectancyR: s.expectancyR,
    avgWinR: s.avgWinR,
    avgLossR: s.avgLossR,
    profitFactor: Math.min(999, s.profitFactor),
    maxDrawdownR: s.maxDrawdownR,
    totalR: s.totalR,
    score: s.score,
  };
}

export type Verdict = 'apply' | 'keep' | 'insufficient' | 'skipped';

export interface FoldResult extends Fold {
  params: Params;
  isScore: number;
  oosOpt: StatsLite;
  oosDef: StatsLite;
}

export interface OptimizeResult {
  detector: string;
  name: string;
  venue: string;
  symbol: string;
  tfMs: number;
  /** When the run finished (ms). */
  ts: number;
  /** Data range: first / last bar open time and count. */
  from: number;
  to: number;
  bars: number;
  approxShare: number;
  folds: FoldResult[];
  mode: 'anchored' | 'rolling';
  evaluations: number;
  spaceSize: number;
  ms: number;
  evalsPerSec: number;
  defaults: Params;
  /** Recommended parameters (fitted on all bars with the same procedure). */
  best: Params;
  /** Keys whose value differs from the default. */
  changed: string[];
  oosDefault: StatsLite;
  oosOpt: StatsLite;
  oosCoin: StatsLite;
  /** Full-sample (in-sample!) stats of `best` and of the defaults. */
  fullBest: StatsLite;
  fullDefault: StatsLite;
  /**
   * 0–1: share of the evaluated grid neighbours of `best` (all bars) that score at least about as well
   * (within 0.1 + 25 % of |own score|). 1 = broad plateau, 0 = lonely peak (or no neighbour evaluated).
   */
  robustness: number;
  /** 0–1: how similar the per-fold winners are (1 = every fold chose the same values). */
  stability: number;
  beatsCoin: boolean;
  beatsDefault: boolean;
  verdict: Verdict;
  reason: string;
  /** Warnings shown to the user (approx delta, high win rate with negative expectancy, …). */
  flags: string[];
  staleAfterDays: number;
  staleAfterBars: number;
}

export interface OptimizeData {
  bars: readonly SBar[];
  venue: string;
  symbol: string;
  /** Backtest options (tfMs, tick, costs, exit, window, htfMult, …) — `params` / `frames` are set by the optimizer. */
  bt: BacktestOptions;
  /** Coin-flip baseline replay on the same bars (share it across detectors: see coinTrades()). */
  coin?: EvalTrades;
}

/** True for detectors that need real per-bar delta (order flow). */
export function needsDelta(d: Detector): boolean {
  return /^of_|of_scalp|delta|cvd/i.test(d.id) || /order.?flow/i.test(d.family) || /SBar\.delta|bar delta/i.test(d.summary);
}

const yieldNow = () => new Promise<void>((r) => setTimeout(r, 0));

export interface Progress {
  detector: string;
  done: number;
  total: number;
  phase: string;
}

/** Coin-flip trades on the data (compute once per dataset). */
export function coinTrades(coin: Detector, data: Pick<OptimizeData, 'bars' | 'bt'>): EvalTrades {
  return compactTrades(backtestDetector(coin, data.bars, { ...data.bt, params: undefined, frames: undefined }).trades);
}

function paramDistance(dims: readonly SearchDim[], a: readonly number[], b: readonly number[]): number {
  if (!dims.length) return 0;
  let s = 0;
  dims.forEach((d, k) => {
    const span = Math.max(1, d.values.length - 1);
    s += d.type === 'number' ? Math.abs(a[k] - b[k]) / span : a[k] === b[k] ? 0 : 1;
  });
  return s / dims.length;
}

/** Replays one detector with full params → compact trades (e.g. a Web Worker pool). Must equal the in-thread replay. */
export type Evaluator = (d: Detector, params: Params) => Promise<EvalTrades>;

export interface OptimizeHooks {
  onProgress?: (p: Progress) => void;
  signal?: AbortSignal;
  coinDetector?: Detector;
  now?: () => number;
  /** Off-thread evaluator; default = in-thread replay with UI yields. */
  evaluator?: Evaluator;
  /** How many evaluations the evaluator runs at once (batch size hint). Default 1. */
  parallel?: number;
}

/**
 * Walk-forward optimisation of one detector. Async: yields to the UI between replays; abortable.
 * `coinDetector` is used when data.coin is missing.
 */
export async function optimizeDetector(
  d: Detector,
  data: OptimizeData,
  opts: OptimizeOptions = {},
  hooks: OptimizeHooks = {},
): Promise<OptimizeResult> {
  const o = { ...OPT_DEFAULTS, ...opts };
  const now = hooks.now ?? (() => Date.now());
  const t0 = typeof performance !== 'undefined' ? performance.now() : Date.now();
  const clock = () => (typeof performance !== 'undefined' ? performance.now() : Date.now());
  const bars = data.bars;
  const n = bars.length;
  const dims = searchSpace(d.params);
  const size = spaceSize(dims);
  const defs = defaults(d);
  const window = Math.max(data.bt.window ?? 600, d.minBars + 10);
  const htfMult = data.bt.htfMult ?? 4;
  const approxShare = n ? bars.filter((b) => b.approx).length / n : 0;
  const flags: string[] = [];
  const objIs: ObjectiveOptions = { minTrades: o.minIsTrades, z: o.z, ddWeight: o.ddWeight };
  const objOos: ObjectiveOptions = { minTrades: o.minOosTrades, z: o.z, ddWeight: o.ddWeight };
  const folds = walkForwardFolds(n, d.minBars, o.folds, o.mode);
  const full: Fold = { isFrom: Math.min(n, d.minBars), isTo: n, oosFrom: n, oosTo: n };
  const total = Math.max(1, Math.min(o.budget, size));

  let frames: ReplayFrames | undefined;
  let sinceFrames = 0;
  const cache = new Map<string, EvalTrades>();
  /**
   * Which search phase first evaluated each candidate: -1 = defaults / grid / random, k = refinement for target k
   * (folds in order, then the final fit). Fold k only selects among phases ≤ k, so its candidate pool was never
   * steered by data after its own in-sample window.
   */
  const origin = new Map<string, number>();
  let evals = 0;
  let lastYield = clock();
  let aborted = false;
  const local = async (params: Params): Promise<EvalTrades> => {
    if (clock() - lastYield > 25) {
      await yieldNow();
      lastYield = clock();
    }
    if (!frames || sinceFrames >= o.framesRefresh) {
      frames = prepareFrames(bars, { tfMs: data.bt.tfMs, window, htfMult });
      sinceFrames = 0;
    }
    sinceFrames++;
    return compactTrades(backtestDetector(d, bars, { ...data.bt, params, frames }).trades);
  };
  const run = hooks.evaluator ? (p: Params) => hooks.evaluator!(d, p) : local;
  /** Evaluates the not-yet-seen candidates of `idxs` (in parallel when an evaluator pool is given), within the budget. */
  const evalBatch = async (idxs: number[][], phase: string, tag = -1, cap = total): Promise<void> => {
    if (hooks.signal?.aborted) {
      aborted = true;
      return;
    }
    const seen = new Set<string>();
    const todo = idxs.filter((x) => {
      const k = idxKey(x);
      if (cache.has(k) || seen.has(k)) return false;
      seen.add(k);
      return true;
    }).slice(0, Math.max(0, cap - evals));
    if (!todo.length) return;
    const res = await Promise.all(todo.map((idx) => run({ ...defs, ...paramsAt(dims, idx) })));
    todo.forEach((idx, k) => {
      const key = idxKey(idx);
      cache.set(key, res[k]);
      origin.set(key, tag);
    });
    evals += todo.length;
    hooks.onProgress?.({ detector: d.id, done: evals, total, phase });
  };
  const BATCH = Math.max(1, hooks.parallel ?? 1) * 2;
  const scoreOn = (t: EvalTrades, f: Fold) => robustScore(isTradesR(t, f.isFrom, f.isTo), objIs).score;
  const candsFor = (f: Fold, maxTag = Infinity): Cand[] =>
    [...cache.entries()].filter(([k]) => (origin.get(k) ?? -1) <= maxTag).map(([k, t]) => ({ idx: k ? k.split(',').map(Number) : [], score: scoreOn(t, f) }));

  const base = (): Omit<OptimizeResult, 'best' | 'changed' | 'oosOpt' | 'fullBest' | 'robustness' | 'stability' | 'beatsCoin' | 'beatsDefault' | 'verdict' | 'reason' | 'folds' | 'oosDefault' | 'oosCoin' | 'fullDefault' | 'ms' | 'evalsPerSec' | 'evaluations'> => ({
    detector: d.id,
    name: d.name,
    venue: data.venue,
    symbol: data.symbol,
    tfMs: data.bt.tfMs,
    ts: now(),
    from: n ? bars[0].t : 0,
    to: n ? bars[n - 1].t : 0,
    bars: n,
    approxShare,
    mode: o.mode,
    spaceSize: size,
    defaults: defs,
    flags,
    staleAfterDays: 14,
    staleAfterBars: Math.max(200, Math.round(n / 3)),
  });
  const empty = lite(robustScore([], objOos));

  // Order-flow detectors on candle-derived bars: delta is an estimate → do not tune on it.
  const deltaBlocked = needsDelta(d) && approxShare > 0.5 && !o.allowApproxDelta;
  if (deltaBlocked) flags.push(`Needs real order-flow delta, but ${Math.round(approxShare * 100)} % of the bars are approximate (candle-derived): not optimised.`);
  if (!folds.length) flags.push('Too few bars for walk-forward folds.');

  const coin = data.coin ?? (hooks.coinDetector ? coinTrades(hooks.coinDetector, data) : undefined);

  // 1. Defaults (always evaluated: the benchmark).
  const defIdx = defaultIdx(dims);
  await evalBatch([defIdx], 'defaults');
  const defT = cache.get(idxKey(defIdx));

  if (!dims.length || deltaBlocked || !folds.length || !defT) {
    const fd = defT ? lite(robustScore(isTradesR(defT, full.isFrom, full.isTo), objIs)) : empty;
    const oosD = defT ? lite(robustScore(folds.flatMap((f) => oosTradesR(defT, f.oosFrom, f.oosTo)), objOos)) : empty;
    const oosC = coin ? lite(robustScore(folds.flatMap((f) => oosTradesR(coin, f.oosFrom, f.oosTo)), objOos)) : empty;
    const ms = clock() - t0;
    return {
      ...base(),
      folds: [],
      evaluations: evals,
      ms,
      evalsPerSec: ms > 0 ? (evals * 1000) / ms : 0,
      best: defs,
      changed: [],
      oosDefault: oosD,
      oosOpt: oosD,
      oosCoin: oosC,
      fullBest: fd,
      fullDefault: fd,
      robustness: 0,
      stability: 1,
      beatsCoin: oosD.trades > 0 && oosD.expectancyR > oosC.expectancyR && oosD.profitFactor > oosC.profitFactor,
      beatsDefault: false,
      verdict: !defT && aborted ? 'insufficient' : 'skipped',
      reason: aborted ? 'Cancelled.' : !dims.length ? 'No parameters to optimise.' : deltaBlocked ? 'Needs exact order-flow bars (real delta).' : 'Not enough bars for walk-forward.',
    };
  }

  // 2. Search: exhaustive grid when small, else seeded random + coordinate refinement per fold and for the final fit.
  const rnd = seeded(o.seed + hashStr(d.id));
  if (size <= total) {
    const all: number[][] = [[]];
    for (const dm of dims) {
      const next: number[][] = [];
      for (const a of all) for (let j = 0; j < dm.values.length; j++) next.push([...a, j]);
      all.splice(0, all.length, ...next);
    }
    for (let k = 0; k < all.length && !aborted; k += BATCH) await evalBatch(all.slice(k, k + BATCH), 'grid');
  } else {
    const nRandom = Math.max(1, Math.round(total * o.randomShare));
    // All random candidates are drawn up front (deterministic whatever the evaluation order).
    const draws: number[][] = [];
    const drawn = new Set<string>([idxKey(defIdx)]);
    for (let guard = 0; draws.length < nRandom - 1 && guard < nRandom * 20; guard++) {
      const idx = dims.map((dm) => Math.floor(rnd() * dm.values.length));
      if (drawn.has(idxKey(idx))) continue;
      drawn.add(idxKey(idx));
      draws.push(idx);
    }
    for (let k = 0; k < draws.length && !aborted; k += BATCH) await evalBatch(draws.slice(k, k + BATCH), 'random');
    // Coordinate refinement: each target window (every fold's IS + all bars) gets an equal share of what is left.
    const targets = [...folds, full];
    for (let ti = 0; ti < targets.length && !aborted; ti++) {
      const f = targets[ti];
      const stopAt = evals + Math.floor((total - evals) / (targets.length - ti));
      const visited = new Set<string>();
      let stuck = 0;
      while (evals < stopAt && !aborted && stuck < 3) {
        // Best few candidates on this window whose neighbourhood is not fully explored yet.
        const ranked = candsFor(f, ti).sort((a, b) => b.score - a.score);
        const pick = ranked.find((c) => !visited.has(idxKey(c.idx)));
        if (!pick) break;
        visited.add(idxKey(pick.idx));
        const nbs = neighbours(dims, pick.idx).filter((nb) => !cache.has(idxKey(nb)));
        if (!nbs.length) continue;
        await evalBatch(nbs, `refine ${ti < folds.length ? `fold ${ti + 1}` : 'final'}`, ti, stopAt);
        const improved = nbs.some((nb) => {
          const t = cache.get(idxKey(nb));
          return !!t && scoreOn(t, f) > pick.score;
        });
        stuck = improved ? 0 : stuck + 1;
      }
    }
  }

  // 3. Walk-forward: winner per fold on its IS, scored on its OOS.
  const foldRes: FoldResult[] = [];
  const oosOptR: number[] = [];
  const oosDefR: number[] = [];
  const oosCoinR: number[] = [];
  const winners: number[][] = [];
  for (let fi = 0; fi < folds.length; fi++) {
    const f = folds[fi];
    const sel = selectBest(candsFor(f, fi), dims)!;
    const t = cache.get(idxKey(sel.best.idx))!;
    const ro = oosTradesR(t, f.oosFrom, f.oosTo);
    const rd = oosTradesR(defT, f.oosFrom, f.oosTo);
    oosOptR.push(...ro);
    oosDefR.push(...rd);
    if (coin) oosCoinR.push(...oosTradesR(coin, f.oosFrom, f.oosTo));
    winners.push(sel.best.idx);
    foldRes.push({ ...f, params: paramsAt(dims, sel.best.idx), isScore: sel.best.score, oosOpt: lite(robustScore(ro, objOos)), oosDef: lite(robustScore(rd, objOos)) });
  }
  const oosOpt = lite(robustScore(oosOptR, objOos));
  const oosDefault = lite(robustScore(oosDefR, objOos));
  const oosCoin = lite(robustScore(oosCoinR, objOos));

  // 4. Final parameters: same procedure on all usable bars.
  const fin = selectBest(candsFor(full), dims)!;
  const bestIdx = fin.best.idx;
  const best = { ...defs, ...paramsAt(dims, bestIdx) };
  const changed = dims.filter((dm, k) => bestIdx[k] !== dm.def).map((dm) => dm.key);
  const fullBest = lite(robustScore(isTradesR(cache.get(idxKey(bestIdx))!, full.isFrom, full.isTo), objIs));
  const fullDefault = lite(robustScore(isTradesR(defT, full.isFrom, full.isTo), objIs));
  const robustness = fin.plateau;
  let disp = 0;
  let pairs = 0;
  for (let a = 0; a < winners.length; a++)
    for (let b = a + 1; b < winners.length; b++) {
      disp += paramDistance(dims, winners[a], winners[b]);
      pairs++;
    }
  const stability = pairs ? Math.max(0, 1 - disp / pairs) : 1;

  const beatsCoin = oosOpt.trades > 0 && oosOpt.expectancyR > 0 && oosOpt.expectancyR > oosCoin.expectancyR && oosOpt.profitFactor > oosCoin.profitFactor;
  const beatsDefault = oosOpt.expectancyR >= oosDefault.expectancyR + o.margin && oosOpt.score > oosDefault.score;
  let verdict: Verdict;
  let reason: string;
  if (aborted) {
    verdict = 'insufficient';
    reason = 'Cancelled before the search finished.';
  } else if (oosOpt.trades < o.minOosTrades) {
    verdict = 'insufficient';
    reason = `Only ${oosOpt.trades} out-of-sample trades (need ${o.minOosTrades}).`;
  } else if (!changed.length) {
    verdict = 'keep';
    reason = 'The defaults are already the most robust choice.';
  } else if (!beatsDefault) {
    verdict = 'keep';
    reason = `Keep defaults — no robust improvement (OOS ${fmtR(oosOpt.expectancyR)} vs defaults ${fmtR(oosDefault.expectancyR)} per trade, margin ${fmtR(o.margin)}).`;
  } else if (!beatsCoin) {
    verdict = 'keep';
    reason = `Keep defaults — optimised OOS (${fmtR(oosOpt.expectancyR)}) does not beat the coin flip (${fmtR(oosCoin.expectancyR)}) or is not positive.`;
  } else {
    verdict = 'apply';
    reason = `Out-of-sample ${fmtR(oosOpt.expectancyR)} vs defaults ${fmtR(oosDefault.expectancyR)} and coin flip ${fmtR(oosCoin.expectancyR)} per trade.`;
  }
  for (const [label, s] of [
    ['Optimised', oosOpt],
    ['Default', oosDefault],
  ] as const)
    if (s.trades >= 5 && s.winRate >= 0.6 && s.expectancyR < 0) flags.push(`${label} params: ${Math.round(s.winRate * 100)} % win rate but ${fmtR(s.expectancyR)} per trade — the losers are bigger than the winners, a high win rate still loses money.`);
  if (robustness < 0.5 && changed.length) flags.push('The chosen values sit on a lonely peak (their neighbours score worse): small changes in the market may undo the gain.');
  const drift = winners.length ? winners.reduce((acc, w) => acc + paramDistance(dims, w, bestIdx), 0) / winners.length : 0;
  if (drift > 0.25 && changed.length) flags.push('The final values (fitted on all bars) differ a lot from what the walk-forward folds picked: the out-of-sample figures validate the procedure, not these exact values.');
  if (stability < 0.5 && verdict === 'apply') flags.push('Per-fold winners disagree (low stability): treat the improvement with caution.');

  const ms = clock() - t0;
  return {
    ...base(),
    folds: foldRes,
    evaluations: evals,
    ms,
    evalsPerSec: ms > 0 ? (evals * 1000) / ms : 0,
    best,
    changed,
    oosDefault,
    oosOpt,
    oosCoin,
    fullBest,
    fullDefault,
    robustness,
    stability,
    beatsCoin,
    beatsDefault,
    verdict,
    reason,
  };
}

const fmtR = (x: number) => `${x >= 0 ? '+' : '−'}${Math.abs(x).toFixed(2)}R`;

function hashStr(s: string): number {
  let h = 2166136261;
  for (let i = 0; i < s.length; i++) h = Math.imul(h ^ s.charCodeAt(i), 16777619);
  return h >>> 0;
}

/** Optimises several detectors in sequence (one shared coin-flip replay). */
export async function optimizeMany(
  list: readonly Detector[],
  data: OptimizeData,
  opts: OptimizeOptions,
  hooks: { coinDetector: Detector; onProgress?: (p: Progress & { index: number; count: number }) => void; onResult?: (r: OptimizeResult) => void; signal?: AbortSignal },
): Promise<OptimizeResult[]> {
  const shared: OptimizeData = { ...data, coin: data.coin ?? coinTrades(hooks.coinDetector, data) };
  const out: OptimizeResult[] = [];
  for (let i = 0; i < list.length; i++) {
    if (hooks.signal?.aborted) break;
    const r = await optimizeDetector(list[i], shared, opts, { signal: hooks.signal, onProgress: (p) => hooks.onProgress?.({ ...p, index: i, count: list.length }) });
    out.push(r);
    hooks.onResult?.(r);
  }
  return out;
}

// ── Data ─────────────────────────────────────────────────────────────────────

/** History (approximate) + chart (exact) bars: chart bars replace history bars with the same open time; sorted, de-duplicated. */
export function mergeBars(history: readonly SBar[], chart: readonly SBar[]): SBar[] {
  const m = new Map<number, SBar>();
  for (const b of history) m.set(b.t, b);
  for (const b of chart) m.set(b.t, b);
  return [...m.values()].sort((a, b) => a.t - b.t);
}

// ── Persistence & apply ──────────────────────────────────────────────────────

export const K_OPTIMIZED = 'trademax.setups.optimized.v1';

export interface Store {
  get(k: string): string | null;
  set(k: string, v: string): void;
}

export const resultKey = (detector: string, venue: string, symbol: string, tfMs: number) => `${detector}|${venue}|${symbol}|${tfMs}`;

export function loadOptimized(kv: Store | undefined): Record<string, OptimizeResult> {
  try {
    const raw = kv?.get(K_OPTIMIZED);
    return raw ? (JSON.parse(raw) as Record<string, OptimizeResult>) : {};
  } catch {
    return {};
  }
}

/** Saves results (newest per detector × venue × symbol × TF), keeping at most `cap` entries. */
export function saveOptimized(kv: Store | undefined, results: readonly OptimizeResult[], cap = 600): Record<string, OptimizeResult> {
  const all = loadOptimized(kv);
  for (const r of results) all[resultKey(r.detector, r.venue, r.symbol, r.tfMs)] = r;
  const keys = Object.keys(all).sort((a, b) => all[b].ts - all[a].ts);
  for (const k of keys.slice(cap)) delete all[k];
  try {
    kv?.set(K_OPTIMIZED, JSON.stringify(all));
  } catch {
    /* quota */
  }
  return all;
}

/** Stale after `staleAfterDays` or after `staleAfterBars` new bars have printed since the data ended. */
export function staleness(r: Pick<OptimizeResult, 'ts' | 'to' | 'tfMs' | 'staleAfterDays' | 'staleAfterBars'>, now = Date.now()): { stale: boolean; note: string } {
  const days = (now - r.ts) / 86_400_000;
  const newBars = r.tfMs > 0 ? Math.max(0, Math.floor((now - r.to) / r.tfMs) - 1) : 0;
  const stale = days > r.staleAfterDays || newBars > r.staleAfterBars;
  return { stale, note: `${stale ? 'STALE — re-optimise. ' : ''}Optimised ${days < 1 ? 'today' : `${Math.floor(days)} d ago`}, ${newBars} bars since; stale after ${r.staleAfterDays} days or ${r.staleAfterBars} bars.` };
}

/** The part of SetupEngine that holds per-detector parameters. */
export interface ParamsHost {
  params: Record<string, Params>;
  saveParams(): void;
}

/** Writes optimised parameters into the engine (live alerts use them immediately). */
export function applyOptimized(engine: ParamsHost, detectorId: string, params: Params): void {
  engine.params[detectorId] = { ...params };
  engine.saveParams();
}

/** Back to the detector's defaults. */
export function revertToDefaults(engine: ParamsHost, detectorId: string): void {
  delete engine.params[detectorId];
  engine.saveParams();
}

/** Applies every 'apply' verdict; returns the detector ids changed. */
export function applyAllRecommended(engine: ParamsHost, results: readonly OptimizeResult[]): string[] {
  const ids: string[] = [];
  for (const r of results)
    if (r.verdict === 'apply') {
      applyOptimized(engine, r.detector, r.best);
      ids.push(r.detector);
    }
  return ids;
}
