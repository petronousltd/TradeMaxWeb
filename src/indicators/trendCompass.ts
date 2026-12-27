/**
 * Trend Compass: a trend toolkit. Buy / sell signals from a smoothed price (or reversal signals), a score of ten trend
 * checks, a ranging score, a trend line that also marks which signals are strong, and four more overlays.
 *
 * Our own build. The published toolkit it follows is paid and closed; its text names the parts, not their formulas. Two
 * parts were fitted to its one published picture (Bitcoin 4h, Coinbase, Sep to Nov 2023):
 *  - Signals: a close more than 1.3 ATR(50) beyond a 4-pole Gaussian low-pass filter of 22 bars turns the side. All nine
 *    published signals appear within a bar or two (8 Nov: two), and one more on 19 Nov that the picture does not have.
 *  - Trend line: Gaussian-weighted mean of (H + L + C) / 3 over 36 bars, minus (plus) 1.75 ATR(100). A close beyond it
 *    turns the trend. All six published turns fall on the same bar, and the line is within 0.5 %.
 * Everything else is our own reading of a name: scores, reactor, ranges, wave bands, candle marks, reversal signals.
 *
 * The published "auto" setting repaints the past with the tuning that did best on it. Here `auto` only looks back: each
 * signal uses the tuning whose trades had the best result up to that bar, so a shown signal never changes.
 * Closed bars only. Pure and DOM-free.
 */
import { type Bar, type Signal, signalTrades, type Trade } from './barTools';
import { type CandleName, candleConfirm } from './candlePatterns';
import { atr, dmi, ema, type Ohlcv, rsi, sma, vwma } from './library';

type Dir = 1 | -1;
type Side = 1 | -1 | 0;
export interface CompassParams {
  mode: 'trend' | 'reversal' | 'off';
  /** Bars of the filter; lower = more signals. */
  tuning: number;
  auto: boolean;
  /** How far beyond the filter a close must be, × ATR 50. */
  room: number;
  only: 'all' | 'strong';
  lineLen: number;
  lineAtr: number;
  /** Stop and target of the record (own; the published text has no exits). */
  stop: number;
  exit: 'rr' | 'signal';
  rr: number;
}
export const COMPASS_DEFAULTS: CompassParams = { mode: 'trend', tuning: 22, auto: false, room: 1.3, only: 'all', lineLen: 36, lineAtr: 1.75, stop: 2, exit: 'rr', rr: 2 };
/** Tunings that are compared. */
export const TUNINGS = [10, 13, 16, 19, 22, 25, 28, 31, 34, 37, 40] as const;
const MIN_TRADES = 5;
export interface CompassSignal extends Signal {
  /** With the trend line. */
  strong: boolean;
  tuning: number;
}
export interface CompassTrade extends Trade {
  signal: CompassSignal;
}
export interface Band {
  mid: number[];
  up: number[];
  lo: number[];
  dir: Side[];
}
export interface CompassResult {
  signals: CompassSignal[];
  trades: CompassTrade[];
  /** Distance of the close from the filter in ATR, −1 to 1 at the signal distance (candle colours). */
  tilt: number[];
  line: number[];
  trend: Side[];
  /** 0 bearish to 10 bullish; 0 trending to 10 ranging. NaN while warming up. */
  score: number[];
  ranging: number[];
  reactor: Band;
  ranges: Band;
  wave: { mid: number[]; up: [number[], number[]]; lo: [number[], number[]] };
  candles: Array<{ i: number; dir: Dir; name: CandleName }>;
  /** Tuning with the best result over all loaded candles, that result in R and its trades. */
  best?: { tuning: number; r: number; trades: number };
}

/** Four equal one-pole filters whose common cut-off is `period` bars (Ehlers' Gaussian filter). */
export function gauss4(src: readonly number[], period: number): number[] {
  const be = (1 - Math.cos((2 * Math.PI) / period)) / (1.414 ** 0.5 - 1), a = -be + Math.sqrt(be * be + 2 * be);
  let v = [...src];
  for (let pole = 0; pole < 4; pole++) {
    let y = v[0];
    v = v.map((x) => (y += a * (x - y)));
  }
  return v;
}
/** Gaussian-weighted mean of the last `len` values. */
function kernel(src: readonly number[], len: number): number[] {
  const w = Array.from({ length: len }, (_, j) => Math.exp(-0.5 * (j / (len / 2.5)) ** 2)), all = w.reduce((s, x) => s + x, 0);
  return src.map((_, i) => (i < len - 1 ? NaN : w.reduce((s, x, j) => s + x * src[i - j], 0) / all));
}
/** Side that changes only on a clear reading. */
const hold = (v: readonly Side[]): Side[] => {
  let s: Side = 0;
  return v.map((x) => (s = x || s));
};
const deviation = (src: readonly number[], len: number): number[] => {
  const m = sma([...src], len);
  return src.map((_, i) => {
    let s = 0;
    for (let j = i - len + 1; j <= i; j++) s += ((src[j] ?? NaN) - m[i]) ** 2;
    return Math.sqrt(s / len);
  });
};

