/**
 * Portfolio backtester for the Strategy Lab.
 * Timing: weights[t] are decided at the close of bar t and earn bar t+1's return (no look-ahead).
 * Per bar: P&L = Σ h_j·R_j − Σ h_j·F_j (R simple return, F funding paid by longs), holdings drift with
 * prices between rebalances, and each rebalance pays costBps × Σ|target − drifted holdings|.
 */
import { Aligned } from './data';
import { applyVolTarget, defaults, Params, StrategyDef } from './strategies';
import { cagr, calmar, drawdowns, maxDrawdown, mean, sharpe, sortino, std } from './stats';

export interface BacktestOptions {
  /** Cost in basis points per unit of traded notional (one-way turnover). */
  costBps?: number;
  /** Rebalance every N bars (holdings drift in between). */
  rebalanceEvery?: number;
  /** Max gross leverage Σ|w|; larger targets are scaled down. */
  leverageCap?: number;
  /** Charge funding when the panel has it (default true). */
  chargeFunding?: boolean;
  /** Evaluate rows [from, to) only. */
  from?: number;
  to?: number;
}

export interface PerfStats {
  totalReturn: number;
  cagr: number;
  annVol: number;
  sharpe: number;
  sortino: number;
  maxDrawdown: number;
  calmar: number;
  /** Average one-way turnover per bar. */
  turnover: number;
  /** Annualised one-way turnover. */
  annTurnover: number;
  hitRate: number;
  costPaid: number;
  fundingPaid: number;
  avgGross: number;
  bars: number;
}

export interface Attribution {
  asset: string;
  label: string;
  pricePnl: number;
  fundingPnl: number;
  costPnl: number;
  total: number;
  avgWeight: number;
  avgAbsWeight: number;
}

export interface BacktestResult {
  times: number[];
  equity: number[];
  drawdown: number[];
  rets: number[];
  stats: PerfStats;
  attribution: Attribution[];
  /** Holdings at the last bar (after any rebalance). */
  lastWeights: number[];
}

export function capLeverage(w: readonly number[], cap: number): number[] {
  const g = w.reduce((a, x) => a + Math.abs(x), 0);
  return g > cap && g > 0 ? w.map((x) => (x * cap) / g) : w.map((x) => (Number.isFinite(x) ? x : 0));
}

export function backtestWeights(d: Aligned, weights: number[][], o: BacktestOptions = {}): BacktestResult {
  const bps = (o.costBps ?? 5) / 1e4;
  const every = Math.max(1, Math.floor(o.rebalanceEvery ?? 1));
  const cap = o.leverageCap ?? 2;
  const from = Math.max(0, o.from ?? 0);
  const to = Math.min(d.times.length, o.to ?? d.times.length);
  const N = d.assets.length;
  const fund = o.chargeFunding !== false ? d.funding : undefined;

  let h = new Array<number>(N).fill(0);
  let eq = 1;
  const equity: number[] = [];
  const rets: number[] = [];
  const price = new Array<number>(N).fill(0);
  const fpn = new Array<number>(N).fill(0);
  const cst = new Array<number>(N).fill(0);
  const wSum = new Array<number>(N).fill(0);
  const wAbs = new Array<number>(N).fill(0);
  let turnSum = 0;
  let costPaid = 0;
  let fundingPaid = 0;
  let grossSum = 0;

  for (let t = from; t < to; t++) {
    let r = 0;
    if (t > from) {
      let pr = 0;
      let fr = 0;
      for (let j = 0; j < N; j++) {
        const R = Math.exp(d.rets[t][j]) - 1;
        const F = fund ? fund[t][j] : 0;
        price[j] += h[j] * R * eq;
        fpn[j] -= h[j] * F * eq;
        pr += h[j] * R;
        fr += h[j] * F;
      }
      r = pr - fr;
      fundingPaid += fr * eq;
      // Holdings drift with prices; funding is a cash flow.
      const denom = 1 + r;
      h = h.map((x, j) => (denom > 0 ? (x * Math.exp(d.rets[t][j])) / denom : 0));
    }
    let c = 0;
    if ((t - from) % every === 0 && t < to - 1) {
      const target = capLeverage(weights[t] ?? h.map(() => 0), cap);
      let trade = 0;
      for (let j = 0; j < N; j++) {
        const dj = Math.abs(target[j] - h[j]);
        trade += dj;
        cst[j] -= dj * bps * eq * (1 + r);
      }
      c = trade * bps;
      turnSum += trade / 2;
      h = target;
    }
    const rNet = (1 + r) * (1 - c) - 1;
    costPaid += c * eq * (1 + r);
    eq *= 1 + rNet;
    equity.push(eq);
    rets.push(rNet);
    for (let j = 0; j < N; j++) (wSum[j] += h[j]), (wAbs[j] += Math.abs(h[j]));
    grossSum += h.reduce((a, x) => a + Math.abs(x), 0);
  }

  const bars = equity.length;
  const ppy = d.periodsPerYear;
  const perfRets = rets.slice(1);
  const stats: PerfStats = {
    totalReturn: bars ? equity[bars - 1] - 1 : 0,
    cagr: cagr([1, ...equity.slice(1)], ppy),
    annVol: (std(perfRets) || 0) * Math.sqrt(ppy),
    sharpe: sharpe(perfRets, ppy),
    sortino: sortino(perfRets, ppy),
    maxDrawdown: maxDrawdown([1, ...equity]),
    calmar: calmar([1, ...equity.slice(1)], ppy),
    turnover: bars ? turnSum / bars : 0,
    annTurnover: bars ? (turnSum / bars) * ppy : 0,
    hitRate: perfRets.length ? perfRets.filter((x) => x > 0).length / Math.max(1, perfRets.filter((x) => x !== 0).length) : 0,
    costPaid,
    fundingPaid,
    avgGross: bars ? grossSum / bars : 0,
    bars,
  };
  const attribution = d.assets.map((asset, j) => ({
    asset,
    label: d.labels[j],
    pricePnl: price[j],
    fundingPnl: fpn[j],
    costPnl: cst[j],
    total: price[j] + fpn[j] + cst[j],
    avgWeight: bars ? wSum[j] / bars : 0,
    avgAbsWeight: bars ? wAbs[j] / bars : 0,
  }));
  return { times: d.times.slice(from, to), equity, drawdown: drawdowns(equity), rets, stats, attribution, lastWeights: h };
}

