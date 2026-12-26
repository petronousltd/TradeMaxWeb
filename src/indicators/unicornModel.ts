/**
 * Unicorn Model: a breaker block that overlaps a fair value gap (FVG), after a sweep of a higher-timeframe (HTF)
 * candle. An own build from a published description; the geometry was measured in its pictures. Bullish:
 *
 *  1. Point 2 = a swing high (`zigzag` bars each side); point 1 = the lowest low between the swing high before and it.
 *  2. Point 3 = the lowest low after point 2. It goes below point 1 and takes the low of one of the last HTF candles (C1).
 *  3. A close above point 2 = the break. Breaker = point 1 to point 2.
 *  4. The newest FVG of the up move that overlaps the breaker, up to the bar after the break (the gap of the breaking
 *     candle is only complete then). That bar's close forms the model; the overlap is the unicorn. Point 4 = the high.
 *  Standard deviations: 0 = point 2, 1 = the body (or wick) of the bar at point 3, −n = n such distances above.
 *  Liquidity: highs of older HTF candles that nothing has taken, from near to far.
 *  Success = the target was reached, invalidated = point 3 broke first. Bearish = mirrored.
 *  Order (own rules; the description has none): a limit in the overlap, stop beyond point 3 or the breaker.
 *
 * Closed bars only; a formed model never changes. Pure and DOM-free.
 */
import { DAY, HOUR, MIN, TF_MONTH, TF_WEEK } from '../core/timeframes';
import { type AmdCandle, amdCandles, type AmdDay } from './amdModel';
import { type Bar, inHours, pivotAt, type Trade } from './barTools';
import { atr } from './library';

type Dir = 1 | -1;
/** Killzones and macro windows, New York time. */
export const UNI_ZONES = { asia: '2000-0000', london: '0200-0500', nyam: '0930-1100', lunch: '1200-1300', nypm: '1330-1600' } as const;
export type UniZone = keyof typeof UNI_ZONES;
export const UNI_MACROS = ['0233-0300', '0403-0430', '0850-0910', '0950-1010', '1050-1110', '1150-1210', '1310-1340', '1515-1545'] as const;
/** The published pairs, chart → HTF. */
const PAIRS: ReadonlyArray<readonly [number, number]> = [
  [15_000, 5 * MIN], [MIN, 15 * MIN], [2 * MIN, 20 * MIN], [3 * MIN, 30 * MIN], [5 * MIN, HOUR], [15 * MIN, 4 * HOUR], [30 * MIN, 12 * HOUR], [HOUR, DAY], [2 * HOUR, 2 * DAY], [3 * HOUR, 3 * DAY], [4 * HOUR, TF_WEEK],
  [8 * HOUR, 2 * TF_WEEK], [12 * HOUR, 3 * TF_WEEK], [DAY, TF_MONTH], [2 * DAY, 2 * TF_MONTH], [TF_WEEK, 3 * TF_MONTH], [2 * TF_WEEK, 6 * TF_MONTH], [TF_MONTH, 12 * TF_MONTH],
];
/** The HTF of a chart timeframe; one between two pairs takes the next higher. */
export const pairOf = (tf: number): number => (PAIRS.find(([a]) => a >= tf) ?? PAIRS[PAIRS.length - 1])[1];

