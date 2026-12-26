/**
 * AMD Model (accumulation, manipulation, distribution) inside each candle of a higher timeframe (HTF). An own build
 * from a published description; what it does not say was measured in its pictures or chosen here.
 *
 *  - The low of the HTF candle formed before its high = bullish, high before low = bearish. Bullish: A = its open to the
 *    highest bar before the low, M = from there to the low, D = from the low on. Mirrored for bearish.
 *  - CISD (change in state of delivery) at the candle's low: the open of the run of falling candles that made the low;
 *    when the low bar itself rose, the top of the body before it (measured). A close above it confirms the turn.
 *    Projections = the level + n × (level − low).
 *  - Sweep: the manipulation took the low (high) of the HTF candle before.
 *  - A model forms with a confirmed CISD (after a sweep, unless switched off). One model holds until its low (high)
 *    breaks or the HTF candle ends. Trade: entry at that close, stop beyond the low, out at the target, or with the
 *    first bar of the next HTF candle.
 *  - Equal highs / lows from confirmed swings; displacement = body above n standard deviations of the last bodies.
 *
 * Signals come from closed bars and stay. The boxes of a candle that is still open can change. Pure and DOM-free.
 */
import { DAY, HOUR, TF_MONTH, TF_WEEK } from '../core/timeframes';
import { type Bar, followTrade, hhmm, nyDay, nyMinute, pivotAt, type Trade } from './barTools';
import { nyOffsetMs } from './ebpSuite';
import { atr } from './library';

type Dir = 1 | -1;
export type AmdDay = 'ny0' | 'ny18' | 'utc';
export const AMD_OPENS = ['0000', '0830', '0930', '1000', '1400', '1800'] as const;
export interface AmdParams {
  /** Higher timeframes (ms), and which of them is split into A, M and D. */
  htf1: number;
  htf2: number;
  htf3: number;
  map: 1 | 2 | 3;
  /** When a day starts: New York midnight, New York 18:00 or UTC midnight. */
  day: AmdDay;
  bias: 'both' | 'bull' | 'bear';
  /** Confirmed by a close beyond the level, or by touching it. */
  confirm: 'close' | 'touch';
  /** A CISD still waiting at the end of an HTF candle can confirm in the next one. */
  between: boolean;
  /** Only models whose manipulation swept the candle before. */
  sweep: boolean;
  /** Projections, × the distance from the extreme to the level; 0 = off. */
  p1: number;
  p2: number;
  p3: number;
  p4: number;
  target: 'p1' | 'p2' | 'p3' | 'p4' | 'range' | 'rr';
  rr: number;
  minRr: number;
  /** Room beyond the extreme, × ATR 14. */
  pad: number;
  /** Equal highs / lows: bars each side of a swing, and how far apart they may be (× ATR 14). */
  eqLen: number;
  eqTol: number;
  /** Displacement: bodies looked at, and standard deviations. */
  dispLen: number;
  dispStd: number;
}
export const AMD_DEFAULTS: AmdParams = {
  htf1: HOUR, htf2: 4 * HOUR, htf3: DAY, map: 3, day: 'ny0', bias: 'both', confirm: 'close', between: false, sweep: true,
  p1: 1, p2: 2, p3: 2.5, p4: 4, target: 'p4', rr: 2, minRr: 0, pad: 0.1, eqLen: 5, eqTol: 0.1, dispLen: 20, dispStd: 4,
};

/** The timeframe that is split. */
export const amdHtf = (p: Pick<AmdParams, 'htf1' | 'htf2' | 'htf3' | 'map'>): number => p[`htf${p.map}`];

