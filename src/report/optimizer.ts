/**
 * Report Optimizer (pure): searches single strategies and primary + secondary combinations for the best one overall,
 * per feed and per asset, from one Report run that used every strategy — then checks the winners for over-fitting.
 *
 * Search: every primary alone; the top primaries × each secondary (any other strategy, signal-only and bias ones
 * included) × confirm / exit / both; then, per top primary, pairs of its best secondaries × the three modes × all / any.
 * Each candidate is scored per scope (all markets, each feed, each feed|symbol) from the trades' R:
 *   score = mean R / max(sd R, 1) × √n   (a t-statistic with a 1R floor on sd so a few lucky trades don't top the list),
 * with an in-sample / out-of-sample split in time (first `split` of the period vs the rest): a row is "robust" when
 * the later part still made money (mean R > 0 over ≥ 3 trades).
 *
 * Analyses on the search (all pure, used by the Optimizer tab in src/ui/reportMount.ts):
 *  - rankRows: score, expectancy, PF, total R, Sharpe, Sortino, Calmar, SQN, or a weighted blend (percentile ranks);
 *  - pareto: candidates no other beats on expectancy, drawdown and trade count at once;
 *  - walkForward: re-pick the best on each in-sample window (rolling or anchored), trade it on the next window;
 *    walk-forward efficiency = OOS mean R / IS mean R;
 *  - overfit: deflated Sharpe ratio (Bailey & López de Prado 2014) for the number of candidates tried, probability
 *    of backtest over-fitting by CSCV (Bailey et al. 2015), and a Bonferroni-adjusted p-value;
 *  - sensitivity: the winner across confluence windows and agree rules;
 *  - sessions: the winner by UTC session and hour;
 *  - portfolio: 2–4 low-correlated strategy × asset legs (daily R), with inverse-volatility risk shares.
 */
import { normCdf, pValueT } from './metrics';
import type { BtTrade } from './metrics';
import type { BiasState } from './strategies';
import { AgreeRule, CombineMode, combineTrades } from './combine';

export interface OptCandidate {
  /** Stable key: primary|secondaries|mode|agree. */
  key: string;
  primary: string;
  secondaries: string[];
  /** 'portfolio' = the primary alone. */
  mode: CombineMode;
  agree: AgreeRule;
}
export interface OptStats {
  n: number;
  wins: number;
  winRate: number;
  meanR: number;
  sumR: number;
  sdR: number;
  pf: number;
  score: number;
  /** Per-trade Sharpe (mean / sd), Sortino (mean / downside sd), Calmar (total R / max DD R), SQN (capped at 100 trades). */
  sharpe: number;
  sortino: number;
  calmar: number;
  sqn: number;
  /** Largest peak-to-trough fall of cumulative R, in R (≥ 0). */
  maxDdR: number;
  isN: number;
  isMeanR: number;
  oosN: number;
  oosMeanR: number;
  robust: boolean;
}
export interface OptRow extends OptStats {
  cand: OptCandidate;
  /** '*' all markets · venue · venue|symbol. */
  scope: string;
  kind: 'all' | 'feed' | 'asset';
}
export interface OptInput {
  trades: readonly BtTrade[];
  signals?: readonly BtTrade[];
  states?: Record<string, Record<string, BiasState>>;
  /** Strategies that can lead (make trades). */
  primaries: string[];
  /** Strategies usable as secondaries (primaries, signal-only and bias ones). */
  secondaries: string[];
  from: number;
  to: number;
  windowMs: number;
  /** Fewer trades than this never rank (default 8). */
  minTrades?: number;
  /** In-sample share of the period (default 0.7). */
  split?: number;
  /** Primaries taken into the combination search (default 6). */
  topPrimaries?: number;
  /** Secondaries per primary paired up (default 4). */
  topPairs?: number;
}
/** A candidate's trades in time order, compact: R, fill time, market index into OptResult.mkts. */
export interface Series {
  r: Float64Array;
  t: Float64Array;
  m: Int32Array;
}
export interface OptResult {
  rows: OptRow[];
  tested: number;
  markets: number;
  feeds: number;
  splitAt: number;
  from: number;
  to: number;
  /** venue|symbol by index. */
  mkts: string[];
  /** key → trades (all markets). */
  series: Map<string, Series>;
  cands: Map<string, OptCandidate>;
}
export type RankBy = 'score' | 'expectancy' | 'pf' | 'total' | 'sharpe' | 'sortino' | 'calmar' | 'sqn' | 'blend';
export const RANK_BY: Array<[RankBy, string]> = [
  ['score', 'Score (edge × consistency)'],
  ['blend', 'Blend (your weights)'],
  ['expectancy', 'Avg R per trade'],
  ['sharpe', 'Sharpe (per trade)'],
  ['sortino', 'Sortino (per trade)'],
  ['calmar', 'Calmar (total R ÷ max DD)'],
  ['sqn', 'SQN'],
  ['pf', 'Profit factor'],
  ['total', 'Total R'],
];
/** Blend weights: edge (avg R), drawdown (smaller is better), trades (more is better), out-of-sample avg R. */
export interface RankWeights {
  edge: number;
  drawdown: number;
  trades: number;
  oos: number;
}
export const DEFAULT_WEIGHTS: RankWeights = { edge: 1, drawdown: 1, trades: 0.5, oos: 1 };