export interface UniParams extends Record<UniZone, boolean> {
  /** 0 = the published pair of the chart's timeframe. */
  htf: number;
  day: 'auto' | AmdDay;
  bias: 'both' | 'bull' | 'bear';
  zigzag: number;
  /** HTF candles from C1 to the formation, both included. */
  length: number;
  /** Gaps used: FVG, or also an opposite gap that price closed through (IFVG). */
  gaps: 'fvg' | 'both';
  /** Only with an HTF FVG at the sweep. */
  needHtf: boolean;
  custom: boolean;
  hours: string;
  macros: boolean;
  anchor: 'body' | 'wick';
  d1: number;
  d2: number;
  d3: number;
  d4: number;
  entry: 'edge' | 'mid' | 'market';
  stopAt: 'sweep' | 'breaker';
  /** Room beyond the stop level, × ATR 14. */
  pad: number;
  target: 'd1' | 'd2' | 'd3' | 'd4' | 'liq' | 'rr';
  rr: number;
  minRr: number;
  /** HTF candles after the formation in which the order can fill. */
  valid: number;
}
export const UNI_DEFAULTS: UniParams = {
  htf: 0, day: 'auto', bias: 'both', zigzag: 5, length: 4, gaps: 'fvg', needHtf: false, asia: false, london: false, nyam: false, lunch: false, nypm: false, custom: false, hours: '0700-1000', macros: false,
  anchor: 'body', d1: 1, d2: 2, d3: 2.5, d4: 4, entry: 'edge', stopAt: 'sweep', pad: 0.1, target: 'd3', rr: 2, minRr: 0, valid: 3,
};
export const uniHtf = (p: Pick<UniParams, 'htf'>, tf: number): number => p.htf || pairOf(tf);
export const uniDay = (p: Pick<UniParams, 'day'>, weekend: boolean): AmdDay => (p.day === 'auto' ? (weekend ? 'utc' : 'ny18') : p.day);
export const uniProblem = (tf: number, htf: number): string => (htf >= tf * 4 ? '' : 'the higher timeframe must be at least 4 chart candles long');

export interface UniGap {
  kind: 'FVG' | 'IFVG';
  /** Third candle of the gap (chart bar, or HTF candle). */
  k: number;
  hi: number;
  lo: number;
}
export interface UniSweep {
  p: number;
  /** Bar that made the level. */
  from: number;
  /** Index of C1, and the number of the candle that swept it (2 = C2). */
  c1: number;
  label: number;
  /** The low (high) of a second, older HTF candle taken in the same run. */
  twice?: { p: number; from: number };
}
export interface UniModel {
  dir: Dir;
  p1: number;
  p2: number;
  p3: number;
  /** Highest (lowest) point of the last leg; follows the swing until it is confirmed. */
  p4: number;
  /** Bar whose close formed it, and the bar of the break. */
  i: number;
  brk: number;
  /** Prices of points 1, 2 and 3. */
  a: number;
  b: number;
  c: number;
  gap: UniGap;
  /** Overlap of breaker and gap. */
  hi: number;
  lo: number;
  sweep: UniSweep;
  htfGap?: UniGap;
  /** Price of deviation 1. */
  one: number;
  liq: Array<{ p: number; from: number; taken?: number }>;
  status: 'open' | 'success' | 'invalid';
  doneI?: number;
  /** What the order aims at (also decides success). */
  target: number;
  order?: { entry: number; stop: number; target: number; fillI?: number; cancelI?: number };
}
/** Price of deviation −n. */
export const deviation = (m: Pick<UniModel, 'b' | 'one'>, n: number): number => m.b + n * (m.b - m.one);
export interface UniTrade extends Trade {
  model: UniModel;
}
/** Sweep done, break still missing. */
export interface UniForming {
  dir: Dir;
  p1: number;
  p2: number;
  p3: number;
  /** Close beyond this breaks. */
  level: number;
  sweep: UniSweep;
}
export interface UniResult {
  /** HTF candles, real prices. */
  candles: AmdCandle[];
  models: UniModel[];
  trades: UniTrade[];
  forming: UniForming[];
  /** HTF sweeps of finished candles without a model. */
  failed: Array<{ dir: Dir; p: number; from: number; i: number; to: number }>;
}

