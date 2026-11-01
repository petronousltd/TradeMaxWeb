import { sessionKey } from '../core/session';
import { Trade } from '../core/types';
import { rng } from '../feeds/synthetic';
import { CreamerConfig } from '../strategy/creamer';
import { RiskConfig } from '../strategy/risk';
import { BacktestOptions, BacktestResult, BacktestTrade, prepareReplay, PreparedReplay, resolveConfigs, runBacktest } from './engine';
import { BacktestStats, computeStats } from './stats';

/**
 * Parameter optimisation (grid + genetic) and walk-forward analysis on top of runBacktest.
 * Bars are aggregated once per data window (PreparedReplay) and reused by every evaluation.
 */

type NumericKeys<T> = { [K in keyof T]-?: T[K] extends number ? K : never }[keyof T] & string;

/** A tunable field: `strategy.<numeric CreamerConfig field>` or `risk.<numeric RiskConfig field>`. */
export type ParamKey = `strategy.${NumericKeys<CreamerConfig>}` | `risk.${NumericKeys<RiskConfig>}`;

/** Inclusive range sampled every `step`, or an explicit list of values. */
export type ParamRange = { min: number; max: number; step: number } | { values: number[] };

export type ParamSpace = Partial<Record<ParamKey, ParamRange>>;
export type ParamSet = Partial<Record<ParamKey, number>>;

/** Higher is better. -Infinity rejects a parameter set. */
export type Objective = (stats: BacktestStats, result: BacktestResult) => number;

/** Default objective: net expectancy in R, rejected (−Infinity) below `minTrades` trades. */
export function expectancyObjective(minTrades = 10): Objective {
  return (s) => (s.count >= minTrades ? s.expectancyR : -Infinity);
}

export interface Evaluation {
  params: ParamSet;
  score: number;
  stats: BacktestStats;
}

export interface OptimizeResult {
  best?: Evaluation;
  /** Every distinct evaluation, best score first. */
  evaluations: Evaluation[];
}

export interface OptimizeOptions {
  space: ParamSpace;
  /** Fixed settings; params are merged over its strategy/risk. */
  base: BacktestOptions;
  /** Default expectancyObjective(10). */
  objective?: Objective;
}

export interface GeneticOptions extends OptimizeOptions {
  seed?: number;
  /** Default 20. */
  population?: number;
  /** Default 10. */
  generations?: number;
  /** Per-gene chance of being re-drawn. Default 0.2. */
  mutationRate?: number;
  /** Best individuals copied unchanged into the next generation. Default 2. */
  elite?: number;
}

/** Discrete values of a range: min, min+step, … ≤ max (float noise trimmed to 10 decimals). */
export function rangeValues(r: ParamRange): number[] {
  if ('values' in r) return [...r.values];
  if (!(r.step > 0)) throw new Error('ParamRange step must be > 0');
  const out: number[] = [];
  for (let i = 0; ; i++) {
    const v = Number((r.min + i * r.step).toFixed(10));
    if (v > r.max + 1e-9) break;
    out.push(v);
  }
  return out;
}

/** Merge a parameter set into backtest options (deep for strategy/risk only). */
export function applyParams(base: BacktestOptions, params: ParamSet): BacktestOptions {
  const strategy: Record<string, number> = {};
  const risk: Record<string, number> = {};
  for (const [k, v] of Object.entries(params)) {
    if (v === undefined) continue;
    const [scope, field] = k.split('.');
    (scope === 'strategy' ? strategy : risk)[field] = v;
  }
  const out: BacktestOptions = {
    ...base,
    strategy: { ...base.strategy, ...(strategy as Partial<CreamerConfig>) },
    risk: { ...base.risk, ...(risk as Partial<RiskConfig>) },
  };
  // An explicit pointValue in the space must win over base.pointValue.
  if (params['risk.pointValue'] !== undefined) out.pointValue = params['risk.pointValue'];
  return out;
}