const MODES: CombineMode[] = ['filter', 'exit', 'both'];
const mktOf = (t: BtTrade) => `${t.venue}|${t.symbol}`;
const DAY = 86_400_000;

export function statsOf(rs: ReadonlyArray<{ r: number; t: number }>, splitAt: number): OptStats {
  const n = rs.length;
  let sum = 0;
  let wins = 0;
  let gp = 0;
  let gl = 0;
  let isN = 0;
  let isSum = 0;
  let oosN = 0;
  let oosSum = 0;
  let cum = 0;
  let peak = 0;
  let dd = 0;
  for (const x of rs) {
    sum += x.r;
    if (x.r > 0) {
      wins++;
      gp += x.r;
    } else gl -= x.r;
    if (x.t < splitAt) {
      isN++;
      isSum += x.r;
    } else {
      oosN++;
      oosSum += x.r;
    }
    cum += x.r;
    if (cum > peak) peak = cum;
    if (peak - cum > dd) dd = peak - cum;
  }
  const mean = n ? sum / n : 0;
  let v = 0;
  let dn = 0;
  for (const x of rs) {
    v += (x.r - mean) ** 2;
    if (x.r < 0) dn += x.r * x.r;
  }
  const sd = n > 1 ? Math.sqrt(v / (n - 1)) : 0;
  const dsd = n ? Math.sqrt(dn / n) : 0;
  const oosMeanR = oosN ? oosSum / oosN : 0;
  const sharpe = sd > 0 ? mean / sd : 0;
  return {
    n,
    wins,
    winRate: n ? (wins / n) * 100 : 0,
    meanR: mean,
    sumR: sum,
    sdR: sd,
    pf: gl > 0 ? gp / gl : gp > 0 ? Infinity : 0,
    score: n ? (mean / Math.max(sd, 1)) * Math.sqrt(n) : 0,
    sharpe,
    sortino: dsd > 0 ? mean / dsd : mean > 0 ? Infinity : 0,
    calmar: dd > 0 ? sum / dd : sum > 0 ? Infinity : 0,
    sqn: sharpe * Math.sqrt(Math.min(n, 100)),
    maxDdR: dd,
    isN,
    isMeanR: isN ? isSum / isN : 0,
    oosN,
    oosMeanR,
    robust: oosN >= 3 && oosMeanR > 0,
  };
}

export function candKey(c: Omit<OptCandidate, 'key'>): string {
  return `${c.primary}|${c.secondaries.join('+')}|${c.mode}|${c.agree}`;
}

/**
 * The search as steps: yields after each candidate group (progress for a UI that keeps responsive) and returns the
 * result. `optimize` runs it at once; `optimizeAsync` spreads it over timers and can be cancelled.
 */
