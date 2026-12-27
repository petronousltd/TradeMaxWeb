/**
 * Liquidity & Zone Master: swing highs and lows as liquidity, their sweeps, and supply / demand zones at the same swings.
 *
 * The levels, sweeps and zones are a port of "Liquidity & Zone Master" © ReubenMiles, a Pine script under the Mozilla
 * Public License 2.0 (https://mozilla.org/MPL/2.0/); this file stays under that licence.
 *  - A swing (`swingLen` bars each side) is a level; only the newest `maxLevels` per side stay active.
 *  - Sweep: a bar trades beyond a level and closes back inside. A close beyond leaves the level active, as in the script.
 *  - Zone: from the swing's extreme to its candle body, at most `zoneAtr` × ATR deep; the newest `maxZones` per side.
 *    It ends with a close beyond its outer edge.
 * The trades follow the author's description, with our numbers where it gives none: a sweep, then a rejection or
 * engulfing candle within `wait` bars; stop beyond the sweep; target = the next level or zone on the other side.
 *
 * Closed bars only. Pure and DOM-free.
 */
import { type Bar, followTrade, pivotAt, type Trade } from './barTools';
import { atr } from './library';

export interface LzParams {
  swingLen: number;
  maxLevels: number;
  maxZones: number;
  zoneAtr: number;
  confirm: 'candle' | 'none';
  wait: number;
  needZone: boolean;
  target: 'next' | 'rr';
  rr: number;
  minRr: number;
  pad: number;
}
export const LZ_DEFAULTS: LzParams = { swingLen: 10, maxLevels: 5, maxZones: 3, zoneAtr: 0.5, confirm: 'candle', wait: 3, needZone: false, target: 'next', rr: 2, minRr: 1, pad: 0.1 };
/** Sides: 1 = above (buy-side liquidity, supply), -1 = below (sell-side liquidity, demand). */
export type Side = 1 | -1;
export interface Level {
  side: Side;
  p: number;
  /** Bar of the swing. */
  i: number;
  sweptI?: number;
  /** Pushed out by newer levels at this bar. */
  oldI?: number;
}
export interface LzZone {
  side: Side;
  i: number;
  hi: number;
  lo: number;
  endI?: number;
  touched: boolean;
}
export type LzEvent = { i: number; kind: 'sweep'; side: Side; level: Level } | { i: number; kind: 'touch'; side: Side; zone: LzZone };
export interface LzTrade extends Trade {
  sweepI: number;
  level: Level;
  how: 'rejection' | 'engulfing' | 'sweep';
}
export interface LzWait {
  dir: Side;
  i: number;
  level: Level;
  /** Lowest low (highest high) since the sweep. */
  far: number;
}
export interface LzResult {
  /** Active ones first to last, and all swept ones. */
  levels: Level[];
  swept: Level[];
  zones: LzZone[];
  events: LzEvent[];
  trades: LzTrade[];
  /** A sweep whose confirmation candle can still come. */
  wait?: LzWait;
}

/** Rejection: the wick on the swept side is at least half the candle. Engulfing: a body that covers an opposite one before it. */
export function confirmation(b: readonly Bar[], i: number, dir: Side): 'rejection' | 'engulfing' | undefined {
  const x = b[i], q = b[i - 1], span = x.h - x.l;
  const wick = dir === 1 ? Math.min(x.o, x.c) - x.l : x.h - Math.max(x.o, x.c);
  if (span > 0 && wick >= span / 2) return 'rejection';
  if (q && (x.c - x.o) * dir > 0 && (q.c - q.o) * dir < 0 && (dir === 1 ? x.c >= q.o && x.o <= q.c : x.c <= q.o && x.o >= q.c)) return 'engulfing';
  return undefined;
}

