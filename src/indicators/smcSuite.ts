/**
 * SMC Suite: port of the user's Pine v6 script "Smart Money Concepts Suite". BOS / CHoCH of a long and a short swing
 * length, order blocks at swing breaks, fair-value gaps, balanced price ranges, equal highs / lows, sweeps, premium and
 * discount, previous period levels. Marks only, no trades.
 * Two fixes: the script looks for a balanced range on one bar, where a bullish and a bearish gap cannot both exist, so it
 * never shows; here it is the overlap of a new gap with an open opposite one. And a zone can be used up from the bar after
 * it forms, not on that bar itself. Closed bars only. Pure and DOM-free.
 */
import { type Bar, pivotAt, type Signal } from './barTools';
import { atr, sma } from './library';

export interface SmcParams {
  swing: number;
  inner: number;
  look: number;
  blocks: number;
  obBy: 'Wick' | 'Close';
  minGap: number;
  gapBy: 'Wick' | 'Close';
  equal: number;
}
export const SMC_DEFAULTS: SmcParams = { swing: 50, inner: 5, look: 15, blocks: 6, obBy: 'Wick', minGap: 0.1, gapBy: 'Close', equal: 0.1 };
export interface SmcBreak extends Signal {
  p: number;
  choch: boolean;
}
export interface SmcZone extends Signal {
  /** First bar of the box; `i` = the bar it was known. */
  from: number;
  top: number;
  bot: number;
  /** Relative volume of the block's candle. */
  rel: number;
  end?: number;
}
export interface SmcResult {
  trend: Array<1 | -1 | 0>;
  swing: SmcBreak[];
  inner: SmcBreak[];
  blocks: SmcZone[];
  gaps: SmcZone[];
  bpr: Array<{ i: number; top: number; bot: number }>;
  /** side 1 = highs. */
  equal: Array<{ i: number; a: number; b: number; pa: number; pb: number; side: 1 | -1 }>;
  sweeps: Signal[];
  /** Range for premium / discount, as of its last pivot. */
  pd?: { from: number; hi: number; lo: number };
}

/** Closes beyond the last confirmed pivot, once per pivot. */
class Breaks {
  hi = NaN;
  lo = NaN;
  hiAt = 0;
  loAt = 0;
  trend: 1 | -1 | 0 = 0;
  private open = { 1: false, [-1]: false };
  constructor(private h: readonly number[], private l: readonly number[], private len: number) {}
  step(i: number, c: number): { ph: number; pl: number; brk?: SmcBreak } {
    const ph = pivotAt(this.h, i, this.len, 1), pl = pivotAt(this.l, i, this.len, -1);
    if (Number.isFinite(ph)) [this.hi, this.hiAt, this.open[1]] = [ph, i - this.len, true];
    if (Number.isFinite(pl)) [this.lo, this.loAt, this.open[-1]] = [pl, i - this.len, true];
    let brk: SmcBreak | undefined;
    for (const dir of [1, -1] as const) {
      const p = dir === 1 ? this.hi : this.lo;
      if (!this.open[dir] || !((c - p) * dir > 0)) continue;
      this.open[dir] = false;
      brk = { i, dir, p, choch: this.trend === -dir };
      this.trend = dir;
    }
    return { ph, pl, brk };
  }
}