export function* optimizeSteps(inp: OptInput): Generator<{ done: number; total: number }, OptResult> {
  const minTrades = inp.minTrades ?? 8;
  const splitAt = inp.from + (inp.to - inp.from) * (inp.split ?? 0.7);
  const inPer = (t: BtTrade) => t.tFill >= inp.from && t.tFill < inp.to && !t.open;
  const byStrat = new Map<string, BtTrade[]>();
  for (const t of [...inp.trades, ...(inp.signals ?? [])]) {
    if (!t.strategy) continue;
    const a = byStrat.get(t.strategy);
    if (a) a.push(t);
    else byStrat.set(t.strategy, [t]);
  }
  const states = inp.states ?? {};
  const secsAll = inp.secondaries.filter((s) => byStrat.has(s) || states[s]);
  const rows: OptRow[] = [];
  const series = new Map<string, Series>();
  const cands = new Map<string, OptCandidate>();
  const mIdx = new Map<string, number>();
  const mkts: string[] = [];
  const feeds = new Set<string>();

  /** Score one candidate's trades in every scope. Returns the overall stats. */
  const add = (c: Omit<OptCandidate, 'key'>, ts: readonly BtTrade[]): OptStats => {
    const cand: OptCandidate = { ...c, key: candKey(c) };
    const list = ts.filter(inPer).sort((a, b) => a.tFill - b.tFill);
    const pts = list.map((t) => ({ r: t.r, t: t.tFill }));
    const overall = statsOf(pts, splitAt);
    if (cands.has(cand.key)) return overall;
    cands.set(cand.key, cand);
    rows.push({ ...overall, cand, scope: '*', kind: 'all' });
    const s: Series = { r: new Float64Array(list.length), t: new Float64Array(list.length), m: new Int32Array(list.length) };
    const byV = new Map<string, Array<{ r: number; t: number }>>();
    const byM = new Map<string, Array<{ r: number; t: number }>>();
    list.forEach((t, i) => {
      const m = mktOf(t);
      let mi = mIdx.get(m);
      if (mi === undefined) {
        mi = mkts.length;
        mIdx.set(m, mi);
        mkts.push(m);
      }
      feeds.add(t.venue);
      s.r[i] = t.r;
      s.t[i] = t.tFill;
      s.m[i] = mi;
      let a = byV.get(t.venue);
      if (!a) byV.set(t.venue, (a = []));
      a.push(pts[i]);
      let b = byM.get(m);
      if (!b) byM.set(m, (b = []));
      b.push(pts[i]);
    });
    series.set(cand.key, s);
    for (const [v, a] of byV) rows.push({ ...statsOf(a, splitAt), cand, scope: v, kind: 'feed' });
    for (const [m, a] of byM) rows.push({ ...statsOf(a, splitAt), cand, scope: m, kind: 'asset' });
    return overall;
  };

  const combo = (p: string, secs: string[], mode: CombineMode, agree: AgreeRule) => {
    const pool: BtTrade[] = [...(byStrat.get(p) ?? [])];
    for (const s of secs) pool.push(...(byStrat.get(s) ?? []));
    const st: Record<string, Record<string, BiasState>> = {};
    for (const s of secs) if (states[s]) st[s] = states[s];
    return combineTrades(pool, { primary: p, secondaries: secs, mode, agree, windowMs: inp.windowMs, states: st });
  };

  // 1) Every primary alone.
  const singles: Array<{ p: string; s: OptStats }> = [];
  for (const p of inp.primaries) {
    const ts = byStrat.get(p);
    if (!ts) continue;
    singles.push({ p, s: add({ primary: p, secondaries: [], mode: 'portfolio', agree: 'all' }, ts) });
  }
  const rankable = (s: OptStats) => (s.n >= minTrades ? s.score : -1e9 + s.n);
  const top = [...singles].sort((a, b) => rankable(b.s) - rankable(a.s)).slice(0, inp.topPrimaries ?? 6);

  const total = Math.max(1, top.length * (secsAll.length + 1));
  let done = 0;
  yield { done, total };
  // 2) Top primaries × each secondary × mode; 3) pairs of the best secondaries.
  for (const { p } of top) {
    const best: Array<{ s: string; score: number }> = [];
    for (const s of secsAll) {
      if (s === p) continue;
      let hi = -Infinity;
      for (const mode of MODES) {
        const st = add({ primary: p, secondaries: [s], mode, agree: 'all' }, combo(p, [s], mode, 'all'));
        if (st.n >= minTrades) hi = Math.max(hi, st.score);
      }
      if (hi > -Infinity) best.push({ s, score: hi });
      yield { done: ++done, total };
    }
    const pick = best
      .sort((a, b) => b.score - a.score)
      .slice(0, inp.topPairs ?? 4)
      .map((x) => x.s);
    for (let i = 0; i < pick.length; i++)
      for (let j = i + 1; j < pick.length; j++)
        for (const mode of MODES)
          for (const agree of ['all', 'any'] as AgreeRule[]) add({ primary: p, secondaries: [pick[i], pick[j]], mode, agree }, combo(p, [pick[i], pick[j]], mode, agree));
    yield { done: ++done, total };
  }
  return { rows, tested: cands.size, markets: mkts.length, feeds: feeds.size, splitAt, from: inp.from, to: inp.to, mkts, series, cands };
}

/** Run the search at once. `onStep` (optional) is told how far it is. */
export function optimize(inp: OptInput, onStep?: (done: number, total: number) => void): OptResult {
  const g = optimizeSteps(inp);
  for (;;) {
    const x = g.next();
    if (x.done) return x.value;
    onStep?.(x.value.done, x.value.total);
  }
}

/** The search spread over timers (≈ `sliceMs` of work at a time) so the page stays responsive; rejects on abort. */
export async function optimizeAsync(inp: OptInput, o: { signal?: AbortSignal; onStep?: (done: number, total: number) => void; sliceMs?: number } = {}): Promise<OptResult> {
  const g = optimizeSteps(inp);
  let t0 = performance.now();
  for (;;) {
    if (o.signal?.aborted) throw new DOMException('Optimizer stopped', 'AbortError');
    const x = g.next();
    if (x.done) return x.value;
    if (performance.now() - t0 > (o.sliceMs ?? 25)) {
      o.onStep?.(x.value.done, x.value.total);
      await new Promise((r) => setTimeout(r, 0));
      t0 = performance.now();
    }
  }
}

/** A candidate's trades in the period (for $ simulation and the sensitivity check). */
export function candidateTrades(inp: OptInput, c: Pick<OptCandidate, 'primary' | 'secondaries' | 'mode' | 'agree'>, windowMs = inp.windowMs): BtTrade[] {
  const all = [...inp.trades, ...(inp.signals ?? [])];
  const inPer = (t: BtTrade) => t.tFill >= inp.from && t.tFill < inp.to && !t.open;
  if (c.mode === 'portfolio' || !c.secondaries.length) return all.filter((t) => t.strategy === c.primary && inPer(t));
  const pool = all.filter((t) => t.strategy === c.primary || c.secondaries.includes(t.strategy ?? ''));
  const st: Record<string, Record<string, BiasState>> = {};
  for (const s of c.secondaries) if (inp.states?.[s]) st[s] = inp.states[s];
  return combineTrades(pool, { primary: c.primary, secondaries: c.secondaries, mode: c.mode, agree: c.agree, windowMs, states: st })
    .filter(inPer)
    .sort((a, b) => a.tFill - b.tFill);
}

