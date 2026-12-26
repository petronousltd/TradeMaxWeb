/**
 * TradeAxis DOL: port of the user's Pine v6 script "Draw on Liquidity". A pool of swing highs / lows, fair-value gaps and
 * order blocks (with their inversions), each scored by distance, age, confluence and density; the best one is the target
 * (DOL). Also the thinnest volume areas above and below from 1-hour candles.
 * The script follows its target by its place in the pool, so removing another level could rename it or hide a change;
 * here it follows the level itself. Scores are not probabilities. Closed bars only. Pure and DOM-free.
 */
import { type Bar, htfCandles, pivotAt } from './barTools';
import type { Bias, DayLevels } from './dolShared';
import { atr, stdev } from './library';

export interface TaParams {
  left: number;
  right: number;
  pool: number;
  maxDist: number;
  half: number;
  minFvg: number;
  mit: number;
  lvn: number;
}
export const TA_DEFAULTS: TaParams = { left: 5, right: 5, pool: 14, maxDist: 3, half: 150, minFvg: 0.25, mit: 3, lvn: 100 };
export type TaType = 'BSL' | 'SSL' | 'FVGB' | 'FVGR' | 'IFVGB' | 'IFVGR' | 'OBB' | 'OBR' | 'BRKB' | 'BRKR';
export interface TaLevel {
  top: number;
  bot: number;
  type: TaType;
  born: number;
  dens: number;
  inside: number;
  score: number;
  /** Bar it was swept, left behind or invalidated. */
  end?: number;
}
export interface TaDol {
  from: number;
  to: number;
  p: number;
  type: TaType;
  score: number;
  /** Price traded through it while it was the target. */
  swept?: number;
}
export interface TaResult {
  pool: TaLevel[];
  dols: TaDol[];
  /** The target still counts on the last bar. */
  active: boolean;
  inversions: number[];
  lvnUp: number[];
  lvnDn: number[];
}
export const taBullish = (t: TaType): boolean => t === 'BSL' || t.endsWith('B');
const isLine = (t: TaType) => t === 'BSL' || t === 'SSL';

export function runTradeAxisDol(b: readonly Bar[], p: TaParams, bias: readonly Bias[], days: readonly DayLevels[], tfMs: number): TaResult {
  const c = b.map((x) => x.c), h = b.map((x) => x.h), l = b.map((x) => x.l);
  const a = atr({ open: b.map((x) => x.o), high: h, low: l, close: c, volume: [], delta: [], time: [] }, 14);
  const sd = stdev(c, p.left + p.right);
  const out: TaResult = { pool: [], dols: [], active: false, inversions: [], lvnUp: [], lvnDn: [] };
  const HOUR = 3_600_000;
  const hours = tfMs <= HOUR ? htfCandles(b, tfMs, HOUR) : undefined;
  let bins = new Float64Array(20), base = NaN, span = NaN, seen = 0;
  let target: TaLevel | undefined;
  for (let i = 0; i < b.length; i++) {
    const x = b[i], at = a[i];
    const add = (top: number, bot: number, type: TaType, born: number, dens: number) => {
      // Finished levels leave first, then the lowest score.
      const rank = (q: TaLevel) => (q.end !== undefined ? -Infinity : q.score);
      if (out.pool.length >= p.pool) out.pool.splice(out.pool.reduce((m, q, k) => (rank(q) < rank(out.pool[m]) ? k : m), 0), 1);
      out.pool.push({ top, bot, type, born, dens, inside: 0, score: 0 });
    };
    const dens = at > 0 ? 100 - Math.min(100, (sd[i] / at) * 50) : 50;
    const ph = pivotAt(h, i, p.left, 1, p.right), pl = pivotAt(l, i, p.left, -1, p.right);
    if (Number.isFinite(ph)) add(ph, ph, 'BSL', i - p.right, dens);
    if (Number.isFinite(pl)) add(pl, pl, 'SSL', i - p.right, dens);
    if (i >= 2) {
      const m = b[i - 1], z = b[i - 2];
      const body = m.c - m.o;
      if (m.h > m.l && Math.abs(body) / (m.h - m.l) >= 0.5 && Math.abs(body) >= at * p.minFvg) {
        if (z.h < x.l && body > 0) {
          add(x.l, z.h, 'FVGB', i, 60);
          if (z.c < z.o) add(z.h, z.l, 'OBB', i, 60);
        } else if (z.l > x.h && body < 0) {
          add(z.l, x.h, 'FVGR', i, 60);
          if (z.c > z.o) add(z.h, z.l, 'OBR', i, 60);
        }
      }
    }

    let best: TaLevel | undefined;
    for (const q of out.pool) {
      if (q.end !== undefined) continue;
      const level = isLine(q.type) ? q.top : (q.top + q.bot) / 2;
      const dist = at > 0 ? Math.abs(x.c - level) / at : 0;
      const swept = (q.type === 'BSL' && x.h >= q.top) || (q.type === 'SSL' && x.l <= q.top);
      if ((q.type === 'FVGB' && x.c < q.bot) || (q.type === 'FVGR' && x.c > q.top)) {
        q.type = q.type === 'FVGB' ? 'IFVGB' : 'IFVGR';
        out.inversions.push(i);
      } else if (q.type === 'OBB' && x.c < q.bot) q.type = 'BRKB';
      else if (q.type === 'OBR' && x.c > q.top) q.type = 'BRKR';
      if (q.type.startsWith('I') && x.c <= q.top && x.c >= q.bot) q.inside++;
      if (dist > p.maxDist || swept || q.inside > p.mit) {
        q.end = i;
        if (swept && q === target) out.dols[out.dols.length - 1].swept = i;
        continue;
      }
      const d = days[i];
      const near = (v: number) => at > 0 && Math.abs(level - v) / at < 0.25;
      const conf = +near(d.hi) * 25 + +near(d.lo) * 25 + +near((d.hi + d.lo) / 2) * 20 + +near(d.open) * 15 + +((level - x.c) * bias[i] > 0) * 15;
      q.score = Math.max(0, 100 * (1 - dist / p.maxDist)) * 0.35 + 100 * 0.5 ** ((i - q.born) / p.half) * 0.2 + conf * 0.25 + q.dens * 0.2;
      if (!best || q.score > best.score) best = q;
    }
    out.active = !!best;
    if (best && best !== target) {
      target = best;
      out.dols.push({ from: i, to: i, p: best.top, type: best.type, score: best.score });
    } else if (best) Object.assign(out.dols[out.dols.length - 1], { to: i, type: best.type, score: best.score });

    if (hours && hours.done[i] > seen) {
      const k = hours.candles[hours.done[i] - 1];
      seen = hours.done[i];
      if (!Number.isFinite(base) || seen % p.lvn === 0) {
        base = x.l - at * 10;
        span = x.h + at * 10 - base;
        bins = new Float64Array(20);
      }
      if (span > 0) bins[Math.min(19, Math.max(0, Math.floor(((k.c - base) / span) * 20)))] += k.v;
    }
    let up = NaN, dn = NaN, vUp = Infinity, vDn = Infinity;
    for (let k = 0; k < 20 && span > 0; k++) {
      const px = base + (span * (k + 0.5)) / 20;
      if (!(bins[k] > 0)) continue;
      if (px > x.c && bins[k] < vUp) [vUp, up] = [bins[k], px];
      if (px < x.c && bins[k] < vDn) [vDn, dn] = [bins[k], px];
    }
    out.lvnUp.push(up);
    out.lvnDn.push(dn);
  }
  return out;
}
