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
import { applyStop } from './stopMgmt';

export interface OptCandidate {
  /** Stable key: primary|secondaries|mode|agree. */
  key: string;
  primary: string;
  secondaries: string[];
  /** 'portfolio' = the primary alone. */
  mode: CombineMode;
  agree: AgreeRule;
  /** Stop management (stopMgmt key): '' / undefined = the strategy's own stop. */
  stop?: string;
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
  /** Stop-management rules (stopMgmt keys) tried on the best candidates; the trades must carry `alt` for them. */
  stops?: string[];
  /** How many of the best candidates get the stop rules tried (default 10). */
  stopTop?: number;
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
  return `${c.primary}|${c.secondaries.join('+')}|${c.mode}|${c.agree}${c.stop ? `|s:${c.stop}` : ''}`;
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
    // concat, not push(...x): a secondary on ~100 markets has 100k+ signals, past the engine's argument limit.
    let pool: BtTrade[] = byStrat.get(p) ?? [];
    for (const s of secs) pool = pool.concat(byStrat.get(s) ?? []);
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

  const stops = (inp.stops ?? []).filter(Boolean);
  const total = Math.max(1, top.length * (secsAll.length + 1) + (stops.length ? 1 : 0));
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
  // 4) Stop management: each rule on the best candidates so far (by score, enough trades), as candidates of their own.
  if (stops.length) {
    const best = rows
      .filter((r) => r.kind === 'all' && r.n >= minTrades)
      .sort((a, b) => b.score - a.score)
      .slice(0, inp.stopTop ?? 10)
      .map((r) => r.cand);
    for (const c of best) {
      const ts = c.mode === 'portfolio' || !c.secondaries.length ? (byStrat.get(c.primary) ?? []) : combo(c.primary, c.secondaries, c.mode, c.agree);
      for (const k of stops) add({ primary: c.primary, secondaries: c.secondaries, mode: c.mode, agree: c.agree, stop: k }, ts.map((t) => applyStop(t, k)));
    }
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
export function candidateTrades(inp: OptInput, c: Pick<OptCandidate, 'primary' | 'secondaries' | 'mode' | 'agree' | 'stop'>, windowMs = inp.windowMs): BtTrade[] {
  const all = [...inp.trades, ...(inp.signals ?? [])];
  const inPer = (t: BtTrade) => t.tFill >= inp.from && t.tFill < inp.to && !t.open;
  const k = c.stop ?? '';
  if (c.mode === 'portfolio' || !c.secondaries.length) return all.filter((t) => t.strategy === c.primary && inPer(t)).map((t) => applyStop(t, k));
  const pool = all.filter((t) => t.strategy === c.primary || c.secondaries.includes(t.strategy ?? ''));
  const st: Record<string, Record<string, BiasState>> = {};
  for (const s of c.secondaries) if (inp.states?.[s]) st[s] = inp.states[s];
  return combineTrades(pool, { primary: c.primary, secondaries: c.secondaries, mode: c.mode, agree: c.agree, windowMs, states: st })
    .map((t) => applyStop(t, k))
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

// ── Auto-pilot simulation (daily re-optimisation) ───────────────────────────

/** How the daily pick ranks the low-drawdown candidates: net R, net R ÷ max DD (≥ 1R), or the optimizer's score. */
export type ApRank = 'net' | 'netDd' | 'score' | 'lcb';
export interface ApOptions {
  /** History each daily pick looks at (days before that day). */
  lookbackDays?: number;
  /** Days simulated at the end of the period (capped by period − lookback). */
  testDays?: number;
  /** Fewer trades in the look-back never qualify (default 6). */
  minTrades?: number;
  /** "Low drawdown" = this share of the profitable candidates with the smallest max DD (default 1/3). */
  ddShare?: number;
  /** Ranking among the low-drawdown ones (default 'net': the highest net profit). */
  rank?: ApRank;
  /** Keep yesterday's pick while it still qualifies and ranks within this share of the best (0 = off, 0.25 = 25 %). */
  stick?: number;
  /** The pick must also have made money over the last this many days of the look-back (0 = off). */
  recentDays?: number;
  /** Stay flat for the day when the pick made less than this many R in the look-back (0 = off). */
  minNetR?: number;
  /** Re-pick every this many days and hold the pick in between (1 = daily, 7 = weekly, 30 = monthly). */
  holdDays?: number;
  /** Stay flat unless the pick's lower confidence bound (net − 1.645 × sd × √n, sd ≥ 1R) is above 0. */
  edgeGate?: boolean;
  /** The pick must have made money in each of this many equal parts of the look-back (0 = off). */
  consistency?: number;
  /** Trade the best this many picks at once, the risk split equally between them (default 1). */
  topK?: number;
}
export interface ApDay {
  /** 00:00 UTC of the traded day. */
  day: number;
  cand?: OptCandidate;
  /** The pick's look-back stats (net R, max DD in R, trades) and how many candidates qualified. */
  isN: number;
  isSumR: number;
  isMaxDdR: number;
  eligible: number;
  /** True when the pick was kept from the day before (stickiness). */
  kept?: boolean;
  /** The other picks traded alongside (top-K), each with an equal share of the risk. */
  also?: OptCandidate[];
  /** New entries of the pick on that day (held to their own exits). */
  trades: BtTrade[];
}
export interface AutoPilot {
  days: ApDay[];
  lookbackDays: number;
  tested: number;
  from: number;
  to: number;
  /** All simulated trades, in fill order. */
  trades: BtTrade[];
}
/** Every candidate's in-period trades, built once and shared by any number of rule variants. */
export interface ApPool {
  cands: Array<{ cand: OptCandidate; ts: BtTrade[]; t: Float64Array; cs: Float64Array }>;
  from: number;
  to: number;
}

/**
 * The candidate pool: each primary alone and each primary × each secondary × confirm / exit / both. It is built without
 * any look at results, so the pool itself leaks nothing about the future.
 */
export function* apPoolSteps(inp: OptInput): Generator<{ done: number; total: number }, ApPool> {
  const byStrat = new Map<string, BtTrade[]>();
  for (const t of [...inp.trades, ...(inp.signals ?? [])]) {
    if (!t.strategy) continue;
    const a = byStrat.get(t.strategy);
    if (a) a.push(t);
    else byStrat.set(t.strategy, [t]);
  }
  const states = inp.states ?? {};
  const secs = inp.secondaries.filter((s) => byStrat.has(s) || states[s]);
  const prims = inp.primaries.filter((p) => byStrat.has(p));
  const cands: ApPool['cands'] = [];
  const keep = (c: Omit<OptCandidate, 'key'>, ts: readonly BtTrade[]) => {
    const list = ts.filter((t) => !t.open && t.tFill >= inp.from && t.tFill < inp.to).sort((a, b) => a.tFill - b.tFill);
    if (!list.length) return;
    const cs = new Float64Array(list.length + 1);
    for (let k = 0; k < list.length; k++) cs[k + 1] = cs[k] + list[k].r;
    cands.push({ cand: { ...c, key: candKey(c) }, ts: list, t: Float64Array.from(list, (x) => x.tFill), cs });
  };
  const total = prims.length;
  let done = 0;
  yield { done, total };
  for (const p of prims) {
    keep({ primary: p, secondaries: [], mode: 'portfolio', agree: 'all' }, byStrat.get(p)!);
    for (const s of secs) {
      if (s === p) continue;
      const base = (byStrat.get(p) ?? []).concat(byStrat.get(s) ?? []);
      const st = states[s] ? { [s]: states[s] } : {};
      for (const mode of MODES) keep({ primary: p, secondaries: [s], mode, agree: 'all' }, combineTrades(base, { primary: p, secondaries: [s], mode, agree: 'all', windowMs: inp.windowMs, states: st }));
    }
    yield { done: ++done, total };
  }
  return { cands, from: inp.from, to: inp.to };
}

const lowerBound = (a: Float64Array, x: number) => {
  let lo = 0;
  let hi = a.length;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if (a[mid] < x) lo = mid + 1;
    else hi = mid;
  }
  return lo;
};

/** Look-back window stats of every candidate on one day: trades, net R, max DD (R), sd (R). */
type ApWin = { i: number; n: number; sum: number; dd: number; sd: number };
/** Per-day window stats for one look-back, computed once and shared by the rule variants. */
export type ApCache = Map<number, ApWin[]>;

function apWindows(pool: ApPool, d: number, L: number, cache?: ApCache): ApWin[] {
  const hit = cache?.get(d);
  if (hit) return hit;
  const out: ApWin[] = [];
  pool.cands.forEach((c, i) => {
    const a = lowerBound(c.t, d - L);
    const b = lowerBound(c.t, d);
    if (b - a < 1) return;
    let cum = 0;
    let peak = 0;
    let dd = 0;
    let sq = 0;
    let m = 0;
    for (let k = a; k < b; k++) {
      // A trade still open at 00:00 is not known yet (its result would be look-ahead; the live engine cannot see it).
      if (c.ts[k].tExit >= d) continue;
      m++;
      const r = c.ts[k].r;
      cum += r;
      sq += r * r;
      if (cum > peak) peak = cum;
      if (peak - cum > dd) dd = peak - cum;
    }
    const n = m;
    if (n < 1) return;
    const mean = cum / n;
    out.push({ i, n, sum: cum, dd, sd: n > 1 ? Math.sqrt(Math.max(0, (sq - n * mean * mean) / (n - 1))) : 0 });
  });
  cache?.set(d, out);
  return out;
}

/** One day's pick (the live engine and the simulation share it, so they cannot drift apart). */
export interface ApPick {
  cand?: OptCandidate;
  /** Index into pool.cands. */
  i?: number;
  isN: number;
  isSumR: number;
  isMaxDdR: number;
  eligible: number;
  /** Kept from the previous pick (stickiness). */
  kept?: boolean;
}

/**
 * The pick for the day starting at `day` (00:00 UTC) from trades before it only: profitable candidates with enough
 * look-back trades (and recent form, if set) → the low-drawdown share → the best by `rank`; `prevKey` (yesterday's
 * pick) is kept while it ranks within `stick` of the best; flat when the pick made less than `minNetR`.
 */
export function autoPilotPick(pool: ApPool, day: number, o: ApOptions = {}, prevKey?: string, cache?: ApCache): ApPick {
  return autoPilotPicks(pool, day, { ...o, topK: 1 }, prevKey, cache)[0];
}

/** Lower confidence bound of a window's net R (one-sided 95 %, sd floored at 1R so a handful of trades cannot look sure). */
const lcbOf = (w: { sum: number; sd: number; n: number }) => w.sum - 1.645 * Math.max(1, w.sd) * Math.sqrt(w.n);

/**
 * The picks for the day starting at `day` (00:00 UTC), from trades closed before it only: profitable candidates with
 * enough look-back trades (recent form and consistency, if set) → the low-drawdown share → the best `topK` by `rank`;
 * `prevKey` (yesterday's first pick) is kept first while it ranks within `stick` of the best; a pick under `minNetR`, or
 * with a lower confidence bound ≤ 0 when `edgeGate` is on, is dropped. Always returns at least one entry (maybe flat).
 */
export function autoPilotPicks(pool: ApPool, day: number, o: ApOptions = {}, prevKey?: string, cache?: ApCache): ApPick[] {
  const L = Math.max(1, o.lookbackDays ?? 14) * DAY;
  const minN = Math.max(1, o.minTrades ?? 6);
  const share = Math.min(1, Math.max(0.05, o.ddShare ?? 1 / 3));
  const rank = o.rank ?? 'net';
  const stick = Math.max(0, Math.min(0.9, o.stick ?? 0));
  const recent = Math.max(0, o.recentDays ?? 0) * DAY;
  const minNet = Math.max(0, o.minNetR ?? 0);
  const parts = Math.max(0, Math.round(o.consistency ?? 0));
  const K = Math.max(1, Math.round(o.topK ?? 1));
  const value = (w: ApWin) => (rank === 'netDd' ? w.sum / Math.max(1, w.dd) : rank === 'score' ? (w.sum / w.n / Math.max(1, w.sd)) * Math.sqrt(w.n) : rank === 'lcb' ? lcbOf(w) : w.sum);
  /** Net R of candidate i over [a, b), trades closed before 00:00 only. */
  const netIn = (i: number, a: number, b: number) => {
    const c = pool.cands[i];
    let sum = 0;
    for (let k = lowerBound(c.t, a), e = lowerBound(c.t, b); k < e; k++) if (c.ts[k].tExit < day) sum += c.ts[k].r;
    return sum;
  };
  const recentOk = (i: number) => !recent || netIn(i, day - recent, day) > 0;
  const consistent = (i: number) => {
    if (parts < 2) return true;
    for (let k = 0; k < parts; k++) if (!(netIn(i, day - L + (k * L) / parts, day - L + ((k + 1) * L) / parts) > 0)) return false;
    return true;
  };
  const elig = apWindows(pool, day, L, cache).filter((w) => w.n >= minN && w.sum > 0 && recentOk(w.i) && consistent(w.i));
  const none: ApPick = { isN: 0, isSumR: 0, isMaxDdR: 0, eligible: elig.length };
  if (!elig.length) return [none];
  const low = [...elig].sort((x, y) => x.dd - y.dd || y.sum - x.sum).slice(0, Math.max(1, Math.ceil(elig.length * share)));
  const ranked = [...low].sort((x, y) => value(y) - value(x) || x.dd - y.dd);
  let kept = false;
  if (stick > 0 && prevKey !== undefined && pool.cands[ranked[0].i].cand.key !== prevKey) {
    const at = ranked.findIndex((w) => pool.cands[w.i].cand.key === prevKey);
    if (at > 0 && value(ranked[at]) >= value(ranked[0]) * (1 - stick)) {
      ranked.unshift(...ranked.splice(at, 1));
      kept = true;
    }
  }
  const out: ApPick[] = [];
  for (const w of ranked) {
    if (out.length >= K) break;
    if (w.sum < minNet) continue;
    if (o.edgeGate && !(lcbOf(w) > 0)) continue;
    out.push({ cand: pool.cands[w.i].cand, i: w.i, isN: w.n, isSumR: w.sum, isMaxDdR: w.dd, eligible: elig.length, kept: kept && !out.length });
  }
  return out.length ? out : [none];
}

/** The live engine's pool (the simulation's, with its size as `length`). */
export function* autoPilotPoolSteps(inp: OptInput): Generator<{ done: number; total: number }, ApPool & { length: number }> {
  const pool = yield* apPoolSteps(inp);
  return Object.assign(pool, { length: pool.cands.length });
}

/** The day-by-day simulation of one rule on a built pool (every pick uses data before its day only). */
export function apSimulate(pool: ApPool, o: ApOptions = {}, cache?: ApCache): AutoPilot {
  const L = Math.max(1, o.lookbackDays ?? 14) * DAY;
  const endDay = Math.ceil(pool.to / DAY) * DAY;
  const firstDay = Math.max(Math.ceil((pool.from + L) / DAY) * DAY, endDay - Math.max(1, o.testDays ?? 30) * DAY);
  const days: ApDay[] = [];
  const all: BtTrade[] = [];
  let prev: string | undefined;
  const hold = Math.max(1, Math.round(o.holdDays ?? 1));
  let held: ApPick[] | undefined;
  for (let d = firstDay; d < pool.to; d += DAY) {
    // New picks on re-pick days only (daily by default); in between the last picks are held, flat or not.
    const repick = !held || Math.round((d - firstDay) / DAY) % hold === 0;
    const ps = repick ? autoPilotPicks(pool, d, o, prev, cache) : held!.map((p) => ({ ...p, kept: true }));
    held = ps;
    const live = ps.filter((p) => p.cand && p.i !== undefined);
    const p = ps[0];
    const day: ApDay = { day: d, isN: p.isN, isSumR: p.isSumR, isMaxDdR: p.isMaxDdR, eligible: p.eligible, trades: [], ...(p.kept ? { kept: true } : {}) };
    if (live.length) {
      day.cand = live[0].cand;
      if (live.length > 1) day.also = live.slice(1).map((x) => x.cand!);
      // The risk is split equally between the picks: each trade counts 1/K of a full-risk trade.
      for (const x of live) {
        const c = pool.cands[x.i!];
        for (const t of c.ts.slice(lowerBound(c.t, d), lowerBound(c.t, Math.min(d + DAY, pool.to)))) {
          const tt = live.length > 1 ? { ...t, r: t.r / live.length } : t;
          day.trades.push(tt);
          all.push(tt);
        }
      }
    }
    prev = live[0]?.cand?.key;
    days.push(day);
  }
  return { days, lookbackDays: L / DAY, tested: pool.cands.length, from: firstDay, to: pool.to, trades: all.sort((a, b) => a.tFill - b.tFill) };
}

/**
 * What an auto-trader re-optimising every 24 h would have done. At 00:00 UTC of each simulated day it ranks every
 * candidate on the look-back window only, keeps the profitable ones with enough trades, takes the low-drawdown share of
 * them (smallest max DD in R) and picks by `rank` (default: the highest net R); it then takes only that pick's entries
 * during the day. Every pick uses data before the day it trades.
 */
export function* autoPilotSteps(inp: OptInput, o: ApOptions = {}): Generator<{ done: number; total: number }, AutoPilot> {
  const pool: ApPool = yield* apPoolSteps(inp);
  return apSimulate(pool, o);
}

/** Run the auto-pilot simulation at once. */
export function autoPilot(inp: OptInput, o: ApOptions = {}): AutoPilot {
  const g = autoPilotSteps(inp, o);
  for (;;) {
    const x = g.next();
    if (x.done) return x.value;
  }
}

// ── Choosing the pick rule honestly (tune month → check month) ──────────────

export interface ApRuleResult {
  rule: ApOptions;
  label: string;
  /** Net R, max DD (R) and trades on the tune window (where the rule is chosen) and on the later check window. */
  tune: { sumR: number; ddR: number; n: number; days: number };
  check: { sumR: number; ddR: number; n: number; days: number };
}
export interface ApRuleCompare {
  rows: ApRuleResult[];
  /** The rule with the highest tune-window net R: its check-window result is the honest estimate. */
  chosen: ApRuleResult;
  /** Today's default rule (lowest third by DD, highest net), for comparison. */
  baseline: ApRuleResult;
  tuneFrom: number;
  checkFrom: number;
  to: number;
}

export const AP_RULES: Array<{ label: string; rule: ApOptions }> = (() => {
  const out: Array<{ label: string; rule: ApOptions }> = [];
  const rn: Record<ApRank, string> = { net: 'highest net', netDd: 'net ÷ drawdown', score: 'score', lcb: 'shrunk (LCB)' };
  for (const rank of ['net', 'netDd', 'score'] as ApRank[])
    for (const ddShare of [1 / 3, 0.5, 1])
      for (const stick of [0, 0.25])
        for (const recentDays of [0, 3])
          for (const minNetR of [0, 5]) {
            const parts = [`${ddShare >= 1 ? 'any DD' : ddShare === 0.5 ? 'lowest-DD half' : 'lowest-DD third'}`, rn[rank]];
            if (stick) parts.push('sticky 25 %');
            if (recentDays) parts.push('up in last 3 days');
            if (minNetR) parts.push('skip < +5R');
            out.push({ label: parts.join(' · '), rule: { rank, ddShare, stick, recentDays, minNetR } });
          }
  return out;
})();

/** Net R, max DD and trades of a simulation's trades in [a, b). */
function apSpan(ap: AutoPilot, a: number, b: number) {
  let cum = 0;
  let peak = 0;
  let dd = 0;
  let n = 0;
  for (const t of ap.trades) {
    if (t.tFill < a || t.tFill >= b) continue;
    n++;
    cum += t.r;
    if (cum > peak) peak = cum;
    if (peak - cum > dd) dd = peak - cum;
  }
  return { sumR: cum, ddR: dd, n, days: Math.round((b - a) / DAY) };
}

/**
 * Compare the pick rules without fooling ourselves: every rule runs over the tune window and then the check window
 * (the last `checkDays`); the winner is chosen on the tune window only, so its check-window result is an honest
 * estimate of what choosing a rule this way earns on days it has not seen.
 */
export function compareApRules(pool: ApPool, base: ApOptions = {}, checkDays = 30, rules = AP_RULES): ApRuleCompare {
  const L = Math.max(1, base.lookbackDays ?? 14) * DAY;
  const endDay = Math.ceil(pool.to / DAY) * DAY;
  const avail = Math.floor((endDay - Math.ceil((pool.from + L) / DAY) * DAY) / DAY);
  const check = Math.max(1, Math.min(checkDays, Math.floor(avail / 2)));
  const checkFrom = endDay - check * DAY;
  const tuneFrom = checkFrom - check * DAY;
  const cache: ApCache = new Map();
  const run = (label: string, rule: ApOptions): ApRuleResult => {
    const ap = apSimulate(pool, { ...base, ...rule, testDays: 2 * check }, cache);
    return { rule: { ...base, ...rule }, label, tune: apSpan(ap, tuneFrom, checkFrom), check: apSpan(ap, checkFrom, pool.to) };
  };
  const rows = rules.map((r) => run(r.label, r.rule)).sort((a, b) => b.tune.sumR - a.tune.sumR);
  const baseline = run('today’s rule (lowest-DD third · highest net)', { rank: 'net', ddShare: 1 / 3, stick: 0, recentDays: 0, minNetR: 0 });
  return { rows, chosen: rows[0], baseline, tuneFrom, checkFrom, to: pool.to };
}

// ── Method lab: which way of picking works, judged month by month ───────────

export interface ApMethod {
  label: string;
  rule: ApOptions;
}
/** Pick methods compared by the lab (each with the look-back and minimum trades of the lab run). */
export const AP_METHODS: ApMethod[] = [
  { label: 'Never trade (the bar to beat)', rule: { minNetR: 1e9 } },
  { label: 'Daily · highest net (lowest-DD third)', rule: { holdDays: 1, rank: 'net', ddShare: 1 / 3 } },
  { label: 'Daily · shrunk (LCB)', rule: { holdDays: 1, rank: 'lcb', ddShare: 1 } },
  { label: 'Daily · shrunk · only real-looking edges', rule: { holdDays: 1, rank: 'lcb', ddShare: 1, edgeGate: true } },
  { label: 'Daily · consistent in 3 parts · shrunk', rule: { holdDays: 1, rank: 'lcb', ddShare: 1, consistency: 3 } },
  { label: 'Daily · top-3 shrunk, risk split', rule: { holdDays: 1, rank: 'lcb', ddShare: 1, topK: 3 } },
  { label: 'Weekly · shrunk · only real-looking edges', rule: { holdDays: 7, rank: 'lcb', ddShare: 1, edgeGate: true } },
  { label: 'Weekly · top-3 shrunk · consistent, risk split', rule: { holdDays: 7, rank: 'lcb', ddShare: 1, consistency: 3, topK: 3 } },
  { label: 'Monthly · #1 by score', rule: { holdDays: 30, rank: 'score', ddShare: 1 } },
  { label: 'Monthly · shrunk · only real-looking edges', rule: { holdDays: 30, rank: 'lcb', ddShare: 1, edgeGate: true } },
  { label: 'Monthly · top-5 shrunk, risk split', rule: { holdDays: 30, rank: 'lcb', ddShare: 1, topK: 5 } },
  { label: 'Monthly · top-5 shrunk · consistent · only real edges', rule: { holdDays: 30, rank: 'lcb', ddShare: 1, consistency: 3, topK: 5, edgeGate: true } },
];

export interface ApLabRow {
  label: string;
  rule: ApOptions;
  /** Net R in each block (out of sample: every pick uses data before its day). */
  blocks: number[];
  sumR: number;
  /** Share of blocks with a profit (blocks with no trade count as not positive). */
  posShare: number;
  worst: number;
  /** Max drawdown of the R curve over all blocks, and trades. */
  ddR: number;
  n: number;
}
export interface ApLab {
  rows: ApLabRow[];
  blockStarts: number[];
  blockDays: number;
  /**
   * The honest "which method?" answer: before each block, the method with the best total R in the blocks before it is
   * chosen and its next block taken. Its result is what choosing a method this way earns.
   */
  meta: { picks: string[]; blocks: number[]; sumR: number; posShare: number };
}

/** Compare the pick methods on one built pool, in consecutive blocks, plus the honest meta choice between them. */
export function apMethodLab(pool: ApPool, base: ApOptions = {}, methods = AP_METHODS, blockDays = 30): ApLab {
  const L = Math.max(1, base.lookbackDays ?? 14) * DAY;
  const start = Math.ceil((pool.from + L) / DAY) * DAY;
  const B = Math.max(7, blockDays) * DAY;
  const nBlocks = Math.max(0, Math.floor((pool.to - start) / B));
  const blockStarts = Array.from({ length: nBlocks }, (_, j) => start + j * B);
  const cache: ApCache = new Map();
  const rows: ApLabRow[] = methods.map((m) => {
    const ap = apSimulate(pool, { ...base, ...m.rule, testDays: 100_000 }, cache);
    const blocks = blockStarts.map(() => 0);
    let cum = 0;
    let peak = 0;
    let dd = 0;
    let n = 0;
    for (const t of ap.trades) {
      const j = Math.floor((t.tFill - start) / B);
      if (j < 0 || j >= nBlocks) continue;
      blocks[j] += t.r;
      n++;
      cum += t.r;
      if (cum > peak) peak = cum;
      if (peak - cum > dd) dd = peak - cum;
    }
    const sumR = blocks.reduce((a, b) => a + b, 0);
    return { label: m.label, rule: { ...base, ...m.rule }, blocks, sumR, posShare: nBlocks ? blocks.filter((x) => x > 1e-9).length / nBlocks : 0, worst: nBlocks ? Math.min(...blocks) : 0, ddR: dd, n };
  });
  const meta = { picks: [] as string[], blocks: [] as number[], sumR: 0, posShare: 0 };
  for (let j = 1; j < nBlocks; j++) {
    let best = 0;
    let bestV = -Infinity;
    rows.forEach((r, i) => {
      const v = r.blocks.slice(0, j).reduce((a, b) => a + b, 0);
      if (v > bestV) {
        bestV = v;
        best = i;
      }
    });
    meta.picks.push(rows[best].label);
    meta.blocks.push(rows[best].blocks[j]);
  }
  meta.sumR = meta.blocks.reduce((a, b) => a + b, 0);
  meta.posShare = meta.blocks.length ? meta.blocks.filter((x) => x > 1e-9).length / meta.blocks.length : 0;
  return { rows, blockStarts, blockDays: B / DAY, meta };
}
