/**
 * CRT Core: a candle that takes one side of the candle before it and closes back inside, on up to three timeframes
 * built from the chart's own bars (New York day, starting 18:00). After the user's Pine v6 script "CRT Core Remake".
 *  - mother candle: complete, with a body, and no wick longer than `maxWick` % of the body;
 *  - long: the next candle trades below the mother's low, closes back above it by at most `closeLimit` % of the range,
 *    and leaves the mother's high alone (short is the mirror);
 *  - reversal = the mother pointed the other way; continuation = it already pointed the set-up's way;
 *  - the edge is the mother's other side; the fail level lies `failPct` % of the range beyond the swept side;
 *  - one set-up per timeframe at a time: a new one may replace it once a whole later candle has touched the edge.
 * Signals and levels only: no entries, stops or results in money. Closed bars only. Pure and DOM-free.
 */
import { type Bar, nyMinute, slotOf } from './barTools';

const M = 60_000, DAY = 86_400_000;
/** The New York trading day starts at 18:00; futures and most metals stop at 17:00, 23 hours later. */
const DAY_START = 18 * 60, HALT = 23 * 60 * M;

export const CRT_CORE_TFS: ReadonlyArray<readonly [number, string]> = [[0, 'Off'], [15 * M, '15m'], [30 * M, '30m'], [60 * M, '1h'], [120 * M, '2h'], [240 * M, '4h'], [DAY, '1D']];
export const crtCoreTf = (tf: number): string => CRT_CORE_TFS.find(([v]) => v === tf)?.[1] ?? '';

export interface CrtCoreParams {
  tf1: number;
  tf2: number;
  tf3: number;
  /** Longest wick of the mother candle, % of its body. */
  maxWick: number;
  /** How far back into the range the second candle may close, %. */
  closeLimit: number;
  /** Fail level beyond the swept side, % of the range. */
  failPct: number;
  rev: boolean;
  cont: boolean;
}
export const CRT_CORE_DEFAULTS: CrtCoreParams = { tf1: 30 * M, tf2: 60 * M, tf3: 240 * M, maxWick: 70, closeLimit: 50, failPct: 30, rev: true, cont: true };

export type CrtCoreEnd = 'reached' | 'reached, then failed' | 'failed' | 'done';
export interface CrtCoreSetup {
  tf: number;
  dir: 1 | -1;
  reversal: boolean;
  /** First bar of the mother candle, and the bar the set-up became known on. */
  from: number;
  i: number;
  hi: number;
  lo: number;
  edge: number;
  /** The second candle's extreme beyond the swept side. */
  wick: number;
  fail: number;
  /** A bar has touched the edge / a whole later candle has. */
  hit: boolean;
  reached: boolean;
  end?: number;
  result?: CrtCoreEnd;
  /** Stretches [from, to] with closes beyond the swept side: the fail level shows there. */
  outside: Array<[from: number, to: number]>;
}
export interface CrtCoreFrame {
  tf: number;
  /** False when the chart's bars cannot build this timeframe. */
  ok: boolean;
  live?: CrtCoreSetup;
}
export interface CrtCoreResult {
  /** Oldest first. */
  setups: CrtCoreSetup[];
  frames: CrtCoreFrame[];
}

interface Candle {
  key: number;
  first: number;
  o: number;
  h: number;
  l: number;
  c: number;
  whole: boolean;
}

/** The picked timeframes without Off and repeats. */
export const crtCoreFrames = (p: Pick<CrtCoreParams, 'tf1' | 'tf2' | 'tf3'>): number[] => [...new Set([p.tf1, p.tf2, p.tf3])].filter((v) => v > 0);
/** True when whole chart bars fill a candle of `size`. */
export const crtCoreFits = (size: number, tfMs: number): boolean => size >= tfMs && size % tfMs === 0;

/** 1 = long, −1 = short, 0 = no set-up, from two closed candles. */
export function crtCoreTest(m: Pick<Candle, 'o' | 'h' | 'l' | 'c' | 'whole'>, k: Pick<Candle, 'h' | 'l' | 'c'>, p: CrtCoreParams): 0 | 1 | -1 {
  const body = Math.abs(m.c - m.o);
  const wick = Math.max(m.h - Math.max(m.o, m.c), Math.min(m.o, m.c) - m.l);
  if (!m.whole || !(body > 0) || wick > (body * p.maxWick) / 100) return 0;
  const limit = ((m.h - m.l) * p.closeLimit) / 100;
  const side = k.l < m.l && k.c > m.l && k.c <= m.l + limit && k.h < m.h ? 1 : k.h > m.h && k.c < m.h && k.c >= m.h - limit && k.l > m.l ? -1 : 0;
  if (!side) return 0;
  return ((m.c > m.o) !== (side === 1) ? p.rev : p.cont) ? side : 0;
}

