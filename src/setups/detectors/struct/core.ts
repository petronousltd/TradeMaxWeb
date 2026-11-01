/**
 * Shared plumbing for the structure / session detectors: a per-bars-array prep cache (OHLCV arrays, ATR, EMAs,
 * pivots, time-zone arrays, day aggregation), the signal builder that enforces the SetupSignal contract
 * (stop on the losing side, targets on the winning side nearest-first, tick rounding, 0–100 score), and small
 * price-action helpers. Everything reads closed bars only (ctx.bars); nothing here reads ctx.forming.
 */
import { Detector, Dir, ParamDef, Params, SBar, SetupContext, SetupSignal, Style, RiskClass } from '../../types';
import { ema as emaFn, rsi as rsiFn, sma as smaFn, rma } from '../../../indicators/library';
import { findPivots } from '../../../core/swings';

/** Bars kept for day/session aggregation (≈3.5 days of 1-minute bars). */
export const BIG_WINDOW = 5000;
/** Bars scanned by pattern / structure logic (the brief's ~500). */
export const PATTERN_WINDOW = 500;

const DAY = 86_400_000;

// ── Time zones (Intl, DST-correct, cached per 15-minute bucket) ──────────────────────────────────────────

const tzFmt = new Map<string, Intl.DateTimeFormat>();
const offCache = new Map<string, number>();

