/**
 * Positions Profile — "where they step in / where they have to get out" (Pack 29, volume-profile explainer).
 *
 * Every bar leaves positions behind: its volume is spread over the price rows it traded (uniform by price), split
 * into buyers and sellers (real delta when the feed has it: buy = (vol + delta) / 2; otherwise the close-location
 * estimate vol × (close − low) / (high − low)). Wide rows = a lot of positions (HVN), thin rows between two of them =
 * almost nobody (LVN / air pocket).
 *
 * Relative to the live price each node is:
 *  - price ABOVE: buyers winning, sellers trapped → on a pull-back both buy ("they step in" = top band of the node);
 *    a close below the node turns its buyers underwater ("they have to get out" = bottom band) and their exit sells
 *    through the thin area to the next node's top.
 *  - price BELOW: the mirror (sellers winning, buyers underwater).
 *  - price INSIDE: contested.
 * Context, not a prediction: the history walk measures how often a test of the step-in band defended or broke and how
 * often a break ran to the next node, out of sample (each window's profile uses only bars before it).
 */
import { atr, registerIndicators, type IndicatorDef, type Inputs, type Ohlcv, type SeriesOut } from './library';
import { N, NaNs, S, bool, flt, int, sel } from './communityCore';

export interface PPRows {
  lo: number;
  step: number;
  vol: number[];
  buy: number[];
  sell: number[];
  /** Any bar in the range carried a real delta. */
  realDelta: boolean;
}
export interface PPNode {
  top: number;
  bot: number;
  poc: number;
  vol: number;
  buyShare: number;
  avgBuy: number;
  avgSell: number;
  /** Row indices [from, to] inclusive. */
  r0: number;
  r1: number;
}
export interface PPGap {
  top: number;
  bot: number;
  /** Mean / min smoothed volume of the gap rows as a share of the max row. */
  meanPct: number;
  minPct: number;
  thin: boolean;
}
export interface PPProfile extends PPRows {
  sm: number[];
  max: number;
  nodes: PPNode[];
  gaps: PPGap[];
}
export interface PPNodeOpts {
  smooth: number;
  hvnPct: number;
  lvnPct: number;
  mergeRows: number;
  /** Split a node at an inner valley ≤ this share of the smaller peak beside it (0 = never). */
  splitPct?: number;
}
export type PPState = 'above' | 'below' | 'inside';
export interface PPContext {
  node: PPNode;
  /** long: the node is below price (buyers defend its top); short: above price (sellers defend its bottom). */
  side: 'long' | 'short';
  stepIn: [number, number];
  getOut: [number, number];
  /** The next node's near edge across the air pocket (NaN when there is none). */
  next: number;
  gap?: PPGap;
}

/** Volume per price row for bars [from, to] (inclusive). */
export function buildRows(d: Ohlcv, from: number, to: number, rows: number): PPRows | undefined {
  from = Math.max(0, from);
  to = Math.min(d.close.length - 1, to);
  if (to < from) return undefined;
  let lo = Infinity;
  let hi = -Infinity;
  for (let i = from; i <= to; i++) {
    if (d.low[i] < lo) lo = d.low[i];
    if (d.high[i] > hi) hi = d.high[i];
  }
  if (!(hi > lo)) return undefined;
  rows = Math.max(4, Math.round(rows));
  const step = (hi - lo) / rows;
  const vol = new Array<number>(rows).fill(0);
  const buy = new Array<number>(rows).fill(0);
  const sell = new Array<number>(rows).fill(0);
  let realDelta = false;
  for (let i = from; i <= to; i++) {
    const v = d.volume[i];
    if (!(v > 0)) continue;
    const h = d.high[i];
    const l = d.low[i];
    const dl = d.delta?.[i];
    let bv: number;
    if (Number.isFinite(dl) && dl !== 0) {
      realDelta = true;
      bv = Math.min(v, Math.max(0, (v + dl) / 2));
    } else bv = h > l ? (v * (d.close[i] - l)) / (h - l) : v / 2;
    const bs = bv / v;
    const a = Math.min(rows - 1, Math.max(0, Math.floor((l - lo) / step)));
    const b = Math.min(rows - 1, Math.max(0, Math.floor((h - lo) / step - 1e-9)));
    for (let r = a; r <= b; r++) {
      const share = h > l ? (Math.min(h, lo + (r + 1) * step) - Math.max(l, lo + r * step)) / (h - l) : 1 / (b - a + 1);
      if (share <= 0) continue;
      const x = v * share;
      vol[r] += x;
      buy[r] += x * bs;
      sell[r] += x * (1 - bs);
    }
  }
  return { lo, step, vol, buy, sell, realDelta };
}