export function runTrendCompass(b: readonly Bar[], p: CompassParams): CompassResult {
  const n = b.length, c = b.map((x) => x.c), h = b.map((x) => x.h), l = b.map((x) => x.l), vol = b.some((x) => x.v > 0) ? b.map((x) => x.v || 0) : b.map(() => 1), typical = b.map((x) => (x.h + x.l + x.c) / 3);
  const d: Ohlcv = { time: b.map((x) => x.t), open: b.map((x) => x.o), high: h, low: l, close: c, volume: vol, delta: [] };
  const a14 = atr(d, 14), a50 = atr(d, 50), a100 = atr(d, 100), r14 = rsi(c, 14);

  // Trend line: the stop side of the smoothed price.
  const mean = kernel(typical, p.lineLen), line: number[] = [], trend: Side[] = [];
  let side: Side = 0;
  for (let i = 0; i < n; i++) {
    const m = mean[i], a = a100[i] * p.lineAtr;
    if (Number.isFinite(m + a)) {
      if (!side) side = c[i] >= m ? 1 : -1;
      else if ((c[i] - (m - side * a)) * side < 0) side = -side as Dir;
    }
    trend.push(side);
    line.push(side ? m - side * a : NaN);
  }

  // Signals of one tuning.
  const tiltOf = (f: readonly number[]) => c.map((x, i) => (x - f[i]) / (a50[i] * p.room));
  const make = (tuning: number): CompassSignal[] => {
    const out: CompassSignal[] = [], add = (i: number, dir: Dir) => {
      const strong = trend[i] === dir;
      if (strong || p.only === 'all') out.push({ i, dir, strong, tuning });
    };
    if (p.mode === 'trend') {
      let s: Side = 0;
      tiltOf(gauss4(c, tuning)).forEach((x, i) => {
        const now: Side = x > 1 ? 1 : x < -1 ? -1 : 0;
        if (!now || now === s) return;
        if (s) add(i, now);
        s = now;
      });
    } else if (p.mode === 'reversal') {
      // A stretch of two deviations with an extreme RSI in the last 3 bars, then a candle that closes back inside.
      const m = sma(c, tuning), sd = deviation(c, tuning), armed: Record<Dir, boolean> = { 1: true, [-1]: true } as Record<Dir, boolean>;
      for (let i = 3; i < n; i++) {
        if (!(sd[i - 2] > 0)) continue;
        for (const dir of [1, -1] as const) {
          if ((c[i] - m[i]) * dir >= 0) armed[dir] = true;
          const far = [i - 2, i - 1, i].some((k) => (dir === 1 ? l[k] < m[k] - 2 * sd[k] : h[k] > m[k] + 2 * sd[k])), spent = [i - 2, i - 1, i].some((k) => (dir === 1 ? r14[k] < 32 : r14[k] > 68));
          if (armed[dir] && far && spent && (c[i] - b[i].o) * dir > 0 && (c[i] - (m[i] - dir * 2 * sd[i])) * dir > 0 && (c[i] - c[i - 1]) * dir > 0) {
            armed[dir] = false;
            add(i, dir);
          }
        }
      }
    }
    return out;
  };
  const record = (s: readonly CompassSignal[]) => signalTrades(b, s, a14, p.stop, p.exit === 'rr' ? p.rr : Infinity);
  let signals = make(p.tuning), best: CompassResult['best'];
  if (p.mode !== 'off') {
    const runs = TUNINGS.map((tuning) => {
      const s = make(tuning), won = new Array<number>(n).fill(0), done = new Array<number>(n).fill(0);
      for (const t of record(s)) if (t.exitI !== undefined) [won[t.exitI], done[t.exitI]] = [won[t.exitI] + t.r!, done[t.exitI] + 1];
      for (let i = 1; i < n; i++) [won[i], done[i]] = [won[i] + won[i - 1], done[i] + done[i - 1]];
      return { tuning, at: new Map(s.map((q) => [q.i, q])), won, done };
    });
    const bestAt = (i: number) => runs.filter((q) => q.done[i] >= MIN_TRADES).reduce<(typeof runs)[number] | undefined>((m, q) => (!m || q.won[i] > m.won[i] ? q : m), undefined);
    const top = n ? bestAt(n - 1) : undefined;
    best = top && { tuning: top.tuning, r: top.won[n - 1], trades: top.done[n - 1] };
    if (p.auto) {
      const fixed = new Map(signals.map((q) => [q.i, q]));
      signals = [];
      for (let i = 0; i < n; i++) {
        const q = (bestAt(i)?.at ?? fixed).get(i), last = signals[signals.length - 1];
        if (q && (p.mode === 'reversal' || q.dir !== last?.dir)) signals.push(q);
      }
    }
  }
  const byBar = new Map(signals.map((s) => [s.i, s])), trades = record(signals).map((t) => ({ ...t, signal: byBar.get(t.i)! }));

  const filter = gauss4(c, p.tuning), tilt = tiltOf(filter).map((x) => (Number.isFinite(x) ? Math.max(-1, Math.min(1, x)) : 0));

  // Reactor: an average that speeds up when price moves in one direction, with a band of half an ATR.
  const er = (len: number) => c.map((x, i) => {
    let path = 0;
    for (let j = i - len + 1; j <= i; j++) path += Math.abs(c[j] - (c[j - 1] ?? NaN));
    return path > 0 ? Math.abs(x - c[i - len]) / path : path === 0 ? 0 : NaN;
  });
  const e10 = er(10);
  let k = c[0];
  const quick = c.map((x, i) => (k += Number.isFinite(e10[i]) ? (e10[i] * (2 / 3 - 2 / 31) + 2 / 31) ** 2 * (x - k) : x - k));
  const half = a14.map((x) => x / 2), reactor: Band = { mid: quick, up: quick.map((x, i) => x + half[i]), lo: quick.map((x, i) => x - half[i]), dir: [] };
  reactor.dir = hold(c.map((x, i) => (x > reactor.up[i] ? 1 : x < reactor.lo[i] ? -1 : 0)));

  // Ranges: volume-weighted mean of 50 bars and two deviations around it.
  const vw = vwma(typical, vol, 50), sq = vwma(typical.map((x) => x * x), vol, 50), sd = vw.map((x, i) => Math.sqrt(Math.max(0, sq[i] - x * x)));
  const ranges: Band = { mid: vw, up: vw.map((x, i) => x + 2 * sd[i]), lo: vw.map((x, i) => x - 2 * sd[i]), dir: vw.map((x, i) => (Math.sign(x - vw[i - 5]) || 0) as Side) };

  const base = ema(c, 34), dev = deviation(c, 34), off = (m: number) => base.map((x, i) => x + m * dev[i]);
  const wave: CompassResult['wave'] = { mid: base, up: [off(2), off(3)], lo: [off(-2), off(-3)] };

  const e20 = ema(c, 20), e26 = ema(c, 26), e50 = ema(c, 50), macd = ema(c, 12).map((x, i) => x - e26[i]), signal9 = ema(macd, 9), dm = dmi(d, 14, 14), e20r = er(20);
  const vs = (x: number, y: number) => (x > y ? 1 : x < y ? 0 : 0.5);
  const score = c.map((x, i) => (Number.isFinite(e50[i] + a100[i] + vw[i - 5] + signal9[i]) ? [vs(x, filter[i]), vs(filter[i], filter[i - 1]), vs(trend[i], 0), vs(x, e50[i]), vs(e20[i], e50[i]), vs(reactor.dir[i], 0), vs(ranges.dir[i], 0), vs(macd[i], signal9[i]), vs(r14[i], 50), vs(dm.plus[i], dm.minus[i])].reduce((s, q) => s + q, 0) : NaN));
  // Ranging: no progress over 20 bars, a low ADX, and an ATR that is small against its last 100 bars.
  const ranging = c.map((_, i) => {
    if (i < 114) return NaN;
    let below = 0;
    for (let j = i - 99; j <= i; j++) if (a14[j] < a14[i]) below++;
    return (10 * (1 - Math.min(1, e20r[i] / 0.6) + (1 - Math.min(1, dm.adx[i] / 40)) + (1 - below / 100))) / 3;
  });

  // Candle formations count at an extreme of 10 bars, from candles of at least 0.8 ATR.
  const cb = b.map((x) => ({ open: x.o, high: x.h, low: x.l, close: x.c })), candles: CompassResult['candles'] = [];
  for (let i = 15; i < n; i++) {
    if (!(h[i] - l[i] >= 0.8 * a14[i])) continue;
    for (const dir of [1, -1] as const) {
      const ends = (dir === 1 ? l : h).slice(i - 9, i + 1), at = dir === 1 ? Math.min(...ends) : Math.max(...ends);
      const name = Math.abs(at - ends[9]) <= 0.25 * a14[i] ? candleConfirm(cb, i, dir, a14[i]) : undefined;
      if (name) candles.push({ i, dir, name });
    }
  }
  return { signals, trades, tilt, line, trend, score, ranging, reactor, ranges, wave, candles, best };
}