// ── Ranking ──────────────────────────────────────────────────────────────────

const fin = (x: number) => (Number.isFinite(x) ? x : x > 0 ? 1e6 : -1e6);
const metric = (r: OptStats, by: RankBy): number =>
  by === 'expectancy' ? r.meanR : by === 'pf' ? fin(r.pf) : by === 'total' ? r.sumR : by === 'sharpe' ? r.sharpe : by === 'sortino' ? fin(r.sortino) : by === 'calmar' ? fin(r.calmar) : by === 'sqn' ? r.sqn : r.score;

/** Percentile rank (0…1) of each value in `xs` (ties share the average). */
function pctRanks(xs: number[]): number[] {
  const idx = xs.map((x, i) => [x, i] as [number, number]).sort((a, b) => a[0] - b[0]);
  const out = new Array<number>(xs.length);
  for (let i = 0; i < idx.length; ) {
    let j = i;
    while (j + 1 < idx.length && idx[j + 1][0] === idx[i][0]) j++;
    const p = idx.length > 1 ? (i + j) / 2 / (idx.length - 1) : 1;
    for (let k = i; k <= j; k++) out[idx[k][1]] = p;
    i = j + 1;
  }
  return out;
}

/**
 * Rows of one scope kind, ranked (≥ minTrades; robust first on ties). The same primary + secondaries in another mode
 * (confirm vs confirm + exit) appears once per scope, at its best. `perScope` keeps only the best n per scope.
 * 'blend' ranks by w·percentile(avg R) + w·percentile(−max DD) + w·percentile(trades) + w·percentile(OOS avg R).
 */
export function rankRows(rows: readonly OptRow[], by: RankBy, kind: OptRow['kind'], minTrades: number, perScope = Infinity, w: RankWeights = DEFAULT_WEIGHTS): OptRow[] {
  const ok = rows.filter((r) => r.kind === kind && r.n >= minTrades);
  let val: (r: OptRow) => number = (r) => metric(r, by);
  if (by === 'blend' && ok.length) {
    const e = pctRanks(ok.map((r) => r.meanR));
    const d = pctRanks(ok.map((r) => -r.maxDdR));
    const n = pctRanks(ok.map((r) => r.n));
    const o = pctRanks(ok.map((r) => (r.oosN ? r.oosMeanR : -1e6)));
    const sum = Math.max(1e-9, w.edge + w.drawdown + w.trades + w.oos);
    const m = new Map<OptRow, number>();
    ok.forEach((r, i) => m.set(r, (w.edge * e[i] + w.drawdown * d[i] + w.trades * n[i] + w.oos * o[i]) / sum));
    val = (r) => m.get(r) ?? 0;
  }
  ok.sort((a, b) => val(b) - val(a) || Number(b.robust) - Number(a.robust) || b.n - a.n);
  const twin = new Set<string>();
  const cnt = new Map<string, number>();
  return ok.filter((r) => {
    const k = `${r.scope}|${r.cand.primary}|${r.cand.secondaries.join('+')}|${r.cand.agree}`;
    if (twin.has(k)) return false;
    twin.add(k);
    const c = cnt.get(r.scope) ?? 0;
    if (c >= perScope) return false;
    cnt.set(r.scope, c + 1);
    return true;
  });
}

/** Keys of the rows no other row beats on avg R (higher), max DD (lower) and trades (more) together. */
export function pareto(rows: readonly OptRow[]): Set<string> {
  const out = new Set<string>();
  for (const a of rows) {
    const beaten = rows.some((b) => b !== a && b.meanR >= a.meanR && b.maxDdR <= a.maxDdR && b.n >= a.n && (b.meanR > a.meanR || b.maxDdR < a.maxDdR || b.n > a.n));
    if (!beaten) out.add(a.cand.key);
  }
  return out;
}

// ── Walk-forward ─────────────────────────────────────────────────────────────

export interface WfFold {
  isFrom: number;
  isTo: number;
  oosTo: number;
  /** Chosen on the in-sample window (undefined: nothing had enough trades). */
  key?: string;
  isN: number;
  isMeanR: number;
  oosN: number;
  oosMeanR: number;
}
export interface WalkForward {
  folds: WfFold[];
  anchored: boolean;
  /** All out-of-sample trades of the chosen candidates, chained. */
  oosN: number;
  oosMeanR: number;
  oosSumR: number;
  isMeanR: number;
  /** OOS mean R ÷ IS mean R (1 = kept all of its in-sample edge; ≤ 0 = none). */
  efficiency: number;
  positiveFolds: number;
  /** How often the same candidate was chosen (1 = every fold). */
  stability: number;
}

