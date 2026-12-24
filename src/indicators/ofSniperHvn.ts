/**
 * OF Sniper HVN: port of the user's Pine v6 script "Orderflow Sniper HVN".
 *  - The previous day's volume profile gives high-volume nodes (HVN), their peaks, the POC and the thin gaps between.
 *  - ABS: a bar tests a node's edge from outside, one-sided volume is absorbed there and a thin gap leads to the next
 *    node: trade away from the edge, TP1 = near side of that node, TP2 = its peak.
 *  - FADE: a close just outside a node on falling volume, then a close back inside: TP1 = the node's peak, TP2 = its
 *    far side.
 *  - Strong one-sided flow (initiative) blocks trades against it.
 *  - Entry at the close; half off at TP1 and the stop to entry; the rest at TP2, the stop or the end of the window.
 *    In a bar that reaches both, the stop counts first.
 * Closed bars only. Pure and DOM-free. Two changes from the script, both where it would stop with an error or use the
 * wrong node: a day with a single node is allowed (no trades), and a waiting fade is dropped when the profile changes.
 */
import { sessionStart } from '../analysis/ivWalls';
import { nyOffsetMs } from './ebpSuite';

export interface HvnBar {
  t: number;
  o: number;
  h: number;
  l: number;
  c: number;
  v: number;
  /** Volume that traded at the ask / at the bid. */
  buy: number;
  sell: number;
}
export interface HvnParams {
  bins: number;
  hvnK: number;
  lvnK: number;
  tolA: number;
  volMult: number;
  rngMax: number;
  shareMin: number;
  brkA: number;
  taper: number;
  waitBars: number;
  initThr: number;
  initVol: number;
  initMove: number;
  stopMin: number;
  /** Added to the stop distance, in price points. */
  cushion: number;
  minRR: number;
  minTp1: number;
  tp1Pct: number;
  useWin: boolean;
  /** "HHMM-HHMM", New York time. */
  window: string;
}
export const HVN_DEFAULTS: HvnParams = {
  bins: 80, hvnK: 0.5, lvnK: 0.6,
  tolA: 0.35, volMult: 1.2, rngMax: 1.3, shareMin: 0.55,
  brkA: 0.2, taper: 0.9, waitBars: 6,
  initThr: 0.25, initVol: 1.3, initMove: 0.8,
  stopMin: 0.8, cushion: 0.5, minRR: 1, minTp1: 0.25, tp1Pct: 0.5,
  useWin: true, window: '0300-1600',
};
/** The script needs more than this many bars in a day to build a profile from it. */
export const HVN_MIN_BARS = 100;

export interface HvnNode {
  lo: number;
  hi: number;
  peak: number;
  /** A thin (low-volume) gap separates it from the next node up. */
  gap: boolean;
}
export interface HvnProfile {
  nodes: HvnNode[];
  poc: number;
}
export type HvnExit = 'SL' | 'BE' | 'TP2' | 'SESS';
export interface HvnTrade {
  i: number;
  dir: 1 | -1;
  type: 'ABS' | 'FADE';
  entry: number;
  /** The stop at entry; after TP1 it sits at the entry. */
  stop: number;
  tp1: number;
  tp2: number;
  risk: number;
  tp1I?: number;
  exitI?: number;
  how?: HvnExit;
  r?: number;
}
export interface HvnResult {
  /** The profile in use on the last bar and the bar it started on. */
  profile?: HvnProfile;
  from: number;
  /** Bars in the day the current profile was (or could not be) built from. */
  priorBars: number;
  trades: HvnTrade[];
  open?: HvnTrade;
  atr: number;
  inWindow: boolean;
}

/** The price step of a market, from its own prices (greatest common step). Give it a fixed stretch of bars: more bars can find a finer step. */
export function priceStep(b: ReadonlyArray<{ o: number; h: number; l: number; c: number }>): number {
  let dec = 0;
  const px = b.slice(-1500).flatMap((x) => [x.o, x.h, x.l, x.c]);
  for (const p of px) while (dec < 8 && Math.abs(p * 10 ** dec - Math.round(p * 10 ** dec)) > 1e-6 * Math.max(1, 10 ** (dec - 4))) dec++;
  let g = 0;
  for (const p of px) {
    let a = Math.round(p * 10 ** dec);
    while (a) [g, a] = [a, g % a];
  }
  return g > 0 ? g / 10 ** dec : 1e-8;
}

