/**
 * Opening Range Profile: after the user's Pine v6 script "Opening Range + Session Windows + Volume Profile". Per main
 * session (09:30–16:00): the opening range and closes beyond it, the session's volume profile with its POC, high-volume
 * and low-volume nodes, and bars with unusually high volume; plus a trend score and the type of the last finished
 * session. Marks and context only: no entries, stops or results.
 *
 * In the script a volume mark always needs 3 standard deviations or 3 × the average, whatever its two lower trigger
 * settings say, and its wick setting is never read. Here `z` and `rel` are the real limits, so the same marks come out.
 * Closed bars only. Pure and DOM-free.
 */
import { type Bar, hhmm } from './barTools';
import { nyOffsetMs } from './ebpSuite';
import { atr, ema, sma } from './library';

export type OrpZone = 'ny' | 'chicago' | 'london' | 'utc';
export interface OrpParams {
  /** "HHMM-HHMM" in `zone` time. */
  main: string;
  range: string;
  zone: OrpZone;
  rows: number;
  hvns: number;
  lvns: number;
  /** Nodes are more than this many rows apart. */
  gap: number;
  /** Share of the POC's volume: at least (high-volume) and at most (low-volume). */
  hvn: number;
  lvn: number;
  /** Bars of the session before its standard deviation counts. */
  zBars: number;
  z: number;
  relLen: number;
  rel: number;
  /** Bars between two drawn volume marks. */
  space: number;
  ker: number;
  fast: number;
  slow: number;
  struct: number;
  /** Closes beyond the range count until the session ends (false = until the next session starts). */
  inside: boolean;
}
export const ORP_DEFAULTS: OrpParams = {
  main: '0930-1600', range: '0930-0945', zone: 'ny', rows: 32, hvns: 3, lvns: 2, gap: 4, hvn: 0.24, lvn: 0.3,
  zBars: 4, z: 3, relLen: 20, rel: 3, space: 3, ker: 24, fast: 9, slow: 21, struct: 9, inside: false,
};

const DAY = 86_400_000, HOUR = 3_600_000;
/** 01:00 UTC on the last Sunday of a month (0-based). */
const lastSunday = (year: number, month: number): number => {
  const end = new Date(Date.UTC(year, month + 1, 0));
  return end.getTime() - end.getUTCDay() * DAY + HOUR;
};
export function orpOffset(t: number, zone: OrpZone): number {
  if (zone === 'utc') return 0;
  if (zone === 'london') {
    const y = new Date(t).getUTCFullYear();
    return t >= lastSunday(y, 2) && t < lastSunday(y, 9) ? HOUR : 0;
  }
  return nyOffsetMs(t) - (zone === 'chicago' ? HOUR : 0);
}
/** Length of "HHMM-HHMM" in minutes; equal ends = 24 hours. */
export const orpLength = (hours: string): number => (hhmm(hours.slice(5)) - hhmm(hours.slice(0, 4)) + 1440) % 1440 || 1440;
/** Number of the session a time falls in (one per day it starts on), or NaN outside it. */
function sessionOf(hours: string): (local: number) => number {
  const from = hhmm(hours.slice(0, 4)), len = orpLength(hours);
  return (local) => {
    const m = local / 60_000 - from, d = Math.floor(m / 1440);
    return m - d * 1440 < len ? d : NaN;
  };
}

export interface OrpBox {
  from: number;
  to: number;
  hi: number;
  lo: number;
}
/** Boxes around each stretch of "HHMM-HHMM", oldest first; a stretch the history starts inside is left out. */
export function orpBoxes(b: readonly Bar[], hours: string, zone: OrpZone): OrpBox[] {
  const out: OrpBox[] = [], at = sessionOf(hours), from = hhmm(hours.slice(0, 4));
  let id = NaN, cut = false;
  for (let i = 0; i < b.length; i++) {
    const x = b[i], local = x.t + orpOffset(x.t, zone), d = at(local);
    if (Number.isFinite(d)) {
      if (d !== id) {
        cut = i === 0 && local / 60_000 > d * 1440 + from;
        if (!cut) out.push({ from: i, to: i, hi: x.h, lo: x.l });
      } else if (!cut) {
        const s = out[out.length - 1];
        [s.to, s.hi, s.lo] = [i, Math.max(s.hi, x.h), Math.min(s.lo, x.l)];
      }
    }
    id = d;
  }
  return out;
}