export function runSmcSuite(b: readonly Bar[], p: SmcParams): SmcResult {
  const h = b.map((x) => x.h), l = b.map((x) => x.l), v = b.map((x) => x.v);
  const a = atr({ open: b.map((x) => x.o), high: h, low: l, close: b.map((x) => x.c), volume: [], delta: [], time: [] }, 14);
  const avg = sma(v, 20);
  const out: SmcResult = { trend: [], swing: [], inner: [], blocks: [], gaps: [], bpr: [], equal: [], sweeps: [] };
  const sw = new Breaks(h, l, p.swing), inn = new Breaks(h, l, p.inner);
  let blocks: SmcZone[] = [], gaps: SmcZone[] = [];
  /** Closes the zones this bar reaches; `far` = the side of the zone away from price counts. */
  const use = (list: SmcZone[], i: number, by: 'Wick' | 'Close', far: boolean) =>
    list.filter((z) => {
      const x = b[i];
      const px = by === 'Close' ? x.c : z.dir === 1 ? x.l : x.h;
      const edge = (z.dir === 1) !== far ? z.top : z.bot;
      if ((px - edge) * z.dir > 0) return true;
      z.end = i;
      return false;
    });
  for (let i = 0; i < b.length; i++) {
    const x = b[i];
    blocks = use(blocks, i, p.obBy, false);
    gaps = use(gaps, i, p.gapBy, true);
    const old = { hi: sw.hi, lo: sw.lo, hiAt: sw.hiAt, loAt: sw.loAt };
    const { ph, pl, brk } = sw.step(i, x.c);
    const q = inn.step(i, x.c).brk;
    if (q) out.inner.push(q);
    out.trend.push(sw.trend);
    if (brk) {
      out.swing.push(brk);
      for (let k = i - 1; k >= Math.max(0, i - p.look); k--) {
        if (!((b[k].c - b[k].o) * brk.dir < 0)) continue;
        const z: SmcZone = { i, dir: brk.dir, from: k, top: h[k], bot: l[k], rel: avg[k] > 0 ? v[k] / avg[k] : 1 };
        const same = blocks.filter((y) => y.dir === z.dir);
        if (same.length >= p.blocks) {
          blocks = blocks.filter((y) => y !== same[0]);
          out.blocks = out.blocks.filter((y) => y !== same[0]);
        }
        blocks.push(z);
        out.blocks.push(z);
        break;
      }
    }
    for (const [side, px, was, at] of [[1, ph, old.hi, old.hiAt], [-1, pl, old.lo, old.loAt]] as const) if (Math.abs(px - was) <= a[i] * p.equal) out.equal.push({ i, a: at, b: i - p.swing, pa: was, pb: px, side });
    if ((Number.isFinite(ph) || Number.isFinite(pl)) && sw.hi > sw.lo) out.pd = { from: i - p.swing, hi: sw.hi, lo: sw.lo };
    if (x.l < sw.lo && x.c > sw.lo) out.sweeps.push({ i, dir: 1 });
    if (x.h > sw.hi && x.c < sw.hi) out.sweeps.push({ i, dir: -1 });
    if (i < 2) continue;
    const dir = x.l - h[i - 2] > a[i] * p.minGap ? 1 : l[i - 2] - x.h > a[i] * p.minGap ? -1 : 0;
    if (!dir) continue;
    const z: SmcZone = { i, dir, from: i - 2, top: dir === 1 ? x.l : l[i - 2], bot: dir === 1 ? h[i - 2] : x.h, rel: 1 };
    const over = gaps.filter((y) => y.dir !== dir && Math.min(y.top, z.top) > Math.max(y.bot, z.bot)).pop();
    if (over) out.bpr.push({ i, top: Math.min(over.top, z.top), bot: Math.max(over.bot, z.bot) });
    gaps.push(z);
    out.gaps.push(z);
  }
  return out;
}

/** High and low of the last complete month (`months` 1) or quarter (3) before `now`, from daily candles. */
export function lastMonths(daily: readonly Bar[], months: number, now: number): { from: number; hi: number; lo: number } | undefined {
  // Half a day later: some feeds date a day by the evening before.
  const key = (t: number) => {
    const d = new Date(t + 43_200_000);
    return Math.floor((d.getUTCFullYear() * 12 + d.getUTCMonth()) / months);
  };
  const want = key(now) - 1;
  const list = daily.filter((x) => key(x.t) === want);
  if (!list.length || key(daily[0].t) >= want) return undefined;
  return { from: list[list.length - 1].t + 86_400_000, hi: Math.max(...list.map((x) => x.h)), lo: Math.min(...list.map((x) => x.l)) };
}
