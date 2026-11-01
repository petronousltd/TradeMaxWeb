import { FootprintBar, PriceGrid, Trade } from '../core/types';
import { Fill, PaperBroker } from '../exec/paper';
import { rng } from '../feeds/synthetic';
import { StrategyEvent } from '../strategy/creamer';
import { DEFAULT_RISK, RiskConfig, RiskManager } from '../strategy/risk';
import { assertStrategy, RuleEngine, RuleStrategy, RuleStrategyInput } from '../strategy/rules';
import { BacktestResult, BacktestTrade, ExitKind, prepareReplay, PreparedReplay } from './engine';
import { expectancyObjective, isOverfit, Objective, ParamRange, rangeValues, sessionStarts } from './optimize';
import { BacktestStats, computeStats, equityCurve } from './stats';

/**
 * Backtesting, optimisation and walk-forward for rule strategies (src/strategy/rules.ts).
 * `replayEngine` is a line-for-line copy of runBacktest's replay loop (ordering, fill model, commission,
 * slippage, MAE/MFE, end-of-data close) with the engine made pluggable, so the same accounting drives the
 * RuleEngine, the CreamerEngine (portfolio) or any engine with an onBarClose(bar) method.
 */

/** Anything that consumes closed bars and trades through the broker it was built with. */
export interface BarEngine {
  onBarClose(bar: FootprintBar): void;
}

export interface ReplayAccounting {
  /** Currency per 1.0 price move per contract (also used for sizing via riskCfg). */
  pointValue: number;
  commissionPerContract: number;
  slippage: number;
  startingCapital: number;
  closeAtEnd: boolean;
}

/**
 * Replay a prepared tape through an engine built by `build` (which must register its broker.onFill listener
 * in its constructor, as CreamerEngine/RuleEngine do — the recorder's listener is attached afterwards so the
 * engine has already updated risk state when a trade is recorded). Same semantics as runBacktest.
 */
export function replayEngine(
  rep: PreparedReplay,
  build: (ctx: { grid: PriceGrid; broker: PaperBroker; risk: RiskManager }) => BarEngine,
  riskCfg: RiskConfig,
  acc: ReplayAccounting,
  range?: { from: number; to: number },
): BacktestResult {
  const pv = acc.pointValue;
  const commissionRT = acc.commissionPerContract;
  const slippage = acc.slippage;
  const capital = acc.startingCapital;

  const grid = new PriceGrid(rep.rowSize);
  const broker = new PaperBroker(slippage);
  const risk = new RiskManager(riskCfg);
  const engine = build({ grid, broker, risk });

  const out: BacktestTrade[] = [];
  let open: { entryTs: number; side: 'long' | 'short'; qty: number; entry: number; risk: number; lo: number; hi: number } | undefined;
  let px = 0;

  const record = (kind: ExitKind, exitPx: number, exitTs: number, reason?: string) => {
    const o = open!;
    open = undefined;
    const dir = o.side === 'long' ? 1 : -1;
    const lo = Math.min(o.lo, exitPx);
    const hi = Math.max(o.hi, exitPx);
    const commission = commissionRT * o.qty;
    const pnl = (exitPx - o.entry) * dir * o.qty * pv - commission;
    const riskCash = o.risk * o.qty * pv;
    if (range && (o.entryTs < range.from || o.entryTs >= range.to)) return;
    out.push({
      entryTs: o.entryTs,
      exitTs,
      side: o.side,
      qty: o.qty,
      entry: o.entry,
      exit: exitPx,
      risk: o.risk,
      r: riskCash > 0 ? pnl / riskCash : 0,
      rGross: o.risk > 0 ? ((exitPx - o.entry) * dir) / o.risk : 0,
      pnl,
      commission,
      mae: o.risk > 0 ? Math.min(0, (dir > 0 ? lo - o.entry : o.entry - hi) / o.risk) : 0,
      mfe: o.risk > 0 ? Math.max(0, (dir > 0 ? hi - o.entry : o.entry - lo) / o.risk) : 0,
      exitKind: kind,
      reason,
    });
  };

  broker.onFill((f: Fill) => {
    if (f.kind === 'entry') {
      const pos = broker.position!;
      open = { entryTs: f.ts, side: f.side, qty: f.qty, entry: f.price, risk: pos.risk, lo: f.price, hi: f.price };
      return;
    }
    if (open) {
      open.lo = Math.min(open.lo, px);
      open.hi = Math.max(open.hi, px);
      record(f.kind, f.price, f.ts, f.reason);
    }
  });

  const { trades, closeAt, closed } = rep;
  let k = 0;
  let nextClose = closeAt.length > 0 ? closeAt[0] : -1;
  for (let i = 0; i < trades.length; i++) {
    const t = trades[i];
    if (i === nextClose) {
      engine.onBarClose(closed[k++]);
      nextClose = k < closeAt.length ? closeAt[k] : -1;
    }
    px = t.price;
    broker.onTrade(t);
    if (open) {
      if (t.price < open.lo) open.lo = t.price;
      if (t.price > open.hi) open.hi = t.price;
    }
  }

  if (open && acc.closeAtEnd && trades.length > 0) {
    const last = trades[trades.length - 1];
    const exitPx = open.side === 'long' ? last.price - slippage : last.price + slippage;
    record('end', exitPx, last.ts, 'end of data');
  }

  const startTs = range ? range.from : trades.length > 0 ? trades[0].ts : 0;
  return {
    trades: out,
    equity: equityCurve(out, capital, startTs),
    stats: computeStats(out, { startingCapital: capital }),
    bars: closed.length,
    ticks: trades.length,
  };
}