export interface OrpNode {
  kind: 'POC' | 'HVN' | 'LVN';
  lo: number;
  hi: number;
  p: number;
}
export interface OrpProfile {
  lo: number;
  step: number;
  rows: number[];
  max: number;
  /** The POC first, then high-volume nodes by size, then low-volume ones. */
  nodes: OrpNode[];
}
/** Each bar's volume is spread evenly over its own range. undefined = no range or no volume. */
export function orpProfile(b: readonly Bar[], from: number, to: number, p: Pick<OrpParams, 'rows' | 'hvns' | 'lvns' | 'gap' | 'hvn' | 'lvn'>): OrpProfile | undefined {
  let hi = -Infinity, lo = Infinity;
  for (let i = from; i <= to; i++) [hi, lo] = [Math.max(hi, b[i].h), Math.min(lo, b[i].l)];
  if (!(hi > lo)) return undefined;
  const n = p.rows, step = (hi - lo) / n, rows = new Array<number>(n).fill(0);
  const rowAt = (v: number) => Math.max(0, Math.min(n - 1, Math.floor((v - lo) / step)));
  for (let i = from; i <= to; i++) {
    const x = b[i], size = x.h - x.l, z = rowAt(x.h);
    if (!(size > 0)) rows[z] += x.v;
    else for (let r = rowAt(x.l); r <= z; r++) rows[r] += (x.v * Math.max(0, Math.min(x.h, lo + step * (r + 1)) - Math.max(x.l, lo + step * r))) / size;
  }
  const max = Math.max(...rows);
  if (!(max > 0)) return undefined;
  const poc = rows.indexOf(max);
  const best = (count: number, first: number, last: number, score: (r: number) => number): number[] => {
    const taken = [poc];
    for (let k = 0; k < count; k++) {
      let at = -1, top = NaN;
      for (let r = first; r <= last; r++) {
        const s = score(r);
        if (Number.isFinite(s) && !(s <= top) && taken.every((q) => Math.abs(q - r) > p.gap)) [at, top] = [r, s];
      }
      if (at < 0) break;
      taken.push(at);
    }
    return taken.slice(1);
  };
  const node = (kind: OrpNode['kind']) => (r: number): OrpNode => ({ kind, lo: lo + step * r, hi: lo + step * (r + 1), p: lo + step * (r + 0.5) });
  const high = best(p.hvns, 0, n - 1, (r) => (rows[r] >= max * p.hvn ? rows[r] : NaN));
  const low = best(p.lvns, 1, n - 2, (r) => {
    const v = rows[r], l = rows[r - 1], u = rows[r + 1];
    return v < l && v < u && v <= max * p.lvn && l + u > max * 0.12 ? l + u - v : NaN;
  });
  return { lo, step, rows, max, nodes: [node('POC')(poc), ...high.map(node('HVN')), ...low.map(node('LVN'))] };
}

export type OrpDayType = 'Strong uptrend' | 'Uptrend' | 'Strong downtrend' | 'Downtrend' | 'Chop / mean reverting';
export interface OrpSession extends OrpBox {
  /** The opening range; `done` = first bar after it. */
  or?: { from: number; hi: number; lo: number; done?: number };
  /** Set once a bar outside the session has closed. */
  type?: OrpDayType;
}
export interface OrpBreak {
  i: number;
  dir: 1 | -1;
  level: number;
}
export interface OrpImpulse {
  i: number;
  dir: 1 | -1;
  /** "+3.4σ" or "+3.1x". */
  size: string;
  /** Far enough from the last drawn one. */
  shown: boolean;
}
export interface OrpResult {
  sessions: OrpSession[];
  breaks: OrpBreak[];
  impulses: OrpImpulse[];
  /** The newest session's profile and the one before it. */
  now?: OrpProfile;
  prev?: OrpProfile;
  /** Newest bar: standard deviations of its volume within the session, and the same with the close's direction, ±3. */
  z: number;
  pressure: number;
  trend: { score: number; dir: 1 | -1 | 0 };
}

