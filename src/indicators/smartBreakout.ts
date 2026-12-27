/**
 * Smart Breakout: graded breakouts out of tight ranges. An own build from a published description.
 *
 *  Squeeze: ratio = (highest high − lowest low of `lookback` bars) / ATR 14. A bar is squeezed when its ratio is in the
 *  lowest `pct` % of the last 100 and at most `maxRange`. From `minBars` such bars in a row on they form a zone: the
 *  high and low of exactly those bars (checked on the published NEAR chart: same start, same high and low, three of three).
 *  Breakout: a close beyond the zone as it stood one bar earlier, with a body of at least `body` × ATR and `vol` × the
 *  20-bar average volume, at most `expiry` bars after the squeeze ended. A zone gives one breakout.
 *  Grade: `first` = the first published weights (volume 40, body 40, delta 20; A from 70, B from 40). `five` = volume,
 *  body, wick, length of the squeeze, delta; that version's weights and A line are not published. Ours: volume counts from
 *  1× to 3× the average and the body up to 1.6 ATR, so a breakout that only just passes the gates is no A.
 *  Exit: a stop `stop` × ATR behind the entry, then `trail` × ATR behind the best price; both use the ATR of the entry bar.
 *
 * Closed bars only, nothing changes later. Pure and DOM-free.
 */
import { lastClosed } from './dolShared';
import type { Bar, Trade } from './barTools';
import { atr } from './library';

export interface BreakParams {
  lookback: number;
  pct: number;
  maxRange: number;
  minRange: number;
  minBars: number;
  expiry: number;
  body: number;
  maxBar: number;
  vol: number;
  grading: 'five' | 'first';
  minGrade: 'A' | 'B' | 'C';
  trend: boolean;
  trendTf: number;
  trendLen: number;
  slope: number;
  regime: 'off' | 'normal' | 'nohigh';
  exit: 'trail' | 'off';
  stop: number;
  trail: number;
}
export const BREAK_DEFAULTS: BreakParams = {
  lookback: 20, pct: 30, maxRange: 4, minRange: 1.5, minBars: 8, expiry: 15, body: 0.8, maxBar: 2.5, vol: 1.5, grading: 'five', minGrade: 'A',
  trend: true, trendTf: 86_400_000, trendLen: 50, slope: 5, regime: 'nohigh', exit: 'trail', stop: 1.5, trail: 6,
};
export const RANK_BARS = 100;
/** ATR rank (last 100 bars) from which volatility counts as high, and up to which as low: our own lines. */
const HIGH = 80, LOW = 20;
/** Points from which a breakout is an A or a B. */
const LINES = { five: [75, 60], first: [70, 40] } as const;

export type Regime = 'HIGH' | 'NORMAL' | 'LOW';
export type Grade = 'A' | 'B' | 'C';
export interface Zone {
  from: number;
  /** Last squeezed bar. */
  to: number;
  hi: number;
  lo: number;
}
export type Miss = 'body' | 'volume' | 'climax' | 'grade' | 'trend' | 'regime' | 'narrow';
export interface Breakout {
  i: number;
  dir: 1 | -1;
  zone: Zone;
  /** Bars from the start of the squeeze to the breakout, and the zone's height in ATR of the breakout bar. */
  bars: number;
  width: number;
  score: number;
  grade: Grade;
  parts: { volume: number; body: number; wick: number; length: number; delta: number };
}
export interface BreakTrade extends Trade {
  brk: Breakout;
  atr: number;
  /** Stop in force on each bar from the entry on; the last one is the newest. */
  trail: number[];
  exit?: number;
}
export interface BreakResult {
  breakouts: Breakout[];
  trades: BreakTrade[];
  /** The squeeze that is still running (from its first bar), and the zone that can still break. */
  squeeze?: Zone & { bars: number; valid: boolean };
  zone?: Zone;
  /** Closes beyond a zone that did not count, with the first reason. */
  missed: Array<{ i: number; dir: 1 | -1; why: Miss }>;
  regime: Regime | undefined;
  /** Direction of the trend filter at the last bar; undefined = too few candles, or switched off. */
  trend?: 1 | -1 | 0;
}

/** % of the `len` values before each one that are not above it (NaN until there are enough). */
export function percentRank(v: readonly number[], len: number): number[] {
  return v.map((x, i) => {
    if (!(i >= len) || Number.isNaN(x) || Number.isNaN(v[i - len])) return NaN;
    let n = 0;
    for (let k = i - len; k < i; k++) if (v[k] <= x) n++;
    return (n / len) * 100;
  });
}

/** Per higher candle: price side of the average is checked later, here the average and its direction. */
function trendLine(h: readonly Bar[], len: number, slope: number): Array<{ ma: number; way: 1 | -1 | 0 } | undefined> {
  let sum = 0;
  const ma = h.map((x, i) => {
    sum += x.c - (i >= len ? h[i - len].c : 0);
    return i >= len - 1 ? sum / len : NaN;
  });
  return ma.map((m, i) => (Number.isNaN(ma[i - slope] ?? NaN) ? undefined : { ma: m, way: Math.sign(m - ma[i - slope]) as 1 | -1 | 0 }));
}

const cap = (v: number) => Math.max(0, Math.min(100, v));