/** Volume profile of one day's bars → nodes, peaks, thin gaps and the POC. */
export function hvnProfile(day: readonly HvnBar[], p: HvnParams, tick: number): HvnProfile {
  let lo = Infinity, hi = -Infinity;
  for (const x of day) {
    lo = Math.min(lo, x.l);
    hi = Math.max(hi, x.h);
  }
  const bs = Math.max(tick, Math.round((hi - lo) / p.bins / tick) * tick);
  const binOf = (px: number) => Math.floor((px - lo) / bs);
  const nb = binOf(hi) + 1;
  const vol = new Array<number>(nb).fill(0);
  for (const x of day) {
    const a = binOf(x.l), z = binOf(x.h);
    for (let j = a; j <= z; j++) vol[j] += x.v / (z - a + 1);
  }
  const sm = vol.map((v, j) => (vol[Math.max(j - 1, 0)] + v + vol[Math.min(j + 1, nb - 1)]) / 3);
  const mean = sm.reduce((s, v) => s + v, 0) / nb;
  const sd = nb > 1 ? Math.sqrt(sm.reduce((s, v) => s + (v - mean) ** 2, 0) / (nb - 1)) : 0;
  const thr = mean + p.hvnK * sd;
  const poc = lo + (sm.indexOf(Math.max(...sm)) + 0.5) * bs;
  const spans: Array<[number, number]> = [];
  for (let j = 0, zs = -1; j <= nb; j++) {
    const on = j < nb && sm[j] >= thr;
    if (on && zs < 0) zs = j;
    if (!on && zs >= 0) {
      spans.push([zs, j - 1]);
      zs = -1;
    }
  }
  const nodes = spans.map(([a, z], k): HvnNode => {
    let pk = a;
    for (let q = a; q <= z; q++) if (sm[q] > sm[pk]) pk = q;
    const next = spans[k + 1];
    const between = next ? sm.slice(z + 1, next[0]) : [];
    return { lo: lo + a * bs, hi: lo + (z + 1) * bs, peak: lo + (pk + 0.5) * bs, gap: between.length >= 2 && Math.min(...between) <= p.lvnK * mean };
  });
  return { nodes, poc };
}

export function parseHvnWindow(s: string): [number, number] | undefined {
  const m = /^([01]\d|2[0-4])([0-5]\d)-([01]\d|2[0-4])([0-5]\d)$/.exec(s.trim());
  if (!m) return undefined;
  const a = Number(m[1]) * 60 + Number(m[2]), z = Number(m[3]) * 60 + Number(m[4]);
  return a > 1440 || z > 1440 || a % 1440 === z % 1440 ? undefined : [a % 1440, z % 1440];
}