/**
 * True when this market stops from 17:00 to 18:00 New York: bars end at 17:00 and none opens in that hour. The day's
 * last candle then closes at 17:00 instead of with the first bar after the break.
 */
function hasBreak(place: readonly number[], tfMs: number): boolean {
  let seen = false;
  for (let i = 0; i < place.length - 1; i++) {
    if (place[i] >= HALT) return false;
    if (place[i] + tfMs === HALT) seen = true;
  }
  return seen;
}

export function runCrtCore(b: readonly Bar[], p: CrtCoreParams, tfMs: number): CrtCoreResult {
  // Time since 18:00 New York, and the number of that day.
  const place = b.map((x) => (nyMinute(x.t) * M - DAY_START * M + DAY) % DAY);
  const day = b.map((x) => slotOf(x.t, DAY_START));
  const breaks = hasBreak(place, tfMs);
  const setups: CrtCoreSetup[] = [];
  const frames = crtCoreFrames(p).map((size): CrtCoreFrame => {
    const f: CrtCoreFrame = { tf: size, ok: crtCoreFits(size, tfMs) };
    if (!f.ok) return f;
    const keyOf = (dayNo: number, at: number) => dayNo * 1000 + Math.floor(at / size);
    let mother: Candle | undefined, forming: Candle | undefined, live: CrtCoreSetup | undefined;
    let freed = -1;
    const finish = (s: CrtCoreSetup, i: number, result: CrtCoreEnd) => {
      s.end = i;
      s.result = result;
    };
    const close = (k: Candle, i: number) => {
      if (live && k.first > live.i && (live.dir === 1 ? k.h >= live.edge : k.l <= live.edge)) live.reached = true;
      const m = mother;
      mother = k;
      const side = m ? crtCoreTest(m, k, p) : 0;
      if (!m || !side || k.first <= freed || (live && !live.reached)) return;
      if (live) finish(live, i, 'reached');
      const up = side === 1;
      const out = ((m.h - m.l) * p.failPct) / 100;
      live = {
        tf: size, dir: side, reversal: (m.c > m.o) !== up, from: m.first, i, hi: m.h, lo: m.l,
        edge: up ? m.h : m.l, wick: up ? k.l : k.h, fail: up ? m.l - out : m.h + out,
        hit: false, reached: false, outside: [],
      };
      setups.push(live);
    };
    let away = false;
    for (let i = 0; i < b.length; i++) {
      const x = b[i];
      // 1. Did this bar end the running set-up?
      if (live) {
        const s = live, up = s.dir === 1;
        const result: CrtCoreEnd | undefined = (up ? x.l <= s.fail : x.h >= s.fail) ? (s.hit ? 'reached, then failed' : 'failed') : s.reached && (up ? x.l < s.wick : x.h > s.wick) ? 'done' : undefined;
        if (up ? x.h >= s.edge : x.l <= s.edge) s.hit = true;
        const outside = up ? x.c < s.lo : x.c > s.hi;
        if (outside && !away) s.outside.push([i, i]);
        else if (away) s.outside[s.outside.length - 1][1] = i;
        away = outside;
        if (result) {
          finish(s, i, result);
          live = undefined;
          away = false;
          freed = i;
        }
      }
      // 2. Build the bigger candle. One cut short by a holiday closes when the next one starts.
      const key = keyOf(day[i], place[i]);
      const before: CrtCoreSetup | undefined = live;
      if (forming && forming.key !== key) {
        close(forming, i);
        forming = undefined;
      }
      if (!forming) forming = { key, first: i, o: x.o, h: x.h, l: x.l, c: x.c, whole: i > 0 || place[i] % size === 0 };
      else {
        forming.h = Math.max(forming.h, x.h);
        forming.l = Math.min(forming.l, x.l);
        forming.c = x.c;
      }
      // 3. This bar completes it: the next one belongs to another candle, or the market stops here.
      const next = x.t + tfMs;
      if (keyOf(slotOf(next, DAY_START), (nyMinute(next) * M - DAY_START * M + DAY) % DAY) !== key || (breaks && place[i] + tfMs === HALT)) {
        close(forming, i);
        forming = undefined;
      }
      if (live !== before) away = false;
    }
    f.live = live;
    return f;
  });
  setups.sort((x, y) => x.i - y.i || x.tf - y.tf);
  return { setups, frames };
}

/** Of the set-ups that are decided, how many touched the edge before the fail level. One candle doing both counts as failed. */
export function crtCoreRecord(setups: readonly CrtCoreSetup[]): { hit: number; of: number } {
  const known = setups.filter((s) => s.hit || s.end !== undefined);
  return { hit: known.filter((s) => s.hit && s.result !== 'failed').length, of: known.length };
}
export const crtCoreName = (s: Pick<CrtCoreSetup, 'tf' | 'dir' | 'reversal'>): string => `${crtCoreTf(s.tf)} ${s.dir === 1 ? 'long' : 'short'} ${s.reversal ? 'reversal' : 'continuation'}`;