/** HVNs (wide) and the gaps between them (thin when the mean is ≤ lvnPct of the max row). */
export function findNodes(p: PPRows, o: PPNodeOpts): PPProfile {
  const n = p.vol.length;
  const w = Math.max(1, Math.round(o.smooth));
  const half = Math.floor(w / 2);
  const sm = p.vol.map((_, r) => {
    let s = 0;
    let c = 0;
    for (let k = r - half; k <= r + half; k++)
      if (k >= 0 && k < n) {
        s += p.vol[k];
        c++;
      }
    return s / c;
  });
  const max = Math.max(...sm, 0);
  const runs: Array<[number, number]> = [];
  if (max > 0) {
    let start = -1;
    for (let r = 0; r <= n; r++) {
      const hv = r < n && sm[r] >= o.hvnPct * max;
      if (hv && start < 0) start = r;
      if (!hv && start >= 0) {
        runs.push([start, r - 1]);
        start = -1;
      }
    }
  }
  // Merge nodes separated by ≤ mergeRows rows.
  const merged: Array<[number, number]> = [];
  for (const run of runs) {
    const prev = merged[merged.length - 1];
    if (prev && run[0] - prev[1] - 1 <= o.mergeRows) prev[1] = run[1];
    else merged.push([run[0], run[1]]);
  }
  // A wide run with a clear valley inside (≤ splitPct of the smaller peak on either side) is two nodes, not one.
  const split: Array<[number, number]> = [];
  const cut = (r0: number, r1: number) => {
    if (r1 - r0 >= 4 && (o.splitPct ?? 0) > 0) {
      let m = -1;
      for (let r = r0 + 2; r <= r1 - 2; r++) if (m < 0 || sm[r] < sm[m]) m = r;
      let lp = 0;
      let rp = 0;
      for (let r = r0; r < m; r++) lp = Math.max(lp, sm[r]);
      for (let r = m + 1; r <= r1; r++) rp = Math.max(rp, sm[r]);
      if (m > 0 && sm[m] <= (o.splitPct ?? 0) * Math.min(lp, rp)) {
        cut(r0, m - 1);
        cut(m + 1, r1);
        return;
      }
    }
    split.push([r0, r1]);
  };
  for (const [r0, r1] of merged) cut(r0, r1);
  const mid = (r: number) => p.lo + (r + 0.5) * p.step;
  const nodes: PPNode[] = split.map(([r0, r1]) => {
    let vol = 0;
    let b = 0;
    let bx = 0;
    let sx = 0;
    let pocR = r0;
    for (let r = r0; r <= r1; r++) {
      vol += p.vol[r];
      b += p.buy[r];
      bx += p.buy[r] * mid(r);
      sx += p.sell[r] * mid(r);
      if (p.vol[r] > p.vol[pocR]) pocR = r;
    }
    const s = vol - b;
    return { top: p.lo + (r1 + 1) * p.step, bot: p.lo + r0 * p.step, poc: mid(pocR), vol, buyShare: vol > 0 ? b / vol : 0.5, avgBuy: b > 0 ? bx / b : NaN, avgSell: s > 0 ? sx / s : NaN, r0, r1 };
  });
  const gaps: PPGap[] = [];
  for (let k = 1; k < nodes.length; k++) {
    const a = nodes[k - 1];
    const c = nodes[k];
    let s = 0;
    let mn = Infinity;
    for (let r = a.r1 + 1; r < c.r0; r++) {
      s += sm[r];
      mn = Math.min(mn, sm[r]);
    }
    const cnt = c.r0 - a.r1 - 1;
    const meanPct = cnt > 0 && max > 0 ? s / cnt / max : 0;
    gaps.push({ top: c.bot, bot: a.top, meanPct, minPct: cnt > 0 && max > 0 ? mn / max : 0, thin: meanPct <= o.lvnPct });
  }
  return { ...p, sm, max, nodes, gaps };
}

export const nodeState = (nd: PPNode, close: number): PPState => (close > nd.top ? 'above' : close < nd.bot ? 'below' : 'inside');

/** Step-in / get-out bands of a node for one side; depth in price. */
export function contextFor(pr: PPProfile, k: number, side: 'long' | 'short', depth: number): PPContext {
  const node = pr.nodes[k];
  const dp = Math.min(depth, (node.top - node.bot) / 2);
  if (side === 'long') {
    const below = pr.nodes[k - 1];
    return { node, side, stepIn: [node.top - dp, node.top], getOut: [node.bot, node.bot + dp], next: below ? below.top : NaN, gap: pr.gaps[k - 1] };
  }
  const above = pr.nodes[k + 1];
  return { node, side, stepIn: [node.bot, node.bot + dp], getOut: [node.top - dp, node.top], next: above ? above.bot : NaN, gap: pr.gaps[k] };
}

/** Band depth: `pct` % of the node height, or `atrMult` × ATR when atrMult > 0. */
const depthOf = (nd: PPNode, pct: number, atrMult: number, a: number) => (atrMult > 0 && a > 0 ? atrMult * a : ((nd.top - nd.bot) * pct) / 100);

/**
 * The contexts that matter for price `close`: the node price is in (contested — side by where it sits vs the POC),
 * else the nearest node below (long) and the nearest node above (short).
 */
export function activeContexts(pr: PPProfile, close: number, pct: number, atrMult: number, a: number): { inside?: PPContext; below?: PPContext; above?: PPContext } {
  const out: { inside?: PPContext; below?: PPContext; above?: PPContext } = {};
  pr.nodes.forEach((nd, k) => {
    const st = nodeState(nd, close);
    const dp = depthOf(nd, pct, atrMult, a);
    if (st === 'inside') out.inside = contextFor(pr, k, close >= nd.poc ? 'long' : 'short', dp);
    else if (st === 'above') out.below = contextFor(pr, k, 'long', dp);
    else if (!out.above) out.above = contextFor(pr, k, 'short', dp);
  });
  return out;
}

export type PPEventType = 'TEST_STEP_IN' | 'DEFENDED' | 'BREAK_GET_OUT' | 'AIR_POCKET_RUN';
export interface PPEvent {
  type: PPEventType;
  at: number;
  side: 'long' | 'short';
  /** AIR_POCKET_RUN: bars from the break. */
  bars?: number;
  /** DEFENDED: the step-in band that was defended; BREAK_GET_OUT: the get-out band that broke (for the box stop). */
  band?: [number, number];
  /** BREAK_GET_OUT: the next node's near edge across the air pocket (the break box target). */
  next?: number;
}

/** Setup kinds: 0 = bounce at "a lot of positions" (POC), 1 = bounce at the step-in band, 2 = break into the air pocket. */
export type PPKind = 0 | 1 | 2;
export const KIND_NAME = ['POC bounce', 'Step-in bounce', 'Air-pocket break'];

export interface PPTrade {
  side: 'long' | 'short';
  at: number;
  entry: number;
  stop: number;
  target: number;
  /** Bar the trade ended on (stop or target), or the last bar while it is still open. */
  end: number;
  result: 'win' | 'loss' | 'open';
  kind: PPKind;
  /** Reward : risk of this box (fixed for bounces, to the next node for breaks). */
  rr: number;
}