/** Re-pick the best candidate (all markets, by `by`) on each in-sample window and trade it on the next window. */
export function walkForward(res: OptResult, o: { folds?: number; anchored?: boolean; by?: RankBy; minTrades?: number } = {}): WalkForward {
  const F = Math.max(2, Math.min(12, o.folds ?? 5));
  const parts = F + 1;
  const span = (res.to - res.from) / parts;
  const edge = (k: number) => res.from + k * span;
  const minN = Math.max(3, Math.round((o.minTrades ?? 8) / 2));
  const folds: WfFold[] = [];
  let oosSum = 0;
  let oosN = 0;
  let isSumW = 0;
  let isNW = 0;
  const picks = new Map<string, number>();
  for (let k = 1; k <= F; k++) {
    const isFrom = o.anchored ? res.from : edge(k - 1);
    const isTo = edge(k);
    const oosTo = edge(k + 1);
    let best: { key: string; v: number; st: OptStats } | undefined;
    for (const [key, s] of res.series) {
      const pts: Array<{ r: number; t: number }> = [];
      for (let i = 0; i < s.t.length; i++) if (s.t[i] >= isFrom && s.t[i] < isTo) pts.push({ r: s.r[i], t: s.t[i] });
      if (pts.length < minN) continue;
      const st = statsOf(pts, Infinity);
      const v = metric(st, o.by && o.by !== 'blend' ? o.by : 'score');
      if (!best || v > best.v) best = { key, v, st };
    }
    const f: WfFold = { isFrom, isTo, oosTo, isN: 0, isMeanR: 0, oosN: 0, oosMeanR: 0 };
    if (best) {
      const s = res.series.get(best.key)!;
      let sum = 0;
      let n = 0;
      for (let i = 0; i < s.t.length; i++)
        if (s.t[i] >= isTo && s.t[i] < oosTo) {
          sum += s.r[i];
          n++;
        }
      Object.assign(f, { key: best.key, isN: best.st.n, isMeanR: best.st.meanR, oosN: n, oosMeanR: n ? sum / n : 0 });
      oosSum += sum;
      oosN += n;
      isSumW += best.st.meanR * best.st.n;
      isNW += best.st.n;
      picks.set(best.key, (picks.get(best.key) ?? 0) + 1);
    }
    folds.push(f);
  }
  const isMeanR = isNW ? isSumW / isNW : 0;
  const oosMeanR = oosN ? oosSum / oosN : 0;
  const chosen = folds.filter((f) => f.key).length;
  return {
    folds,
    anchored: !!o.anchored,
    oosN,
    oosMeanR,
    oosSumR: oosSum,
    isMeanR,
    efficiency: isMeanR > 0 ? oosMeanR / isMeanR : 0,
    positiveFolds: folds.filter((f) => f.oosN && f.oosMeanR > 0).length,
    stability: chosen ? Math.max(0, ...picks.values()) / chosen : 0,
  };
}

// ── Over-fitting ─────────────────────────────────────────────────────────────

/** Inverse standard normal CDF (Acklam, |relative error| < 1.2e-9). */
export function normInv(p: number): number {
  if (p <= 0) return -Infinity;
  if (p >= 1) return Infinity;
  const a = [-39.69683028665376, 220.9460984245205, -275.9285104469687, 138.357751867269, -30.66479806614716, 2.506628277459239];
  const b = [-54.47609879822406, 161.5858368580409, -155.6989798598866, 66.80131188771972, -13.28068155288572];
  const c = [-0.007784894002430293, -0.3223964580411365, -2.400758277161838, -2.549732539343734, 4.374664141464968, 2.938163982698783];
  const d = [0.007784695709041462, 0.3224671290700398, 2.445134137142996, 3.754408661907416];
  const lo = 0.02425;
  if (p < lo) {
    const q = Math.sqrt(-2 * Math.log(p));
    return (((((c[0] * q + c[1]) * q + c[2]) * q + c[3]) * q + c[4]) * q + c[5]) / ((((d[0] * q + d[1]) * q + d[2]) * q + d[3]) * q + 1);
  }
  if (p > 1 - lo) return -normInv(1 - p);
  const q = p - 0.5;
  const r = q * q;
  return ((((((a[0] * r + a[1]) * r + a[2]) * r + a[3]) * r + a[4]) * r + a[5]) * q) / (((((b[0] * r + b[1]) * r + b[2]) * r + b[3]) * r + b[4]) * r + 1);
}

export interface Overfit {
  /** Candidates with enough trades (the trials the deflation accounts for). */
  trials: number;
  /** Best candidate's per-trade Sharpe and the Sharpe expected from the best of `trials` lucky tries. */
  sharpe: number;
  sharpe0: number;
  /** Deflated Sharpe ratio: probability the best's true Sharpe is above zero after the search (0…1). */
  dsr: number;
  /** Probability of backtest over-fitting by CSCV (0…1; NaN when too few candidates or blocks). */
  pbo: number;
  /** Two-sided p-value of the best's mean R, and the same × number of trials (Bonferroni, capped at 1). */
  p: number;
  pAdj: number;
}