/** Local time that days and candles are counted in. */
const shift = (day: AmdDay) => (day === 'ny18' ? 6 * HOUR : 0);
const localOf = (t: number, day: AmdDay) => (day === 'utc' ? t : t + nyOffsetMs(t) + shift(day));
const weekday = (d: number) => (((d + 4) % 7) + 7) % 7;
/** Start of the HTF candle that holds `t`, in local time; also several days, weeks or months (multiples of TF_MONTH, of at most 12). `weekend` = the market also trades on Saturdays; when not, Sunday evening belongs to Monday. */
export function amdSlot(t: number, tf: number, day: AmdDay, weekend: boolean): number {
  const L = localOf(t, day);
  if (tf < DAY) {
    // 9h candles and the like start again every day.
    const d0 = Math.floor(L / DAY) * DAY;
    return d0 + Math.floor((L - d0) / tf) * tf;
  }
  let d = Math.floor(L / DAY);
  if (!weekend && weekday(d) === 0) d++;
  if (tf % TF_MONTH === 0) {
    const n = tf / TF_MONTH, q = new Date(d * DAY);
    return Date.UTC(q.getUTCFullYear(), Math.floor(q.getUTCMonth() / n) * n, 1);
  }
  if (tf % TF_WEEK === 0) {
    const n = tf / TF_WEEK, week = Math.floor((d + 3) / 7);
    return (Math.floor(week / n) * n * 7 - 3) * DAY;
  }
  const n = tf / DAY;
  return Math.floor(d / n) * n * DAY;
}
/** Time (UTC) at which the HTF candle that holds `t` ends. */
export function amdEnd(t: number, tf: number, day: AmdDay, weekend: boolean): number {
  const s = amdSlot(t, tf, day, weekend), q = new Date(s);
  const end = tf % TF_MONTH === 0 ? Date.UTC(q.getUTCFullYear(), q.getUTCMonth() + tf / TF_MONTH, 1) : tf < DAY ? Math.min(s + tf, (Math.floor(s / DAY) + 1) * DAY) : s + tf;
  const next = end - shift(day);
  if (day === 'utc') return next;
  // The offset at that moment, not at `t`: a clock change may lie between.
  const guess = next - nyOffsetMs(next);
  return next - nyOffsetMs(guess);
}

export interface AmdCisd {
  dir: Dir;
  /** Bar of the extreme, and the first bar of the run that made it. */
  e: number;
  k: number;
  level: number;
  /** Price of the extreme. */
  ext: number;
  /** Bar that confirmed it. */
  at?: number;
}
export interface AmdSweep {
  /** 1 = the low before was swept (bullish), −1 = the high. */
  dir: Dir;
  p: number;
  /** Bar that made the level, first bar beyond it. */
  from: number;
  i: number;
}
export interface AmdCandle {
  from: number;
  to: number;
  o: number;
  h: number;
  l: number;
  c: number;
  iHi: number;
  iLo: number;
  /** The bars start inside it. */
  cut: boolean;
  closed: boolean;
  sweeps: AmdSweep[];
}
export function amdCandles(b: readonly Bar[], tfMs: number, htf: number, day: AmdDay, weekend: boolean): AmdCandle[] {
  const out: AmdCandle[] = [];
  let slot = NaN;
  b.forEach((x, i) => {
    const s = amdSlot(x.t, htf, day, weekend);
    let k = out[out.length - 1];
    if (s !== slot) {
      if (k) k.closed = true;
      out.push((k = { from: i, to: i, o: x.o, h: x.h, l: x.l, c: x.c, iHi: i, iLo: i, cut: i === 0, closed: false, sweeps: [] }));
      slot = s;
    } else {
      if (x.h > k.h) [k.h, k.iHi] = [x.h, i];
      if (x.l < k.l) [k.l, k.iLo] = [x.l, i];
      [k.to, k.c] = [i, x.c];
    }
    const p = out[out.length - 2];
    // A sweep starts inside the candle before: a gap beyond its low takes nothing on the way.
    if (p && !p.cut) {
      if (k.o >= p.l && x.l < p.l && !k.sweeps.some((q) => q.dir === 1)) k.sweeps.push({ dir: 1, p: p.l, from: p.iLo, i });
      if (k.o <= p.h && x.h > p.h && !k.sweeps.some((q) => q.dir === -1)) k.sweeps.push({ dir: -1, p: p.h, from: p.iHi, i });
    }
  });
  const last = out[out.length - 1];
  if (last && b[last.to].t + tfMs >= amdEnd(b[last.to].t, htf, day, weekend)) last.closed = true;
  return out;
}

/** The CISD level of an extreme at bar e (dir 1 = a low), looking back no further than `from`. */
export function cisdLevel(b: readonly Bar[], e: number, dir: Dir, from: number): AmdCisd {
  const into = (k: number) => (b[k].o - b[k].c) * dir > 0;
  let k = into(e) || e === from ? e : e - 1;
  if (into(k)) while (k > from && into(k - 1)) k--;
  return { dir, e, k, level: dir === 1 ? Math.max(b[k].o, b[k].c) : Math.min(b[k].o, b[k].c), ext: dir === 1 ? b[e].l : b[e].h };
}
export const projection = (q: AmdCisd, n: number): number => q.level + n * (q.level - q.ext);