/** Walks one box forward from the bar after entry. A bar that touches both stop and target counts as a loss. */
function runBox(d: Ohlcv, side: 'long' | 'short', at: number, _entry: number, stop: number, target: number, maxBars: number): Pick<PPTrade, 'end' | 'result'> {
  const n = d.close.length;
  const L = side === 'long';
  for (let j = at + 1; j < Math.min(n, at + 1 + maxBars); j++) {
    if (L ? d.low[j] <= stop : d.high[j] >= stop) return { end: j, result: 'loss' };
    if (L ? d.high[j] >= target : d.low[j] <= target) return { end: j, result: 'win' };
  }
  return at + maxBars < n ? { end: Math.min(n - 1, at + maxBars), result: 'loss' } : { end: n - 1, result: 'open' };
}

/**
 * Trade boxes on DEFENDED events: entry at that bar's close, stop `stopAtr` × ATR beyond the far side of the
 * defended step-in band, target `rr` × the risk. A box not resolved within `maxBars` is closed as a loss.
 */
export function boxTrades(d: Ohlcv, events: PPEvent[], a: number[], rr: number, stopAtr: number, maxBars: number, kind: PPKind = 1): PPTrade[] {
  const out: PPTrade[] = [];
  for (const e of events) {
    if (e.type !== 'DEFENDED' || !e.band) continue;
    const L = e.side === 'long';
    const entry = d.close[e.at];
    const buf = stopAtr * (a[e.at] || 0);
    const stop = L ? e.band[0] - buf : e.band[1] + buf;
    const risk = L ? entry - stop : stop - entry;
    if (!(risk > 0)) continue;
    const target = L ? entry + rr * risk : entry - rr * risk;
    out.push({ side: e.side, at: e.at, entry, stop, target, kind, rr, ...runBox(d, e.side, e.at, entry, stop, target, maxBars) });
  }
  return out;
}

/**
 * Break boxes: a close through the far edge of a node (BREAK_GET_OUT) is traded WITH the break, toward the next node
 * across the air pocket. A node below price that breaks gives a SHORT; a node above that breaks gives a LONG. Stop
 * `stopAtr` × ATR back inside the get-out band (never closer than BREAK_MIN_RISK_ATR × ATR to the entry, so a
 * hair-thin band cannot fake a 20R target), target the next node's near edge; skipped when that is < `minRr`.
 */
export const BREAK_MIN_RISK_ATR = 0.25;
export function breakTrades(d: Ohlcv, events: PPEvent[], a: number[], stopAtr: number, maxBars: number, minRr: number): PPTrade[] {
  const out: PPTrade[] = [];
  for (const e of events) {
    if (e.type !== 'BREAK_GET_OUT' || !e.band || !Number.isFinite(e.next)) continue;
    const side: 'long' | 'short' = e.side === 'long' ? 'short' : 'long';
    const L = side === 'long';
    const entry = d.close[e.at];
    const buf = stopAtr * (a[e.at] || 0);
    const floor = BREAK_MIN_RISK_ATR * (a[e.at] || 0);
    const stop = L ? Math.min(e.band[0] - buf, entry - floor) : Math.max(e.band[1] + buf, entry + floor);
    const target = e.next as number;
    const risk = L ? entry - stop : stop - entry;
    const reward = L ? target - entry : entry - target;
    if (!(risk > 0) || !(reward >= minRr * risk)) continue;
    out.push({ side, at: e.at, entry, stop, target, kind: 2, rr: reward / risk, ...runBox(d, side, e.at, entry, stop, target, maxBars) });
  }
  return out;
}

/** One position at a time: drops every trade that starts before the previous kept trade has ended. Input sorted by `at`. */
export function oneAtATime(trades: PPTrade[]): PPTrade[] {
  const out: PPTrade[] = [];
  let busyUntil = -1;
  for (const t of trades) {
    if (t.at <= busyUntil) continue;
    out.push(t);
    busyUntil = t.end;
  }
  return out;
}

/** Trade direction: 0 = with the setup, 1 = opposite with the same risk and R:R, 2 = opposite mirror (stop at the old target, target at the old stop). */
export type PPDir = 0 | 1 | 2;
export const DIR_NAME = ['With the setup', 'Opposite, same R:R', 'Opposite, mirror (stop at old target)'];

/** Takes the other side of each trade at the same entry and bar, then walks it forward again on the real bars. */
export function flipTrades(d: Ohlcv, trades: PPTrade[], maxBars: number, mirror: boolean): PPTrade[] {
  return trades.map((t) => {
    const side: 'long' | 'short' = t.side === 'long' ? 'short' : 'long';
    const L = side === 'long';
    const risk = Math.abs(t.entry - t.stop);
    const stop = mirror ? t.target : L ? t.entry - risk : t.entry + risk;
    const target = mirror ? t.stop : L ? t.entry + t.rr * risk : t.entry - t.rr * risk;
    const rr = mirror ? 1 / t.rr : t.rr;
    return { ...t, side, stop, target, rr, ...runBox(d, side, t.at, t.entry, stop, target, maxBars) };
  });
}

/** R of one closed trade after a cost per trade in price (spread + fees): win = rr, loss = −1, both minus cost ÷ risk. */
export function tradeR(t: PPTrade, cost = 0): number {
  const risk = Math.abs(t.entry - t.stop);
  const c = risk > 0 ? cost / risk : 0;
  return (t.result === 'win' ? t.rr : -1) - c;
}