/**
 * Over-fitting checks for `bestKey` among all candidates with ≥ minTrades:
 * DSR = Φ((t − t₀) / √(1 − γ₃·SR + (γ₄−1)/4·SR²)),  t = SR·√(n−1),  t₀ = √V·((1−γ)·Φ⁻¹(1−1/N) + γ·Φ⁻¹(1−1/(N·e))),
 * with V the variance of the candidates' t (= SR·√(n−1)). This is Bailey & López de Prado's deflated Sharpe ratio
 * written in t units, so candidates with very different trade counts compare on the same footing (for equal n it is
 * the original); SR₀ for display is t₀ / √(n−1) of the best.
 * PBO: the period in `blocks` time blocks; for each half / half split, the in-sample best's rank out of sample;
 * PBO = share of splits where it lands below the median.
 */
export function overfit(res: OptResult, bestKey: string, o: { minTrades?: number; blocks?: number; maxCands?: number } = {}): Overfit {
  const minN = o.minTrades ?? 8;
  const keys = [...res.series.entries()].filter(([, s]) => s.r.length >= minN);
  const sr = (s: Series) => {
    const n = s.r.length;
    let m = 0;
    for (const x of s.r) m += x;
    m /= n;
    let v = 0;
    for (const x of s.r) v += (x - m) ** 2;
    const sd = Math.sqrt(v / Math.max(1, n - 1));
    return { n, m, sd, sr: sd > 0 ? m / sd : 0 };
  };
  const best = res.series.get(bestKey);
  const N = Math.max(1, keys.length);
  const ts = keys.map(([, s]) => {
    const x = sr(s);
    return x.sr * Math.sqrt(Math.max(1, x.n - 1));
  });
  const mT = ts.reduce((a, b) => a + b, 0) / Math.max(1, ts.length);
  const V = ts.length > 1 ? ts.reduce((a, b) => a + (b - mT) ** 2, 0) / (ts.length - 1) : 0;
  const g = 0.5772156649;
  const t0 = N > 1 ? Math.sqrt(V) * ((1 - g) * normInv(1 - 1 / N) + g * normInv(1 - 1 / (N * Math.E))) : 0;
  let sharpe0 = 0;
  let dsr = 0;
  let sharpe = 0;
  let p = 1;
  if (best && best.r.length > 2) {
    const b = sr(best);
    sharpe = b.sr;
    let s3 = 0;
    let s4 = 0;
    for (const x of best.r) {
      const z = b.sd > 0 ? (x - b.m) / b.sd : 0;
      s3 += z ** 3;
      s4 += z ** 4;
    }
    const skew = s3 / b.n;
    const kurt = s4 / b.n;
    const den = Math.sqrt(Math.max(1e-9, 1 - skew * sharpe + ((kurt - 1) / 4) * sharpe * sharpe));
    sharpe0 = t0 / Math.sqrt(b.n - 1);
    dsr = normCdf((sharpe * Math.sqrt(b.n - 1) - t0) / den);
    p = pValueT(sharpe * Math.sqrt(b.n), b.n - 1);
  }
  // CSCV over the strongest candidates (cost grows with candidates × splits).
  const S = Math.max(4, Math.min(12, (o.blocks ?? 8) & ~1));
  const top = keys
    .map(([k, s]) => ({ k, s, v: sr(s).sr * Math.sqrt(s.r.length) }))
    .sort((a, b) => b.v - a.v)
    .slice(0, o.maxCands ?? 200);
  let pbo = NaN;
  if (top.length >= 4) {
    const span = (res.to - res.from) / S;
    const sums = top.map(() => new Float64Array(S));
    const cnts = top.map(() => new Float64Array(S));
    top.forEach((c, i) => {
      for (let j = 0; j < c.s.t.length; j++) {
        const b = Math.min(S - 1, Math.max(0, Math.floor((c.s.t[j] - res.from) / span)));
        sums[i][b] += c.s.r[j];
        cnts[i][b]++;
      }
    });
    const half = S / 2;
    let below = 0;
    let splits = 0;
    const comb: number[] = [];
    const walk = (start: number) => {
      if (comb.length === half) {
        const inIs = new Array<boolean>(S).fill(false);
        for (const b of comb) inIs[b] = true;
        const perf = (i: number, is: boolean) => {
          let s = 0;
          let c = 0;
          for (let b = 0; b < S; b++)
            if (inIs[b] === is) {
              s += sums[i][b];
              c += cnts[i][b];
            }
          return c ? s / c : -1e9;
        };
        let bi = 0;
        let bv = -Infinity;
        for (let i = 0; i < top.length; i++) {
          const v = perf(i, true);
          if (v > bv) {
            bv = v;
            bi = i;
          }
        }
        const oos = top.map((_, i) => perf(i, false));
        const mine = oos[bi];
        // Relative rank ω in (0, 1); λ = logit(ω) < 0 ⇔ below the median out of sample.
        const rank = oos.filter((x) => x < mine).length + (oos.filter((x) => x === mine).length + 1) / 2;
        const w = rank / (top.length + 1);
        if (Math.log(w / (1 - w)) < 0) below++;
        splits++;
        return;
      }
      for (let b = start; b < S; b++) {
        comb.push(b);
        walk(b + 1);
        comb.pop();
      }
    };
    walk(0);
    pbo = splits ? below / splits : NaN;
  }
  return { trials: N, sharpe, sharpe0, dsr, pbo, p, pAdj: Math.min(1, p * N) };
}