function toReplay(data: readonly Trade[] | PreparedReplay, base: BacktestOptions): PreparedReplay {
  return 'closeAt' in data ? data : prepareReplay(data, base.timeframeMs, base.rowSize);
}

function evaluator(rep: PreparedReplay, o: OptimizeOptions) {
  const objective = o.objective ?? expectancyObjective(10);
  const cache = new Map<string, Evaluation>();
  return (params: ParamSet): Evaluation => {
    const key = JSON.stringify(params);
    let e = cache.get(key);
    if (!e) {
      const res = runBacktest(rep, applyParams(o.base, params));
      e = { params, score: objective(res.stats, res), stats: res.stats };
      cache.set(key, e);
    }
    return e;
  };
}

function rank(evals: Iterable<Evaluation>): OptimizeResult {
  const evaluations = [...evals].sort((a, b) => b.score - a.score);
  const best = evaluations.find((e) => e.score > -Infinity);
  return { best, evaluations };
}

/** Exhaustive search over the Cartesian product of all ranges (evaluated in deterministic order). */
export function gridSearch(data: readonly Trade[] | PreparedReplay, o: OptimizeOptions): OptimizeResult {
  const rep = toReplay(data, o.base);
  const keys = Object.keys(o.space) as ParamKey[];
  const vals = keys.map((k) => rangeValues(o.space[k]!));
  const evalOne = evaluator(rep, o);
  const out: Evaluation[] = [];
  const idx = new Array<number>(keys.length).fill(0);
  if (vals.some((v) => v.length === 0)) return rank(out);
  for (;;) {
    const p: ParamSet = {};
    keys.forEach((k, i) => (p[k] = vals[i][idx[i]]));
    out.push(evalOne(p));
    let d = keys.length - 1;
    while (d >= 0 && ++idx[d] === vals[d].length) idx[d--] = 0;
    if (d < 0) break;
  }
  return rank(out);
}

/**
 * Genetic search over the same discrete grid: genome = one value index per parameter.
 * Tournament selection (size 3) → uniform crossover → per-gene mutation (re-draw) → elitism.
 * Evaluations are cached, so the best score can never exceed the grid optimum, only approach it cheaper.
 */
export function geneticOptimize(data: readonly Trade[] | PreparedReplay, o: GeneticOptions): OptimizeResult {
  const rep = toReplay(data, o.base);
  const rand = rng(o.seed ?? 1);
  const keys = Object.keys(o.space) as ParamKey[];
  const vals = keys.map((k) => rangeValues(o.space[k]!));
  if (vals.some((v) => v.length === 0)) return { evaluations: [] };
  const popSize = Math.max(2, o.population ?? 20);
  const gens = Math.max(1, o.generations ?? 10);
  const mut = o.mutationRate ?? 0.2;
  const elite = Math.min(popSize, Math.max(0, o.elite ?? 2));
  const evalOne = evaluator(rep, o);
  const seen = new Map<string, Evaluation>();

  const pick = (n: number) => Math.floor(rand() * n);
  const toParams = (g: number[]): ParamSet => {
    const p: ParamSet = {};
    keys.forEach((k, i) => (p[k] = vals[i][g[i]]));
    return p;
  };
  const score = (g: number[]) => {
    const e = evalOne(toParams(g));
    seen.set(JSON.stringify(e.params), e);
    return e.score;
  };

  let pop = Array.from({ length: popSize }, () => vals.map((v) => pick(v.length)));
  for (let gen = 0; gen < gens; gen++) {
    const scored = pop.map((g) => ({ g, s: score(g) })).sort((a, b) => b.s - a.s);
    if (gen === gens - 1) break;
    const tournament = () => {
      let best = scored[pick(scored.length)];
      for (let i = 0; i < 2; i++) {
        const c = scored[pick(scored.length)];
        if (c.s > best.s) best = c;
      }
      return best.g;
    };
    const next = scored.slice(0, elite).map((x) => [...x.g]);
    while (next.length < popSize) {
      const a = tournament();
      const b = tournament();
      next.push(a.map((ga, i) => (rand() < mut ? pick(vals[i].length) : rand() < 0.5 ? ga : b[i])));
    }
    pop = next;
  }
  return rank(seen.values());
}

