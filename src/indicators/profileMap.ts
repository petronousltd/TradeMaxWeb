/**
 * Profile Map: up to five rolling volume-by-price maps beside each other. An own build from a published description.
 *
 *  - A map covers the closed bars from `start` to `stop` bars back (both included; 0 = the newest) in `lines` price rows.
 *    `start` below `stop` paints it from right to left.
 *  - A map with more than one volume cluster gets a point of control (POC) and a value area for each: 70 % of the volume
 *    of its own section. The POC with the most volume is the main one.
 *  - Jaws: two clusters with a wide thin gap between them. A close out of one value area into the gap opens a trade
 *    towards the other; stop beyond the POC or the whole value area, target half the gap or just before the other area.
 *  - Range (off by default): a bar reaches an edge of a value area and closes back inside.
 *
 * The description gives no numbers for what makes a second POC or a gap: those defaults are measured from its pictures.
 * Trades use map 1 as it stood before the signal bar. Closed bars only. Pure and DOM-free.
 */
import { valueArea, VolumeProfile } from '../core/volumeProfile';
import type { Bar, Trade } from './barTools';

type Slot = 1 | 2 | 3 | 4 | 5;
export const MAP_SLOTS: readonly Slot[] = [1, 2, 3, 4, 5];
export type MapParams = Record<`on${Slot}`, boolean> & Record<`${'lines' | 'start' | 'stop'}${Slot}`, number> & {
  /** Value area in %. */
  va: number;
  /** A further POC needs this % of the biggest row, and a dip between them to `dip` % of itself or lower; inside the main value area to `deep` %. */
  peak: number;
  dip: number;
  deep: number;
  jaws: boolean;
  /** Gap between the two value areas, at least this % of the map's height. */
  gap: number;
  /** Mean volume in the gap, at most this % of the smaller POC. */
  thin: number;
  stopAt: 'value' | 'poc';
  /** Room beyond a level, in rows of the map. */
  pad: number;
  target: 'half' | 'edge';
  minRr: number;
  /** Move the stop just back inside the value area once price closes a quarter into the gap. */
  trail: boolean;
  range: boolean;
  rangeTo: 'poc' | 'edge';
};
export const MAP_DEFAULTS: MapParams = {
  on1: true, lines1: 50, start1: 50, stop1: 0, on2: true, lines2: 50, start2: 100, stop2: 51, on3: true, lines3: 50, start3: 150, stop3: 101,
  on4: false, lines4: 50, start4: 200, stop4: 151, on5: false, lines5: 50, start5: 250, stop5: 201,
  va: 70, peak: 60, dip: 75, deep: 50, jaws: true, gap: 25, thin: 45, stopAt: 'value', pad: 1, target: 'half', minRr: 0, trail: false, range: false, rangeTo: 'poc',
};

/** One volume cluster of a map, in prices. */
export interface MapCluster {
  poc: number;
  vah: number;
  val: number;
  /** Volume of the POC row. */
  vol: number;
  /** Mean bar index of its volume: which cluster formed later. */
  at: number;
}
export interface ProfileMap {
  from: number;
  to: number;
  /** Painted from right to left. */
  flip: boolean;
  lo: number;
  hi: number;
  step: number;
  rows: number[];
  max: number;
  /** From low to high. */
  clusters: MapCluster[];
}

/** Volume by price in `lines` rows; each bar's volume is spread evenly over its range. No volume at all: every bar counts the same. */
export function mapRows(b: readonly Bar[], from: number, to: number, lines: number): { lo: number; hi: number; step: number; rows: number[]; time: number[] } | undefined {
  let hi = -Infinity, lo = Infinity, vol = 0;
  for (let i = from; i <= to; i++) [hi, lo, vol] = [Math.max(hi, b[i].h), Math.min(lo, b[i].l), vol + b[i].v];
  if (!(hi > lo)) return undefined;
  const step = (hi - lo) / lines, rows = new Array<number>(lines).fill(0), time = new Array<number>(lines).fill(0);
  const at = (p: number) => Math.max(0, Math.min(lines - 1, Math.floor((p - lo) / step)));
  for (let i = from; i <= to; i++) {
    const x = b[i], v = vol > 0 ? x.v : 1, size = x.h - x.l;
    for (let r = at(x.l), z = at(x.h); r <= z; r++) {
      const part = size > 0 ? (v * Math.max(0, Math.min(x.h, lo + step * (r + 1)) - Math.max(x.l, lo + step * r))) / size : r === z ? v : 0;
      rows[r] += part;
      time[r] += part * i;
    }
  }
  return { lo, hi, step, rows, time };
}