export type AmdPhase = 'A' | 'M' | 'D';
export interface AmdModel {
  candle: AmdCandle;
  /** 0 = no manipulation yet, or the extreme was the first bar. */
  dir: Dir | 0;
  /** Last bar of A, and of M (the extreme). */
  aEnd: number;
  mEnd: number;
  phase: AmdPhase;
  swept: boolean;
  /** At the candle's low and at its high. */
  cisd: { up?: AmdCisd; down?: AmdCisd };
}
export interface AmdSignal {
  i: number;
  dir: Dir;
  cisd: AmdCisd;
  swept: boolean;
  /** It confirmed a CISD of the HTF candle before. */
  carried: boolean;
}
export interface AmdTrade extends Trade {
  sig: AmdSignal;
}
export interface AmdEqual {
  /** 1 = equal highs, −1 = equal lows. */
  dir: Dir;
  i0: number;
  i1: number;
  /** Bar it became known on, and the bar that took it. */
  at: number;
  taken?: number;
  p: number;
}
export interface AmdResult {
  models: AmdModel[];
  signals: AmdSignal[];
  trades: AmdTrade[];
  /** Closes at which the open HTF candle changed colour. */
  flips: Array<{ i: number; dir: Dir }>;
  equals: AmdEqual[];
  /** Bars with a displacement body. */
  disp: number[];
}

export const amdProblem = (tf: number, htf: number): string => (htf >= tf * 4 ? '' : 'the higher timeframe must be at least 4 chart candles long');

/** Splits an HTF candle; `held` = the direction of a model that holds in the open candle. */
function split(b: readonly Bar[], k: AmdCandle, held: Dir | 0, cisd: AmdModel['cisd']): AmdModel {
  const dir: Dir | 0 = held || (k.iLo < k.iHi && k.iLo > k.from ? 1 : k.iHi < k.iLo && k.iHi > k.from ? -1 : 0);
  const base = { candle: k, dir, cisd, swept: dir !== 0 && k.sweeps.some((q) => q.dir === dir) };
  if (!dir) return { ...base, aEnd: k.to, mEnd: k.to, phase: 'A' };
  const mEnd = dir === 1 ? k.iLo : k.iHi;
  let aEnd = k.from;
  for (let i = k.from + 1; i < mEnd; i++) if (dir === 1 ? b[i].h > b[aEnd].h : b[i].l < b[aEnd].l) aEnd = i;
  return { ...base, aEnd, mEnd, phase: k.closed || (dir === 1 ? cisd.up : cisd.down)?.at !== undefined ? 'D' : 'M' };
}

export function equalLevels(b: readonly Bar[], a: readonly number[], len: number, tol: number): AmdEqual[] {
  const out: AmdEqual[] = [];
  for (const dir of [1, -1] as const) {
    const v = b.map((x) => (dir === 1 ? x.h : x.l)), beyond = (i: number, p: number) => (v[i] - p) * dir > 0;
    let open: Array<{ i: number; p: number }> = [], live: AmdEqual[] = [];
    for (let i = 0; i < b.length; i++) {
      live = live.filter((q) => !(beyond(i, q.p) && ((q.taken = i), true)));
      const p = pivotAt(v, i, len, dir);
      if (Number.isNaN(p)) continue;
      const at = i - len;
      // Swings price has gone through since are gone.
      open = open.filter((q) => (p - q.p) * dir <= tol * a[i] && !v.slice(q.i + 1, at).some((_, k) => beyond(q.i + 1 + k, Math.max(p * dir, q.p * dir) * dir)));
      const q = open.filter((x) => Math.abs(x.p - p) <= tol * a[i]).pop();
      if (q) {
        const e: AmdEqual = { dir, i0: q.i, i1: at, at: i, p: Math.max(p * dir, q.p * dir) * dir };
        out.push(e);
        live.push(e);
      }
      open = [...open, { i: at, p }].slice(-30);
    }
  }
  return out.sort((x, y) => x.at - y.at);
}

/** Bars whose body is above `std` standard deviations of the last `len` bodies, its own included. */
export function displacements(b: readonly Bar[], len: number, std: number): number[] {
  const out: number[] = [], v = b.map((x) => Math.abs(x.c - x.o));
  for (let i = len - 1; i < b.length; i++) {
    const w = v.slice(i - len + 1, i + 1), m = w.reduce((x, y) => x + y, 0) / len;
    const sd = Math.sqrt(w.reduce((x, y) => x + (y - m) ** 2, 0) / len);
    // Bodies all alike have no spread to stand out from.
    if (sd > m * 1e-9 && v[i] > std * sd) out.push(i);
  }
  return out;
}