function dayType(b: readonly Bar[], s: OrpBox): OrpDayType | undefined {
  const net = b[s.to].c - b[s.from].o, range = s.hi - s.lo;
  if (!(range > 0)) return undefined;
  let path = Math.abs(b[s.from].c - b[s.from].o);
  for (let i = s.from + 1; i <= s.to; i++) path += Math.abs(b[i].c - b[i - 1].c);
  const ker = path > 0 ? Math.abs(net) / path : 0, share = Math.abs(net) / range;
  if ((ker >= 0.38 && share >= 0.55) || share >= 0.7) return net >= 0 ? 'Strong uptrend' : 'Strong downtrend';
  if ((ker >= 0.24 && share >= 0.4) || share >= 0.55) return net >= 0 ? 'Uptrend' : 'Downtrend';
  return 'Chop / mean reverting';
}

function trendOf(b: readonly Bar[], p: OrpParams): OrpResult['trend'] {
  const li = b.length - 1, c = b.map((x) => x.c);
  let path = 0;
  for (let i = Math.max(1, li - p.ker + 1); i <= li; i++) path += Math.abs(c[i] - c[i - 1]);
  const er = path > 0 && li >= p.ker ? Math.abs(c[li] - c[li - p.ker]) / path : 0;
  let steps = 0;
  for (let i = li; i > Math.max(0, li - p.struct + 1); i--) {
    if (b[i].h > b[i - 1].h && b[i].l >= b[i - 1].l) steps++;
    else if (b[i].h < b[i - 1].h && b[i].l <= b[i - 1].l) steps--;
  }
  const bias = steps / (p.struct - 1);
  const f = ema(c, p.fast)[li], s = ema(c, p.slow)[li];
  const a = atr({ open: b.map((x) => x.o), high: b.map((x) => x.h), low: b.map((x) => x.l), close: c, volume: [], delta: [], time: [] }, 14)[li];
  const apart = a > 0 && Number.isFinite(f - s) ? Math.min(1, (Math.abs(f - s) / a) * 2) : 0;
  const score = Math.round(Math.max(0, Math.min(100, er * 60 + Math.abs(bias) * 25 + apart * 15)));
  const sum = (f > s ? 1 : f < s ? -1 : 0) + (bias > 0.1 ? 1 : bias < -0.1 ? -1 : 0) + (c[li] > s ? 1 : c[li] < s ? -1 : 0);
  return { score, dir: score < 35 || er < 0.22 ? 0 : sum > 0 ? 1 : sum < 0 ? -1 : 0 };
}

