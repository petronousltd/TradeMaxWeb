/**
 * Structure OS: port of the user's Pine v6 script. Swing structure (an extreme is confirmed after three closes in a row
 * beyond the previous bar's other end), BOS / CHoCH on closes beyond it, the same engine again inside the swing range
 * (iBOS / iCHoCH), weekly and daily bias, structure stage per timeframe, and the New York time session boxes.
 * Marks only, no trades. Closed bars only. Pure and DOM-free.
 */
import { tfNextStart, TF_WEEK } from '../core/timeframes';
import { type Bar, htfCandles, nyDay, nyMinute, pivotAt } from './barTools';

export interface Point {
  i: number;
  p: number;
}
export interface SosBreak {
  i: number;
  /** The level that broke. */
  p: number;
  dir: 1 | -1;
  choch: boolean;
}
/** One end of the current range: confirmed, or still the running extreme. */
export type SosEdge = Point & { sure: boolean };
export interface SosResult {
  /** Swing trend after each bar. */
  trend: Array<1 | -1 | 0>;
  pivots: Array<Point & { kind: 'HH' | 'LH' | 'HL' | 'LL' }>;
  swing: SosBreak[];
  inner: SosBreak[];
  range: { hi: SosEdge; lo: SosEdge };
  /** Only while the swing range has both ends confirmed. */
  innerRange?: { hi: SosEdge; lo: SosEdge };
}

class Side {
  /** Running extreme, the bars in a row that closed against it, and the last confirmed extreme. */
  run: Point = { i: 0, p: NaN };
  count = 0;
  level?: Point;
  held = false;
  constructor(readonly dir: 1 | -1) {}
  /** The end of the bar this side tracks. */
  end(x: Bar): number {
    return this.dir === 1 ? x.h : x.l;
  }
  restart(b: readonly Bar[], i: number): void {
    this.run = { i, p: this.end(b[i]) };
    this.count = 0;
  }
  /** Returns the previous level when this bar confirms a new one. */
  step(b: readonly Bar[], i: number): { before?: Point } | undefined {
    if (!((this.end(b[i]) - this.run.p) * this.dir <= 0)) this.restart(b, i);
    const against = i > 0 && (this.dir === 1 ? b[i].c < b[i - 1].l : b[i].c > b[i - 1].h);
    this.count = against ? this.count + 1 : 0;
    if (this.count < 3) return undefined;
    const before = this.level;
    this.level = this.run;
    this.held = true;
    this.restart(b, i);
    return { before };
  }
  edge(): SosEdge {
    return this.held ? { ...this.level!, sure: true } : { ...this.run, sure: false };
  }
}
class Structure {
  hi = new Side(1);
  lo = new Side(-1);
  trend: 1 | -1 | 0 = 0;
  breaks(b: readonly Bar[], i: number): SosBreak | undefined {
    let out: SosBreak | undefined;
    for (const s of [this.hi, this.lo]) {
      if (!s.held || !((b[i].c - s.level!.p) * s.dir > 0)) continue;
      out = { i, p: s.level!.p, dir: s.dir, choch: this.trend !== s.dir };
      this.trend = s.dir;
      s.held = false;
      s.restart(b, i);
    }
    return out;
  }
}

export function runStructureOs(b: readonly Bar[]): SosResult {
  const sw = new Structure();
  let inn = new Structure();
  const out: SosResult = { trend: [], pivots: [], swing: [], inner: [], range: { hi: sw.hi.edge(), lo: sw.lo.edge() } };
  for (let i = 0; i < b.length; i++) {
    const h = sw.hi.step(b, i), l = sw.lo.step(b, i);
    if (h) out.pivots.push({ ...sw.hi.level!, kind: !h.before || sw.hi.level!.p > h.before.p ? 'HH' : 'LH' });
    if (l) out.pivots.push({ ...sw.lo.level!, kind: !l.before || sw.lo.level!.p < l.before.p ? 'LL' : 'HL' });
    const e = sw.breaks(b, i);
    out.trend.push(sw.trend);
    if (e) {
      out.swing.push(e);
      inn = new Structure();
      inn.hi.restart(b, i);
      inn.lo.restart(b, i);
    }
    if (!sw.hi.held || !sw.lo.held) continue;
    inn.hi.step(b, i);
    inn.lo.step(b, i);
    const q = inn.breaks(b, i);
    if (q) out.inner.push(q);
  }
  out.range = { hi: sw.hi.edge(), lo: sw.lo.edge() };
  if (sw.hi.held && sw.lo.held) out.innerRange = { hi: inn.hi.edge(), lo: inn.lo.edge() };
  return out;
}

