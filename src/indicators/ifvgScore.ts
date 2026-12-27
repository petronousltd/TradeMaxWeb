/**
 * IFVG Score: fair value gaps that price closes through (inverted gaps, IFVG) on the chart and two higher timeframes,
 * with a score for each and one order at a time.
 *
 * Our own build from a public description of such a model; no code of it was seen. Rules from that description:
 *  - A gap (3 candles) is remembered for up to 60 bars, at most 120 of them. A close beyond its far edge inverts it.
 *  - Quality 0 to 100: gap size 18, body 12 and range 12 of the candle that made it, freshness 14, distance of the close
 *    beyond the gap 18, confirming candle 16, how untouched it was 10.
 *  - Score 0 to 100: half the quality, up to 18 for a liquidity sweep, 18 for the higher timeframes, 14 for volume.
 *  - The score needed moves with the context (`needOf`). Entry at the gap edge, stop 1.5 ATR, target 3R, 20 bars to fill.
 * Our own choices, as the description gives none: how points grow inside each quality part (`FULL`), the trend rule
 * (`bias`), that liquidity and volume are read on the timeframe of the gap, and the best score wins when several gaps
 * invert at once. `FULL` was set on the published gold picture (15m, June 2026): its two 15m gaps scored 74 and 71 there
 * and 76 and 70 here, on another venue's candles. On the bar of the fill the stop counts, the target only from the next bar.
 *
 * The scores are fixed weights, no trained model and no chance of success. Closed bars only. Pure and DOM-free.
 */
import { tfBucketStart } from '../core/timeframes';
import { type Bar, htfCandles, pivotAt, type Trade } from './barTools';
import { atr } from './library';

type Dir = 1 | -1;
const MAX_GAPS = 120, MAX_AGE = 60, WING = 3, SWEEP_BARS = 20;
/** Measure (in ATR) at which a part of the quality score is full; `touches` = visits that leave nothing. */
const FULL = { size: 0.75, body: 1.25, range: 1.75, beyond: 0.5, touches: 5 };
export const IFVS_MODES = { adaptive: 0, a: 90, careful: 82, balanced: 70, loose: 55, own: 0 } as const;
export interface IfvgParams {
  chart: boolean;
  tf1: number;
  tf2: number;
  clear: number;
  minQuality: number;
  mode: keyof typeof IFVS_MODES;
  base: number;
  floor: number;
  sweep: 'dir' | 'any' | 'off';
  reject: boolean;
  needSweep: boolean;
  trend: 'both' | 'one' | 'off';
  trend1: number;
  trend2: number;
  needTrend: boolean;
  needVol: boolean;
  entry: 'line' | 'close';
  stop: number;
  rr: number;
  wait: number;
}
export const IFVS_DEFAULTS: IfvgParams = {
  chart: true, tf1: 3_600_000, tf2: 14_400_000, clear: 0, minQuality: 65, mode: 'adaptive', base: 72, floor: 55, sweep: 'dir', reject: false, needSweep: true, trend: 'both', trend1: 3_600_000, trend2: 14_400_000, needTrend: true, needVol: false,
  entry: 'line', stop: 1.5, rr: 3, wait: 20,
};
export interface IfvgCheck {
  /** Chart bar whose close confirmed it, its timeframe and side. */
  i: number;
  tf: number;
  dir: Dir;
  /** Broken edge and the other one; chart bar of the gap's last candle. */
  line: number;
  far: number;
  from: number;
  quality: number;
  /** Liquidity before it: on its own side, on any side, or none. */
  swept: 'dir' | 'any' | 'none';
  /** Trend per higher timeframe. */
  trends: Array<1 | -1 | 0>;
  /** Volume ÷ 20-bar average; NaN without volume. */
  volume: number;
  score: number;
  need: number;
  /** What is missing; empty = accepted. */
  miss: Array<'quality' | 'score' | 'sweep' | 'trend' | 'volume'>;
  /** Accepted, but a setup was already running. */
  busy?: boolean;
}
export interface IfvgSetup {
  check: IfvgCheck;
  i: number;
  dir: Dir;
  entry: number;
  stop: number;
  target: number;
  fillI?: number;
  endI?: number;
  end?: 'target' | 'stop' | 'expired';
}
export interface IfvgTrade extends Trade {
  setup: IfvgSetup;
}
export interface IfvgResult {
  checks: IfvgCheck[];
  setups: IfvgSetup[];
  trades: IfvgTrade[];
  /** Swing levels taken on the chart timeframe; dir 1 = a low (sell-side liquidity). */
  sweeps: Array<{ i: number; dir: Dir; p: number }>;
  trends: Array<1 | -1 | 0>;
}
const clamp = (v: number) => Math.max(0, Math.min(1, v));
export const gradeOf = (q: number): string => (q >= 90 ? 'A+' : q >= 80 ? 'A' : q >= 70 ? 'B+' : q >= 60 ? 'B' : 'C');
export const volumePoints = (r: number): number => (r >= 1.6 ? 14 : r >= 1.3 ? 11 : r >= 1.1 ? 8 : r >= 1 ? 4 : 0);
/** The score a gap needs. A check that is switched off (undefined) moves nothing. */
export function needOf(p: Pick<IfvgParams, 'mode' | 'base' | 'floor'>, sweep: boolean | undefined, trend: boolean | undefined, volume: number): number {
  if (p.mode !== 'adaptive') return IFVS_MODES[p.mode];
  const by = (ok: boolean | undefined) => (ok === undefined ? 0 : ok ? -4 : 7);
  return Math.max(p.floor, Math.min(95, p.base + by(sweep) + by(trend) + (volume >= 1.1 ? -2 : 4) - (volume >= 1.5 ? 2 : 0)));
}