/** Newest FVG (or, when asked, inverted gap) of the up move from e to i that overlaps lo..hi. */
function gapOf(x: readonly Bar[], p2: number, e: number, i: number, lo: number, hi: number, both: boolean): UniGap | undefined {
  let out: UniGap | undefined;
  const take = (g: UniGap, at: number) => {
    if (Math.min(g.hi, hi) > Math.max(g.lo, lo) && (!out || at >= out.k)) out = { ...g };
  };
  if (both)
    for (let k = Math.max(p2, 2); k <= e; k++) {
      if (!(x[k - 2].l > x[k].h)) continue;
      // Inverted by the first close above it after the low.
      const at = x.slice(e, i + 1).findIndex((q) => q.c > x[k - 2].l);
      if (at >= 0) take({ kind: 'IFVG', k, hi: x[k - 2].l, lo: x[k].h }, k);
    }
  for (let k = Math.max(e + 1, 2); k <= i; k++) if (x[k].l > x[k - 2].h) take({ kind: 'FVG', k, hi: x[k].l, lo: x[k - 2].h }, k);
  return out;
}

/** Bullish models of these bars (bearish ones come in mirrored). */
function scan(x: readonly Bar[], K: readonly AmdCandle[], kOf: readonly number[], p: UniParams): { models: UniModel[]; forming: UniForming[] } {
  const highs = x.map((q) => q.h), models: UniModel[] = [];
  let cand: Array<{ p1: number; p2: number; p3: number; brk?: number }> = [], before = -1;
  const lowest = (from: number, to: number) => {
    let m = from;
    for (let k = from + 1; k <= to; k++) if (x[k].l < x[m].l) m = k;
    return m;
  };
  const sweepOf = (q: { p2: number; p3: number }, i: number): UniSweep | undefined => {
    const n = kOf[q.p3], low = x[q.p3].l;
    let run = Infinity, hit: UniSweep | undefined;
    // Lowest low between the end of an HTF candle and point 2: a level below it was still untouched.
    for (let m = n - 1, k = q.p2; m >= 0 && m > n - p.length - 1; m--) {
      for (; k > K[m].to; k--) run = Math.min(run, x[k].l);
      if (K[m].cut || K[m].l > run || K[m].l <= low || K[m].l >= x[q.p2].h) continue;
      if (hit) {
        if (K[m].l < hit.p) return { ...hit, twice: { p: K[m].l, from: K[m].iLo } };
      } else if (kOf[i] - m + 1 <= p.length) hit = { p: K[m].l, from: K[m].iLo, c1: m, label: n - m + 1 };
      else return undefined;
    }
    return hit;
  };
  for (let i = 1; i < x.length; i++) {
    const j = i - p.zigzag;
    if (!Number.isNaN(pivotAt(highs, i, p.zigzag, 1)) && j - before > 1) {
      if (before >= 0) cand = [...cand, { p1: lowest(before + 1, j - 1), p2: j, p3: lowest(j + 1, i) }].slice(-8);
      before = j;
    }
    const keep: typeof cand = [];
    // Newest swing first: when one move breaks several, the last one is the breaker.
    for (const q of [...cand].reverse()) {
      if (x[i].l < x[q.p3].l) [q.p3, q.brk] = [i, undefined];
      const a = x[q.p1].l, b = x[q.p2].h, c = x[q.p3].l;
      if (q.brk === undefined && x[i].c > b) q.brk = i;
      if (q.brk === undefined) {
        keep.push(q);
        continue;
      }
      if (c >= a) continue;
      if (i === q.brk) {
        keep.push(q);
        continue;
      }
      const gap = gapOf(x, q.p2, q.p3, i, a, b, p.gaps === 'both'), sweep = gap && sweepOf(q, i);
      if (!gap || !sweep) continue;
      if (models.some((m) => m.p3 === q.p3)) continue;
      models.push({
        dir: 1, p1: q.p1, p2: q.p2, p3: q.p3, p4: i, i, brk: q.brk, a, b, c, gap, hi: Math.min(gap.hi, b), lo: Math.max(gap.lo, a), sweep,
        one: p.anchor === 'body' ? Math.min(x[q.p3].o, x[q.p3].c) : c, liq: [], status: 'open', target: NaN,
      });
    }
    cand = keep.reverse();
  }
  for (const m of models) {
    // Point 4: the high up to the formation, then later ones until `zigzag` bars pass without one.
    let at = m.p3;
    for (let k = m.p3; k < x.length && (k <= m.i || k <= at + p.zigzag); k++) if (x[k].h > x[at].h) at = k;
    m.p4 = at;
    const n = kOf[m.p3];
    for (let q = n - 1; q >= 2 && !m.htfGap; q--) {
      if (K[q - 2].cut || !(K[q].l > K[q - 2].h) || m.c > K[q].l) continue;
      if (K.slice(q + 1, n).every((k) => k.c >= K[q - 2].h)) m.htfGap = { kind: 'FVG', k: q, hi: K[q].l, lo: K[q - 2].h };
    }
    let run = -Infinity;
    for (let k = K[m.sweep.c1].from; k <= m.i; k++) run = Math.max(run, x[k].h);
    for (let q = m.sweep.c1 - 1; q >= 0 && m.liq.length < 3; q--) {
      if (K[q].h > run && !K[q].cut) {
        const taken = x.findIndex((y, k) => k > m.i && y.h >= K[q].h);
        m.liq.push({ p: K[q].h, from: K[q].iHi, taken: taken < 0 ? undefined : taken });
      }
      run = Math.max(run, K[q].h);
    }
  }
  const li = x.length - 1, forming: UniForming[] = [];
  for (const q of cand) {
    if (x[q.p3].l >= x[q.p1].l || models.some((m) => m.p3 === q.p3)) continue;
    const sweep = sweepOf(q, li);
    if (sweep) forming.push({ dir: 1, p1: q.p1, p2: q.p2, p3: q.p3, level: x[q.p2].h, sweep });
  }
  return { models, forming: forming.slice(-1) };
}