export function runOrProfile(b: readonly Bar[], p: OrpParams): OrpResult {
  const sessions: OrpSession[] = orpBoxes(b, p.main, p.zone), breaks: OrpBreak[] = [], impulses: OrpImpulse[] = [];
  const inRange = sessionOf(p.range), avg = sma(b.map((x) => x.v), p.relLen), li = b.length - 1;
  let z = 0;
  for (const s of sessions) {
    let n = 0, sum = 0, sq = 0, drawn = -Infinity;
    for (let i = s.from; i <= s.to; i++) {
      const x = b[i];
      if (Number.isFinite(inRange(x.t + orpOffset(x.t, p.zone)))) {
        if (!s.or) s.or = { from: i, hi: x.h, lo: x.l };
        else if (s.or.done === undefined) [s.or.hi, s.or.lo] = [Math.max(s.or.hi, x.h), Math.min(s.or.lo, x.l)];
      } else if (s.or) s.or.done ??= i;
      const mean = sum / n, sd = n >= p.zBars ? Math.sqrt(Math.max(sq / n - mean * mean, 0)) : 0;
      // A deviation that is only rounding noise (equal volumes) is none.
      z = sd > mean * 1e-6 ? (x.v - mean) / sd : 0;
      const rel = avg[i] > 0 ? x.v / avg[i] : 0;
      if ((sd > 0 && z >= p.z) || rel >= p.rel) {
        const dir = x.c > x.o ? 1 : x.c < x.o ? -1 : x.c >= (b[i - 1]?.c ?? x.o) ? 1 : -1;
        const shown = i - drawn >= p.space;
        if (shown) drawn = i;
        impulses.push({ i, dir, size: z >= p.z ? `+${z.toFixed(1)}σ` : `+${rel.toFixed(1)}x`, shown });
      }
      n++;
      sum += x.v;
      sq += x.v * x.v;
    }
    if (s.to < li) {
      if (s.or) s.or.done ??= s.to + 1;
      s.type = dayType(b, s);
    }
  }
  if (sessions[sessions.length - 1]?.to !== li) z = 0;
  sessions.forEach((s, k) => {
    if (s.or?.done === undefined) return;
    const end = p.inside ? s.to : (sessions[k + 1]?.from ?? b.length) - 1;
    for (let i = s.or.done; i <= end; i++) {
      if (b[i].c > s.or.hi && b[i - 1].c <= s.or.hi) breaks.push({ i, dir: 1, level: s.or.hi });
      else if (b[i].c < s.or.lo && b[i - 1].c >= s.or.lo) breaks.push({ i, dir: -1, level: s.or.lo });
    }
  });
  const at = (k: number) => (sessions[k] ? orpProfile(b, sessions[k].from, sessions[k].to, p) : undefined);
  const way = li > 0 ? Math.sign(b[li].c - b[li - 1].c) : 0;
  return {
    sessions, breaks, impulses, z,
    now: at(sessions.length - 1), prev: at(sessions.length - 2),
    pressure: Math.max(-3, Math.min(3, z * way)) || 0,
    trend: b.length ? trendOf(b, p) : { score: 0, dir: 0 },
  };
}

/** Bars from the newest session on that reach its POC as it stood at their close, when the bar before was not on it. */
export function orpPocTouches(b: readonly Bar[], r: OrpResult, p: OrpParams): Array<{ i: number; p: number }> {
  const s = r.sessions[r.sessions.length - 1], out: Array<{ i: number; p: number }> = [];
  if (!s) return out;
  const on = (i: number, v: number) => b[i].l <= v && b[i].h >= v;
  let poc = NaN;
  for (let i = s.from + 1; i < b.length; i++) {
    if (i <= s.to) poc = orpProfile(b, s.from, Math.min(i, s.to), p)?.nodes[0].p ?? NaN;
    if (on(i, poc) && !on(i - 1, poc)) out.push({ i, p: poc });
  }
  return out;
}

export interface OrpState {
  text: 'Waiting for the range' | 'Building the range' | 'Above the range' | 'Below the range' | 'Inside the range';
  dir: 1 | -1 | 0;
  /** Type of the last finished session. */
  last?: OrpDayType;
  /** Side of the nearest node of the previous session. */
  magnet: { text: string; dir: 1 | -1 | 0 };
}
export function orpState(b: readonly Bar[], r: OrpResult): OrpState {
  const s = r.sessions[r.sessions.length - 1], c = b[b.length - 1].c, or = s?.or;
  const done = or?.done !== undefined, dir = !done ? 0 : c > or.hi ? 1 : c < or.lo ? -1 : 0;
  const gap = (side: 1 | -1) => Math.min(Infinity, ...(r.prev?.nodes ?? []).map((q) => (q.p - c) * side).filter((d) => d > 0));
  const up = gap(1), dn = gap(-1);
  const near = up < dn ? 1 : dn < up ? -1 : 0;
  return {
    text: !or ? 'Waiting for the range' : !done ? 'Building the range' : dir === 1 ? 'Above the range' : dir === -1 ? 'Below the range' : 'Inside the range',
    dir,
    last: [...r.sessions].reverse().find((q) => q.type)?.type,
    magnet: { dir: near, text: up === Infinity && dn === Infinity ? 'None' : up === Infinity ? 'Only below' : dn === Infinity ? 'Only above' : near === 1 ? 'Closer above' : near === -1 ? 'Closer below' : 'Balanced' },
  };
}