// ── Rule backtest ───────────────────────────────────────────────────────────

export interface RuleBacktestOptions {
  /** Bar timeframe. Default strategy.timeframeMs, else 60 s. */
  timeframeMs?: number;
  rowSize: number;
  /** Merged over DEFAULT_RISK ← strategy.risk. */
  risk?: Partial<RiskConfig>;
  commissionPerContract?: number;
  /** Adverse slippage in price units (market entries, stops, end-of-data close). */
  slippage?: number;
  /** Overrides risk.pointValue so sizing and P&L agree. */
  pointValue?: number;
  startingCapital?: number;
  closeAtEnd?: boolean;
  onEvent?: (e: StrategyEvent) => void;
}

export function ruleTimeframe(strategy: Pick<RuleStrategy, 'timeframeMs'>, opts: Pick<RuleBacktestOptions, 'timeframeMs'>): number {
  return opts.timeframeMs ?? strategy.timeframeMs ?? 60_000;
}

/** DEFAULT_RISK ← strategy.risk ← opts.risk ← opts.pointValue. */
export function resolveRuleRisk(strategy: RuleStrategy, opts: RuleBacktestOptions): RiskConfig {
  const risk = { ...DEFAULT_RISK, ...strategy.risk, ...opts.risk };
  if (opts.pointValue !== undefined) risk.pointValue = opts.pointValue;
  return risk;
}

/**
 * Backtest a rule strategy. Accepts a raw tape or a PreparedReplay built with the same timeframe/rowSize.
 * `range` records only trades entered in [from, to) while the whole tape drives the engine (warm-up).
 */
export function runRuleBacktest(
  data: readonly Trade[] | PreparedReplay,
  strategy: RuleStrategy | RuleStrategyInput,
  opts: RuleBacktestOptions,
  range?: { from: number; to: number },
): BacktestResult {
  const strat = assertStrategy(strategy);
  const tf = ruleTimeframe(strat, opts);
  const rep = 'closeAt' in data ? data : prepareReplay(data, tf, opts.rowSize);
  if (rep.timeframeMs !== tf || rep.rowSize !== opts.rowSize) throw new Error('PreparedReplay timeframe/rowSize differ from backtest options');
  const riskCfg = resolveRuleRisk(strat, opts);
  return replayEngine(
    rep,
    ({ grid, broker, risk }) => {
      const e = new RuleEngine(strat, grid, risk, broker);
      if (opts.onEvent) e.onEvent(opts.onEvent);
      return e;
    },
    riskCfg,
    {
      pointValue: riskCfg.pointValue,
      commissionPerContract: opts.commissionPerContract ?? 0,
      slippage: opts.slippage ?? 0,
      startingCapital: opts.startingCapital ?? 10_000,
      closeAtEnd: opts.closeAtEnd ?? true,
    },
    range,
  );
}

