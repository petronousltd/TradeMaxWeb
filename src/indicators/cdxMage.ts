/**
 * CDX Mage: port of the user's Pine v6 script "Session Range Toolkit (fixed levels)".
 *  - Asia, London and New York each have an opening range and a trading window (New York clock, DST aware);
 *  - the first close outside the range in the window = range break: range levels 0.382 / 0.5 / 0.618 and two fixed
 *    targets, 0.272 and 0.618 of the range beyond the broken side;
 *  - one later close beyond the other side = rotation break: targets on that side too;
 *  - new extreme: a bar goes past the best price since the break;
 *  - three drive: three rising swing highs (sell side) or three falling swing lows (buy side).
 * A bar belongs to a session when it OPENS inside it (Pine's time(tf, session)). Signals come from closed bars only.
 * It marks levels and events; it has no entries, stops or results. Pure and DOM-free.
 */
import { nyOffsetMs } from './ebpSuite';

export interface MageBar {
  t: number;
  o: number;
  h: number;
  l: number;
  c: number;
}
export const MAGE_SESSIONS = ['asia', 'london', 'ny'] as const;
export type MageId = (typeof MAGE_SESSIONS)[number];
export const MAGE_NAME: Record<MageId, string> = { asia: 'Asia', london: 'London', ny: 'New York' };
export interface MageSessionParams {
  on: boolean;
  /** "HHMM-HHMM" in New York time. */
  range: string;
  window: string;
}
export interface MageParams extends Record<MageId, MageSessionParams> {
  drives: boolean;
  /** Bars each side of a swing. */
  pivLen: number;
}
export const MAGE_DEFAULTS: MageParams = {
  asia: { on: true, range: '2000-2030', window: '2030-0000' },
  london: { on: true, range: '0300-0330', window: '0330-0600' },
  ny: { on: true, range: '0930-1000', window: '1000-1200' },
  drives: true,
  pivLen: 5,
};

export interface MageBox {
  id: MageId;
  t0: number;
  t1: number;
  hi: number;
  lo: number;
}
export interface MageLevel {
  id: MageId;
  t0: number;
  t1: number;
  p: number;
  kind: 'fib' | 'mid' | 'target';
}
export type MageEventKind = 'up' | 'down' | 'rotation' | 'extreme' | 'sellDrive' | 'buyDrive';
export interface MageEvent {
  kind: MageEventKind;
  /** The bar it became known on; drives are drawn `pivLen` bars back, on the swing itself (`at`). */
  i: number;
  at: number;
  /** Direction after the event (drives: −1 sell side, 1 buy side). */
  dir: 1 | -1;
  id?: MageId;
}
export interface MageState {
  id: MageId;
  on: boolean;
  hi: number;
  lo: number;
  dir: 0 | 1 | -1;
  /** This bar's place: in the opening range, in the trading window, or neither. */
  at: 'range' | 'window' | '';
  breaks: number;
  rotations: number;
  drives: number;
  box?: MageBox;
  /** The levels of the current range. */
  levels: MageLevel[];
}
export interface MageResult {
  boxes: MageBox[];
  levels: MageLevel[];
  events: MageEvent[];
  sessions: Record<MageId, MageState>;
}

const DAY = 86_400_000;
const HALF_DAY = 43_200_000;
/** Start and end minute of "HHMM-HHMM"; undefined when it is not a session. */
export function parseMageSession(s: string): [number, number] | undefined {
  const m = /^(\d{2})(\d{2})-(\d{2})(\d{2})$/.exec(s.trim());
  if (!m) return undefined;
  const [h0, m0, h1, m1] = m.slice(1).map(Number);
  if (h0 > 23 || h1 > 24 || m0 > 59 || m1 > 59 || (h1 === 24 && m1)) return undefined;
  const a = h0 * 60 + m0;
  const z = (h1 * 60 + m1) % 1440;
  return a === z ? undefined : [a, z];
}
const inside = (min: number, s: [number, number] | undefined) => !!s && (s[0] < s[1] ? min >= s[0] && min < s[1] : min >= s[0] || min < s[1]);
const nyMinute = (t: number) => Math.floor(((((t + nyOffsetMs(t)) % DAY) + DAY) % DAY) / 60_000);

/** Where a bar that opens at `t` falls for one session. */
export function magePlace(t: number, p: MageSessionParams): MageState['at'] {
  const min = nyMinute(t);
  return inside(min, parseMageSession(p.range)) ? 'range' : inside(min, parseMageSession(p.window)) ? 'window' : '';
}