interface Inversion {
  k: number;
  dir: Dir;
  line: number;
  far: number;
  gapK: number;
  quality: number;
}
interface Series {
  inversions: Inversion[][];
  sweeps: Array<{ k: number; dir: Dir; p: number }>;
  /** Last bar with a sweep of a low (1) and of a high (−1), per bar. */
  last: Array<Record<Dir, number>>;
  bias: Array<1 | -1 | 0>;
  volume: number[];
}
/** Gaps, sweeps, trend and volume of one timeframe. */
function readSeries(b: readonly Bar[], p: Pick<IfvgParams, 'clear' | 'reject'>): Series {
  const A = atr({ open: b.map((x) => x.o), high: b.map((x) => x.h), low: b.map((x) => x.l), close: b.map((x) => x.c), volume: [], delta: [], time: [] }, 14), highs = b.map((x) => x.h), lows = b.map((x) => x.l);
  const out: Series = { inversions: [], sweeps: [], last: [], bias: [], volume: [] };
  let gaps: Array<{ dir: Dir; hi: number; lo: number; k: number; base: number; touches: number }> = [], open: Array<{ dir: Dir; p: number }> = [];
  const tops: number[] = [], bottoms: number[] = [], last: Record<Dir, number> = { 1: -Infinity, [-1]: -Infinity } as Record<Dir, number>;
  let broke: 1 | -1 | 0 = 0;
  for (let k = 0; k < b.length; k++) {
    const x = b[k], a = A[k], span = x.h - x.l;
    // Swings that turned into levels before this bar: a wick beyond one takes it, once.
    open = open.filter((q) => {
      const out1 = q.dir === 1 ? x.l < q.p : x.h > q.p;
      if (!out1) return true;
      if (!p.reject || (x.c - q.p) * q.dir > 0) {
        out.sweeps.push({ k, dir: q.dir, p: q.p });
        last[q.dir] = k;
      }
      return false;
    });
    out.last.push({ ...last });
    // Trend: the last two highs and lows, and the last close beyond a swing.
    if (tops.length && x.c > tops[tops.length - 1]) broke = 1;
    if (bottoms.length && x.c < bottoms[bottoms.length - 1]) broke = -1;
    const top = pivotAt(highs, k, WING, 1), bottom = pivotAt(lows, k, WING, -1);
    if (!Number.isNaN(top)) [tops, open].forEach((l) => (l as unknown[]).push(l === tops ? top : { dir: -1, p: top }));
    if (!Number.isNaN(bottom)) [bottoms, open].forEach((l) => (l as unknown[]).push(l === bottoms ? bottom : { dir: 1, p: bottom }));
    const step = (v: number[]) => (v.length < 2 ? 0 : Math.sign(v[v.length - 1] - v[v.length - 2])), shape = step(tops) === step(bottoms) ? step(tops) : 0;
    out.bias.push(Math.sign(shape + broke) as 1 | -1 | 0);

    const found: Inversion[] = [];
    gaps = gaps.filter((q) => {
      if (k - q.k > MAX_AGE) return false;
      const dir = -q.dir as Dir, line = dir === 1 ? q.hi : q.lo, beyond = (x.c - line) * dir;
      if (beyond > 0 && beyond >= a * p.clear) {
        const quality = q.base + 14 * (1 - (k - q.k) / MAX_AGE) + 18 * clamp(beyond / (a * FULL.beyond)) + ((x.c - x.o) * dir > 0 ? 6 + 10 * (Math.abs(x.c - x.o) / span) : 0) + 10 * clamp(1 - q.touches / FULL.touches);
        found.push({ k, dir, line, far: dir === 1 ? q.lo : q.hi, gapK: q.k, quality });
        return false;
      }
      if (x.l <= q.hi && x.h >= q.lo) q.touches++;
      return true;
    });
    out.inversions.push(found);
    const l = b[k - 2], m = b[k - 1], dir = !l || !(a > 0) ? 0 : x.l > l.h ? 1 : x.h < l.l ? -1 : 0;
    if (dir) {
      const [hi, lo] = dir === 1 ? [x.l, l.h] : [l.l, x.h];
      gaps.push({ dir, hi, lo, k, touches: 0, base: 18 * clamp((hi - lo) / (a * FULL.size)) + 12 * clamp(Math.abs(m.c - m.o) / (a * FULL.body)) + 12 * clamp((m.h - m.l) / (a * FULL.range)) });
      if (gaps.length > MAX_GAPS) gaps.shift();
    }
    let sum = 0;
    for (let j = k - 19; j <= k; j++) sum += b[j]?.v ?? NaN;
    out.volume.push(sum > 0 ? x.v / (sum / 20) : NaN);
  }
  return out;
}