export interface PPPerf {
  n: number;
  wins: number;
  sumR: number;
  sumR2: number;
  grossWin: number;
  grossLoss: number;
  maxDD: number;
  longN: number;
  longW: number;
  shortN: number;
  shortW: number;
  /** Cumulative R after each closed trade. */
  equity: number[];
}
/** Account-style record of closed trades (open ones left out), in R after cost. */
export function perfOf(trades: PPTrade[], cost = 0): PPPerf {
  const p: PPPerf = { n: 0, wins: 0, sumR: 0, sumR2: 0, grossWin: 0, grossLoss: 0, maxDD: 0, longN: 0, longW: 0, shortN: 0, shortW: 0, equity: [] };
  let peak = 0;
  for (const t of trades) {
    if (t.result === 'open') continue;
    const r = tradeR(t, cost);
    const w = t.result === 'win';
    p.n++;
    if (w) p.wins++;
    p.sumR += r;
    p.sumR2 += r * r;
    if (r > 0) p.grossWin += r;
    else p.grossLoss -= r;
    if (t.side === 'long') {
      p.longN++;
      if (w) p.longW++;
    } else {
      p.shortN++;
      if (w) p.shortW++;
    }
    p.equity.push(p.sumR);
    peak = Math.max(peak, p.sumR);
    p.maxDD = Math.max(p.maxDD, peak - p.sumR);
  }
  return p;
}

export interface PPSetupStats {
  n: number;
  wins: number;
  sumR: number;
  sumR2: number;
}
/** Closed trades of one kind in R: n, wins, ΣR, ΣR² (for the t-value of the mean). */
export function setupStats(trades: PPTrade[], kind: PPKind, cost = 0): PPSetupStats {
  const st: PPSetupStats = { n: 0, wins: 0, sumR: 0, sumR2: 0 };
  for (const t of trades) {
    if (t.kind !== kind || t.result === 'open') continue;
    const r = tradeR(t, cost);
    st.n++;
    if (t.result === 'win') st.wins++;
    st.sumR += r;
    st.sumR2 += r * r;
  }
  return st;
}
/** 'proven' needs ≥ 30 closed trades and a mean R with t ≥ 2; 'positive' is above 0 without that; else 'losing' / 'none'. */
export function setupVerdict(st: PPSetupStats): 'proven' | 'positive' | 'losing' | 'none' {
  if (!st.n) return 'none';
  const mean = st.sumR / st.n;
  const sd = Math.sqrt(Math.max(0, st.sumR2 / st.n - mean * mean));
  const t = sd > 0 ? (mean / sd) * Math.sqrt(st.n) : 0;
  if (mean > 0 && st.n >= 30 && t >= 2) return 'proven';
  return mean > 0 ? 'positive' : 'losing';
}

/**
 * "A lot of positions" trigger: price comes back to the busiest row (POC) of the node below (long) / above (short)
 * and the bar closes back on the far side of it. Walks like walkHistory (profile from earlier bars only, re-built
 * every `step` bars). Returned as DEFENDED events whose band is the wick extreme, so boxTrades puts the stop past it.
 */
export function pocEvents(d: Ohlcv, o: PPOpts, a: number[]): PPEvent[] {
  const n = d.close.length;
  const ev: PPEvent[] = [];
  const seen = new Set<string>();
  const step = Math.max(1, o.step);
  for (let i = Math.max(o.lookback + 1, n - 1 - o.evalBars); i < n; i += step) {
    const end = i - 1;
    const pr = profileAt(d, rangeStart(d, end, o), end, o);
    if (!pr) continue;
    const cs = activeContexts(pr, d.close[end], o.depthPct, o.depthAtr, a[end]);
    for (const cx of [cs.below, cs.above]) {
      if (!cx) continue;
      const L = cx.side === 'long';
      const p = cx.node.poc;
      for (let j = i; j < Math.min(n - 1, i + step); j++) {
        const prev = d.close[j - 1];
        const touch = L ? prev > p && d.low[j] <= p && d.close[j] > p : prev < p && d.high[j] >= p && d.close[j] < p;
        if (!touch) continue;
        const key = `${j}|${cx.side}`;
        if (seen.has(key)) continue;
        seen.add(key);
        const w = L ? Math.min(d.low[j], p) : Math.max(d.high[j], p);
        ev.push({ type: 'DEFENDED', at: j, side: cx.side, band: [w, w] });
      }
    }
  }
  return ev.sort((x, y) => x.at - y.at);
}

/** Control: the same box (median risk of `trades`, same R:R) taken every `step` bars, alternating long / short. */
export function boxBaseline(d: Ohlcv, trades: PPTrade[], from: number, step: number, rr: number, maxBars: number): { n: number; wins: number } {
  const risks = trades.map((t) => Math.abs(t.entry - t.stop)).sort((p, q) => p - q);
  if (!risks.length) return { n: 0, wins: 0 };
  const r = risks[Math.floor(risks.length / 2)];
  let n = 0;
  let wins = 0;
  let k = 0;
  for (let i = Math.max(0, from); i < d.close.length - 1; i += Math.max(1, step)) {
    const side = k++ % 2 === 0 ? 'long' : 'short';
    const e = d.close[i];
    const res = runBox(d, side, i, e, side === 'long' ? e - r : e + r, side === 'long' ? e + rr * r : e - rr * r, maxBars);
    if (res.result === 'open') continue;
    n++;
    if (res.result === 'win') wins++;
  }
  return { n, wins };
}

/**
 * Walks bars [i0, i1] against one context: a test of the step-in band from the outside, DEFENDED when a close gets
 * back beyond the band within `defendBars` (with the price-action confirmation `conf`), BREAK_GET_OUT on a close
 * through the far edge of the node, then AIR_POCKET_RUN when price reaches the next node within `runBars`. Uses only
 * bars up to the one each event is on. A test still undecided when the data ends is dropped (not counted as failed).
 */
