/**
 * Report Optimizer (pure): searches single strategies and primary + secondary combinations for the best one overall,
 * per feed and per asset, from one Report run that used every strategy.
 *
 * Search: every primary alone; the top primaries × each secondary (any other strategy, signal-only and bias ones
 * included) × confirm / exit / both; then, per top primary, pairs of its best secondaries × the three modes × all / any.
 * Each candidate is scored per scope (all markets, each feed, each feed|symbol) from the trades' R:
 *   score = mean R / max(sd R, 1) × √n   (a t-statistic with a 1R floor on sd so a few lucky trades don't top the list),
 * with an in-sample / out-of-sample split in time (first `split` of the period vs the rest): a row is "robust" when
 * the later part still made money (mean R > 0 over ≥ 3 trades). Used by src/ui/reportMount.ts (Optimizer tab).
 */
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
export interface OptResult {
  rows: OptRow[];
  tested: number;
  markets: number;
  feeds: number;
  splitAt: number;
}
export type RankBy = 'score' | 'expectancy' | 'pf' | 'total';

const MODES: CombineMode[] = ['filter', 'exit', 'both'];
const mkt = (t: BtTrade) => `${t.venue}|${t.symbol}`;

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
  }
  const mean = n ? sum / n : 0;
  let v = 0;
  for (const x of rs) v += (x.r - mean) ** 2;
  const sd = n > 1 ? Math.sqrt(v / (n - 1)) : 0;
  const oosMeanR = oosN ? oosSum / oosN : 0;
  return {
    n,
    wins,
    winRate: n ? (wins / n) * 100 : 0,
    meanR: mean,
    sumR: sum,
    sdR: sd,
    pf: gl > 0 ? gp / gl : gp > 0 ? Infinity : 0,
    score: n ? (mean / Math.max(sd, 1)) * Math.sqrt(n) : 0,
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

/** Run the search. Pure and synchronous; `onStep` (optional) is told how far it is. */
export function optimize(inp: OptInput, onStep?: (done: number, total: number) => void): OptResult {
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
  const seen = new Set<string>();
  const markets = new Set<string>();
  const feeds = new Set<string>();

  /** Score one candidate's trades in every scope. Returns the overall stats. */
  const add = (c: Omit<OptCandidate, 'key'>, ts: readonly BtTrade[]): OptStats => {
    const cand: OptCandidate = { ...c, key: candKey(c) };
    const list = ts.filter(inPer);
    const overall = statsOf(
      list.map((t) => ({ r: t.r, t: t.tFill })),
      splitAt,
    );
    if (seen.has(cand.key)) return overall;
    seen.add(cand.key);
    rows.push({ ...overall, cand, scope: '*', kind: 'all' });
    const byV = new Map<string, Array<{ r: number; t: number }>>();
    const byM = new Map<string, Array<{ r: number; t: number }>>();
    for (const t of list) {
      const x = { r: t.r, t: t.tFill };
      const m = mkt(t);
      markets.add(m);
      feeds.add(t.venue);
      let a = byV.get(t.venue);
      if (!a) byV.set(t.venue, (a = []));
      a.push(x);
      let b = byM.get(m);
      if (!b) byM.set(m, (b = []));
      b.push(x);
    }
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

  const total = top.length * (secsAll.length * MODES.length + 1);
  let done = 0;
  // 2) Top primaries × each secondary × mode; 3) pairs of the best secondaries.
  for (const { p } of top) {
    const best: Array<{ s: string; score: number }> = [];
    for (const s of secsAll) {
      if (s === p) continue;
      let hi = -Infinity;
      for (const mode of MODES) {
        const st = add({ primary: p, secondaries: [s], mode, agree: 'all' }, combo(p, [s], mode, 'all'));
        if (st.n >= minTrades) hi = Math.max(hi, st.score);
        onStep?.(++done, total);
      }
      if (hi > -Infinity) best.push({ s, score: hi });
    }
    const pick = best
      .sort((a, b) => b.score - a.score)
      .slice(0, inp.topPairs ?? 4)
      .map((x) => x.s);
    for (let i = 0; i < pick.length; i++)
      for (let j = i + 1; j < pick.length; j++)
        for (const mode of MODES)
          for (const agree of ['all', 'any'] as AgreeRule[]) add({ primary: p, secondaries: [pick[i], pick[j]], mode, agree }, combo(p, [pick[i], pick[j]], mode, agree));
    onStep?.(++done, total);
  }
  return { rows, tested: seen.size, markets: markets.size, feeds: feeds.size, splitAt };
}

/** A candidate's trades in the period (for $ simulation of the rows shown). */
export function candidateTrades(inp: OptInput, c: Pick<OptCandidate, 'primary' | 'secondaries' | 'mode' | 'agree'>): BtTrade[] {
  const all = [...inp.trades, ...(inp.signals ?? [])];
  const inPer = (t: BtTrade) => t.tFill >= inp.from && t.tFill < inp.to && !t.open;
  if (c.mode === 'portfolio' || !c.secondaries.length) return all.filter((t) => t.strategy === c.primary && inPer(t));
  const pool = all.filter((t) => t.strategy === c.primary || c.secondaries.includes(t.strategy ?? ''));
  const st: Record<string, Record<string, BiasState>> = {};
  for (const s of c.secondaries) if (inp.states?.[s]) st[s] = inp.states[s];
  return combineTrades(pool, { primary: c.primary, secondaries: c.secondaries, mode: c.mode, agree: c.agree, windowMs: inp.windowMs, states: st }).filter(inPer);
}

const metric = (r: OptStats, by: RankBy) => (by === 'expectancy' ? r.meanR : by === 'pf' ? (Number.isFinite(r.pf) ? r.pf : 1e6) : by === 'total' ? r.sumR : r.score);

/**
 * Rows of one scope kind, ranked (≥ minTrades; robust first on ties). The same primary + secondaries in another mode
 * (confirm vs confirm + exit) appears once per scope, at its best. `perScope` keeps only the best n per scope.
 */
export function rankRows(rows: readonly OptRow[], by: RankBy, kind: OptRow['kind'], minTrades: number, perScope = Infinity): OptRow[] {
  const ok = rows.filter((r) => r.kind === kind && r.n >= minTrades);
  ok.sort((a, b) => metric(b, by) - metric(a, by) || Number(b.robust) - Number(a.robust) || b.n - a.n);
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