/** Runs the script over closed bars. `tfMs` = bar duration; daily and higher charts have no sessions (as in Pine). */
export function runCdxMage(b: readonly MageBar[], p: MageParams, tfMs: number): MageResult {
  const out: MageResult = { boxes: [], levels: [], events: [], sessions: {} as MageResult['sessions'] };
  const runs = MAGE_SESSIONS.map((id) => {
    const st: MageState = { id, on: p[id].on, hi: NaN, lo: NaN, dir: 0, at: '', breaks: 0, rotations: 0, drives: 0, levels: [] };
    out.sessions[id] = st;
    return { id, st, rng: parseMageSession(p[id].range), win: parseMageSession(p[id].window), startT: NaN, rotated: false, extreme: NaN };
  });
  const intraday = tfMs < DAY;
  const n = Math.max(1, Math.round(p.pivLen));
  let h1 = NaN, h2 = NaN, l1 = NaN, l2 = NaN;
  for (let i = 0; i < b.length; i++) {
    const x = b[i];
    const end = x.t + tfMs;
    const min = intraday ? nyMinute(x.t) : 0;
    for (const r of runs) {
      const { st, id } = r;
      if (!st.on || !intraday) continue;
      const level = (price: number, kind: MageLevel['kind']) => {
        const L: MageLevel = { id, t0: x.t, t1: end, p: price, kind };
        st.levels.push(L);
        out.levels.push(L);
      };
      const targets = (side: 1 | -1) => {
        const size = st.hi - st.lo;
        const edge = side === 1 ? st.hi : st.lo;
        level(edge + side * size * 0.272, 'target');
        level(edge + side * size * 0.618, 'target');
      };
      const was = st.at === 'range';
      if (inside(min, r.rng)) {
        if (!was) {
          st.hi = x.h;
          st.lo = x.l;
          st.dir = 0;
          st.levels = [];
          r.startT = x.t;
          r.rotated = false;
          r.extreme = NaN;
          st.box = { id, t0: x.t, t1: end, hi: x.h, lo: x.l };
          out.boxes.push(st.box);
        } else {
          st.hi = Math.max(st.hi, x.h);
          st.lo = Math.min(st.lo, x.l);
          Object.assign(st.box!, { hi: st.hi, lo: st.lo, t1: end });
        }
        st.at = 'range';
        continue;
      }
      // The window only counts within 12 hours of its own range.
      if (!inside(min, r.win) || !(x.t - r.startT < HALF_DAY)) {
        st.at = '';
        continue;
      }
      st.at = 'window';
      for (const L of st.levels) L.t1 = end;
      const { hi, lo } = st;
      if (st.dir === 0) {
        if (!(x.c > hi) && !(x.c < lo)) continue;
        const dir = x.c > hi ? 1 : -1;
        st.dir = dir;
        r.extreme = dir === 1 ? x.h : x.l;
        st.breaks++;
        level(hi - (hi - lo) * 0.382, 'fib');
        level((hi + lo) / 2, 'mid');
        level(hi - (hi - lo) * 0.618, 'fib');
        targets(dir);
        out.events.push({ kind: dir === 1 ? 'up' : 'down', i, at: i, dir, id });
      } else if (!r.rotated && (st.dir === 1 ? x.c < lo : x.c > hi)) {
        const dir = -st.dir as 1 | -1;
        r.rotated = true;
        st.dir = dir;
        r.extreme = dir === 1 ? x.h : x.l;
        st.rotations++;
        targets(dir);
        out.events.push({ kind: 'rotation', i, at: i, dir, id });
      } else if (st.dir === 1 ? x.h > r.extreme : x.l < r.extreme) {
        r.extreme = st.dir === 1 ? x.h : x.l;
        out.events.push({ kind: 'extreme', i, at: i, dir: st.dir, id });
      }
    }
    // Three drive: the swing at i − n is confirmed on this bar (strictly beyond the n bars each side).
    const c = i - n;
    if (c - n < 0) continue;
    let ph = true, pl = true;
    for (let k = c - n; k <= i && (ph || pl); k++) {
      if (k === c) continue;
      if (!(b[k].h < b[c].h)) ph = false;
      if (!(b[k].l > b[c].l)) pl = false;
    }
    let drive = false;
    if (ph) {
      if (p.drives && b[c].h > h1 && h1 > h2) {
        drive = true;
        out.events.push({ kind: 'sellDrive', i, at: c, dir: -1 });
      }
      h2 = h1;
      h1 = b[c].h;
    }
    if (pl) {
      if (p.drives && b[c].l < l1 && l1 < l2) {
        drive = true;
        out.events.push({ kind: 'buyDrive', i, at: c, dir: 1 });
      }
      l2 = l1;
      l1 = b[c].l;
    }
    if (drive) for (const { st } of runs) if (st.at === 'window') st.drives++;
  }
  return out;
}

/** The forming bar on top of the closed result: the range box grows and the levels follow it; no signals from it. */
export function mageLive(r: MageResult, x: MageBar, p: MageParams, tfMs: number): { boxes: MageBox[]; sessions: Record<MageId, MageState>; levelEnd: Map<MageLevel, number> } {
  const boxes = [...r.boxes];
  const sessions = { ...r.sessions };
  const levelEnd = new Map<MageLevel, number>();
  if (tfMs >= DAY) return { boxes, sessions, levelEnd };
  for (const id of MAGE_SESSIONS) {
    const st = r.sessions[id];
    if (!st.on) continue;
    const at = magePlace(x.t, p[id]);
    if (at === 'range') {
      const old = st.at === 'range' ? st.box : undefined;
      const box: MageBox = { id, t0: old?.t0 ?? x.t, t1: x.t + tfMs, hi: Math.max(old?.hi ?? x.h, x.h), lo: Math.min(old?.lo ?? x.l, x.l) };
      if (old) boxes[boxes.indexOf(old)] = box;
      else boxes.push(box);
      sessions[id] = { ...st, at, hi: box.hi, lo: box.lo, dir: 0, box, levels: old ? st.levels : [] };
    } else if (at === 'window' && st.box && x.t - st.box.t0 < HALF_DAY) {
      for (const L of st.levels) levelEnd.set(L, x.t + tfMs);
      sessions[id] = { ...st, at };
    }
  }
  return { boxes, sessions, levelEnd };
}