const flip = (b: readonly Bar[]): Bar[] => b.map((q) => ({ ...q, o: -q.o, h: -q.l, l: -q.h, c: -q.c }));
const turnGap = (g: UniGap): UniGap => ({ ...g, hi: -g.lo, lo: -g.hi });
const turnSweep = (s: UniSweep): UniSweep => ({ ...s, p: -s.p, twice: s.twice && { ...s.twice, p: -s.twice.p } });

export function runUnicornModel(b: readonly Bar[], tfMs: number, p: UniParams, weekend: boolean): UniResult {
  const htf = uniHtf(p, tfMs), day = uniDay(p, weekend), res: UniResult = { candles: [], models: [], trades: [], forming: [], failed: [] };
  if (uniProblem(tfMs, htf) || !b.length) return res;
  const K = (res.candles = amdCandles(b, tfMs, htf, day, weekend)), kOf = K.flatMap((k, n) => new Array<number>(k.to - k.from + 1).fill(n));
  const a = atr({ open: b.map((x) => x.o), high: b.map((x) => x.h), low: b.map((x) => x.l), close: b.map((x) => x.c), volume: [], delta: [], time: [] }, 14);
  const windows = [...(Object.keys(UNI_ZONES) as UniZone[]).filter((z) => p[z]).map((z) => UNI_ZONES[z]), ...(p.custom ? [p.hours] : [])].map(inHours), macros = UNI_MACROS.map(inHours);
  const allowed = (m: UniModel) => (p.bias === 'both' || m.dir === (p.bias === 'bull' ? 1 : -1)) && (!windows.length || windows.some((w) => w(b[m.i].t))) && (!p.macros || macros.some((w) => w(b[m.i].t))) && (!p.needHtf || !!m.htfGap);
  const up = p.bias === 'bear' ? undefined : scan(b, K, kOf, p);
  const down = p.bias === 'bull' ? undefined : (() => {
    const x = flip(b);
    return scan(x, amdCandles(x, tfMs, htf, day, weekend), kOf, p);
  })();
  res.forming = [...(up?.forming ?? []), ...(down?.forming ?? []).map((q): UniForming => ({ ...q, dir: -1, level: -q.level, sweep: turnSweep(q.sweep) }))];
  const turned = (down?.models ?? []).map((m): UniModel => ({
    ...m, dir: -1, a: -m.a, b: -m.b, c: -m.c, gap: turnGap(m.gap), hi: -m.lo, lo: -m.hi, sweep: turnSweep(m.sweep), htfGap: m.htfGap && turnGap(m.htfGap), one: -m.one, liq: m.liq.map((q) => ({ ...q, p: -q.p })),
  }));
  const all = [...(up?.models ?? []), ...turned].sort((x, y) => x.i - y.i || y.p3 - x.p3);
  res.models = all.filter(allowed);

  for (const m of res.models) {
    const d = m.dir, near = d === 1 ? m.hi : m.lo, entry = p.entry === 'market' ? b[m.i].c : p.entry === 'mid' ? (m.hi + m.lo) / 2 : near;
    const stop = (p.stopAt === 'sweep' ? m.c : m.a) - d * p.pad * (a[m.i] || 0), risk = (entry - stop) * d;
    m.target = p.target === 'rr' ? entry + d * risk * p.rr : p.target === 'liq' ? (m.liq[0]?.p ?? deviation(m, p.d3)) : deviation(m, p[p.target]);
    for (let k = m.i + 1; k < b.length && m.status === 'open'; k++) {
      if (d === 1 ? b[k].l < m.c : b[k].h > m.c) [m.status, m.doneI] = ['invalid', k];
      else if (d === 1 ? b[k].h >= m.target : b[k].l <= m.target) [m.status, m.doneI] = ['success', k];
    }
    const gain = (m.target - entry) * d;
    // Already at the target when it formed: nothing left to order.
    if (risk > 0 && gain > 0 && gain / risk >= p.minRr && (m.target - b[m.i].c) * d > 0) m.order = { entry, stop, target: m.target };
  }

  // One position at a time; a newer model replaces an order that still waits.
  let busy = -1;
  res.models.forEach((m, n) => {
    const o = m.order, d = m.dir;
    if (!o) return;
    if (m.i < busy) {
      m.order = undefined;
      return;
    }
    const next = res.models.slice(n + 1).find((q) => q.order)?.i ?? Infinity;
    if (p.entry === 'market') o.fillI = m.i;
    else
      for (let k = m.i + 1; k < b.length; k++) {
        if (d === 1 ? b[k].l <= o.entry : b[k].h >= o.entry) o.fillI = k;
        else if ((d === 1 ? b[k].h >= o.target : b[k].l <= o.target) || kOf[k] > kOf[m.i] + p.valid || k >= next) o.cancelI = k;
        else continue;
        break;
      }
    if (o.fillI === undefined) return;
    const t: UniTrade = { i: o.fillI, dir: d, entry: o.entry, stop: o.stop, target: o.target, model: m }, risk = Math.abs(o.entry - o.stop);
    res.trades.push(t);
    busy = Infinity;
    // The bar that fills a limit can still reach the stop; its high says nothing about what came after the fill.
    for (let k = p.entry === 'market' ? m.i + 1 : o.fillI; k < b.length; k++) {
      if (d === 1 ? b[k].l <= o.stop : b[k].h >= o.stop) Object.assign(t, { exitI: k, win: false, r: -1 });
      else if (k > o.fillI && (d === 1 ? b[k].h >= o.target : b[k].l <= o.target)) Object.assign(t, { exitI: k, win: true, r: Math.abs(o.target - o.entry) / risk });
      else continue;
      busy = k;
      break;
    }
  });

  for (const k of K)
    if (k.closed)
      for (const s of k.sweeps) if (!all.some((m) => m.dir === s.dir && m.p3 >= s.i && m.p3 <= k.to)) res.failed.push({ dir: s.dir, p: s.p, from: s.from, i: s.i, to: k.to });
  return res;
}

/** Bias of the last finished HTF candle: closed beyond the one before, or swept it and came back. */
export function htfBias(K: readonly AmdCandle[]): 1 | -1 | 0 {
  const done = K.filter((k) => k.closed), k = done[done.length - 1], q = done[done.length - 2];
  if (!q || q.cut) return 0;
  if (k.c > q.h) return 1;
  if (k.c < q.l) return -1;
  const low = k.l < q.l, high = k.h > q.h;
  return low === high ? 0 : low ? 1 : -1;
}
