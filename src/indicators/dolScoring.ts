/**
 * DOL Scoring: port of the user's Pine v6 script "Liquidity DOL Scoring Engine". The newest untouched swing highs and lows
 * are scored by distance, age, confluence (previous day, day open, middle, higher-timeframe bias) and density; the best is
 * the draw on liquidity. Also fair-value gaps with their inversions, and thin volume areas.
 * What the script calls PoT ("probability of touch") is that score capped at 95, not a measured probability. Its "target
 * swept" alert cannot fire, because a touched level is dropped before the test; here it fires when the target of the bar
 * before is touched. Closed bars only. Pure and DOM-free.
 */
import { type Bar, htfCandles, pivotAt } from './barTools';
import type { Bias, DayLevels } from './dolShared';
import { atr } from './library';

export interface DsParams {
  maxDist: number;
  half: number;
  wProx: number;
  wFresh: number;
  wConf: number;
  wDens: number;
  pivot: number;
  levels: number;
  /** Lowest score that shows a target. */
  minScore: number;
  closures: number;
}
export const DS_DEFAULTS: DsParams = { maxDist: 3, half: 50, wProx: 30, wFresh: 25, wConf: 25, wDens: 20, pivot: 3, levels: 15, minScore: 0, closures: 3 };
export interface DsLevel {
  p: number;
  born: number;
  /** 1 = swing high, −1 = swing low. */
  side: 1 | -1;
  touches: number;
  hit?: number;
}
export interface DsDol {
  level: DsLevel;
  /** Bars it was the target. */
  from: number;
  to: number;
  half: number;
  score: number;
  swept?: number;
}
export interface DsGap {
  i: number;
  /** Direction it works in now. */
  dir: 1 | -1;
  top: number;
  bot: number;
  inverted?: number;
  inside: number;
}
export interface DsResult {
  levels: DsLevel[];
  dols: DsDol[];
  /** A target is active on the last bar. */
  active: boolean;
  gaps: DsGap[];
  inversions: number[];
}

export function runDolScoring(b: readonly Bar[], p: DsParams, bias: readonly Bias[], days: readonly DayLevels[]): DsResult {
  const h = b.map((x) => x.h), l = b.map((x) => x.l);
  const a = atr({ open: b.map((x) => x.o), high: h, low: l, close: b.map((x) => x.c), volume: [], delta: [], time: [] }, 14);
  const out: DsResult = { levels: [], dols: [], active: false, gaps: [], inversions: [] };
  const weight = p.wProx + p.wFresh + p.wConf + p.wDens;
  for (let i = 0; i < b.length; i++) {
    const x = b[i], at = a[i];
    for (const side of [1, -1] as const) {
      const v = side === 1 ? h : l;
      const px = pivotAt(v, i, p.pivot, side);
      if (!Number.isFinite(px)) continue;
      let touches = 0;
      if (i >= 20) for (let k = p.pivot + 1; k <= p.pivot + 20; k++) if (Math.abs(v[i - k] - px) <= at * 0.1) touches++;
      out.levels.push({ p: px, born: i - p.pivot, side, touches });
      if (out.levels.length > p.levels) out.levels.shift();
    }
    const last = out.dols[out.dols.length - 1];
    let best: { q: DsLevel; score: number } | undefined;
    for (const q of out.levels) {
      if (q.hit === undefined && (q.side === 1 ? x.h >= q.p : x.l <= q.p)) q.hit = i;
      if (q.hit !== undefined || !(weight > 0)) continue;
      const dist = at > 0 ? Math.abs(x.c - q.p) / at : 0;
      if (dist > p.maxDist) continue;
      const d = days[i];
      const near = at > 0 ? Math.min(...[d.hi, d.lo, d.open, (d.hi + d.lo) / 2].map((v) => (Number.isFinite(v) ? Math.abs(q.p - v) / at : 99))) : 99;
      const conf = Math.min(100, (near > 0.5 ? 0 : 100 * (1 - near / 0.5)) + (bias[i] === q.side ? 20 : 0));
      const score = (100 * (1 - dist / p.maxDist) * p.wProx + 100 * 0.5 ** ((i - q.born) / p.half) * p.wFresh + conf * p.wConf + Math.min(100, q.touches * 15) * p.wDens) / weight;
      if (score > (best?.score ?? 0)) best = { q, score };
    }
    if (last && out.active && last.level.hit === i) last.swept = i;
    const score = Math.min(95, best?.score ?? 0);
    out.active = !!best && score >= p.minScore;
    if (best && out.active) {
      if (last?.level === best.q && last.swept === undefined) Object.assign(last, { to: i, score });
      else out.dols.push({ level: best.q, from: i, to: i, half: at * 0.1, score });
    }

    if (i < 2) continue;
    const z = b[i - 2];
    if (x.l > z.h) out.gaps.push({ i, dir: 1, top: x.l, bot: z.h, inside: 0 });
    if (x.h < z.l) out.gaps.push({ i, dir: -1, top: z.l, bot: x.h, inside: 0 });
    out.gaps = out.gaps.filter((q) => {
      if (q.inverted === undefined) {
        if (!(q.dir === 1 ? x.c < q.bot : x.c > q.top)) return true;
        q.dir = q.dir === 1 ? -1 : 1;
        q.inverted = i;
        out.inversions.push(i);
      } else if (x.c >= q.bot && x.c <= q.top) q.inside++;
      return q.inside < p.closures;
    });
  }
  return out;
}

/** Price areas with little volume in the last 200 closed hours (under 30 % of the busiest of 15 bins). */
export function thinAreas(b: readonly Bar[], tfMs: number): Array<{ lo: number; hi: number }> {
  if (tfMs > 3_600_000) return [];
  const { candles, done } = htfCandles(b, tfMs, 3_600_000);
  const list = candles.slice(0, done[done.length - 1]).slice(-200);
  const c = list.map((k) => k.c);
  const lo = Math.min(...c), span = Math.max(...c) - lo;
  if (list.length <= 20 || !(span > 0)) return [];
  const bins = new Array<number>(15).fill(0);
  for (const k of list) bins[Math.min(14, Math.floor(((k.c - lo) / span) * 15))] += k.v;
  const max = Math.max(...bins);
  return max > 0 ? bins.flatMap((v, k) => (v < max * 0.3 ? [{ lo: lo + (span * k) / 15, hi: lo + (span * (k + 1)) / 15 }] : [])) : [];
}