function fmtFor(tz: string): Intl.DateTimeFormat {
  let f = tzFmt.get(tz);
  if (!f) {
    f = new Intl.DateTimeFormat('en-US', { timeZone: tz, hourCycle: 'h23', year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', second: '2-digit' });
    tzFmt.set(tz, f);
  }
  return f;
}

/** UTC offset of `tz` at `t`, in minutes (local = utc + offset). DST transitions fall on quarter-hour UTC boundaries. */
export function tzOffsetMin(tz: string, t: number): number {
  const bucket = Math.floor(t / 900_000);
  const key = `${tz}|${bucket}`;
  const hit = offCache.get(key);
  if (hit !== undefined) return hit;
  const parts: Record<string, string> = {};
  for (const p of fmtFor(tz).formatToParts(t)) parts[p.type] = p.value;
  const asUtc = Date.UTC(+parts.year, +parts.month - 1, +parts.day, +parts.hour % 24, +parts.minute, +parts.second);
  const off = Math.round((asUtc - Math.floor(t / 1000) * 1000) / 60_000);
  if (offCache.size > 200_000) offCache.clear();
  offCache.set(key, off);
  return off;
}

/** Local wall-clock pieces of `t` in `tz`. */
export function localParts(t: number, tz: string): { dayNum: number; min: number; dow: number; y: number; m: number; d: number } {
  const lm = t + tzOffsetMin(tz, t) * 60_000;
  const dayNum = Math.floor(lm / DAY);
  const dt = new Date(dayNum * DAY);
  return { dayNum, min: Math.floor((lm - dayNum * DAY) / 60_000), dow: dt.getUTCDay(), y: dt.getUTCFullYear(), m: dt.getUTCMonth() + 1, d: dt.getUTCDate() };
}

export function hhmm(s: string): number {
  const [h, m] = String(s).split(':').map(Number);
  return (h || 0) * 60 + (m || 0);
}

/** Calendar pieces of a local day number (days since 1970-01-01 in the zone). */
export function ymdOf(dayNum: number): { y: number; m: number; d: number; dow: number } {
  const dt = new Date(dayNum * DAY);
  return { y: dt.getUTCFullYear(), m: dt.getUTCMonth() + 1, d: dt.getUTCDate(), dow: dt.getUTCDay() };
}

export interface TzArrays {
  /** Minutes since local midnight. */
  min: Int16Array;
  /** Local calendar day number. */
  day: Int32Array;
  /** 0 = Sunday. */
  dow: Int8Array;
}

/** True when local minute `m` is in [start, start+len) (wraps midnight). */
export function inWin(m: number, start: number, len: number): boolean {
  const e = start + len;
  return e <= 1440 ? m >= start && m < e : m >= start || m < e - 1440;
}

// ── Prep cache ─────────────────────────────────────────────────────────────────────────────────────────

export interface Prep {
  ctx: SetupContext;
  b: SBar[];
  n: number;
  /** Last closed bar index. */
  L: number;
  /** First index of the pattern window. */
  S: number;
  t: number[];
  o: number[];
  h: number[];
  l: number[];
  c: number[];
  v: number[];
  atr: number[];
  /** ATR(14) at the last bar (never 0). */
  A: number;
  tick: number;
  memo: Map<string, unknown>;
}

interface CacheEntry {
  n: number;
  lastT: number;
  tz: string;
  tick: number;
  p: Prep;
}
const prepCache = new WeakMap<SBar[], CacheEntry>();

export function prep(ctx: SetupContext): Prep {
  const all = ctx.bars;
  const lastT = all.length ? all[all.length - 1].t : 0;
  const hit = prepCache.get(all);
  if (hit && hit.n === all.length && hit.lastT === lastT && hit.tz === ctx.tz && hit.tick === ctx.tick) return { ...hit.p, ctx };
  const b = all.length > BIG_WINDOW ? all.slice(all.length - BIG_WINDOW) : all;
  const n = b.length;
  const t = new Array<number>(n), o = new Array<number>(n), h = new Array<number>(n), l = new Array<number>(n), c = new Array<number>(n), v = new Array<number>(n);
  for (let i = 0; i < n; i++) {
    const x = b[i];
    t[i] = x.t; o[i] = x.o; h[i] = x.h; l[i] = x.l; c[i] = x.c; v[i] = x.v;
  }
  const tr = new Array<number>(n);
  for (let i = 0; i < n; i++) tr[i] = i === 0 ? h[0] - l[0] : Math.max(h[i] - l[i], Math.abs(h[i] - c[i - 1]), Math.abs(l[i] - c[i - 1]));
  let atr = rma(tr, 14);
  if (n < 14) atr = tr.map((_, i) => tr.slice(0, i + 1).reduce((a, x) => a + x, 0) / (i + 1));
  let A = n ? atr[n - 1] : 0;
  if (!(A > 0)) A = n ? Math.max(1e-12, (h[n - 1] - l[n - 1]) || Math.abs(c[n - 1]) * 1e-4 || 1e-9) : 1e-9;
  const p: Prep = { ctx, b, n, L: n - 1, S: Math.max(0, n - PATTERN_WINDOW), t, o, h, l, c, v, atr, A, tick: ctx.tick > 0 ? ctx.tick : 0, memo: new Map() };
  prepCache.set(all, { n: all.length, lastT, tz: ctx.tz, tick: ctx.tick, p });
  return p;
}

export function memo<T>(P: Prep, key: string, f: () => T): T {
  if (P.memo.has(key)) return P.memo.get(key) as T;
  const v = f();
  P.memo.set(key, v);
  return v;
}

export const emaOf = (P: Prep, len: number) => memo(P, `ema${len}`, () => emaFn(P.c, len));
export const rsiOf = (P: Prep, len: number) => memo(P, `rsi${len}`, () => rsiFn(P.c, len));
export const volSma = (P: Prep, len = 20) => memo(P, `vsma${len}`, () => smaFn(P.v, len));
export const atrAt = (P: Prep, i: number) => (P.atr[i] > 0 ? P.atr[i] : P.A);

export function tzArr(P: Prep, tz: string): TzArrays {
  return memo(P, `tz:${tz}`, () => {
    const min = new Int16Array(P.n), day = new Int32Array(P.n), dow = new Int8Array(P.n);
    for (let i = 0; i < P.n; i++) {
      const lm = P.t[i] + tzOffsetMin(tz, P.t[i]) * 60_000;
      const d = Math.floor(lm / DAY);
      day[i] = d;
      min[i] = Math.floor((lm - d * DAY) / 60_000);
      dow[i] = (((d + 4) % 7) + 7) % 7; // 1970-01-01 was a Thursday
    }
    return { min, day, dow };
  });
}

export interface DayAgg {
  /** Session-day number (local calendar day, shifted by the session start). */
  key: number;
  i0: number;
  i1: number;
  o: number;
  h: number;
  l: number;
  c: number;
  v: number;
}

/**
 * Day aggregation in `tz` with a session start (minutes after local midnight; e.g. 1080 = 18:00 → bars after 18:00
 * belong to the next date like CME / FX rollover). The last entry may be the current, incomplete day.
 */
export function days(P: Prep, tz: string, startMin = 0): { list: DayAgg[]; of: Int32Array } {
  return memo(P, `days:${tz}:${startMin}`, () => {
    const z = tzArr(P, tz);
    const list: DayAgg[] = [];
    const of = new Int32Array(P.n);
    for (let i = 0; i < P.n; i++) {
      const key = startMin > 0 ? (z.min[i] >= startMin ? z.day[i] + 1 : z.day[i]) : z.day[i];
      const cur = list[list.length - 1];
      if (!cur || cur.key !== key) list.push({ key, i0: i, i1: i, o: P.o[i], h: P.h[i], l: P.l[i], c: P.c[i], v: P.v[i] });
      else {
        cur.i1 = i;
        if (P.h[i] > cur.h) cur.h = P.h[i];
        if (P.l[i] < cur.l) cur.l = P.l[i];
        cur.c = P.c[i];
        cur.v += P.v[i];
      }
      of[i] = list.length - 1;
    }
    return { list, of };
  });
}

/** Average daily range of the last up-to-14 completed days, or a scaled bar ATR when there are too few days. */
export function dailyAtr(P: Prep, tz: string): number {
  return memo(P, `datr:${tz}`, () => {
    const { list } = days(P, tz);
    const done = list.slice(Math.max(0, list.length - 15), list.length - 1);
    if (done.length >= 3) return done.reduce((a, d) => a + (d.h - d.l), 0) / done.length;
    const perDay = Math.max(1, DAY / Math.max(1, P.ctx.tfMs));
    return P.A * Math.sqrt(perDay);
  });
}

// ── Swings / structure ──────────────────────────────────────────────────────────────────────────────────

export interface Swing {
  i: number;
  p: number;
  kind: 'high' | 'low';
  /** First bar index at which the pivot is known (no repaint before this). */
  conf: number;
}

/** Fractal pivots (k bars each side) inside the pattern window, alternated (runs collapse to their extreme). */
export function swings(P: Prep, k = 3): Swing[] {
  return memo(P, `sw${k}`, () => {
    const hs = P.h.slice(P.S), ls = P.l.slice(P.S);
    const piv = findPivots(hs, ls, k).map((x) => ({ i: x.index + P.S, p: x.price, kind: x.kind, conf: x.index + P.S + k }));
    piv.sort((a, b) => a.i - b.i || (a.kind === 'high' ? -1 : 1));
    const out: Swing[] = [];
    for (const s of piv) {
      const last = out[out.length - 1];
      if (last && last.kind === s.kind) {
        if ((s.kind === 'high' && s.p > last.p) || (s.kind === 'low' && s.p < last.p)) out[out.length - 1] = s;
      } else if (last && last.i === s.i) continue;
      else out.push(s);
    }
    return out;
  });
}

/** Raw (non-alternated) pivots in the pattern window. */
export function pivots(P: Prep, k = 3): Swing[] {
  return memo(P, `pv${k}`, () => {
    const piv = findPivots(P.h.slice(P.S), P.l.slice(P.S), k).map((x) => ({ i: x.index + P.S, p: x.price, kind: x.kind, conf: x.index + P.S + k }));
    return piv.sort((a, b) => a.i - b.i);
  });
}

/** ATR-threshold ZigZag with the confirmation bar recorded (a swing is known only once price reverses by `thr`). */
export function zigzagConf(P: Prep, thrAtr: number): Swing[] {
  return memo(P, `zz${thrAtr}`, () => {
    const out: Swing[] = [];
    let dir = 0;
    let hi = P.S, lo = P.S;
    for (let i = P.S + 1; i < P.n; i++) {
      const thr = thrAtr * atrAt(P, i);
      if (dir === 0) {
        if (P.h[i] > P.h[hi]) hi = i;
        if (P.l[i] < P.l[lo]) lo = i;
        if (P.h[hi] - P.l[lo] >= thr) {
          if (lo < hi) { out.push({ i: lo, p: P.l[lo], kind: 'low', conf: i }); dir = 1; }
          else { out.push({ i: hi, p: P.h[hi], kind: 'high', conf: i }); dir = -1; }
        }
      } else if (dir === 1) {
        if (P.h[i] > P.h[hi]) hi = i;
        else if (P.h[hi] - P.l[i] >= thr) { out.push({ i: hi, p: P.h[hi], kind: 'high', conf: i }); dir = -1; lo = i; }
      } else {
        if (P.l[i] < P.l[lo]) lo = i;
        else if (P.h[i] - P.l[lo] >= thr) { out.push({ i: lo, p: P.l[lo], kind: 'low', conf: i }); dir = 1; hi = i; }
      }
    }
    return out;
  });
}

/** Last confirmed swing high / low known at each bar (from k-fractal pivots). */
export function structure(P: Prep, k = 3): { shP: Float64Array; shI: Int32Array; slP: Float64Array; slI: Int32Array } {
  return memo(P, `st${k}`, () => {
    const pv = [...pivots(P, k)].sort((a, b) => a.conf - b.conf);
    const shP = new Float64Array(P.n).fill(NaN), slP = new Float64Array(P.n).fill(NaN);
    const shI = new Int32Array(P.n).fill(-1), slI = new Int32Array(P.n).fill(-1);
    let j = 0, hp = NaN, hi = -1, lp = NaN, li = -1;
    for (let i = 0; i < P.n; i++) {
      while (j < pv.length && pv[j].conf <= i) {
        if (pv[j].kind === 'high') { hp = pv[j].p; hi = pv[j].i; } else { lp = pv[j].p; li = pv[j].i; }
        j++;
      }
      shP[i] = hp; shI[i] = hi; slP[i] = lp; slI[i] = li;
    }
    return { shP, shI, slP, slI };
  });
}

export interface Level {
  price: number;
  touches: number;
  /** Bar time of the earliest pivot in the cluster (stable anchor). */
  t0: number;
  lastI: number;
}

/** Horizontal S/R levels: confirmed pivots (k) clustered within `tolAtr`×ATR, ≥ minTouches pivots each. */
export function levels(P: Prep, k = 3, tolAtr = 0.3, minTouches = 2): Level[] {
  return memo(P, `lv${k}:${tolAtr}:${minTouches}`, () => {
    const pv = pivots(P, k).filter((x) => x.conf <= P.L);
    const sorted = [...pv].sort((a, b) => a.p - b.p);
    const tol = tolAtr * P.A;
    const out: Level[] = [];
    let grp: Swing[] = [];
    const flush = () => {
      if (grp.length >= minTouches) {
        out.push({ price: grp.reduce((a, x) => a + x.p, 0) / grp.length, touches: grp.length, t0: P.t[Math.min(...grp.map((x) => x.i))], lastI: Math.max(...grp.map((x) => x.i)) });
      }
      grp = [];
    };
    for (const s of sorted) {
      if (grp.length && s.p - grp[0].p > tol) flush();
      grp.push(s);
    }
    flush();
    return out;
  });
}

// ── Candle helpers ──────────────────────────────────────────────────────────────────────────────────────

export const body = (P: Prep, i: number) => Math.abs(P.c[i] - P.o[i]);
export const range = (P: Prep, i: number) => P.h[i] - P.l[i];
export const bull = (P: Prep, i: number) => P.c[i] > P.o[i];
export const bear = (P: Prep, i: number) => P.c[i] < P.o[i];
/** Close location in the bar range, 0 = low, 1 = high. */
export const clv = (P: Prep, i: number) => (range(P, i) > 0 ? (P.c[i] - P.l[i]) / range(P, i) : 0.5);
export const sgn = (d: Dir) => (d === 'long' ? 1 : -1);

/** Close crossing: close of i beyond `lvl` and close of i-1 not. */
export function crossed(P: Prep, i: number, lvl: number, dir: Dir): boolean {
  if (i < 1) return false;
  return dir === 'long' ? P.c[i] > lvl && P.c[i - 1] <= lvl : P.c[i] < lvl && P.c[i - 1] >= lvl;
}

/** Rejection candle at i for `dir` (long = closes in the upper half with a lower wick, or bullish). */
export function rejects(P: Prep, i: number, dir: Dir): boolean {
  return dir === 'long' ? clv(P, i) >= 0.5 && P.c[i] >= P.o[i] : clv(P, i) <= 0.5 && P.c[i] <= P.o[i];
}

/**
 * Two-phase pattern state for an entry stop at `trig` placed after pattern bar `j`, invalidated at `inval`.
 * 'forming' while waiting (≤ maxWait bars), 'triggered' only when the LAST closed bar is the first to trade
 * through the trigger without also touching the invalidation, else null.
 */
export function pending(P: Prep, j: number, dir: Dir, trig: number, inval: number, maxWait = 3): 'forming' | 'triggered' | null {
  if (j > P.L || j < 0) return null;
  for (let i = j + 1; i <= P.L; i++) {
    const hit = dir === 'long' ? P.h[i] >= trig : P.l[i] <= trig;
    const dead = dir === 'long' ? P.l[i] <= inval : P.h[i] >= inval;
    if (dead) return null;
    if (hit) return i === P.L ? 'triggered' : null;
  }
  return P.L - j < maxWait ? 'forming' : null;
}

// ── Volume profile (volume or time weighted) ────────────────────────────────────────────────────────────

export interface Profile {
  lo: number;
  step: number;
  vol: number[];
  poc: number;
  vah: number;
  val: number;
}

/** Profile of bars [i0, i1]: each bar's weight spread evenly over the bins its range covers. `tpo` weights by time. */
export function profile(P: Prep, i0: number, i1: number, bins = 50, tpo = false, vaPct = 0.7): Profile | null {
  if (i1 < i0) return null;
  let lo = Infinity, hi = -Infinity;
  for (let i = i0; i <= i1; i++) { if (P.l[i] < lo) lo = P.l[i]; if (P.h[i] > hi) hi = P.h[i]; }
  if (!(hi > lo)) return null;
  const step = (hi - lo) / bins;
  const vol = new Array<number>(bins).fill(0);
  for (let i = i0; i <= i1; i++) {
    const a = Math.min(bins - 1, Math.floor((P.l[i] - lo) / step));
    const z = Math.min(bins - 1, Math.floor((P.h[i] - lo) / step));
    const w = (tpo ? 1 : P.v[i]) / (z - a + 1);
    for (let k = a; k <= z; k++) vol[k] += w;
  }
  let pk = 0;
  for (let k = 1; k < bins; k++) if (vol[k] > vol[pk]) pk = k;
  const total = vol.reduce((a, x) => a + x, 0);
  let lo2 = pk, hi2 = pk, acc = vol[pk];
  while (acc < total * vaPct && (lo2 > 0 || hi2 < bins - 1)) {
    const up = hi2 < bins - 1 ? vol[hi2 + 1] : -1;
    const dn = lo2 > 0 ? vol[lo2 - 1] : -1;
    if (up >= dn) { hi2++; acc += vol[hi2]; } else { lo2--; acc += vol[lo2]; }
  }
  return { lo, step, vol, poc: lo + (pk + 0.5) * step, vah: lo + (hi2 + 1) * step, val: lo + lo2 * step };
}

// ── Session VWAP ───────────────────────────────────────────────────────────────────────────────────────

/** Session VWAP (hlc3 × volume, reset at each session-day of `tz`/`startMin`) and its stdev band. */
export function vwap(P: Prep, tz: string, startMin = 0): { vw: Float64Array; sd: Float64Array } {
  return memo(P, `vwap:${tz}:${startMin}`, () => {
    const { of } = days(P, tz, startMin);
    const vw = new Float64Array(P.n), sd = new Float64Array(P.n);
    let pv = 0, vv = 0, p2 = 0, cur = -1;
    for (let i = 0; i < P.n; i++) {
      if (of[i] !== cur) { cur = of[i]; pv = 0; vv = 0; p2 = 0; }
      const tp = (P.h[i] + P.l[i] + P.c[i]) / 3;
      const w = P.v[i] > 0 ? P.v[i] : 1e-9;
      pv += tp * w; vv += w; p2 += tp * tp * w;
      vw[i] = pv / vv;
      sd[i] = Math.sqrt(Math.max(0, p2 / vv - vw[i] * vw[i]));
    }
    return { vw, sd };
  });
}

// ── Signal builder ──────────────────────────────────────────────────────────────────────────────────────

export interface Draft {
  dir: Dir;
  state: 'forming' | 'triggered';
  /** Anchor bar time used in the id (stable across forming → triggered). */
  anchor: number;
  score: number;
  entry: number;
  type?: 'market' | 'limit' | 'stop';
  zone?: [number, number];
  stop: number;
  /** Structure targets first; R multiples are appended by `rs`. */
  targets: number[];
  rs?: number[];
  reasons: string[];
  waitingFor?: string[];
  how: string;
  invalidation: string;
  management: string;
  barTime?: number;
  expires?: number;
  meta?: Record<string, number | string>;
}

function roundTo(x: number, tick: number, mode: 'near' | 'up' | 'down' = 'near'): number {
  if (!(tick > 0)) return x;
  const q = x / tick;
  const r = mode === 'up' ? Math.ceil(q - 1e-9) : mode === 'down' ? Math.floor(q + 1e-9) : Math.round(q);
  return +(r * tick).toPrecision(12);
}

/** Builds a contract-valid SetupSignal or returns null when entry/stop/targets cannot satisfy the contract. */
export function mk(det: string, P: Prep, d: Draft): SetupSignal | null {
  const s = sgn(d.dir);
  const tick = P.tick;
  if (![d.entry, d.stop].every(Number.isFinite)) return null;
  const entry = roundTo(d.entry, tick);
  const stop = roundTo(d.stop, tick, d.dir === 'long' ? 'down' : 'up');
  const risk = (entry - stop) * s;
  if (!(risk > 0) || (tick > 0 && risk < tick)) return null;
  const minGap = Math.max(risk * 0.25, tick);
  const cand: number[] = [];
  const push = (x: number) => {
    if (!Number.isFinite(x)) return;
    const r = roundTo(x, tick);
    if ((r - entry) * s < minGap) return;
    if (cand.some((y) => Math.abs(y - r) < risk * 0.3)) return;
    cand.push(r);
  };
  d.targets.forEach(push);
  (d.rs ?? [1, 2, 3]).forEach((m) => push(entry + s * m * risk));
  if (!cand.length) push(entry + s * 2 * risk);
  cand.sort((a, b) => (a - b) * s);
  const targets = cand.slice(0, 4);
  const waitingFor = d.state === 'forming' ? (d.waitingFor?.length ? d.waitingFor : ['trigger condition on a closed bar']) : undefined;
  const sig: SetupSignal = {
    id: `${det}:${d.dir}:${d.anchor}`,
    detector: det,
    dir: d.dir,
    state: d.state,
    score: Math.max(0, Math.min(100, Math.round(d.score))),
    entry: { type: d.type ?? 'market', price: entry, ...(d.zone ? { zone: [Math.min(...d.zone), Math.max(...d.zone)] as [number, number] } : {}) },
    stop,
    targets,
    reasons: d.reasons,
    how: d.how,
    invalidation: d.invalidation,
    management: d.management,
    barTime: d.barTime ?? P.t[P.L],
  };
  if (waitingFor) sig.waitingFor = waitingFor;
  if (d.expires !== undefined) sig.expiresInBars = d.expires;
  sig.meta = { rr1: +((Math.abs(targets[0] - entry) / risk).toFixed(2)), ...(d.meta ?? {}) };
  return sig;
}

export const fmtP = (P: Prep, x: number) => {
  const dec = P.tick > 0 ? Math.max(0, Math.min(10, Math.ceil(-Math.log10(P.tick) - 1e-9))) : 5;
  return x.toFixed(dec);
};

/** Standard management plan text. */
export function mgmt(dir: Dir, opts: { trail?: 'swing' | 'atr' | 'ema' | 'none'; time?: string; extra?: string } = {}): string {
  const side = dir === 'long' ? 'under' : 'above';
  const sw = dir === 'long' ? 'swing low' : 'swing high';
  const trail =
    opts.trail === 'atr' ? `trail the rest 2×ATR ${side} the best close` :
    opts.trail === 'ema' ? `trail the rest ${side} the 20 EMA (exit on a close through it)` :
    opts.trail === 'none' ? 'exit the rest at TP2' :
    `trail the rest ${side} each new confirmed ${sw}`;
  return [`Take 50% at TP1 and move the stop to breakeven; ${trail}.`, opts.extra, opts.time ? `Time stop: ${opts.time}.` : ''].filter(Boolean).join(' ');
}

/** Generic confluence: trend (EMA50 and its slope), relative volume and HTF alignment. */
export function confluence(P: Prep, dir: Dir, i = P.L): { pts: number; reasons: string[] } {
  const e = emaOf(P, 50);
  const s = sgn(dir);
  const reasons: string[] = [];
  let pts = 0;
  if (Number.isFinite(e[i]) && i >= 5 && Number.isFinite(e[i - 5])) {
    const eps = 0.02 * P.A;
    const up = (P.c[i] - e[i]) * s > eps && (e[i] - e[i - 5]) * s > eps;
    const against = (P.c[i] - e[i]) * s < -eps && (e[i] - e[i - 5]) * s < -eps;
    if (up) { pts += 10; reasons.push('With the trend (EMA50 side and slope)'); }
    else if (against) pts -= 8;
  }
  const vs = volSma(P, 20);
  if (Number.isFinite(vs[i]) && vs[i] > 0 && P.v[i] >= 1.5 * vs[i]) { pts += 6; reasons.push(`Volume ${(P.v[i] / vs[i]).toFixed(1)}× average`); }
  const htf = P.ctx.htf?.bars;
  if (htf && htf.length >= 21) {
    const hc = htf.map((x) => x.c);
    const he = emaFn(hc, 20);
    const last = hc.length - 1;
    if (Number.isFinite(he[last])) {
      if ((hc[last] - he[last]) * s > 0) { pts += 8; reasons.push('Higher timeframe aligned (close vs HTF EMA20)'); }
      else pts -= 6;
    }
  }
  return { pts, reasons };
}

/** Nearest clustered S/R level beyond `price` in direction `dir` (for structure targets). */
export function nextLevel(P: Prep, price: number, dir: Dir, minDist = 0): number | undefined {
  const s = sgn(dir);
  let best: number | undefined;
  for (const lv of levels(P)) {
    const d = (lv.price - price) * s;
    if (d > minDist && (best === undefined || (lv.price - best) * s < 0)) best = lv.price;
  }
  return best;
}

/** Recent confirmed swing extreme beyond price in `dir` (structure target), searched over the last `look` swings. */
export function nextSwing(P: Prep, price: number, dir: Dir, look = 12): number | undefined {
  const sw = swings(P).filter((x) => x.conf <= P.L).slice(-look);
  const s = sgn(dir);
  let best: number | undefined;
  for (const x of sw) {
    if ((dir === 'long' && x.kind !== 'high') || (dir === 'short' && x.kind !== 'low')) continue;
    if ((x.p - price) * s > 0 && (best === undefined || (x.p - best) * s < 0)) best = x.p;
  }
  return best;
}

// ── Detector factory ────────────────────────────────────────────────────────────────────────────────────

export interface Def {
  id: string;
  name: string;
  family: string;
  summary: string;
  style: Style[];
  risk?: RiskClass;
  venues?: string[];
  minBars: number;
  params?: ParamDef[];
  /** Max bar size in ms the detector is meaningful for (intraday session logic). */
  maxTf?: number;
  /** Only symbols matching this regex (Deriv index families). */
  symbol?: RegExp;
  run(P: Prep, p: Params, id: string): Array<SetupSignal | null | undefined>;
}

export const num = (p: Params, k: string, d: number) => (typeof p[k] === 'number' && Number.isFinite(p[k] as number) ? (p[k] as number) : d);
export const str = (p: Params, k: string, d: string) => (typeof p[k] === 'string' ? (p[k] as string) : d);
export const bool = (p: Params, k: string, d: boolean) => (typeof p[k] === 'boolean' ? (p[k] as boolean) : d);

export const P_BUF: ParamDef = { key: 'buf', label: 'Stop buffer (×ATR)', type: 'number', default: 0.25, min: 0, max: 3, step: 0.05 };

export function define(d: Def): Detector {
  const params = d.params ?? [];
  return {
    id: d.id,
    name: d.name,
    family: d.family,
    summary: d.summary,
    style: d.style,
    risk: d.risk ?? 'normal',
    venues: d.venues,
    minBars: d.minBars,
    params,
    detect(ctx: SetupContext, p: Params): SetupSignal[] {
      if (ctx.bars.length < d.minBars) return [];
      if (d.maxTf && ctx.tfMs > d.maxTf) return [];
      if (d.symbol && !d.symbol.test(ctx.symbol)) return [];
      const full: Params = {};
      for (const x of params) full[x.key] = x.default;
      Object.assign(full, p);
      const P = prep(ctx);
      if (P.n < 3) return [];
      const out: SetupSignal[] = [];
      const seen = new Set<string>();
      for (const s of d.run(P, full, d.id)) {
        if (!s || seen.has(s.id)) continue;
        seen.add(s.id);
        out.push(s);
      }
      return out;
    },
  };
}

export const MIN = 60_000;
export const HOUR = 3_600_000;