// ── JSON-path parameters ────────────────────────────────────────────────────

/** Split "long.entry.all[1].right.value" / "long.entry.all.1.right.value" into keys. */
export function splitPath(path: string): string[] {
  return path
    .replace(/\[(\d+)\]/g, '.$1')
    .split('.')
    .filter((k) => k.length > 0);
}

/** Read a value by JSON path (undefined when missing). */
export function getPath(obj: unknown, path: string): unknown {
  let cur: unknown = obj;
  for (const k of splitPath(path)) {
    if (cur === null || typeof cur !== 'object') return undefined;
    cur = (cur as Record<string, unknown>)[k];
  }
  return cur;
}

/** Deep-cloned strategy with a numeric field replaced. The path must already exist and hold a number. */
export function setPath<T>(obj: T, path: string, value: number): T {
  const keys = splitPath(path);
  if (keys.length === 0) throw new Error('empty path');
  const clone = JSON.parse(JSON.stringify(obj)) as T;
  let cur: unknown = clone;
  for (let i = 0; i < keys.length - 1; i++) {
    if (cur === null || typeof cur !== 'object') throw new Error(`path '${path}' does not exist`);
    cur = (cur as Record<string, unknown>)[keys[i]];
  }
  const last = keys[keys.length - 1];
  if (cur === null || typeof cur !== 'object' || typeof (cur as Record<string, unknown>)[last] !== 'number')
    throw new Error(`path '${path}' is not a numeric field of the strategy`);
  (cur as Record<string, unknown>)[last] = value;
  return clone;
}

/** Numeric fields of a strategy as JSON paths (what the optimiser can tune). Condition literals included. */
export function numericPaths(strategy: RuleStrategy): Array<{ path: string; value: number }> {
  const out: Array<{ path: string; value: number }> = [];
  const walk = (x: unknown, path: string) => {
    if (typeof x === 'number') out.push({ path, value: x });
    else if (Array.isArray(x)) x.forEach((v, i) => walk(v, `${path}[${i}]`));
    else if (x && typeof x === 'object') for (const [k, v] of Object.entries(x)) walk(v, path ? `${path}.${k}` : k);
  };
  walk(strategy, '');
  return out;
}

// ── Optimiser ───────────────────────────────────────────────────────────────

export type RuleParamSpace = Record<string, ParamRange>;
export type RuleParamSet = Record<string, number>;

export interface RuleEvaluation {
  params: RuleParamSet;
  score: number;
  stats: BacktestStats;
  /** Why the parameter set was rejected (invalid strategy after substitution). */
  error?: string;
}

export interface RuleOptimizeResult {
  best?: RuleEvaluation;
  /** Best strategy (params applied). */
  bestStrategy?: RuleStrategy;
  evaluations: RuleEvaluation[];
}

export interface RuleGeneticOptions {
  seed?: number;
  population?: number;
  generations?: number;
  mutationRate?: number;
  elite?: number;
}

export interface RuleOptimizeOptions {
  /** JSON path (e.g. "params.len", "stop.value", "risk.riskPerTrade") → range. */
  space: RuleParamSpace;
  base: RuleBacktestOptions;
  /** Default expectancyObjective(10). */
  objective?: Objective;
  method?: 'grid' | 'genetic';
  genetic?: RuleGeneticOptions;
  /** Grid size guard. Default 5,000 combinations. */
  maxCombinations?: number;
}