export type PPConfirm = 'Close back' | 'Candle' | 'Delta';
export function scanEvents(d: Ohlcv, i0: number, i1: number, cx: PPContext, defendBars: number, runBars: number, conf: PPConfirm = 'Close back'): PPEvent[] {
  const ev: PPEvent[] = [];
  const L = cx.side === 'long';
  const last = d.close.length - 1;
  // Close back beyond the band, plus (optionally) a candle or the bar's delta in the defending direction.
  const backOut = (i: number) => {
    const c = d.close[i];
    if (!(L ? c > cx.stepIn[1] : c < cx.stepIn[0])) return false;
    const candle = L ? c > d.open[i] : c < d.open[i];
    if (conf === 'Candle') return candle;
    if (conf === 'Delta') {
      const dl = d.delta?.[i];
      return Number.isFinite(dl) && dl !== 0 ? (L ? dl > 0 : dl < 0) : candle;
    }
    return true;
  };
  let testAt = -1;
  let brokeAt = -1;
  for (let i = Math.max(1, i0); i <= Math.min(i1, d.close.length - 1); i++) {
    const c = d.close[i];
    if (brokeAt >= 0) {
      if (Number.isFinite(cx.next) && (L ? d.low[i] <= cx.next : d.high[i] >= cx.next)) {
        ev.push({ type: 'AIR_POCKET_RUN', at: i, side: cx.side, bars: i - brokeAt });
        brokeAt = -1;
        break;
      }
      if (i - brokeAt >= runBars) break;
      continue;
    }
    if (L ? c < cx.node.bot : c > cx.node.top) {
      ev.push({ type: 'BREAK_GET_OUT', at: i, side: cx.side });
      brokeAt = i;
      testAt = -1;
      continue;
    }
    if (testAt >= 0) {
      if (backOut(i)) {
        ev.push({ type: 'DEFENDED', at: i, side: cx.side });
        testAt = -1;
      } else if (i - testAt >= defendBars) testAt = -1;
      continue;
    }
    const prev = d.close[i - 1];
    const fromOutside = L ? prev > cx.stepIn[1] : prev < cx.stepIn[0];
    if (fromOutside && (L ? d.low[i] <= cx.stepIn[1] : d.high[i] >= cx.stepIn[0])) {
      ev.push({ type: 'TEST_STEP_IN', at: i, side: cx.side });
      testAt = i;
      if (backOut(i)) {
        // Wick into the band and closed back out on the same bar.
        ev.push({ type: 'DEFENDED', at: i, side: cx.side });
        testAt = -1;
      }
    }
  }
  if (testAt >= 0 && i1 >= last && last - testAt < defendBars) {
    // Undecided at the end of the data: not a failure yet.
    const k = ev.findIndex((e) => e.type === 'TEST_STEP_IN' && e.at === testAt);
    if (k >= 0) ev.splice(k, 1);
  }
  return ev;
}

export interface PPNow {
  /** Share of the profile's buy volume sitting above the live price (those buyers are losing) — and the mirror. */
  trappedBuy: number;
  trappedSell: number;
  /** Volume-weighted entry of the trapped buyers / sellers. */
  trappedBuyAt: number;
  trappedSellAt: number;
  /** Last `recent` bars (live bar included): share of all volume, and the buyers' share of it. */
  newPct: number;
  newBuyShare: number;
  /** Selling below the trapped buyers' entry (possible long exits) as a share of their volume; mirror for shorts. */
  exitLong: number;
  exitShort: number;
}

/**
 * Live estimate of who is in and who is getting out, from the profile [from, to] plus the bars after it up to the
 * live bar. Positions are not visible on any public feed: this assumes every traded contract is still open and
 * attributes each recent bar's sell (buy) volume below (above) the trapped side's average entry to that side exiting —
 * an upper bound, labelled as an estimate.
 */
export function positionsNow(d: Ohlcv, pr: PPRows, to: number, recent: number): PPNow {
  const L = d.close.length - 1;
  const close = d.close[L];
  let tb = 0;
  let ts = 0;
  let tbx = 0;
  let tsx = 0;
  let B = 0;
  let S = 0;
  pr.vol.forEach((_, r) => {
    const mid = pr.lo + (r + 0.5) * pr.step;
    B += pr.buy[r];
    S += pr.sell[r];
    if (mid > close) {
      tb += pr.buy[r];
      tbx += pr.buy[r] * mid;
    } else if (mid < close) {
      ts += pr.sell[r];
      tsx += pr.sell[r] * mid;
    }
  });
  const tbAt = tb > 0 ? tbx / tb : NaN;
  const tsAt = ts > 0 ? tsx / ts : NaN;
  let nv = 0;
  let nb = 0;
  let xl = 0;
  let xs = 0;
  let after = 0;
  for (let i = to + 1; i <= L; i++) after += d.volume[i] || 0;
  for (let i = Math.max(0, L - Math.max(1, recent) + 1); i <= L; i++) {
    const v = d.volume[i] || 0;
    if (!(v > 0)) continue;
    const dl = d.delta?.[i];
    const h = d.high[i];
    const l = d.low[i];
    const bv = Number.isFinite(dl) && dl !== 0 ? Math.min(v, Math.max(0, (v + dl) / 2)) : h > l ? (v * (d.close[i] - l)) / (h - l) : v / 2;
    nv += v;
    nb += bv;
    const px = (h + l + d.close[i]) / 3;
    if (Number.isFinite(tbAt) && px < tbAt) xl += v - bv;
    if (Number.isFinite(tsAt) && px > tsAt) xs += bv;
  }
  const tot = B + S + after;
  return {
    trappedBuy: B > 0 ? tb / B : NaN,
    trappedSell: S > 0 ? ts / S : NaN,
    trappedBuyAt: tbAt,
    trappedSellAt: tsAt,
    newPct: tot > 0 ? nv / tot : NaN,
    newBuyShare: nv > 0 ? nb / nv : NaN,
    exitLong: tb > 0 ? Math.min(1, xl / tb) : 0,
    exitShort: ts > 0 ? Math.min(1, xs / ts) : 0,
  };
}