// ── Walk-forward ────────────────────────────────────────────────────────────

export interface WalkForwardOptions extends OptimizeOptions {
  /** Number of OOS windows when splitting by time. Default 4 (ignored if windowSessions is set). */
  folds?: number;
  /** Split by trading sessions instead: each fold spans this many sessions (IS + OOS). */
  windowSessions?: number;
  /** Share of each fold window used in-sample. Default 0.7. */
  inSampleFraction?: number;
  method?: 'grid' | 'genetic';
  /** Used when method is 'genetic' (space/base/objective come from these options). */
  genetic?: Omit<GeneticOptions, keyof OptimizeOptions>;
  /**
   * Run the OOS backtest over IS+OOS data and keep only trades entered in the OOS window, so the strategy
   * has its prior-session value area and swings. The params still come from IS only (no look-ahead). Default true.
   */
  warmup?: boolean;
}

export interface WalkForwardFold {
  index: number;
  /** [from, to) timestamps. */
  inSample: { from: number; to: number };
  outOfSample: { from: number; to: number };
  params?: ParamSet;
  isScore: number;
  isStats: BacktestStats;
  oosStats: BacktestStats;
  oosTrades: BacktestTrade[];
  /** OOS expectancy below half of IS expectancy (see isOverfit). */
  overfit: boolean;
}

export interface WalkForwardResult {
  folds: WalkForwardFold[];
  /** All OOS trades in time order — the honest track record. */
  oosTrades: BacktestTrade[];
  oosStats: BacktestStats;
  /** Trade-weighted mean IS expectancy R across folds. */
  isExpectancyR: number;
  /** Combined guard: isOverfit(isExpectancyR, oosStats.expectancyR). */
  overfit: boolean;
  overfitFolds: number;
}

/**
 * Overfitting guard: flagged when OOS expectancy < 50% of IS expectancy. An IS expectancy ≤ 0 is always
 * flagged — the optimiser found no in-sample edge, so there is nothing for OOS to confirm.
 */
export function isOverfit(isExpectancyR: number, oosExpectancyR: number): boolean {
  return !(isExpectancyR > 0) || oosExpectancyR < 0.5 * isExpectancyR;
}

function lowerBound(t: readonly Trade[], ts: number): number {
  let lo = 0, hi = t.length;
  while (lo < hi) {
    const m = (lo + hi) >>> 1;
    if (t[m].ts < ts) lo = m + 1;
    else hi = m;
  }
  return lo;
}

/** Start timestamp of each trading session (same tz/sessionStart as the strategy), in order. */
export function sessionStarts(trades: readonly Trade[], tz: string, sessionStart: string): number[] {
  const out: number[] = [];
  let lastMin = NaN;
  let lastKey = '';
  for (const t of trades) {
    const min = Math.floor(t.ts / 60_000);
    if (min === lastMin) continue;
    lastMin = min;
    const key = sessionKey(t.ts, { tz, sessionStart });
    if (key !== lastKey) {
      out.push(t.ts);
      lastKey = key;
    }
  }
  return out;
}

/**
 * Rolling walk-forward. Windows are laid out so the OOS segments tile the end of the data back-to-back
 * and each IS segment is the span immediately before its OOS:
 *   time mode:     L_oos = T / (folds + f/(1−f)), L_is = L_oos·f/(1−f), fold i IS starts at t0 + i·L_oos
 *   session mode:  IS = round(w·f) sessions, OOS = w − IS sessions, stepping by OOS
 * Each fold: optimise on IS → backtest the winner on OOS → compare. Combined OOS stats are the honest number.
 */
