/**
 * Volume Drift Trailing System: port of the user's Pine v6 script. Volume-weighted bar pressure → momentum spread → a
 * projected price with an ATR envelope that trails like a supertrend; BUY / SELL = the close crosses the trailing level
 * with the base and trend EMAs, one trade at a time, stop at the recent swing, target × risk.
 * Two fixes: the script checks stop and target on the entry bar itself, whose range came before the entry, and counts
 * the target first when a bar touches both; here a trade is followed from the next bar and the stop counts first.
 * Closed bars only. Pure and DOM-free.
 */
import { type Bar, type Exit, followTrade } from './barTools';
import { atr, ema, highest, lowest, stdev } from './library';

export interface VdParams {
  pressure: number;
  fast: number;
  slow: number;
  stdLen: number;
  atrLen: number;
  envMult: number;
  projLen: number;
  sens: 'Low' | 'Medium' | 'High';
  baseLen: number;
  useTrend: boolean;
  trendLen: number;
  swing: number;
  rr: number;
  useMaxSl: boolean;
  /** % of price. */
  maxSl: number;
}
export const VD_DEFAULTS: VdParams = { pressure: 14, fast: 8, slow: 21, stdLen: 20, atrLen: 14, envMult: 2, projLen: 5, sens: 'Medium', baseLen: 21, useTrend: true, trendLen: 100, swing: 10, rr: 2, useMaxSl: true, maxSl: 3 };
export interface VdTrade extends Exit {
  i: number;
  dir: 1 | -1;
  entry: number;
  stop: number;
  target: number;
}
export interface VdResult {
  trail: number[];
  dir: Array<1 | -1>;
  proj: number[];
  trades: VdTrade[];
  /** Flips of the trailing level, each held until the next one. */
  flips: { wins: number; total: number };
}

/** One step of a trailing band pair: a level only moves in the trend's favour until price closes through it. */
function trailStep(prev: { up: number; dn: number }, up: number, dn: number, pc: number, c: number, dir: 1 | -1): { up: number; dn: number; dir: 1 | -1 } {
  return {
    up: !(prev.up === prev.up) || up < prev.up || pc > prev.up ? up : prev.up,
    dn: !(prev.dn === prev.dn) || dn > prev.dn || pc < prev.dn ? dn : prev.dn,
    dir: c > prev.up ? 1 : c < prev.dn ? -1 : dir,
  };
}

export function runVolumeDrift(b: readonly Bar[], p: VdParams): VdResult {
  const c = b.map((x) => x.c), h = b.map((x) => x.h), l = b.map((x) => x.l);
  const press: number[] = [];
  let num = 0, den = 0;
  const wt = b.map((x) => (x.h - x.l) * (x.c >= x.o ? 1 : -1) * x.v);
  for (let i = 0; i < b.length; i++) {
    num = den = 0;
    for (let k = Math.max(0, i - p.pressure + 1); k <= i; k++) {
      num += wt[k];
      den += b[k].v;
    }
    press.push(i >= p.pressure - 1 && den > 0 ? num / den : 0);
  }
  const f = ema(press, p.fast), s = ema(press, p.slow);
  const spread = f.map((x, i) => x - s[i]);
  const sd = stdev(spread, p.stdLen);
  const a = atr({ open: b.map((x) => x.o), high: h, low: l, close: c, volume: [], delta: [], time: [] }, p.atrLen);
  const proj = ema(b.map((x, i) => (x.c >= x.o ? x.h : x.l) + (sd[i] > 0 ? (spread[i] / sd[i]) * a[i] : 0)), p.projLen);
  const base = ema(c, Math.max(1, Math.round(p.baseLen * { Low: 1.5, Medium: 1, High: 0.6 }[p.sens]))), trend = ema(c, p.trendLen);
  const lo = lowest(l, p.swing), hi = highest(h, p.swing);
  const out: VdResult = { trail: [], dir: [], proj, trades: [], flips: { wins: 0, total: 0 } };
  let band: { up: number; dn: number; dir: 1 | -1 } = { up: NaN, dn: NaN, dir: 1 };
  let flipAt = NaN, free = 0;
  for (let i = 0; i < b.length; i++) {
    const was = band.dir;
    const env = a[i] * p.envMult;
    band = trailStep(band, proj[i] + env, proj[i] - env, c[i - 1], c[i], was);
    const { dir } = band;
    if (dir !== was) {
      if (flipAt === flipAt) {
        out.flips.total++;
        if ((c[i] - flipAt) * was > 0) out.flips.wins++;
      }
      flipAt = c[i];
    }
    out.dir.push(dir);
    out.trail.push(dir === 1 ? band.dn : band.up);
    const t = out.trail;
    const d = c[i] > t[i] && c[i - 1] <= t[i - 1] ? 1 : c[i] < t[i] && c[i - 1] >= t[i - 1] ? -1 : 0;
    if (!d || i < free || !((c[i] - base[i]) * d > 0) || (p.useTrend && !((c[i] - trend[i]) * d > 0))) continue;
    const stop = d === 1 ? lo[i] : hi[i];
    const risk = (c[i] - stop) * d;
    if (!(risk > 0) || (p.useMaxSl && (risk / c[i]) * 100 > p.maxSl)) continue;
    const target = c[i] + d * risk * p.rr;
    const e = followTrade(b, i, d, c[i], stop, target);
    out.trades.push({ i, dir: d, entry: c[i], stop, target, ...e });
    // The next signal can come on the bar after the exit.
    free = e.exitI === undefined ? Infinity : e.exitI + 1;
  }
  return out;
}