/** POC and value area of the rows `first` to `last`. */
function areaOf(rows: readonly number[], first: number, last: number, va: number) {
  const vp = new VolumeProfile();
  for (let r = first; r <= last; r++) vp.addLevel(r, 0, rows[r]);
  return valueArea(vp, va / 100);
}
/** The POC rows of a map, biggest first: rows of enough volume with a real dip between them. */
export function pocRows(rows: readonly number[], p: Pick<MapParams, 'va' | 'peak' | 'dip' | 'deep'>): number[] {
  const n = rows.length, max = Math.max(...rows);
  // Dips are read on a three-row mean, so one thin row does not split a cluster.
  const s = rows.map((v, r) => (rows[Math.max(0, r - 1)] + v + rows[Math.min(n - 1, r + 1)]) / 3);
  const big = rows.map((_, k) => k).filter((k) => rows[k] >= (max * p.peak) / 100 && rows[k] > 0).sort((x, y) => rows[y] - rows[x] || x - y);
  const out = big.slice(0, 1), low = (q: number, r: number) => Math.min(...s.slice(Math.min(q, r) + 1, Math.max(q, r)));
  if (!big.some((r) => low(big[0], r) <= (rows[r] * Math.max(p.dip, p.deep)) / 100)) return out;
  const main = areaOf(rows, 0, n - 1, p.va);
  for (const r of big) if (out.every((q) => low(q, r) <= (rows[r] * (main && r >= main.val && r <= main.vah ? p.deep : p.dip)) / 100)) out.push(r);
  return out;
}

export function profileMap(b: readonly Bar[], from: number, to: number, lines: number, p: Pick<MapParams, 'va' | 'peak' | 'dip' | 'deep'>, flip = false): ProfileMap | undefined {
  const m = from >= 0 && to >= from && to < b.length ? mapRows(b, from, to, lines) : undefined;
  if (!m) return undefined;
  const { lo, hi, step, rows, time } = m, pocs = pocRows(rows, p).sort((x, y) => x - y), clusters: MapCluster[] = [];
  let first = 0;
  pocs.forEach((r, k) => {
    // A section ends at the thinnest row before the next POC.
    let last = lines - 1;
    if (k < pocs.length - 1) for (let q = (last = r); q < pocs[k + 1]; q++) if (rows[q] < rows[last]) last = q;
    let vol = 0, t = 0;
    for (let q = first; q <= last; q++) {
      vol += rows[q];
      t += time[q];
    }
    const a = areaOf(rows, first, last, p.va);
    if (a) clusters.push({ poc: lo + (a.poc + 0.5) * step, vah: lo + (a.vah + 1) * step, val: lo + a.val * step, vol: rows[a.poc], at: t / vol });
    first = last + 1;
  });
  return { from, to, flip, lo, hi, step, rows, max: Math.max(...rows), clusters };
}

/** The switched-on maps as they stand after bar `li`, newest first; a map the history does not reach is left out. */
export function mapsAt(b: readonly Bar[], li: number, p: MapParams): Array<ProfileMap & { slot: Slot }> {
  return MAP_SLOTS.flatMap((slot) => {
    if (!p[`on${slot}`]) return [];
    const [a, z] = [p[`start${slot}`], p[`stop${slot}`]], m = profileMap(b, li - Math.max(a, z), li - Math.min(a, z), p[`lines${slot}`], p, a < z);
    return m ? [{ ...m, slot }] : [];
  });
}

export interface Jaws {
  low: MapCluster;
  high: MapCluster;
}
/** Neighbouring clusters with a wide, thin gap between their value areas. */
export function findJaws(m: ProfileMap, p: Pick<MapParams, 'gap' | 'thin'>): Jaws[] {
  const out: Jaws[] = [];
  for (let k = 1; k < m.clusters.length; k++) {
    const [low, high] = [m.clusters[k - 1], m.clusters[k]], a = Math.round((low.vah - m.lo) / m.step), z = Math.round((high.val - m.lo) / m.step), gap = m.rows.slice(a, z);
    if (!gap.length || gap.length < (m.rows.length * p.gap) / 100 - 1e-9) continue;
    if (gap.reduce((x, y) => x + y, 0) / gap.length <= (Math.min(low.vol, high.vol) * p.thin) / 100) out.push({ low, high });
  }
  return out;
}

export interface MapTrade extends Trade {
  kind: 'jaws' | 'range';
  /** Price it closed at. */
  exit?: number;
  /** Bar whose close moved the stop, and to where. */
  movedI?: number;
  moved?: number;
  /** Edge of the value area it left, and the far side of the gap (jaws). */
  edge: number;
  far: number;
}