/** `delta` = buy minus sell volume per bar; `higher` = closed candles of `trendTf`. */
export function runSmartBreakout(b: readonly Bar[], p: BreakParams, delta: readonly number[], higher: readonly Bar[]): BreakResult {
  const res: BreakResult = { breakouts: [], trades: [], missed: [], regime: undefined }, n = b.length;
  if (!n) return res;
  const a = atr({ open: b.map((x) => x.o), high: b.map((x) => x.h), low: b.map((x) => x.l), close: b.map((x) => x.c), volume: [], delta: [], time: [] }, 14);
  const ratio = b.map((_, i) => {
    if (i < p.lookback - 1 || !(a[i] > 0)) return NaN;
    let hi = -Infinity, lo = Infinity;
    for (let k = i - p.lookback + 1; k <= i; k++) [hi, lo] = [Math.max(hi, b[k].h), Math.min(lo, b[k].l)];
    return (hi - lo) / a[i];
  });
  const rank = percentRank(ratio, RANK_BARS), hot = percentRank(a, RANK_BARS);
  const regimeAt = (i: number): Regime | undefined => (Number.isNaN(hot[i] ?? NaN) ? undefined : hot[i] >= HIGH ? 'HIGH' : hot[i] <= LOW ? 'LOW' : 'NORMAL');
  const trend = p.trend ? lastClosed(b, higher, p.trendTf, trendLine(higher, p.trendLen, p.slope), undefined) : [];
  const way = (i: number): 1 | -1 | 0 | undefined => trend[i] && ((b[i].c - trend[i]!.ma) * trend[i]!.way > 0 ? trend[i]!.way : 0);

  let run: Zone | undefined, zone: Zone | undefined, open: BreakTrade | undefined, vol = 0;
  for (let i = 0; i < n; i++) {
    const x = b[i];
    vol += x.v - (i >= 20 ? b[i - 20].v : 0);
    if (open) {
      const t = open, d = t.dir, s = t.trail[t.trail.length - 1];
      if (d === 1 ? x.l <= s : x.h >= s) {
        // A bar that opens beyond the stop fills at its open.
        t.exit = d === 1 ? Math.min(s, x.o) : Math.max(s, x.o);
        const r = ((t.exit - t.entry) * d) / Math.abs(t.entry - t.stop);
        Object.assign(t, { exitI: i, r, win: r > 0, timed: true });
        open = undefined;
      } else {
        const next = d === 1 ? x.h - p.trail * t.atr : x.l + p.trail * t.atr;
        t.trail.push(d === 1 ? Math.max(s, next) : Math.min(s, next));
      }
    }

    // Judged against the zone as it stood before this bar.
    if (zone && p.expiry > 0 && i - zone.to > p.expiry) zone = undefined;
    const dir = !zone ? 0 : x.c > zone.hi ? 1 : x.c < zone.lo ? -1 : 0;
    if (zone && dir) {
      const body = Math.abs(x.c - x.o) / a[i], times = x.v / (vol / Math.min(20, i + 1)), span = x.h - x.l, width = (zone.hi - zone.lo) / a[i], bars = i - zone.from, d = delta[i] ?? 0, five = p.grading === 'five';
      const parts = { volume: cap(five ? (times - 1) * 50 : times * 50), body: cap(five ? body * 62.5 : body * 100), wick: span > 0 ? cap(100 - ((dir === 1 ? x.h - x.c : x.c - x.l) / span) * 100) : 0, length: cap(((zone.to - zone.from + 1) / 20) * 100), delta: d * dir > 0 ? 80 : 30 };
      const score = !five ? parts.volume * 0.4 + parts.body * 0.4 + parts.delta * 0.2 : parts.volume * 0.3 + parts.body * 0.3 + parts.wick * 0.15 + parts.length * 0.1 + parts.delta * 0.15;
      const [A, B] = LINES[p.grading], grade: Grade = score >= A ? 'A' : score >= B ? 'B' : 'C', reg = regimeAt(i - 1);
      const why: Miss | undefined =
        (x.c - x.o) * dir <= 0 || body < p.body ? 'body'
        : !(times >= p.vol) ? 'volume'
        : p.maxBar > 0 && span / a[i] > p.maxBar ? 'climax'
        : width < p.minRange ? 'narrow'
        : grade > p.minGrade ? 'grade'
        : p.trend && way(i) !== dir ? 'trend'
        : p.regime !== 'off' && (reg === undefined || reg === 'HIGH' || (p.regime === 'normal' && reg === 'LOW')) ? 'regime'
        : undefined;
      if (why) res.missed.push({ i, dir, why });
      else {
        const brk: Breakout = { i, dir, zone, bars, width, score, grade, parts };
        res.breakouts.push(brk);
        [zone, run] = [undefined, undefined];
        if (p.exit === 'trail' && !open) {
          const stop = x.c - dir * p.stop * a[i];
          open = { i, dir, entry: x.c, stop, target: NaN, brk, atr: a[i], trail: [stop] };
          res.trades.push(open);
        }
        continue;
      }
    }

    if (rank[i] <= p.pct && ratio[i] <= p.maxRange) {
      run = run ? { from: run.from, to: i, hi: Math.max(run.hi, x.h), lo: Math.min(run.lo, x.l) } : { from: i, to: i, hi: x.h, lo: x.l };
      if (i - run.from + 1 >= p.minBars) zone = run;
    } else run = undefined;
  }
  if (run) res.squeeze = { ...run, bars: run.to - run.from + 1, valid: run === zone };
  // Still able to break on the next bar.
  if (zone && !(p.expiry > 0 && n - zone.to > p.expiry)) res.zone = zone;
  res.regime = regimeAt(n - 1);
  res.trend = p.trend ? way(n - 1) : undefined;
  return res;
}