/** Apply a parameter set to a strategy (validated). */
export function applyRuleParams(strategy: RuleStrategy, params: RuleParamSet): RuleStrategy {
  let s = strategy;
  for (const [path, v] of Object.entries(params)) s = setPath(s, path, v);
  return assertStrategy(s);
}

function ruleEvaluator(rep: PreparedReplay, strategy: RuleStrategy, o: RuleOptimizeOptions) {
  const objective = o.objective ?? expectancyObjective(10);
  const cache = new Map<string, RuleEvaluation>();
  const empty = computeStats([], { startingCapital: o.base.startingCapital });
  return (params: RuleParamSet): RuleEvaluation => {
    const key = JSON.stringify(params);
    let e = cache.get(key);
    if (!e) {
      let s: RuleStrategy | undefined;
      try {
        s = applyRuleParams(strategy, params);
      } catch (err) {
        e = { params, score: -Infinity, stats: empty, error: (err as Error).message };
      }
      if (s) {
        const res = runRuleBacktest(rep, s, o.base);
        e = { params, score: objective(res.stats, res), stats: res.stats };
      }
      cache.set(key, e!);
    }
    return e!;
  };
}

function rankRule(strategy: RuleStrategy, evals: Iterable<RuleEvaluation>): RuleOptimizeResult {
  const evaluations = [...evals].sort((a, b) => b.score - a.score);
  const best = evaluations.find((e) => e.score > -Infinity);
  return { best, bestStrategy: best ? applyRuleParams(strategy, best.params) : undefined, evaluations };
}

/**
 * Optimise numeric fields of a rule strategy addressed by JSON path. Grid = exhaustive Cartesian product in
 * deterministic order; genetic = tournament(3) → uniform crossover → per-gene mutation → elitism over the same
 * discrete grid (same algorithm as geneticOptimize). Bars are aggregated once and reused by every evaluation.
 */
