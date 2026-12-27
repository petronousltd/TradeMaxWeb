/**
 * Wyckoff Accumulation: follows a trading range through its phases, from swings confirmed `mapLen` bars later.
 * Port of an open Pine script (its state machine, order of checks and defaults).
 *
 *  A  Selling climax (SC): a swing low that is the lowest of `trendLen` bars, on heavy volume or a wide candle.
 *     Automatic rally (AR): a swing high at least `arMin` ATR above. Secondary test (ST): a swing low back in the lower part.
 *  B  Swings between support and range high. Sign of weakness (SOW): a wide falling candle that closes low in the range.
 *  C  Spring: price dips below support and closes back above it within a few bars.
 *  D  Sign of strength (SOS): the first rising candle that closes well above support after the spring; confirmed, and
 *  E  begun, by a close above the range high.
 *  An attempt ends without result when price leaves the range too far or it gets too old.
 *
 * The script has no trades. Ours: long at the close of the SOS candle (or of the confirming one), stop below the spring,
 * target = the script's long target. Closed bars only. Pure and DOM-free.
 */
import { type Bar, followTrade, pivotAt, type Trade } from './barTools';
import { atr } from './library';

export interface WyParams {
  mapLen: number;
  trendLen: number;
  reqClx: boolean;
  volMult: number;
  rngMult: number;
  arMin: number;
  stMax: number;
  tol: number;
  minSwings: number;
  sowRange: number;
  sowPos: number;
  springMax: number;
  springBars: number;
  fail: number;
  maxAge: number;
  sos: number;
  shortMult: number;
  longMult: number;
  entry: 'sos' | 'break' | 'off';
  target: 'path' | 'height' | 'rr';
  rr: number;
  pad: number;
  minRr: number;
}
export const WY_DEFAULTS: WyParams = {
  mapLen: 5, trendLen: 30, reqClx: true, volMult: 1.3, rngMult: 1, arMin: 2, stMax: 0.45, tol: 0.75, minSwings: 4, sowRange: 1.5, sowPos: 0.6, springMax: 2, springBars: 6, fail: 2.5, maxAge: 500, sos: 0.5,
  shortMult: 0.75, longMult: 0.1, entry: 'sos', target: 'path', rr: 2, pad: 0.1, minRr: 0,
};
export type WyKind = 'SC' | 'AR' | 'ST' | 'SOW' | 'SPRING' | 'SOS' | 'E' | 'FAIL';
export const WY_NAMES: Record<WyKind, string> = {
  SC: 'selling climax', AR: 'automatic rally', ST: 'secondary test', SOW: 'sign of weakness', SPRING: 'spring', SOS: 'sign of strength, pending', E: 'range high broken, sign of strength confirmed', FAIL: 'attempt dropped',
};
export interface Point {
  i: number;
  p: number;
}
export interface Swing extends Point {
  high: boolean;
}
/** 0 scanning, 1 SC, 2 AR, 3 ST (phase B), 4 spring (C), 5 SOS (D), 7 complete (E). */
export interface Schematic {
  stage: 1 | 2 | 3 | 4 | 5 | 7;
  sc: Point;
  ar?: Point;
  st?: Point;
  sow?: Point;
  spring?: Point;
  /** Start of phase C, bar of the SOS, bar of the break. */
  cI?: number;
  sosI?: number;
  eI?: number;
  /** First bar of the dip below support. */
  underI?: number;
  /** Support and range high. */
  lo: number;
  hi: number;
  swings: number;
  /** Volume of the bar ÷ its 20-bar average (undefined without volume). */
  vol: { sc?: number; sow?: number; spring?: number };
  /** ATR at the newest bar of the schematic (the bar that completed it). */
  atr: number;
  /** First swing before the climax that belongs to the picture. */
  zzI: number;
}
export interface WyTrade extends Trade {
  schematic: Schematic;
}
export interface WyResult {
  done: Schematic[];
  now?: Schematic;
  swings: Swing[];
  /** Everything that was found, at the bar whose close showed it. */
  events: Array<{ i: number; kind: WyKind; at: number }>;
  trades: WyTrade[];
  failed: number;
}
export const rangeHeight = (s: Pick<Schematic, 'hi' | 'lo' | 'atr'>): number => Math.max(s.hi - s.lo, s.atr);
export const longTarget = (s: Pick<Schematic, 'hi' | 'lo' | 'atr'>, p: Pick<WyParams, 'longMult'>): number => s.hi + p.longMult * rangeHeight(s);
export const shortTarget = (s: Pick<Schematic, 'hi' | 'lo' | 'atr' | 'spring'>, p: Pick<WyParams, 'shortMult'>): number => (s.spring?.p ?? s.lo) - p.shortMult * rangeHeight(s);