export function walkForward(trades: readonly Trade[], o: WalkForwardOptions): WalkForwardResult {
  const tape = prepareReplay(trades, o.base.timeframeMs, o.base.rowSize).trades; // sorted
  const f = Math.min(0.95, Math.max(0.05, o.inSampleFraction ?? 0.7));
  const windows: Array<{ is: [number, number]; oos: [number, number] }> = [];

  if (tape.length > 0) {
    const t0 = tape[0].ts;
    const tEnd = tape[tape.length - 1].ts + 1;
    if (o.windowSessions !== undefined) {
      const { strategy } = resolveConfigs(o.base);
      const starts = sessionStarts(tape, strategy.tz, strategy.sessionStart);
      const w = Math.max(2, Math.floor(o.windowSessions));
      const nIs = Math.min(w - 1, Math.max(1, Math.round(w * f)));
      const nOos = w - nIs;
      const at = (i: number) => (i < starts.length ? starts[i] : tEnd);
      for (let i = 0; i + nIs < starts.length; i += nOos) windows.push({ is: [at(i), at(i + nIs)], oos: [at(i + nIs), at(i + nIs + nOos)] });
    } else {
      const k = Math.max(1, Math.floor(o.folds ?? 4));
      const lOos = (tEnd - t0) / (k + f / (1 - f));
      const lIs = (lOos * f) / (1 - f);
      for (let i = 0; i < k; i++) {
        const isFrom = Math.round(t0 + i * lOos);
        const oosFrom = Math.round(t0 + i * lOos + lIs);
        const oosTo = i === k - 1 ? tEnd : Math.round(t0 + (i + 1) * lOos + lIs);
        windows.push({ is: [isFrom, oosFrom], oos: [oosFrom, oosTo] });
      }
    }
  }

  const objective = o.objective ?? expectancyObjective(10);
  const folds: WalkForwardFold[] = windows.map((win, index) => {
    const a = lowerBound(tape, win.is[0]);
    const b = lowerBound(tape, win.oos[0]);
    const c = lowerBound(tape, win.oos[1]);
    const isRep = prepareReplay(tape.slice(a, b), o.base.timeframeMs, o.base.rowSize);
    const opt =
      o.method === 'genetic'
        ? geneticOptimize(isRep, { ...o.genetic, space: o.space, base: o.base, objective })
        : gridSearch(isRep, { space: o.space, base: o.base, objective });
    const best = opt.best;
    const empty = computeStats([], { startingCapital: o.base.startingCapital });
    let oosTrades: BacktestTrade[] = [];
    if (best) {
      const oosData = tape.slice((o.warmup ?? true) ? a : b, c);
      oosTrades = runBacktest(oosData, applyParams(o.base, best.params), { from: win.oos[0], to: win.oos[1] }).trades;
    }
    const isStats = best?.stats ?? empty;
    const oosStats = computeStats(oosTrades, { startingCapital: o.base.startingCapital });
    return {
      index,
      inSample: { from: win.is[0], to: win.is[1] },
      outOfSample: { from: win.oos[0], to: win.oos[1] },
      params: best?.params,
      isScore: best?.score ?? -Infinity,
      isStats,
      oosStats,
      oosTrades,
      overfit: isOverfit(isStats.expectancyR, oosStats.expectancyR),
    };
  });

  const oosTrades = folds.flatMap((x) => x.oosTrades);
  const isN = folds.reduce((s, x) => s + x.isStats.count, 0);
  const isExpectancyR = isN > 0 ? folds.reduce((s, x) => s + x.isStats.expectancyR * x.isStats.count, 0) / isN : 0;
  const oosStats = computeStats(oosTrades, { startingCapital: o.base.startingCapital });
  return {
    folds,
    oosTrades,
    oosStats,
    isExpectancyR,
    overfit: isOverfit(isExpectancyR, oosStats.expectancyR),
    overfitFolds: folds.filter((x) => x.overfit).length,
  };
}