// ── Sensitivity, sessions ────────────────────────────────────────────────────

export interface SensCell {
  hours: number;
  agree: AgreeRule;
  stats: OptStats;
}
/** The candidate re-run across confluence windows (hours) and agree rules (pairs: all / any / two). */
export function sensitivity(inp: OptInput, c: OptCandidate, hours: number[] = [1, 2, 4, 8, 12, 24], splitAt?: number): SensCell[] {
  if (c.mode === 'portfolio' || !c.secondaries.length) return [];
  const agrees: AgreeRule[] = c.secondaries.length > 1 ? ['all', 'any', 'two'] : ['all'];
  const sp = splitAt ?? inp.from + (inp.to - inp.from) * (inp.split ?? 0.7);
  const out: SensCell[] = [];
  for (const h of hours)
    for (const agree of agrees) {
      const ts = candidateTrades(inp, { ...c, agree }, h * 3_600_000);
      out.push({ hours: h, agree, stats: statsOf(ts.map((t) => ({ r: t.r, t: t.tFill })), sp) });
    }
  return out;
}

export const SESSIONS: Array<[string, number, number]> = [
  ['Asia (00–07 UTC)', 0, 7],
  ['London (07–12 UTC)', 7, 12],
  ['New York (12–17 UTC)', 12, 17],
  ['Late (17–24 UTC)', 17, 24],
];
export interface SessionStat {
  name: string;
  n: number;
  meanR: number;
  sumR: number;
  winRate: number;
}
/** A candidate's trades by UTC session and by hour of the fill. */
export function sessions(s: Series): { sessions: SessionStat[]; hours: SessionStat[] } {
  const mk = (name: string): SessionStat => ({ name, n: 0, meanR: 0, sumR: 0, winRate: 0 });
  const ss = SESSIONS.map(([n]) => mk(n));
  const hs = Array.from({ length: 24 }, (_, h) => mk(`${String(h).padStart(2, '0')}:00`));
  const wins = { s: new Array(ss.length).fill(0), h: new Array(24).fill(0) };
  for (let i = 0; i < s.t.length; i++) {
    const h = new Date(s.t[i]).getUTCHours();
    const k = SESSIONS.findIndex(([, a, b]) => h >= a && h < b);
    for (const [arr, j, w] of [
      [ss, k, wins.s],
      [hs, h, wins.h],
    ] as Array<[SessionStat[], number, number[]]>) {
      arr[j].n++;
      arr[j].sumR += s.r[i];
      if (s.r[i] > 0) w[j]++;
    }
  }
  const fin2 = (arr: SessionStat[], w: number[]) => arr.forEach((x, j) => Object.assign(x, { meanR: x.n ? x.sumR / x.n : 0, winRate: x.n ? (w[j] / x.n) * 100 : 0 }));
  fin2(ss, wins.s);
  fin2(hs, wins.h);
  return { sessions: ss, hours: hs };
}

// ── Portfolio ────────────────────────────────────────────────────────────────

export interface Leg {
  key: string;
  /** venue|symbol, or '*' for all markets. */
  scope: string;
  n: number;
  meanR: number;
  sumR: number;
  /** Daily R Sharpe × √days. */
  dailyScore: number;
  /** Share of the account's risk per trade for this leg (inverse volatility, sums to 1). */
  riskShare: number;
}
export interface Portfolio {
  legs: Leg[];
  /** Correlation of daily R between legs. */
  corr: number[][];
  sumR: number;
  maxDdR: number;
  dailyScore: number;
  /** The best single leg's daily score, for comparison. */
  bestSingle: number;
}

/**
 * Greedy portfolio of 2–4 strategy × asset legs (each a different market): start with the best leg by daily score,
 * then add the leg that most improves the combined daily score while its daily-R correlation with every chosen leg
 * stays ≤ maxCorr. Candidates: the per-asset rows with ≥ minTrades that held up out of sample.
 */