export type SosBias = 'Bullish' | 'Bearish' | 'Bear Sweep' | 'Bull Sweep' | 'Neutral';
/** The last closed candle against the one before it. `now` = start of the chart's newest bar. */
export function sosBias(daily: readonly Bar[], week: boolean, now: number): SosBias | undefined {
  const DAY = 86_400_000;
  const tf = week ? TF_WEEK : DAY;
  const { candles } = htfCandles(daily, DAY, tf);
  const [a, z] = candles.filter((k) => !k.cut && tfNextStart(daily[k.from].t, tf) <= now).slice(-2);
  if (!z) return undefined;
  if (z.c > a.h) return 'Bullish';
  if (z.c < a.l) return 'Bearish';
  if (z.h > a.h && z.c < a.h) return 'Bear Sweep';
  return z.l < a.l && z.c > a.l ? 'Bull Sweep' : 'Neutral';
}

/** Structure of one timeframe from its closed candles: closes beyond the last 3-bar pivot, counted while one side keeps breaking. */
export function sosStage(b: readonly Bar[]): { trend: 1 | -1 | 0; stage: string } {
  const h = b.map((x) => x.h), l = b.map((x) => x.l);
  let hi = NaN, lo = NaN, streak = 0;
  let trend: 1 | -1 | 0 = 0;
  const hit = (d: 1 | -1) => {
    streak = trend === d ? streak + 1 : 1;
    trend = d;
  };
  for (let i = 0; i < b.length; i++) {
    const ph = pivotAt(h, i, 3, 1), pl = pivotAt(l, i, 3, -1);
    if (Number.isFinite(ph)) hi = ph;
    if (Number.isFinite(pl)) lo = pl;
    if (b[i].c > hi) hit(1);
    if (b[i].c < lo) hit(-1);
  }
  return { trend, stage: ['Forming', 'Shift', 'Confirmed Shift', 'Expansion'][streak] ?? 'Continuation' };
}

export interface SosSession {
  from: number;
  to: number;
  hi: number;
  lo: number;
}
export const isSession = (s: string): boolean => /^([01]\d|2[0-3])[0-5]\d-([01]\d|2[0-3])[0-5]\d$/.test(s);
/** Session boxes for "HHMM-HHMM" New York time; `weekOnly` keeps those of the newest bar's trading week (from Sunday 17:00). */
export function sosSessions(b: readonly Bar[], hours: string, weekOnly: boolean): SosSession[] {
  const [from, to] = hours.split('-').map((x) => Number(x.slice(0, 2)) * 60 + Number(x.slice(2)));
  const week = (t: number) => Math.floor((nyDay(t) + (nyMinute(t) >= 1020 ? 1 : 0) + 3) / 7);
  const out: SosSession[] = [];
  let i = 0;
  if (weekOnly && b.length) {
    const w = week(b[b.length - 1].t);
    i = b.length - 1;
    while (i > 0 && week(b[i - 1].t) === w) i--;
  }
  let cur: SosSession | undefined;
  for (; i < b.length; i++) {
    const x = b[i];
    const m = nyMinute(x.t);
    if (!(from <= to ? m >= from && m < to : m >= from || m < to)) cur = undefined;
    else if (cur) Object.assign(cur, { to: i, hi: Math.max(cur.hi, x.h), lo: Math.min(cur.lo, x.l) });
    else out.push((cur = { from: i, to: i, hi: x.h, lo: x.l }));
  }
  return out;
}