/** `day`: a new trading day starts at 00:00 UTC (24/7 markets) or 18:00 New York (futures, metals, forex). */
export function runOfSniperHvn(b: readonly HvnBar[], p: HvnParams = HVN_DEFAULTS, day: 'utc' | 'cme' = 'cme', tick?: number): HvnResult {
  const n = b.length;
  const win = parseHvnWindow(p.window);
  const inWinAt = (t: number) => {
    if (!p.useWin || !win) return true;
    const min = Math.floor(((((t + nyOffsetMs(t)) % 86_400_000) + 86_400_000) % 86_400_000) / 60_000);
    return win[0] < win[1] ? min >= win[0] && min < win[1] : min >= win[0] || min < win[1];
  };
  const out: HvnResult = { from: 0, priorBars: 0, trades: [], atr: NaN, inWindow: n > 0 && inWinAt(b[n - 1].t) };
  let atr = NaN, trSum = 0;
  let dayFrom = 0, dayKey = NaN;
  let nodes: HvnNode[] = [];
  let tr: HvnTrade | undefined;
  let arm: { i: number; z: HvnNode; dir: 1 | -1; ext: number } | undefined;
  let wasIn = false;
  const sum = (i: number, len: number, f: (x: HvnBar) => number) => {
    if (i < len - 1) return NaN;
    let s = 0;
    for (let k = i - len + 1; k <= i; k++) s += f(b[k]);
    return s;
  };

  for (let i = 0; i < n; i++) {
    const x = b[i];
    const range = i ? Math.max(x.h - x.l, Math.abs(x.h - b[i - 1].c), Math.abs(x.l - b[i - 1].c)) : x.h - x.l;
    if (i < 14) {
      trSum += range;
      if (i === 13) atr = trSum / 14;
    } else atr = (atr * 13 + range) / 14;

    const key = sessionStart(x.t, day, nyOffsetMs);
    const newDay = i > 0 && key !== dayKey;
    dayKey = key;
    if (newDay) {
      const prior = b.slice(dayFrom, i);
      out.priorBars = prior.length;
      out.profile = prior.length > HVN_MIN_BARS ? hvnProfile(prior, p, tick ?? priceStep(prior)) : undefined;
      nodes = out.profile?.nodes ?? [];
      out.from = dayFrom = i;
      arm = undefined;
    }
    const inWin = inWinAt(x.t);
    const endOfWin = wasIn && !inWin;
    wasIn = inWin;

    if (tr) {
      const { dir, entry, risk } = tr;
      const hit = (px: number) => (dir === 1 ? x.h >= px : x.l <= px);
      const rOf = (px: number) => ((px - entry) * dir) / risk;
      const part = p.tp1Pct * rOf(tr.tp1);
      const stop = tr.tp1I === undefined ? tr.stop : entry;
      if (dir === 1 ? x.l <= stop : x.h >= stop) {
        tr.how = tr.tp1I === undefined ? 'SL' : 'BE';
        tr.r = tr.tp1I === undefined ? -1 : part;
      } else {
        if (tr.tp1I === undefined && hit(tr.tp1)) tr.tp1I = i;
        const half = tr.tp1I !== undefined;
        if (half && hit(tr.tp2)) {
          tr.how = 'TP2';
          tr.r = part + (1 - p.tp1Pct) * rOf(tr.tp2);
        } else if (endOfWin || newDay) {
          tr.how = 'SESS';
          tr.r = half ? part + (1 - p.tp1Pct) * rOf(x.c) : rOf(x.c);
        }
      }
      if (tr.how) {
        tr.exitI = i;
        tr = undefined;
      }
    }

    if (tr || nodes.length < 2 || !inWin || i <= 25 || newDay) continue;
    const avgV = sum(i, 20, (q) => q.v) / 20;
    const dS = sum(i, 5, (q) => q.buy - q.sell), vS = sum(i, 5, (q) => q.buy + q.sell);
    const mv = x.c - b[i - 5].c;
    const strong = vS > 0 && Math.abs(dS) / vS >= p.initThr && vS >= p.initVol * 5 * avgV && Math.abs(mv) >= p.initMove * atr && mv > 0 === dS > 0;
    const initDir = strong ? (dS > 0 ? 1 : -1) : 0;
    const vol3 = sum(i, 3, (q) => q.v) / 3;
    const prior5 = sum(i - 1, 5, (q) => q.c) / 5;
    const rng = x.h - x.l;
    const tol = p.tolA * atr;
    const flow = Math.max(x.buy + x.sell, 1);
    let s: { dir: 1 | -1; type: HvnTrade['type']; base: number; tp1: number; tp2: number } | undefined;

    const absorbed = x.v >= p.volMult * avgV && rng <= p.rngMax * atr;
    for (let k = 0; k < nodes.length && absorbed && !s; k++) {
      const z = nodes[k], up = nodes[k + 1], dn = nodes[k - 1];
      if (up && z.gap && prior5 > z.hi && Math.abs(x.l - z.hi) <= tol) {
        if (x.sell / flow >= p.shareMin && x.c >= z.hi - tol / 2 && x.c > x.l + 0.4 * rng && initDir !== -1) s = { dir: 1, type: 'ABS', base: Math.min(x.l, z.hi), tp1: up.lo, tp2: up.peak };
      }
      if (!s && dn?.gap && prior5 < z.lo && Math.abs(x.h - z.lo) <= tol) {
        if (x.buy / flow >= p.shareMin && x.c <= z.lo + tol / 2 && x.c < x.h - 0.4 * rng && initDir !== 1) s = { dir: -1, type: 'ABS', base: Math.max(x.h, z.lo), tp1: dn.hi, tp2: dn.peak };
      }
    }
    if (!s) {
      if (arm && i - arm.i <= p.waitBars) {
        const { z, dir } = arm;
        arm.ext = dir === -1 ? Math.max(arm.ext, x.h) : Math.min(arm.ext, x.l);
        if ((dir === -1 ? x.c < z.hi : x.c > z.lo) && initDir !== -dir) {
          s = { dir, type: 'FADE', base: arm.ext, tp1: z.peak, tp2: dir === -1 ? z.lo : z.hi };
          arm = undefined;
        }
      } else {
        arm = undefined;
        const pc = b[i - 1].c, d = p.brkA * atr;
        if (vol3 <= p.taper * avgV)
          for (const z of nodes) {
            if (x.c > z.hi + d && pc <= z.hi + d && initDir !== 1 && x.buy > x.sell) arm = { i, z, dir: -1, ext: x.h };
            else if (x.c < z.lo - d && pc >= z.lo - d && initDir !== -1 && x.sell > x.buy) arm = { i, z, dir: 1, ext: x.l };
            if (arm) break;
          }
      }
    }
    if (!s) continue;
    const risk = Math.max(Math.abs(x.c - s.base), p.stopMin * atr) + p.cushion;
    const d1 = (s.tp1 - x.c) * s.dir, d2 = (s.tp2 - x.c) * s.dir;
    if (!(d1 >= p.minTp1 * atr && d2 > d1 && d1 / risk >= p.minRR)) continue;
    tr = { i, dir: s.dir, type: s.type, entry: x.c, stop: x.c - s.dir * risk, tp1: s.tp1, tp2: s.tp2, risk };
    out.trades.push(tr);
  }
  out.open = tr;
  out.atr = atr;
  return out;
}