export function portfolio(res: OptResult, rows: readonly OptRow[], o: { minTrades?: number; maxLegs?: number; maxCorr?: number; pool?: number } = {}): Portfolio | undefined {
  const minN = o.minTrades ?? 8;
  const days = Math.max(1, Math.ceil((res.to - res.from) / DAY));
  const d0 = Math.floor(res.from / DAY);
  const pool = rankRows(rows, 'score', 'asset', minN, 3)
    .filter((r) => r.robust)
    .slice(0, o.pool ?? 40);
  const daily = (key: string, scope: string) => {
    const s = res.series.get(key);
    const out = new Float64Array(days);
    if (!s) return out;
    const mi = res.mkts.indexOf(scope);
    for (let i = 0; i < s.t.length; i++) if (scope === '*' || s.m[i] === mi) out[Math.min(days - 1, Math.max(0, Math.floor(s.t[i] / DAY) - d0))] += s.r[i];
    return out;
  };
  const scoreOf = (x: Float64Array) => {
    let m = 0;
    for (const v of x) m += v;
    m /= x.length;
    let q = 0;
    for (const v of x) q += (v - m) ** 2;
    const sd = Math.sqrt(q / Math.max(1, x.length - 1));
    return sd > 0 ? (m / sd) * Math.sqrt(x.length) : 0;
  };
  const corr = (a: Float64Array, b: Float64Array) => {
    let ma = 0;
    let mb = 0;
    for (let i = 0; i < a.length; i++) {
      ma += a[i];
      mb += b[i];
    }
    ma /= a.length;
    mb /= b.length;
    let sab = 0;
    let saa = 0;
    let sbb = 0;
    for (let i = 0; i < a.length; i++) {
      sab += (a[i] - ma) * (b[i] - mb);
      saa += (a[i] - ma) ** 2;
      sbb += (b[i] - mb) ** 2;
    }
    return saa > 0 && sbb > 0 ? sab / Math.sqrt(saa * sbb) : 0;
  };
  const cand = pool.map((r) => ({ r, d: daily(r.cand.key, r.scope) })).map((x) => ({ ...x, sc: scoreOf(x.d) }));
  if (cand.length < 2) return undefined;
  cand.sort((a, b) => b.sc - a.sc);
  const chosen = [cand[0]];
  const maxLegs = Math.max(2, Math.min(4, o.maxLegs ?? 4));
  const maxCorr = o.maxCorr ?? 0.5;
  const sumOf = (xs: typeof chosen) => {
    const out = new Float64Array(days);
    for (const x of xs) for (let i = 0; i < days; i++) out[i] += x.d[i];
    return out;
  };
  while (chosen.length < maxLegs) {
    const cur = scoreOf(sumOf(chosen));
    let pick: (typeof cand)[number] | undefined;
    let pv = chosen.length < 2 ? -Infinity : cur;
    for (const c of cand) {
      if (chosen.some((x) => x.r.scope === c.r.scope)) continue;
      if (chosen.some((x) => Math.abs(corr(x.d, c.d)) > maxCorr)) continue;
      const v = scoreOf(sumOf([...chosen, c]));
      if (v > pv) {
        pv = v;
        pick = c;
      }
    }
    if (!pick) break;
    chosen.push(pick);
  }
  if (chosen.length < 2) return undefined;
  const vol = chosen.map((x) => {
    let m = 0;
    for (const v of x.d) m += v;
    m /= days;
    let q = 0;
    for (const v of x.d) q += (v - m) ** 2;
    return Math.sqrt(q / Math.max(1, days - 1)) || 1;
  });
  const inv = vol.map((v) => 1 / v);
  const invSum = inv.reduce((a, b) => a + b, 0);
  const tot = sumOf(chosen);
  let cum = 0;
  let peak = 0;
  let dd = 0;
  for (const v of tot) {
    cum += v;
    peak = Math.max(peak, cum);
    dd = Math.max(dd, peak - cum);
  }
  return {
    legs: chosen.map((x, i) => ({ key: x.r.cand.key, scope: x.r.scope, n: x.r.n, meanR: x.r.meanR, sumR: x.r.sumR, dailyScore: x.sc, riskShare: inv[i] / invSum })),
    corr: chosen.map((a) => chosen.map((b) => (a === b ? 1 : corr(a.d, b.d)))),
    sumR: cum,
    maxDdR: dd,
    dailyScore: scoreOf(tot),
    bestSingle: cand[0].sc,
  };
}

// ── Heatmap ──────────────────────────────────────────────────────────────────

/** Best `by` value per primary × single secondary (all markets, ≥ minTrades); '' column = the primary alone. */
export function heatmap(rows: readonly OptRow[], by: RankBy, minTrades: number): { primaries: string[]; secondaries: string[]; cell: Map<string, number> } {
  const cell = new Map<string, number>();
  const ps = new Set<string>();
  const ss = new Set<string>();
  for (const r of rows) {
    if (r.kind !== 'all' || r.n < minTrades || r.cand.secondaries.length > 1) continue;
    const s = r.cand.secondaries[0] ?? '';
    const v = metric(r, by === 'blend' ? 'score' : by);
    const k = `${r.cand.primary}|${s}`;
    if (!cell.has(k) || v > cell.get(k)!) cell.set(k, v);
    if (s) ss.add(s);
  }
  for (const k of cell.keys()) ps.add(k.split('|')[0]);
  // Only primaries that were combined (the top ones), ordered by their best cell.
  const best = (p: string) => Math.max(...[...cell.entries()].filter(([k]) => k.startsWith(`${p}|`)).map(([, v]) => v));
  const primaries = [...ps].filter((p) => [...ss].some((s) => cell.has(`${p}|${s}`))).sort((a, b) => best(b) - best(a));
  const colBest = (s: string) => Math.max(...primaries.map((p) => cell.get(`${p}|${s}`) ?? -1e9));
  return { primaries, secondaries: [...ss].sort((a, b) => colBest(b) - colBest(a)), cell };
}
