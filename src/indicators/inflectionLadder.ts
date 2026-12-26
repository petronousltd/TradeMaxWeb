/**
 * Inflection Ladder: after the user's Pine v6 script. Two separate parts:
 *  - ladder: at the start of each trading day (18:00 New York; 00:00 UTC for coins) four levels are drawn from the last
 *    close of the day before: that close (green) and set percentages above it (red, white, yellow), optionally mirrored
 *    below. A reversal = a bar touches a level and closes back on the side price came from, `reject` points or more away;
 *  - inflection: a bar that reaches the high (low) of the `lookback` bars before it, closes against that move and leaves
 *    a wick of at least `wick` of its range on that side.
 * The script's author set the percentages from one NQ day and calls the inflection rule an approximation; neither is a
 * tested edge. Marks only: no entries, stops or results. Closed bars only. Pure and DOM-free.
 */
import { type Bar, slotOf } from './barTools';
import { atr } from './library';

export interface LadderParams {
  /** Price of the green line; 0 = the last close of the day before. */
  anchor: number;
  /** % above the anchor. */
  red: number;
  white: number;
  yellow: number;
  mirror: boolean;
  /** Reversals on the first touch of each level only. */
  first: boolean;
  /** How far back from the level the bar must close, in price points. */
  reject: number;
  infl: boolean;
  lookback: number;
  /** Shortest wick, as a fraction of the bar's range. */
  wick: number;
  /** Biggest body in ATR 14; 0 = off. */
  body: number;
}
export const LADDER_DEFAULTS: LadderParams = { anchor: 0, red: 0.3, white: 0.6, yellow: 0.75, mirror: false, first: true, reject: 2, infl: true, lookback: 60, wick: 0.3, body: 0 };
/** Candles read before the chart's first bar, for its first day's levels. */
export const LADDER_OLDER_TF = 300_000;
/** 2 points on NQ near 26,500, where the default comes from, as a fraction of the price. */
export const LADDER_REJECT_FIT = 2 / 26_500;

export type LadderColour = 'green' | 'red' | 'white' | 'yellow';
export interface LadderLevel {
  colour: LadderColour;
  mirror: boolean;
  p: number;
  /** First bar that touched it; -1 = touched that day before the first bar. */
  hit?: number;
}
export interface LadderDay {
  from: number;
  to: number;
  levels: LadderLevel[];
}
export interface LadderReversal {
  i: number;
  /** 1 = bullish, −1 = bearish. */
  dir: 1 | -1;
  level: LadderLevel;
}
export interface LadderResult {
  days: LadderDay[];
  reversals: LadderReversal[];
  inflections: Array<{ i: number; dir: 1 | -1 }>;
}

export const ladderTag = (l: Pick<LadderLevel, 'colour' | 'mirror'>): string => l.colour[0].toUpperCase() + (l.mirror ? '−' : '');
export const ladderName = (l: Pick<LadderLevel, 'colour' | 'mirror'>): string => `${l.mirror ? 'lower ' : ''}${l.colour} line`;

/** `older`: `LADDER_OLDER_TF` candles from before `b`. A feed with a short history starts inside a day, and that day's levels need the close before it. */
export function runInflectionLadder(b: readonly Bar[], p: LadderParams, dayStart: 'utc' | 'cme', older: readonly Bar[] = []): LadderResult {
  const days: LadderDay[] = [], reversals: LadderReversal[] = [], inflections: LadderResult['inflections'] = [];
  const dayOf = (t: number) => (dayStart === 'utc' ? Math.floor(t / 86_400_000) : slotOf(t, 1080));
  const range = atr({ open: b.map((x) => x.o), high: b.map((x) => x.h), low: b.map((x) => x.l), close: b.map((x) => x.c), volume: [], delta: [], time: [] }, 14);
  const steps: Array<[LadderColour, number]> = [['green', 0], ['red', p.red], ['white', p.white], ['yellow', p.yellow]];
  let id = NaN;
  let day: LadderDay | undefined;
  for (let i = 0; i < b.length; i++) {
    const x = b[i], before = i ? b[i - 1].c : x.o;
    const d = dayOf(x.t);
    // The history's first day takes its close from the older candles; without them it gets levels only from a typed anchor.
    if (d !== id) {
      id = d;
      const past = i ? [] : older.filter((k) => k.t + LADDER_OLDER_TF <= x.t);
      const anchor = p.anchor > 0 ? p.anchor : i ? before : (past.filter((k) => dayOf(k.t) < d).pop()?.c ?? NaN);
      day = undefined;
      if (anchor > 0) {
        const make = (mirror: boolean) => ([colour, pct]: [LadderColour, number]): LadderLevel => ({ colour, mirror, p: anchor * (1 + ((mirror ? -1 : 1) * pct) / 100) });
        days.push((day = { from: i, to: i, levels: [...steps.map(make(false)), ...(p.mirror ? steps.slice(1).map(make(true)) : [])] }));
        const early = past.filter((k) => dayOf(k.t) === d);
        for (const level of day.levels) if (early.some((k) => k.l <= level.p && k.h >= level.p)) level.hit = -1;
      }
    }
    if (day) {
      day.to = i;
      for (const level of day.levels) {
        if (x.l > level.p || x.h < level.p) continue;
        const fresh = level.hit === undefined;
        if (fresh) level.hit = i;
        else if (p.first) continue;
        const below = before < level.p;
        if (below ? x.c <= level.p - p.reject : x.c >= level.p + p.reject) reversals.push({ i, dir: below ? -1 : 1, level });
      }
    }
    if (!p.infl || i < p.lookback || x.c === x.o) continue;
    if (p.body > 0 && !(Math.abs(x.c - x.o) <= p.body * range[i])) continue;
    const dir = x.c > x.o ? 1 : -1;
    const wick = dir === 1 ? x.o - x.l : x.h - x.o;
    if (wick < p.wick * (x.h - x.l)) continue;
    let far = true;
    for (let k = i - p.lookback; k < i && far; k++) far = dir === 1 ? x.l <= b[k].l : x.h >= b[k].h;
    if (far) inflections.push({ i, dir });
  }
  return { days, reversals, inflections };
}