export function optimizeRules(data: readonly Trade[] | PreparedReplay, strategyIn: RuleStrategy | RuleStrategyInput, o: RuleOptimizeOptions): RuleOptimizeResult {
  const strategy = assertStrategy(strategyIn);
  const tf = ruleTimeframe(strategy, o.base);
  const rep = 'closeAt' in data ? data : prepareReplay(data, tf, o.base.rowSize);
  const keys = Object.keys(o.space);
  if (keys.length === 0) throw new Error('Optimiser space is empty');
  for (const k of keys) if (typeof getPath(strategy, k) !== 'number') throw new Error(`'${k}' is not a numeric field of the strategy`);
  const vals = keys.map((k) => rangeValues(o.space[k]));
  if (vals.some((v) => v.length === 0)) return { evaluations: [] };
  const evalOne = ruleEvaluator(rep, strategy, o);
  const toParams = (idx: number[]): RuleParamSet => Object.fromEntries(keys.map((k, i) => [k, vals[i][idx[i]]]));

  if ((o.method ?? 'grid') === 'grid') {
    const total = vals.reduce((n, v) => n * v.length, 1);
    const max = o.maxCombinations ?? 5000;
    if (total > max) throw new Error(`Grid has ${total} combinations (limit ${max}) — widen steps or use genetic`);
    const out: RuleEvaluation[] = [];
    const idx = new Array<number>(keys.length).fill(0);
    for (;;) {
      out.push(evalOne(toParams(idx)));
      let d = keys.length - 1;
      while (d >= 0 && ++idx[d] === vals[d].length) idx[d--] = 0;
      if (d < 0) break;
    }
    return rankRule(strategy, out);
  }

  const g = o.genetic ?? {};
  const rand = rng(g.seed ?? 1);
  const popSize = Math.max(2, g.population ?? 20);
  const gens = Math.max(1, g.generations ?? 10);
  const mut = g.mutationRate ?? 0.2;
  const elite = Math.min(popSize, Math.max(0, g.elite ?? 2));
  const seen = new Map<string, RuleEvaluation>();
  const pick = (n: number) => Math.floor(rand() * n);
  const score = (genome: number[]) => {
    const e = evalOne(toParams(genome));
    seen.set(JSON.stringify(e.params), e);
    return e.score;
  };
  let pop = Array.from({ length: popSize }, () => vals.map((v) => pick(v.length)));
  for (let gen = 0; gen < gens; gen++) {
    const scored = pop.map((genome) => ({ g: genome, s: score(genome) })).sort((a, b) => b.s - a.s);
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
  return rankRule(strategy, seen.values());
}

// ── Walk-forward ────────────────────────────────────────────────────────────

export interface RuleWalkForwardOptions extends RuleOptimizeOptions {
  /** Number of OOS windows when splitting by time. Default 4. */
  folds?: number;
  /** Split by sessions (strategy.session tz/resetAt, else UTC days): sessions per fold window (IS + OOS). */
  windowSessions?: number;
  /** Default 0.7. */
  inSampleFraction?: number;
  /** OOS run includes the IS data as warm-up (only OOS entries recorded). Default true. */
  warmup?: boolean;
}

export interface RuleWalkForwardFold {
  index: number;
  inSample: { from: number; to: number };
  outOfSample: { from: number; to: number };
  params?: RuleParamSet;
  isScore: number;
  isStats: BacktestStats;
  oosStats: BacktestStats;
  oosTrades: BacktestTrade[];
  overfit: boolean;
}

export interface RuleWalkForwardResult {
  folds: RuleWalkForwardFold[];
  oosTrades: BacktestTrade[];
  oosStats: BacktestStats;
  isExpectancyR: number;
  overfit: boolean;
  overfitFolds: number;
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

/** Rolling walk-forward with the same window layout as walkForward (optimize.ts): IS optimise → OOS test. */
export function walkForwardRules(trades: readonly Trade[], strategyIn: RuleStrategy | RuleStrategyInput, o: RuleWalkForwardOptions): RuleWalkForwardResult {
  const strategy = assertStrategy(strategyIn);
  const tf = ruleTimeframe(strategy, o.base);
  const tape = prepareReplay(trades, tf, o.base.rowSize).trades;
  const f = Math.min(0.95, Math.max(0.05, o.inSampleFraction ?? 0.7));
  const windows: Array<{ is: [number, number]; oos: [number, number] }> = [];

  if (tape.length > 0) {
    const t0 = tape[0].ts;
    const tEnd = tape[tape.length - 1].ts + 1;
    if (o.windowSessions !== undefined) {
      const ses = strategy.session;
      const starts = sessionStarts(tape, ses?.tz ?? 'UTC', ses ? (ses.resetAt ?? ses.start) : '00:00');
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

  const empty = computeStats([], { startingCapital: o.base.startingCapital });
  const folds: RuleWalkForwardFold[] = windows.map((win, index) => {
    const a = lowerBound(tape, win.is[0]);
    const b = lowerBound(tape, win.oos[0]);
    const c = lowerBound(tape, win.oos[1]);
    const isRep = prepareReplay(tape.slice(a, b), tf, o.base.rowSize);
    const opt = optimizeRules(isRep, strategy, o);
    const best = opt.best;
    let oosTrades: BacktestTrade[] = [];
    if (best && opt.bestStrategy) {
      const oosData = tape.slice((o.warmup ?? true) ? a : b, c);
      oosTrades = runRuleBacktest(oosData, opt.bestStrategy, o.base, { from: win.oos[0], to: win.oos[1] }).trades;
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

/** Standard objectives by name (for the UI). All reject fewer than `minTrades` trades. */
export function namedObjective(name: 'expectancyR' | 'netPnl' | 'profitFactor' | 'sharpe', minTrades = 10): Objective {
  return (s) => {
    if (s.count < minTrades) return -Infinity;
    const v = s[name];
    return Number.isFinite(v) ? v : v > 0 ? 1e9 : -Infinity;
  };
}