/** Wilson 95 % interval of k successes in n. */
export function wilson(k: number, n: number): [number, number] {
  if (!(n > 0)) return [NaN, NaN];
  const z = 1.96;
  const p = k / n;
  const den = 1 + (z * z) / n;
  const c = (p + (z * z) / (2 * n)) / den;
  const h = (z * Math.sqrt((p * (1 - p)) / n + (z * z) / (4 * n * n))) / den;
  return [Math.max(0, c - h), Math.min(1, c + h)];
}
/** Two-proportion z: does k1/n1 differ from k0/n0? */
export function twoPropZ(k1: number, n1: number, k0: number, n0: number): number {
  if (!(n1 > 0 && n0 > 0)) return NaN;
  const p = (k1 + k0) / (n1 + n0);
  const se = Math.sqrt(p * (1 - p) * (1 / n1 + 1 / n0));
  return se > 0 ? (k1 / n1 - k0 / n0) / se : 0;
}

export interface PPOpts extends PPNodeOpts {
  mode: 'Fixed lookback' | 'Day (UTC)' | 'Auto swing' | 'Visible range';
  lookback: number;
  rows: number;
  depthPct: number;
  depthAtr: number;
  defendBars: number;
  runBars: number;
  evalBars: number;
  confirm: PPConfirm;
  step: number;
  swingLen: number;
}

/** First bar of the profile range ending at `end` (closed bars). 'Visible range' falls back to the lookback here. */
export function rangeStart(d: Ohlcv, end: number, o: PPOpts): number {
  if (o.mode === 'Day (UTC)') {
    const day = Math.floor(d.time[end] / 864e5);
    let i = end;
    while (i > 0 && Math.floor(d.time[i - 1] / 864e5) === day) i--;
    return end - i < 20 ? Math.max(0, end - o.lookback + 1) : i;
  }
  if (o.mode === 'Auto swing') {
    const p = Math.max(2, o.swingLen);
    let hiAt = -1;
    let loAt = -1;
    for (let i = end - p; i >= Math.max(p, end - 5000) && (hiAt < 0 || loAt < 0); i--) {
      let isH = true;
      let isL = true;
      for (let k = i - p; k <= i + p; k++) {
        if (k === i) continue;
        if (d.high[k] >= d.high[i]) isH = false;
        if (d.low[k] <= d.low[i]) isL = false;
      }
      if (isH && hiAt < 0) hiAt = i;
      if (isL && loAt < 0) loAt = i;
    }
    const s = Math.min(hiAt < 0 ? end : hiAt, loAt < 0 ? end : loAt);
    return end - s < 20 ? Math.max(0, end - o.lookback + 1) : s;
  }
  return Math.max(0, end - o.lookback + 1);
}

export function profileAt(d: Ohlcv, from: number, to: number, o: PPOpts): PPProfile | undefined {
  const rows = buildRows(d, from, to, o.rows);
  return rows ? findNodes(rows, o) : undefined;
}

export interface PPStats {
  tests: number;
  defended: number;
  breaks: number;
  runs: number;
  runBarsSum: number;
  /** Mean travel of a break to the next node, in ATR. */
  runAtrSum: number;
  /** Control group: the same band rules at the middle of each thin gap (where "nobody is there to catch it"). */
  ctrlTests: number;
  ctrlDefended: number;
  events: PPEvent[];
}

/**
 * Out-of-sample history: every `step` bars, a profile from the bars before the window gives the contexts for the
 * close before it; the window's bars are scanned against them. Tests are counted once (by bar and side). The control
 * group runs the same rules and band depth at the middle of every thin gap, so "nodes hold, thin areas don't" is
 * measured instead of assumed.
 */
export function walkHistory(d: Ohlcv, o: PPOpts, a: number[]): PPStats {
  const n = d.close.length;
  const st: PPStats = { tests: 0, defended: 0, breaks: 0, runs: 0, runBarsSum: 0, runAtrSum: 0, ctrlTests: 0, ctrlDefended: 0, events: [] };
  const seen = new Set<string>();
  const step = Math.max(1, o.step);
  const start = Math.max(o.lookback + 1, n - 1 - o.evalBars);
  for (let i = start; i < n; i += step) {
    const end = i - 1;
    const pr = profileAt(d, rangeStart(d, end, o), end, o);
    if (!pr) continue;
    const cs = activeContexts(pr, d.close[end], o.depthPct, o.depthAtr, a[end]);
    for (const cx of [cs.below, cs.above]) {
      if (!cx) continue;
      const evs = scanEvents(d, i, Math.min(n - 1, i + step - 1 + o.defendBars + o.runBars), cx, o.defendBars, o.runBars, o.confirm);
      // Only sequences whose first event falls inside this window belong to it.
      if (!evs.length || evs[0].at >= i + step) continue;
      let breakAt = -1;
      for (const e of evs) {
        const key = `${e.type}|${e.at}|${e.side}`;
        if (seen.has(key)) continue;
        seen.add(key);
        st.events.push(e.type === 'DEFENDED' ? { ...e, band: [cx.stepIn[0], cx.stepIn[1]] } : e.type === 'BREAK_GET_OUT' ? { ...e, band: [cx.getOut[0], cx.getOut[1]], next: cx.next } : e);
        if (e.type === 'TEST_STEP_IN') st.tests++;
        else if (e.type === 'DEFENDED') st.defended++;
        else if (e.type === 'BREAK_GET_OUT') {
          st.breaks++;
          breakAt = e.at;
        } else if (e.type === 'AIR_POCKET_RUN') {
          st.runs++;
          st.runBarsSum += e.bars ?? 0;
          const av = a[breakAt >= 0 ? breakAt : e.at];
          if (av > 0 && breakAt >= 0) st.runAtrSum += Math.abs(cx.next - d.close[breakAt]) / av;
        }
      }
    }
    // Control: the middle of each thin gap, same depth as the nodes' bands, side by where price is.
    const hAvg = pr.nodes.reduce((s, nd) => s + nd.top - nd.bot, 0) / Math.max(1, pr.nodes.length);
    for (const gp of pr.gaps) {
      if (!gp.thin) continue;
      const mLvl = (gp.top + gp.bot) / 2;
      const dp = Math.min(o.depthAtr > 0 && a[end] > 0 ? o.depthAtr * a[end] : (hAvg * o.depthPct) / 100, (gp.top - gp.bot) / 2);
      const long = d.close[end] > mLvl;
      const node: PPNode = { top: long ? mLvl : mLvl + hAvg, bot: long ? mLvl - hAvg : mLvl, poc: mLvl, vol: 0, buyShare: 0.5, avgBuy: NaN, avgSell: NaN, r0: 0, r1: 0 };
      const cx: PPContext = { node, side: long ? 'long' : 'short', stepIn: long ? [mLvl - dp, mLvl] : [mLvl, mLvl + dp], getOut: [node.bot, node.top], next: NaN };
      const evs = scanEvents(d, i, Math.min(n - 1, i + step - 1 + o.defendBars), cx, o.defendBars, 0, o.confirm);
      if (!evs.length || evs[0].at >= i + step) continue;
      for (const e of evs) {
        const key = `C${e.type}|${e.at}|${e.side}`;
        if (seen.has(key)) continue;
        seen.add(key);
        if (e.type === 'TEST_STEP_IN') st.ctrlTests++;
        else if (e.type === 'DEFENDED') st.ctrlDefended++;
      }
    }
  }
  st.events.sort((x, y) => x.at - y.at);
  return st;
}