export interface AmdOpen {
  i: number;
  /** Last bar of that New York day. */
  to: number;
  time: string;
  p: number;
}
/** Opens of the bars that hold these New York times. */
export function keyOpens(b: readonly Bar[], tfMs: number, times: readonly string[]): AmdOpen[] {
  const want = times.map((t) => [t, hhmm(t)] as const), out: AmdOpen[] = [], len = tfMs / 60_000;
  let day = NaN, today: AmdOpen[] = [];
  b.forEach((x, i) => {
    const d = nyDay(x.t), m = nyMinute(x.t);
    if (d !== day) [day, today] = [d, []];
    for (const [time, at] of want) if (m <= at && at < m + len) (today.push({ i, to: i, time, p: x.o }), out.push(today[today.length - 1]));
    for (const q of today) q.to = i;
  });
  return out;
}

export function runAmdModel(b: readonly Bar[], tfMs: number, p: AmdParams, weekend: boolean): AmdResult {
  const res: AmdResult = { models: [], signals: [], trades: [], flips: [], equals: [], disp: displacements(b, p.dispLen, p.dispStd) };
  const a = atr({ open: b.map((x) => x.o), high: b.map((x) => x.h), low: b.map((x) => x.l), close: b.map((x) => x.c), volume: [], delta: [], time: [] }, 14);
  res.equals = equalLevels(b, a, p.eqLen, p.eqTol);
  const htf = amdHtf(p);
  if (amdProblem(tfMs, htf)) return res;
  const wants = (d: Dir) => p.bias === 'both' || p.bias === (d === 1 ? 'bull' : 'bear');
  const candles = amdCandles(b, tfMs, htf, p.day, weekend);
  let waiting: AmdCisd[] = [];
  candles.forEach((k, n) => {
    const at: { up?: AmdCisd; down?: AmdCisd } = {};
    const carried = waiting;
    let hi = -Infinity, lo = Infinity, held = 0 as Dir | 0, colour = 0;
    const sweptBy = (d: Dir, i: number) => k.sweeps.some((q) => q.dir === d && q.i <= i);
    const confirmed = (q: AmdCisd, i: number) => (p.confirm === 'close' || i === q.e ? b[i].c : q.dir === 1 ? b[i].h : b[i].l) * q.dir > q.level * q.dir;
    const model = (i: number, cisd: AmdCisd, swept: boolean, old: boolean) => {
      held = cisd.dir;
      if (!wants(cisd.dir)) return;
      const sig: AmdSignal = { i, dir: cisd.dir, cisd, swept, carried: old };
      res.signals.push(sig);
      const last = res.trades[res.trades.length - 1];
      if (last && (last.exitI === undefined || last.exitI > i)) return;
      const d = cisd.dir, entry = b[i].c, stop = cisd.ext - d * p.pad * (a[i] || 0), risk = (entry - stop) * d;
      const target = p.target === 'rr' ? entry + d * risk * p.rr : p.target === 'range' ? (d === 1 ? hi : lo) : projection(cisd, p[p.target]);
      const gain = (target - entry) * d;
      if (!(risk > 0 && gain > 0 && gain / risk >= p.minRr)) return;
      res.trades.push({ sig, i, dir: d, entry, stop, target, ...followTrade(b, i, d, entry, stop, target, candles[n + 1]?.from) });
    };
    for (let i = k.from; i <= k.to; i++) {
      const x = b[i];
      if (x.l < lo) {
        lo = x.l;
        at.up = i > k.from ? cisdLevel(b, i, 1, k.from) : undefined;
        if (held === 1) held = 0;
      }
      if (x.h > hi) {
        hi = x.h;
        at.down = i > k.from ? cisdLevel(b, i, -1, k.from) : undefined;
        if (held === -1) held = 0;
      }
      waiting = waiting.filter((q) => (q.dir === 1 ? x.l >= q.ext : x.h <= q.ext));
      for (const q of [at.up, at.down]) {
        if (!q || q.at !== undefined || !confirmed(q, i)) continue;
        q.at = i;
        const swept = sweptBy(q.dir, i);
        if (!held && !k.cut && (swept || !p.sweep)) model(i, q, swept, false);
      }
      for (const q of waiting)
        if (carried.includes(q) && confirmed(q, i)) {
          q.at = i;
          waiting = waiting.filter((y) => y !== q);
          if (!held) model(i, q, candles[n - 1].sweeps.some((s) => s.dir === q.dir), true);
        }
      const c = Math.sign(x.c - k.o);
      if (c && colour && c !== colour) res.flips.push({ i, dir: c as Dir });
      colour = c || colour;
    }
    waiting = p.between && !k.cut ? [at.up, at.down].filter((q): q is AmdCisd => !!q && q.at === undefined && (!p.sweep || k.sweeps.some((s) => s.dir === q.dir))) : [];
    res.models.push(split(b, k, k.closed ? 0 : held, at));
  });
  return res;
}