export function runWyckoff(b: readonly Bar[], p: WyParams): WyResult {
  const res: WyResult = { done: [], swings: [], events: [], trades: [], failed: 0 }, sw = res.swings, L = p.mapLen;
  const high = b.map((x) => x.h), low = b.map((x) => x.l), A = atr({ open: b.map((x) => x.o), high, low, close: b.map((x) => x.c), volume: [], delta: [], time: [] }, 14);
  const volAvg: number[] = [];
  let sum = 0;
  b.forEach((x, i) => {
    sum += (x.v || 0) - (i >= 20 ? b[i - 20].v || 0 : 0);
    volAvg.push(i >= 19 ? sum / 20 : NaN);
  });
  const ratio = (i: number) => (volAvg[i] > 0 ? (b[i].v || 0) / volAvg[i] : undefined);
  /** Swings alternate: a second high in a row replaces the first one when it is higher, else it is ignored. */
  const add = (s: Swing): boolean => {
    const last = sw[sw.length - 1];
    if (last?.high === s.high) {
      if (s.high ? s.p > last.p : s.p < last.p) sw.pop();
      else return false;
    }
    sw.push(s);
    return true;
  };
  let w: Schematic | undefined, dip: Point | undefined;
  const say = (i: number, kind: WyKind, at: number) => res.events.push({ i, kind, at });
  const drop = () => ([w, dip] = [undefined, undefined]);
  const enter = (s: Schematic, i: number) => {
    const entry = b[i].c, stop = s.spring!.p - p.pad * A[i], last = res.trades[res.trades.length - 1];
    if (last && (last.exitI === undefined || last.exitI > i)) return;
    const target = p.target === 'rr' ? entry + p.rr * (entry - stop) : p.target === 'height' ? s.hi + rangeHeight({ ...s, atr: A[i] }) : longTarget({ ...s, atr: A[i] }, p);
    if (!(target > entry && entry > stop) || (target - entry) / (entry - stop) < p.minRr) return;
    res.trades.push({ i, dir: 1, entry, stop, target, schematic: s, ...followTrade(b, i, 1, entry, stop, target) });
  };

  for (let i = 0; i < b.length; i++) {
    const x = b[i], a = A[i];
    // (1) What this candle does to the schematic.
    if (w) {
      w.atr = a;
      let fail = p.maxAge > 0 && i - w.sc.i > p.maxAge;
      if (w.stage === 3) {
        const enough = w.swings >= p.minSwings;
        if (x.c < w.lo - p.fail * a || (enough && x.l < w.lo - p.springMax * a) || x.c > w.hi + p.fail * a) fail = true;
        else if (enough) {
          if (!w.sow && x.c < x.o && x.h - x.l > p.sowRange * a && x.c < w.hi - p.sowPos * (w.hi - w.lo) && x.c >= w.lo) {
            w.sow = { i, p: (x.h + x.l) / 2 };
            w.vol.sow = ratio(i);
            say(i, 'SOW', i);
          }
          if (x.l < w.lo) {
            w.underI ??= i;
            if (!dip || x.l < dip.p) dip = { i, p: x.l };
          }
          if (w.underI !== undefined && dip) {
            if (x.c > w.lo) {
              const under = w.underI, before = sw.filter((s) => s.high && s.i < under).pop()?.i ?? under;
              w.stage = 4;
              w.spring = dip;
              w.vol.spring = ratio(dip.i);
              w.cI = Math.min(Math.max(w.sow?.i ?? before, before), under);
              say(i, 'SPRING', dip.i);
            } else if (i - w.underI > p.springBars) fail = true;
          }
        }
      } else if (w.stage === 4 || w.stage === 5) {
        const s = w.spring!;
        if (x.c < s.p - p.fail * a) fail = true;
        else if (w.stage === 4 && x.l < s.p) {
          w.spring = { i, p: x.l };
          w.vol.spring = ratio(i);
        } else if (w.stage === 4 && x.c > x.o && x.c > w.lo + p.sos * a && i > s.i) {
          w.stage = 5;
          w.sosI = i;
          say(i, 'SOS', i);
          if (p.entry === 'sos') enter(w, i);
        } else if (w.stage === 5 && x.c > w.hi) {
          w.stage = 7;
          w.eI = i;
          say(i, 'E', i);
          if (p.entry === 'break') enter(w, i);
        }
      }
      if (w.stage === 7) {
        res.done.push(w);
        drop();
      } else if (fail) {
        res.failed++;
        say(i, 'FAIL', i);
        drop();
      }
    }

    // (2) Swings confirmed by this candle: the high is stored first, but the low is judged first.
    const j = i - L, ph = pivotAt(high, i, L, 1), pl = pivotAt(low, i, L, -1);
    const isHigh = !Number.isNaN(ph) && add({ i: j, p: ph, high: true }), isLow = !Number.isNaN(pl) && add({ i: j, p: pl, high: false });
    if (isLow) {
      if ((w?.stage === 1 && pl < w.sc.p) || (w?.stage === 2 && pl < w.sc.p - p.tol * a)) drop();
      if (!w) {
        let least = Infinity;
        for (let k = j - p.trendLen + 1; k <= j; k++) least = Math.min(least, low[k] ?? NaN);
        const climax = !p.reqClx || (b[j].v || 0) > p.volMult * (volAvg[j] || 0) || b[j].h - b[j].l > p.rngMult * (A[j] || 0);
        if (pl <= least && climax) {
          w = { stage: 1, sc: { i: j, p: pl }, lo: pl, hi: NaN, swings: 0, vol: { sc: ratio(j) }, atr: a, zzI: sw[Math.max(sw.length - 6, 0)].i };
          say(i, 'SC', j);
        }
      } else if (w.stage === 2 || w.stage === 3) {
        const inBand = pl >= w.sc.p - p.tol * a && pl <= w.sc.p + p.stMax * (w.ar!.p - w.sc.p);
        if (w.stage === 2) {
          if (inBand) {
            w.stage = 3;
            w.st = { i: j, p: pl };
            w.lo = Math.min(w.sc.p, pl);
            say(i, 'ST', j);
          }
        } else {
          w.swings++;
          // From the minimum of swings on, a lower low is a spring, not a new support.
          if (inBand && w.swings < p.minSwings && pl < w.lo) w.lo = pl;
        }
      }
    }
    if (isHigh && w) {
      if (w.stage === 1) {
        if (ph > w.sc.p + p.arMin * a) {
          w.stage = 2;
          w.ar = { i: j, p: ph };
          w.hi = ph;
          say(i, 'AR', j);
        }
      } else if (w.stage === 2) {
        if (ph > w.ar!.p) {
          w.ar = { i: j, p: ph };
          w.hi = ph;
        }
      } else if (w.stage === 3) {
        w.swings++;
        if (ph > w.hi && ph <= w.ar!.p + p.tol * a) w.hi = ph;
      }
    }
  }
  if (w) res.now = w;
  return res;
}