export function optsOf(p: Inputs): PPOpts {
  return {
    mode: S(p, 'mode') as PPOpts['mode'],
    lookback: Math.max(20, N(p, 'lookback')),
    rows: N(p, 'rows'),
    smooth: N(p, 'smooth'),
    hvnPct: N(p, 'hvnPct') / 100,
    lvnPct: N(p, 'lvnPct') / 100,
    mergeRows: N(p, 'mergeRows'),
    splitPct: N(p, 'splitPct') / 100,
    depthPct: N(p, 'depthPct'),
    depthAtr: S(p, 'depthMode') === '× ATR' ? N(p, 'depthAtr') : 0,
    defendBars: N(p, 'defendBars'),
    runBars: N(p, 'runBars'),
    evalBars: N(p, 'evalBars'),
    confirm: (S(p, 'confirm') || 'Close back') as PPConfirm,
    step: 10,
    swingLen: 10,
  };
}

const EV_CODE: Record<PPEventType, number> = { TEST_STEP_IN: 1, DEFENDED: 2, BREAK_GET_OUT: 3, AIR_POCKET_RUN: 4 };

export const POSITIONS_PROFILE: IndicatorDef = {
  id: 'positionsprofile',
  name: 'Positions Profile — where they step in / where they have to get out',
  short: 'Positions',
  category: 'Volume',
  placement: 'overlay',
  drawAfter: 'positions',
  doc:
    'Volume profile read as positions: wide nodes = a lot of positions, thin gaps = almost nobody. With price above a node its buyers are winning and its sellers trapped — on a pull-back both buy ("they step in", top band). A close below the node puts those buyers underwater and their exit is a sell through the thin area ("they have to get out", bottom band; air pocket to the next node). Mirror for a node above price. The buy/sell split uses real delta when the feed has it, else an estimate from where each bar closed. Built from closed bars only; "Visible range" follows your scrolling. History counts, out of sample, how often a test of the step-in band defended vs broke, with a 95 % interval, and compares it with the same rules at the middle of thin gaps (two-proportion z): "✓ significant" only when nodes really held more often than thin areas on this market. Context, not a prediction — not advice.',
  inputs: [
    sel('mode', 'Range', 'Fixed lookback', ['Fixed lookback', 'Day (UTC)', 'Auto swing', 'Visible range']),
    int('lookback', 'Lookback bars (fixed mode)', 300, 20, 5000),
    int('rows', 'Rows', 60, 10, 200),
    int('smooth', 'Smoothing (rows)', 3, 1, 9),
    // 35 % (not 50 %): on trending ranges one giant node otherwise swallows the threshold and the others vanish.
    flt('hvnPct', 'Wide node: row ≥ % of max', 35, 5, 95, 1),
    flt('lvnPct', 'Thin gap: mean ≤ % of max', 25, 1, 60, 1),
    int('mergeRows', 'Merge nodes closer than (rows)', 1, 0, 10),
    flt('splitPct', 'Split a node at a valley ≤ % of its peaks', 60, 0, 95, 1),
    sel('depthMode', 'Band depth', '% of node', ['% of node', '× ATR']),
    flt('depthPct', 'Band depth % of node', 20, 5, 50, 1),
    flt('depthAtr', 'Band depth × ATR', 0.25, 0.05, 3, 0.05),
    int('defendBars', 'Defend within (bars)', 3, 1, 20),
    sel('confirm', 'Defended needs', 'Close back', ['Close back', 'Candle', 'Delta']),
    int('runBars', 'Air-pocket run within (bars)', 50, 5, 500),
    int('evalBars', 'History bars measured', 3000, 200, 20000),
    int('recent', 'Live: "just entered" = last N bars', 10, 1, 200),
    sel('style', 'Profile style', 'People', ['People', 'Bars']),
    flt('widthPct', 'Profile width % of chart', 24, 8, 50, 1),
    bool('showAbove', 'Also show the node above price', true),
    bool('arrows', 'Projection paths (bounce / break)', true),
    bool('dash', 'Dashboard', true),
    bool('boxes', 'Trade setups (long / short boxes)', true),
    bool('setPoc', 'Setup: bounce at "a lot of positions" (POC)', true),
    bool('setDef', 'Setup: bounce at the step-in band', true),
    bool('setBreak', 'Setup: break into the air pocket', true),
    bool('onlyProven', 'Only draw setups with a proven record', false),
    flt('rr', 'Bounce reward : risk', 1.5, 0.5, 5, 0.1),
    flt('breakMinRr', 'Break: skip when the next node is < R away', 1, 0.3, 5, 0.1),
    flt('stopAtr', 'Box stop beyond the band × ATR', 0.1, 0, 2, 0.05),
    int('boxBars', 'Box closes as a loss after (bars)', 120, 10, 2000),
    int('maxBoxes', 'Draw only the last N boxes', 20, 1, 500),
    sel('direction', 'Trade direction', DIR_NAME[0], DIR_NAME),
    flt('cost', 'Cost per trade (spread + fees, in price)', 0, 0, 1000, 0.01),
    bool('perf', 'Performance panel', true),
  ],
  outputs: [
    { id: 'defLong', title: 'Defended (buyers stepped in)', kind: 'dots', color: '#5b9bd5' },
    { id: 'brkLong', title: 'Broke (buyers have to get out)', kind: 'dots', color: '#e5484d' },
    { id: 'defShort', title: 'Defended (sellers stepped in)', kind: 'dots', color: '#f5a623' },
    { id: 'brkShort', title: 'Broke (sellers have to get out)', kind: 'dots', color: '#26a69a' },
  ],
  compute(d: Ohlcv, p: Inputs): SeriesOut {
    const n = d.close.length;
    const o = optsOf(p);
    const out: SeriesOut = { defLong: NaNs(n), brkLong: NaNs(n), defShort: NaNs(n), brkShort: NaNs(n) };
    if (n < 30) return out;
    const a = atr(d, 14);
    const st = walkHistory(d, o, a);
    let last: PPEvent | undefined;
    for (const e of st.events) {
      const i = e.at;
      if (e.type === 'DEFENDED') (e.side === 'long' ? out.defLong : out.defShort)[i] = e.side === 'long' ? d.low[i] - 0.3 * (a[i] || 0) : d.high[i] + 0.3 * (a[i] || 0);
      if (e.type === 'BREAK_GET_OUT') (e.side === 'long' ? out.brkLong : out.brkShort)[i] = e.side === 'long' ? d.high[i] + 0.3 * (a[i] || 0) : d.low[i] - 0.3 * (a[i] || 0);
      if (e.type !== 'TEST_STEP_IN') last = e;
    }
    out._stats = [st.tests, st.defended, st.breaks, st.runs, st.runBarsSum, st.runAtrSum, st.ctrlTests, st.ctrlDefended];
    out._last = last ? [EV_CODE[last.type], last.at, last.side === 'long' ? 1 : -1] : [];
    out._atr = [a[n - 2] ?? NaN];
    // Trade setups (bounce at POC, bounce at the step-in band, break into the air pocket), each with its own
    // out-of-sample record, plus the POC box taken every `step` bars as a control.
    const rr = Math.max(0.1, N(p, 'rr') || 1.5);
    const boxBars = Math.max(1, N(p, 'boxBars') || 120);
    const sAtr = Math.max(0, N(p, 'stopAtr') || 0);
    const tr: PPTrade[] = [];
    if (p.setPoc !== false) tr.push(...boxTrades(d, pocEvents(d, o, a), a, rr, sAtr, boxBars, 0));
    if (p.setDef !== false) tr.push(...boxTrades(d, st.events, a, rr, sAtr, boxBars, 1));
    if (p.setBreak !== false) tr.push(...breakTrades(d, st.events, a, sAtr, boxBars, Math.max(0.1, N(p, 'breakMinRr') || 1)));
    // Earliest first; on the same bar breaks, then POC, then band. Then one position at a time, as an account would trade.
    tr.sort((x, y) => x.at - y.at || [1, 2, 0][x.kind] - [1, 2, 0][y.kind]);
    // Every direction is walked on the real bars and kept one at a time on its own, so the three records compare fairly.
    const cost = Math.max(0, N(p, 'cost') || 0);
    const dirIdx = Math.max(0, DIR_NAME.indexOf(String(p.direction ?? DIR_NAME[0]))) as PPDir;
    const byDir = [oneAtATime(tr), oneAtATime(flipTrades(d, tr, boxBars, false)), oneAtATime(flipTrades(d, tr, boxBars, true))];
    out._perf = [];
    byDir.forEach((list, k) => {
      const pf = perfOf(list, cost);
      out._perf.push(pf.n, pf.wins, pf.sumR, pf.sumR2, pf.grossWin, pf.grossLoss, pf.maxDD, pf.longN, pf.longW, pf.shortN, pf.shortW);
      out['_eq' + k] = pf.equity;
    });
    out._perf.push(dirIdx, cost);
    const base = boxBaseline(d, byDir[0].filter((t) => t.kind === 0), Math.max(o.lookback + 1, n - 1 - o.evalBars), o.step, rr, boxBars);
    tr.length = 0;
    tr.push(...byDir[dirIdx]);
    out._boxes = [];
    for (const t of tr) out._boxes.push(t.side === 'long' ? 1 : -1, t.at, t.entry, t.stop, t.target, t.end, t.result === 'win' ? 1 : t.result === 'loss' ? -1 : 0, t.kind, t.rr);
    out._setStats = [];
    for (const k of [0, 1, 2] as PPKind[]) {
      const ss = setupStats(tr, k, cost);
      out._setStats.push(ss.n, ss.wins, ss.sumR, ss.sumR2);
    }
    out._setStats.push(base.n, base.wins, rr);
    return out;
  },
};

/** Reads the dashboard's last-event code back. */
export const EV_NAME = ['', 'TEST', 'DEFENDED', 'BREAK_GET_OUT', 'AIR_POCKET_RUN'];

registerIndicators([POSITIONS_PROFILE]);