// ── Strategy runner ──────────────────────────────────────────────────────────

export interface Overlay {
  volTarget?: { target: number; window: number; maxLev: number };
}

export function runStrategy(def: StrategyDef, d: Aligned, params: Params = defaults(def), overlay: Overlay = {}): number[][] {
  const w = def.run(d, { ...defaults(def), ...params });
  return overlay.volTarget ? applyVolTarget(w, d, overlay.volTarget.target, overlay.volTarget.window, overlay.volTarget.maxLev) : w;
}

// ── Parameter grid / walk-forward ────────────────────────────────────────────

/** Cartesian product of the first `maxParams` params that declare a grid. */
export function paramGrid(def: StrategyDef, base: Params, maxParams = 2): Params[] {
  const specs = def.params.filter((p) => p.grid && p.grid.length).slice(0, maxParams);
  let combos: Params[] = [{ ...defaults(def), ...base }];
  for (const sp of specs) combos = combos.flatMap((c) => sp.grid!.map((v) => ({ ...c, [sp.key]: v })));
  return combos;
}

export interface GridRow {
  params: Params;
  isSharpe: number;
  oosSharpe: number;
  isReturn: number;
  oosReturn: number;
}

/** Runs each combo once on the whole panel (strategies are causal) and scores IS / OOS segments. */
export function gridSearch(d: Aligned, def: StrategyDef, base: Params, split = 0.7, bt: BacktestOptions = {}, overlay: Overlay = {}): GridRow[] {
  const cut = Math.floor(d.times.length * split);
  return paramGrid(def, base).map((params) => {
    const w = runStrategy(def, d, params, overlay);
    const is = backtestWeights(d, w, { ...bt, from: 0, to: cut });
    const oos = backtestWeights(d, w, { ...bt, from: cut - 1, to: d.times.length });
    return { params, isSharpe: is.stats.sharpe, oosSharpe: oos.stats.sharpe, isReturn: is.stats.totalReturn, oosReturn: oos.stats.totalReturn };
  });
}

export interface WalkFold {
  isFrom: number;
  isTo: number;
  oosFrom: number;
  oosTo: number;
  best: Params;
  isSharpe: number;
  oosSharpe: number;
  oosReturn: number;
  oosMaxDD: number;
}

export interface WalkForwardResult {
  folds: WalkFold[];
  /** Stitched out-of-sample per-bar returns and equity. */
  oosRets: number[];
  oosEquity: number[];
  oosSharpe: number;
  /** Changed parameter keys (those searched). */
  searched: string[];
}

/**
 * Anchored (default) or rolling walk-forward: the panel is cut into folds+1 chunks; fold k picks the
 * combo with the best in-sample Sharpe on chunks ≤ k (anchored) or chunk k (rolling) and is scored on chunk k+1.
 */