export function runLiquidityZones(b: readonly Bar[], p: LzParams): LzResult {
  const res: LzResult = { levels: [], swept: [], zones: [], events: [], trades: [] }, L = p.swingLen;
  const high = b.map((x) => x.h), low = b.map((x) => x.l), a = atr({ open: b.map((x) => x.o), high, low, close: b.map((x) => x.c), volume: [], delta: [], time: [] }, 14);
  const live: Record<Side, Level[]> = { 1: [], [-1]: [] } as Record<Side, Level[]>, zones: Record<Side, LzZone[]> = { 1: [], [-1]: [] } as Record<Side, LzZone[]>;
  const inside = new Set<LzZone>();
  let busy = -1;
  for (let i = 0; i < b.length; i++) {
    const x = b[i], j = i - L;
    for (const side of [1, -1] as const) {
      const v = pivotAt(side === 1 ? high : low, i, L, side);
      if (Number.isNaN(v)) continue;
      live[side].push({ side, p: v, i: j });
      if (live[side].length > p.maxLevels) live[side].shift()!.oldI = i;
      // Without an ATR yet (the first bars) the zone is the whole wick.
      const q = b[j], deep = (a[j] || Infinity) * p.zoneAtr, body = side === 1 ? Math.max(q.o, q.c, q.h - deep) : Math.min(q.o, q.c, q.l + deep);
      zones[side].push({ side, i: j, hi: side === 1 ? q.h : body, lo: side === 1 ? body : q.l, touched: false });
      if (zones[side].length > p.maxZones) zones[side].shift();
    }
    for (const side of [1, -1] as const) {
      const hit = live[side].filter((q) => (side === 1 ? x.h > q.p && x.c < q.p : x.l < q.p && x.c > q.p));
      for (const q of hit) {
        q.sweptI = i;
        res.swept.push(q);
        res.events.push({ i, kind: 'sweep', side, level: q });
      }
      if (hit.length) {
        live[side] = live[side].filter((q) => q.sweptI === undefined);
        // The farthest level taken is the one the set-up is about; a newer sweep replaces one that still waits.
        const level = hit.reduce((m, q) => ((q.p - m.p) * side > 0 ? q : m));
        res.wait = { dir: -side as Side, i, level, far: side === 1 ? x.h : x.l };
      }
    }
    for (const side of [1, -1] as const)
      zones[side] = zones[side].filter((z) => {
        const on = x.h >= z.lo && x.l <= z.hi;
        if (on && !inside.has(z)) res.events.push({ i, kind: 'touch', side, zone: z });
        if (on) [z.touched] = [true, inside.add(z)];
        else inside.delete(z);
        if (side === 1 ? x.c > z.hi : x.c < z.lo) z.endI = i;
        return z.endI === undefined;
      });

    const w = res.wait;
    if (!w) continue;
    const d = w.dir;
    if (i > w.i) {
      // A close beyond the sweep's extreme, or too many bars: no set-up any more.
      if (i - w.i > p.wait || (x.c - w.far) * d < 0) {
        res.wait = undefined;
        continue;
      }
      w.far = d === 1 ? Math.min(w.far, x.l) : Math.max(w.far, x.h);
    }
    const how = p.confirm === 'none' ? 'sweep' : confirmation(b, i, d);
    // The close must still be inside the swept level.
    if (!how || (x.c - w.level.p) * d <= 0) continue;
    res.wait = undefined;
    if (i < busy || (p.needZone && !zones[-d as Side].some((z) => (d === 1 ? w.far <= z.hi : w.far >= z.lo)))) continue;
    const entry = x.c, stop = w.far - d * p.pad * (a[i] || 0), risk = (entry - stop) * d;
    if (!(risk > 0)) continue;
    const ahead = [...live[d].map((q) => q.p), ...zones[d].map((z) => (d === 1 ? z.lo : z.hi))].filter((v) => (v - entry) * d >= Math.max(p.minRr * risk, 1e-12)).sort((m, n) => (m - n) * d);
    const target = p.target === 'rr' ? entry + d * p.rr * risk : ahead[0];
    if (target === undefined) continue;
    const t: LzTrade = { i, dir: d, entry, stop, target, sweepI: w.i, level: w.level, how, ...followTrade(b, i, d, entry, stop, target) };
    res.trades.push(t);
    busy = t.exitI ?? Infinity;
  }
  res.levels = [...live[1], ...live[-1]].sort((m, n) => m.i - n.i);
  res.zones = [...zones[1], ...zones[-1]].sort((m, n) => m.i - n.i);
  return res;
}