/** `older(tf)` = closed candles of a higher timeframe from before the chart's first bar, when the feed has them. */
export function runIfvgScore(b: readonly Bar[], p: IfvgParams, tf: number, older: (tf: number) => readonly Bar[] = () => []): IfvgResult {
  const res: IfvgResult = { checks: [], setups: [], trades: [], sweeps: [], trends: [] }, n = b.length;
  if (n < 20) return res;
  const A = atr({ open: b.map((x) => x.o), high: b.map((x) => x.h), low: b.map((x) => x.l), close: b.map((x) => x.c), volume: [], delta: [], time: [] }, 14);
  /** A timeframe's own reading; `at[i]` = its newest candle closed by bar i, `first[k]` = chart bar where candle k starts. */
  const views = new Map<number, Series & { at: number[]; first: number[] }>();
  const view = (t: number) => {
    let v = views.get(t);
    if (v) return v;
    if (t === tf) v = { ...readSeries(b, p), at: b.map((_, i) => i), first: b.map((_, i) => i) };
    else {
      const h = htfCandles(b, tf, t), cut = h.candles[0].cut ? 1 : 0, own = h.candles.slice(cut), start = own.length ? tfBucketStart(b[own[0].from].t, t) : Infinity;
      // Their volume may come from another source than the chart's, so it is not compared.
      const old = older(t).filter((x) => x.t < start).map((x) => ({ ...x, v: NaN })), bars = [...old, ...own.map((k) => ({ t: b[k.from].t, o: k.o, h: k.h, l: k.l, c: k.c, v: k.v }))];
      v = { ...readSeries(bars, p), at: h.done.map((d) => old.length + d - cut - 1), first: bars.map((_, k) => (k < old.length ? 0 : own[k - old.length].from)) };
    }
    views.set(t, v);
    return v;
  };
  const sources = [...(p.chart ? [tf] : []), ...[...new Set([p.tf1, p.tf2])].filter((t) => t > tf)], trendTfs = [...new Set([p.trend1, p.trend2])].filter((t) => t >= tf);
  res.sweeps = view(tf).sweeps.map(({ k, dir, p: v }) => ({ i: k, dir, p: v }));
  let cur: IfvgSetup | undefined, trade: IfvgTrade | undefined;
  for (let i = 1; i < n; i++) {
    const x = b[i];
    if (cur && i > cur.i) {
      const s: IfvgSetup = cur, d = s.dir, fresh = s.fillI === undefined;
      if (fresh && (d === 1 ? x.l <= s.entry : x.h >= s.entry)) {
        s.fillI = i;
        res.trades.push((trade = { i, dir: d, entry: s.entry, stop: s.stop, target: s.target, setup: s }));
      }
      const hit = s.fillI === undefined ? (i - s.i >= p.wait ? 'expired' : undefined) : (d === 1 ? x.l <= s.stop : x.h >= s.stop) ? 'stop' : !fresh && (d === 1 ? x.h >= s.target : x.l <= s.target) ? 'target' : undefined;
      if (hit) {
        [s.end, s.endI] = [hit, i];
        if (hit !== 'expired') Object.assign(trade!, { exitI: i, win: hit === 'target', r: hit === 'target' ? p.rr : -1 });
        cur = undefined;
      }
    }
    const trends = (res.trends = trendTfs.map((t) => view(t).bias[view(t).at[i]] ?? 0));
    const passed: IfvgCheck[] = [];
    for (const t of sources) {
      const v = view(t), k = v.at[i];
      if (k < 0 || k === v.at[i - 1]) continue;
      for (const q of v.inversions[k]) {
        const d = q.dir, near = (e: Dir) => k - v.last[k][e] <= SWEEP_BARS, swept = near(d) ? 'dir' : near(-d as Dir) ? 'any' : 'none', agree = trends.filter((u) => u === d).length, volume = v.volume[k];
        const sweepOk = p.sweep === 'off' ? undefined : swept === 'dir' || (p.sweep === 'any' && swept === 'any'), trendOk = p.trend === 'off' ? undefined : p.trend === 'both' ? agree > 0 && agree === trends.length : agree > 0 && !trends.includes(-d as Dir);
        const score = q.quality / 2 + (swept === 'dir' ? 18 : swept === 'any' ? 9 : 0) + (agree === 0 ? 0 : agree === trends.length ? 18 : 10) + volumePoints(volume), need = needOf(p, sweepOk, trendOk, volume);
        const miss: IfvgCheck['miss'] = [];
        if (q.quality < p.minQuality) miss.push('quality');
        if (p.mode !== 'own' && score < need) miss.push('score');
        if (p.needSweep && sweepOk === false) miss.push('sweep');
        if (p.needTrend && trendOk === false) miss.push('trend');
        if (p.needVol && !(volume >= 1.1)) miss.push('volume');
        const c: IfvgCheck = { i, tf: t, dir: d, line: q.line, far: q.far, from: v.first[q.gapK], quality: q.quality, swept, trends, volume, score, need, miss };
        res.checks.push(c);
        if (!miss.length) passed.push(c);
      }
    }
    if (!passed.length) continue;
    const best = passed.reduce((m, c) => (c.score > m.score ? c : m));
    for (const c of passed) if (cur || c !== best) c.busy = true;
    if (cur || !(A[i] > 0)) continue;
    const entry = p.entry === 'line' ? best.line : x.c, risk = A[i] * p.stop;
    cur = { check: best, i, dir: best.dir, entry, stop: entry - best.dir * risk, target: entry + best.dir * risk * p.rr };
    if (p.entry === 'close') {
      cur.fillI = i;
      res.trades.push((trade = { i, dir: best.dir, entry, stop: cur.stop, target: cur.target, setup: cur }));
    }
    res.setups.push(cur);
  }
  return res;
}