export function walkForward(
  d: Aligned,
  def: StrategyDef,
  base: Params,
  o: { folds?: number; mode?: 'anchored' | 'rolling'; bt?: BacktestOptions; overlay?: Overlay } = {},
): WalkForwardResult {
  const folds = Math.max(1, o.folds ?? 4);
  const T = d.times.length;
  const chunk = Math.floor(T / (folds + 1));
  const combos = paramGrid(def, base);
  const searched = def.params.filter((p) => p.grid && p.grid.length).slice(0, 2).map((p) => p.key);
  const weights = combos.map((c) => runStrategy(def, d, c, o.overlay));
  const out: WalkFold[] = [];
  const oosRets: number[] = [];
  if (chunk < 10) return { folds: out, oosRets, oosEquity: [], oosSharpe: 0, searched };
  for (let k = 0; k < folds; k++) {
    const isFrom = o.mode === 'rolling' ? k * chunk : 0;
    const isTo = (k + 1) * chunk;
    const oosFrom = isTo - 1; // start one bar early so the first OOS bar's return is earned
    const oosTo = k === folds - 1 ? T : (k + 2) * chunk;
    let bi = 0;
    let bs = -Infinity;
    weights.forEach((w, i) => {
      const sh = backtestWeights(d, w, { ...o.bt, from: isFrom, to: isTo }).stats.sharpe;
      if (sh > bs) (bs = sh), (bi = i);
    });
    const r = backtestWeights(d, weights[bi], { ...o.bt, from: oosFrom, to: oosTo });
    oosRets.push(...r.rets.slice(1));
    out.push({ isFrom, isTo, oosFrom: oosFrom + 1, oosTo, best: combos[bi], isSharpe: bs, oosSharpe: r.stats.sharpe, oosReturn: r.stats.totalReturn, oosMaxDD: r.stats.maxDrawdown });
  }
  let e = 1;
  const oosEquity = oosRets.map((x) => (e *= 1 + x));
  const sd = std(oosRets);
  return { folds: out, oosRets, oosEquity, oosSharpe: sd > 0 ? (mean(oosRets) / sd) * Math.sqrt(d.periodsPerYear) : 0, searched };
}

// ── Monte Carlo ──────────────────────────────────────────────────────────────

/** Deterministic PRNG (mulberry32). */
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

const pct = (sorted: readonly number[], q: number) => (sorted.length ? sorted[Math.min(sorted.length - 1, Math.max(0, Math.round(q * (sorted.length - 1))))] : NaN);

export interface MonteCarloResult {
  paths: number;
  block: number;
  /** Equity percentile bands per step (length = returns + 1, starting at 1). */
  bands: Record<'p5' | 'p25' | 'p50' | 'p75' | 'p95', number[]>;
  maxDD: { p50: number; p95: number; p99: number };
  finalReturn: { p5: number; p50: number; p95: number };
  probLoss: number;
}

/** Stationary-block bootstrap of per-bar returns (blocks keep short-term autocorrelation). */
export function monteCarlo(rets: readonly number[], o: { paths?: number; block?: number; seed?: number } = {}): MonteCarloResult {
  const paths = o.paths ?? 500;
  const block = Math.max(1, o.block ?? 5);
  const rand = rng(o.seed ?? 42);
  const n = rets.length;
  const curves: number[][] = [];
  const dds: number[] = [];
  const finals: number[] = [];
  for (let p = 0; p < paths; p++) {
    const eq = [1];
    let e = 1;
    let i = 0;
    let k = 0; // steps since the current block started (not the data index)
    while (eq.length <= n) {
      if (k % block === 0 || i >= n) (i = Math.floor(rand() * n)), (k = 0);
      e *= 1 + (n ? rets[i % n] : 0);
      eq.push(e);
      i++;
      k++;
    }
    curves.push(eq);
    dds.push(maxDrawdown(eq));
    finals.push(e - 1);
  }
  const bands = { p5: [] as number[], p25: [] as number[], p50: [] as number[], p75: [] as number[], p95: [] as number[] };
  for (let t = 0; t <= n; t++) {
    const col = curves.map((c) => c[t]).sort((a, b) => a - b);
    bands.p5.push(pct(col, 0.05));
    bands.p25.push(pct(col, 0.25));
    bands.p50.push(pct(col, 0.5));
    bands.p75.push(pct(col, 0.75));
    bands.p95.push(pct(col, 0.95));
  }
  dds.sort((a, b) => a - b);
  finals.sort((a, b) => a - b);
  return {
    paths,
    block,
    bands,
    maxDD: { p50: pct(dds, 0.5), p95: pct(dds, 0.95), p99: pct(dds, 0.99) },
    finalReturn: { p5: pct(finals, 0.05), p50: pct(finals, 0.5), p95: pct(finals, 0.95) },
    probLoss: finals.filter((x) => x < 0).length / Math.max(1, paths),
  };
}