/** What a close at bar i opens, with the map of the bars before it. */
export function mapSignal(m: ProfileMap, b: readonly Bar[], i: number, p: MapParams): MapTrade | undefined {
  const x = b[i], was = b[i - 1].c, pad = p.pad * m.step;
  const make = (kind: MapTrade['kind'], dir: 1 | -1, stop: number, target: number, edge: number, far: number): MapTrade | undefined => {
    const risk = (x.c - stop) * dir, gain = (target - x.c) * dir;
    return risk > 0 && gain > 0 && gain / risk >= p.minRr ? { i, dir, entry: x.c, stop, target, kind, edge, far } : undefined;
  };
  if (p.jaws)
    for (const { low, high } of findJaws(m, p))
      for (const [dir, own, edge, far] of [[1, low, low.vah, high.val], [-1, high, high.val, low.vah]] as const) {
        if (was < own.val || was > own.vah || (x.c - edge) * dir <= 0) continue;
        const level = p.stopAt === 'poc' ? own.poc : dir === 1 ? own.val : own.vah;
        const t = make('jaws', dir, level - dir * pad, p.target === 'half' ? (edge + far) / 2 : far - dir * pad, edge, far);
        if (t) return t;
      }
  if (p.range)
    for (const q of m.clusters) {
      if (was < q.val || was > q.vah || x.c <= q.val || x.c >= q.vah) continue;
      const dir = x.h >= q.vah && x.c < x.o ? -1 : x.l <= q.val && x.c > x.o ? 1 : 0;
      if (!dir) continue;
      const [edge, far] = dir === 1 ? [q.val, q.vah] : [q.vah, q.val];
      const t = make('range', dir, (dir === 1 ? Math.min(x.l, edge) : Math.max(x.h, edge)) - dir * pad, p.rangeTo === 'poc' ? q.poc : far, edge, far);
      if (t) return t;
    }
  return undefined;
}

/** Follows a trade from the next bar on; the stop counts first. A moved stop works from the bar after the one that moved it. */
function follow(b: readonly Bar[], t: MapTrade, pad: number, trail: boolean): MapTrade {
  const risk = Math.abs(t.entry - t.stop), d = t.dir;
  let stop = t.stop;
  for (let k = t.i; k < b.length; k++) {
    const x = b[k];
    if (k > t.i) {
      const out = (exit: number, win: boolean, r: number): MapTrade => ({ ...t, exitI: k, exit, win, r });
      if (d === 1 ? x.l <= stop : x.h >= stop) return out(stop, (stop - t.entry) * d > 0, ((stop - t.entry) * d) / risk);
      if (d === 1 ? x.h >= t.target : x.l <= t.target) return out(t.target, true, Math.abs(t.target - t.entry) / risk);
    }
    if (trail && t.kind === 'jaws' && t.movedI === undefined && (x.c - t.edge) * d >= Math.abs(t.far - t.edge) / 4 && (t.edge - d * pad - stop) * d > 0) {
      stop = t.edge - d * pad;
      t = { ...t, movedI: k, moved: stop };
    }
  }
  return t;
}

export interface MapResult {
  /** The maps after the last bar, newest first. */
  maps: ReturnType<typeof mapsAt>;
  /** One at a time. */
  trades: MapTrade[];
}
export function runProfileMap(b: readonly Bar[], p: MapParams): MapResult {
  const trades: MapTrade[] = [], [a, z] = [Math.max(p.start1, p.stop1), Math.min(p.start1, p.stop1)];
  if (p.jaws || p.range)
    for (let i = a + 1; i < b.length; i++) {
      const m = profileMap(b, i - 1 - a, i - 1 - z, p.lines1, p), t = m && mapSignal(m, b, i, p);
      if (!t) continue;
      const done = follow(b, t, p.pad * m.step, p.trail);
      trades.push(done);
      if (done.exitI === undefined) break;
      // The bar that closed a trade can open the next one.
      i = Math.max(i, done.exitI - 1);
    }
  return { maps: mapsAt(b, b.length - 1, p), trades };
}

export interface MapState {
  /** Where the last close lies in map 1. */
  where: 'above' | 'below' | 'inside' | 'between';
  cluster?: MapCluster;
  /** Main POCs of three or more maps rising (1) or falling (−1) in time. */
  trend: 1 | -1 | 0;
  /** The later of map 1's outer clusters lies higher (1) or lower (−1). */
  build: 1 | -1 | 0;
  /** Maps 1 and 2 share at least half of the smaller main value area. */
  overlap: boolean;
  jaws: Jaws[];
}
export const mainCluster = (m: ProfileMap): MapCluster => m.clusters.reduce((x, y) => (y.vol > x.vol ? y : x));
export function mapState(r: MapResult, close: number, p: MapParams): MapState | undefined {
  const m = r.maps[0];
  if (!m?.clusters.length) return undefined;
  const cs = m.clusters, cluster = cs.find((c) => close >= c.val && close <= c.vah), last = cs[cs.length - 1];
  const inTime = [...r.maps].sort((x, y) => x.to - y.to).map((x) => mainCluster(x).poc), all = (d: 1 | -1) => inTime.length > 2 && inTime.every((v, k) => !k || (v - inTime[k - 1]) * d > 0);
  let overlap = false;
  if (r.maps[1]) {
    const [x, y] = [mainCluster(m), mainCluster(r.maps[1])];
    overlap = Math.min(x.vah, y.vah) - Math.max(x.val, y.val) >= 0.5 * Math.min(x.vah - x.val, y.vah - y.val);
  }
  return {
    where: cluster ? 'inside' : close > last.vah ? 'above' : close < cs[0].val ? 'below' : 'between', cluster,
    trend: all(1) ? 1 : all(-1) ? -1 : 0, build: cs.length < 2 ? 0 : last.at > cs[0].at ? 1 : -1, overlap, jaws: findJaws(m, p),
  };
}