export interface VdOpt {
  period: number;
  mult: number;
  /** Win rate 0–1 over `total` flips. */
  win: number;
  total: number;
}
/** The best of 144 plain supertrend settings on these same bars, by win rate. It is picked in hindsight. */
export function vdOptimize(b: readonly Bar[], periodBase: number, periodStep: number, multBase: number, multStep: number, minTrades: number): VdOpt | undefined {
  let best: VdOpt | undefined;
  for (let k = 0; k < 144; k++) {
    const period = periodBase + (k % 12) * periodStep, mult = multBase + Math.floor(k / 12) * multStep;
    let band: { up: number; dn: number; dir: 1 | -1 } = { up: NaN, dn: NaN, dir: 1 };
    let a = NaN, at = NaN, wins = 0, total = 0;
    for (let i = 0; i < b.length; i++) {
      const x = b[i], pc = i ? b[i - 1].c : NaN;
      const tr = i ? Math.max(x.h - x.l, Math.abs(x.h - pc), Math.abs(x.l - pc)) : x.h - x.l;
      a = i ? a + (tr - a) / period : tr;
      const m = (x.h + x.l) / 2, was = band.dir;
      band = trailStep(band, m + mult * a, m - mult * a, pc, x.c, was);
      if (band.dir === was) continue;
      if (at === at) {
        total++;
        if ((x.c - at) * was > 0) wins++;
      }
      at = x.c;
    }
    if (total >= minTrades && wins / total > (best?.win ?? -1)) best = { period, mult, win: wins / total, total };
  }
  return best;
}

export interface VdTrend {
  up: boolean;
  strength: 'High' | 'Medium' | 'Low';
  trending: boolean;
}
/** Direction and slope of one timeframe from its closed candles; undefined = too few of them. */
export function vdTrend(b: readonly Bar[]): VdTrend | undefined {
  const c = b.map((x) => x.c), n = b.length - 1;
  const [f, s, l] = [8, 21, 50].map((k) => ema(c, k));
  const a = atr({ open: b.map((x) => x.o), high: b.map((x) => x.h), low: b.map((x) => x.l), close: c, volume: [], delta: [], time: [] }, 14)[n];
  if (!Number.isFinite(l[n - 5])) return undefined;
  const angle = Math.abs((Math.atan((l[n] - l[n - 5]) / 5 / (a > 0 ? a : 1)) * 180) / Math.PI);
  return { up: f[n] > s[n], strength: angle > 15 ? 'High' : angle > 7 ? 'Medium' : 'Low', trending: angle > 10 };
}
