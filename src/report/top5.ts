/**
 * Top 5 tools and assets: which tool did best on which market, and could that be luck? Pure maths, no DOM, no network.
 *
 * Every tool is tried on every market, so some pair always looks great by chance. So:
 *  - the pick looks at the first 70 % of the period only; the last 30 % is a check the pick has not seen;
 *  - pairs are ranked by how steady the result is (t: average R per trade against its spread), not by the biggest total,
 *    which one lucky trade can make;
 *  - the luck figure counts how many pairs were tried;
 *  - tools without an idea behind them (coin flip, always long) are ranked too, but only shown as a yardstick.
 * Results are in R after the Report's own costs.
 */
import { pValueT } from './metrics';

export const PICK_PART = 0.7;
/** Closed trades a pair needs in the first part to be ranked at all, and in the last part for the check to say anything. */
export const MIN_PICK = 20;
export const MIN_CHECK = 10;
export const YARDSTICKS: ReadonlySet<string> = new Set(['coin-flip', 'always-long']);

export interface CellTrade {
  tFill: number;
  tExit: number;
  dir: 1 | -1;
  /** R after costs. */
  r: number;
}
export interface Cell {
  tool: string;
  kind: string;
  venue: string;
  symbol: string;
  tf: number;
  trades: readonly CellTrade[];
}
export interface PartStat {
  n: number;
  net: number;
  avg: number;
  /** % of trades that made money. */
  win: number;
  t: number;
  /** Deepest drop of the running total, in R. */
  dd: number;
}
export type Verdict = 'held' | 'maybe' | 'failed' | 'few';
export interface Pick extends Cell {
  pick: PartStat;
  check: PartStat;
  /** Chance (0–1) that luck alone gives a first part this good somewhere among all pairs tried. */
  luck: number;
  verdict: Verdict;
}
export interface Top5 {
  split: number;
  /** Pairs with a trade, and pairs with enough of them to rank. */
  pairs: number;
  ranked: number;
  /** The best five, best first; fewer when fewer made money. */
  top: Pick[];
  /** Each tool with its best market, best first (yardsticks included). */
  tools: Pick[];
  /** Tools whose best pair is almost the same trades as a better one: left out of `top`. */
  twins: Array<{ tool: string; of: string }>;
}

export function partStat(trades: readonly CellTrade[]): PartStat {
  const n = trades.length;
  if (!n) return { n: 0, net: 0, avg: 0, win: 0, t: 0, dd: 0 };
  const net = trades.reduce((s, x) => s + x.r, 0), avg = net / n;
  const sd = n > 1 ? Math.sqrt(trades.reduce((s, x) => s + (x.r - avg) ** 2, 0) / (n - 1)) : 0;
  let run = 0, peak = 0, dd = 0;
  for (const x of [...trades].sort((a, b) => a.tExit - b.tExit)) {
    run += x.r;
    peak = Math.max(peak, run);
    dd = Math.max(dd, peak - run);
  }
  return { n, net, avg, win: (100 * trades.filter((x) => x.r > 0).length) / n, t: sd > 0 ? (avg / sd) * Math.sqrt(n) : 0, dd };
}

/** One-sided chance of a t this high without any edge. */
export const chanceOf = (t: number, n: number): number => (n < 2 ? 1 : t >= 0 ? pValueT(t, n - 1) / 2 : 1 - pValueT(t, n - 1) / 2);
/** The same after `tries` looks (Šidák). */
export const chanceAmong = (p: number, tries: number): number => (p >= 1 ? 1 : -Math.expm1(Math.max(1, tries) * Math.log1p(-p)));

/** Same market, same side, entered within a candle of each other: more than half of the smaller list. */
function sameTrades(a: Cell, b: Cell): boolean {
  if (a.symbol !== b.symbol || a.kind !== b.kind) return false;
  const near = Math.max(a.tf, b.tf), [s, l] = a.trades.length < b.trades.length ? [a.trades, b.trades] : [b.trades, a.trades];
  const L = [...l].sort((x, y) => x.tFill - y.tFill);
  let hit = 0, j = 0;
  for (const x of [...s].sort((p, q) => p.tFill - q.tFill)) {
    while (j < L.length && L[j].tFill < x.tFill - near) j++;
    for (let k = j; k < L.length && L[k].tFill <= x.tFill + near; k++)
      if (L[k].dir === x.dir) {
        hit++;
        break;
      }
  }
  return s.length > 0 && hit > s.length / 2;
}

export function rankTop5(cells: readonly Cell[], from: number, to: number, count = 5): Top5 {
  const split = from + (to - from) * PICK_PART;
  const seen = cells.filter((c) => c.trades.length);
  // A trade that is open over the split belongs to neither part.
  const all = seen
    .map((c) => ({ c, pick: partStat(c.trades.filter((t) => t.tFill >= from && t.tExit < split)), check: partStat(c.trades.filter((t) => t.tFill >= split && t.tFill < to)) }))
    .filter((x) => x.pick.n >= MIN_PICK);
  const best = new Map<string, (typeof all)[number]>();
  for (const x of all) if (x.pick.t > (best.get(x.c.tool)?.pick.t ?? -Infinity)) best.set(x.c.tool, x);
  const tools = [...best.values()].sort((a, b) => b.pick.t - a.pick.t);
  const top: typeof tools = [], twins: Top5['twins'] = [];
  for (const x of tools) {
    if (top.length === count) break;
    if (YARDSTICKS.has(x.c.tool) || x.pick.net <= 0) continue;
    const twin = top.find((q) => sameTrades(q.c, x.c));
    if (twin) twins.push({ tool: x.c.tool, of: twin.c.tool });
    else top.push(x);
  }
  const done = (x: (typeof all)[number]): Pick => ({
    ...x.c,
    pick: x.pick,
    check: x.check,
    luck: chanceAmong(chanceOf(x.pick.t, x.pick.n), all.length),
    verdict: x.check.n < MIN_CHECK ? 'few' : x.check.net <= 0 ? 'failed' : chanceAmong(chanceOf(x.check.t, x.check.n), count) < 0.05 ? 'held' : 'maybe',
  });
  return { split, pairs: seen.length, ranked: all.length, top: top.map(done), tools: tools.map(done), twins };
}
