/**
 * DRT Predictor — Dealing Range Theory as taught in "The Market Is Predictable Once You See This…" (Ali Khan, EUR/USD
 * 4h; Pack 9: TRANSCRIPT_DRT.txt + PROMPT_DRT_Predictor.md). A separate model next to drt.ts / drtHhLl.ts (unchanged).
 * Pure and without look-ahead: what is known at bar i depends only on bars[0..i]; swings are known `pivot` bars late.
 *
 *  1. Dealing range: the last confirmed major swing high and swing low (pivot strength `pivot`); the range is the highest
 *     high and the lowest low since the older of the two ("the highest price … the lowest price in all of this range of
 *     time"). Stop-run anchoring: when the extreme is a wick through EQUAL lows (highs) that closes back inside within
 *     3 bars, the range is anchored to the equal lows (highs), not the wick ("we do not use the wicks when it's a stop
 *     run").
 *  2. Grades: 50 DRT = fair value; 75 / 25 DRT between it and the extremes (optional eighths). Zones: extreme premium
 *     75 → high, premium 50 → 75, discount 25 → 50, extreme discount low → 25.
 *  3. Predictor: the initial consolidation at the leg's origin (`consMin`–`consMax` bars whose high − low ≤ consK × ATR,
 *     containing the origin extreme) and deviations of its height away from it in the leg's direction (1.16688 /
 *     1.16188 = 50 pips → 1.15688, 1.15188, 1.14688). ★ = a deviation within `confTolAtr` × ATR of a DRT level or the
 *     prior day / week high or low ("when they overlap with higher timeframe key levels … anticipate the market to
 *     reverse").
 *  4. Order blocks: bearish = the highest up-close candle (consecutive up-closes merged) inside the extreme premium, box
 *     from its open to its high; bullish = the lowest down-close candle(s) in the extreme discount, low to open. Mean
 *     threshold (MT) = its 50 %. Touched MT with no body close beyond it = RESPECTED ("not yet ready to move outside of
 *     the range … it's going to reprice"); a close beyond the MT = FAILED. ★ = an FVG's consequent encroachment inside
 *     the OB.
 *  5. Liquidity: internal swing highs / lows inside the range (pivot `intPivot`), swept when traded through; equal highs
 *     / lows (EQH / EQL) within `eqTolAtr` × ATR; BSL above the range high, SSL below the range low.
 *  6. Inefficiencies: fair value gaps (sell-side imbalance high[i] < low[i−2], buy-side low[i] > high[i−2]), min size
 *     `fvgMinAtr` × ATR, consequent encroachment = 50 %; balanced once price trades through the CE.
 *  7. 9:00 a.m. New York: the bar holding 09:00; a "9 AM turn" when that bar's high (low) is the day's extreme so far
 *     and sits in the extreme premium (discount).
 *  Programs (signals, on the close): SELL — price in the extreme premium trades into a bearish OB, touches its MT with
 *  no body close above it, and closes down below the MT; entry on that close, stop above the OB high + `slBufAtr` ×
 *  ATR, targets 50 DRT → 25 DRT → range low ("from order block to order block, from extreme premium to extreme
 *  discount"). BUY = the mirror. One per order block, one position at a time; `require9am` keeps only programs on the
 *  9 AM bar ± 1.
 * The creator's examples are hand-picked: the levels are drawn as taught, the programs are a mechanical reading that
 * still needs a backtest.
 */
import { DrtBar, drtAtr } from './drt';
import { nyTime } from './nyOrbFvg';

export interface PredParams {
  /** Major swing strength for the dealing range (bars each side). */
  pivot: number;
  /** Internal swing strength (internal range liquidity, equal highs / lows). */
  intPivot: number;
  consMin: number;
  consMax: number;
  /** Consolidation: high − low ≤ consK × ATR(14). */
  consK: number;
  /** Number of deviations projected. */
  devs: number;
  /** Equal highs / lows tolerance in ATRs. */
  eqTolAtr: number;
  /** Confluence tolerance in ATRs. */
  confTolAtr: number;
  stopRun: boolean;
  fvgMinAtr: number;
  slBufAtr: number;
  /** Program target: the 50 DRT, the 25 / 75 DRT, or the opposite range extreme. */
  target: '50' | '25' | 'range';
  require9am: boolean;
  /** Turn time, New York minutes (9:00 = 540). */
  nineMin: number;
  /** Bars a program trade may stay open. */
  maxHold: number;
}

export const DEFAULT_PRED: PredParams = { pivot: 10, intPivot: 3, consMin: 6, consMax: 20, consK: 1.5, devs: 4, eqTolAtr: 0.1, confTolAtr: 0.15, stopRun: true, fvgMinAtr: 0.1, slBufAtr: 0.1, target: '50', require9am: false, nineMin: 540, maxHold: 120 };

export interface DrtLevels {
  hi: number;
  lo: number;
  l25: number;
  l50: number;
  l75: number;
  /** 12.5, 37.5, 62.5, 87.5 % levels. */
  eighths: number[];
}

/** DRT grades of a range (low → high). */
export function drtLevels(hi: number, lo: number): DrtLevels {
  const at = (f: number) => lo + f * (hi - lo);
  return { hi, lo, l25: at(0.25), l50: at(0.5), l75: at(0.75), eighths: [0.125, 0.375, 0.625, 0.875].map(at) };
}

export type PredZone = 'extreme premium' | 'premium' | 'discount' | 'extreme discount' | 'above the range' | 'below the range';

/** Where a price sits in a range: % from the low and the zone. */
export function drtZone(p: number, hi: number, lo: number): { pct: number; zone: PredZone } {
  const pct = hi > lo ? ((p - lo) / (hi - lo)) * 100 : NaN;
  const zone: PredZone = p > hi ? 'above the range' : p < lo ? 'below the range' : pct >= 75 ? 'extreme premium' : pct >= 50 ? 'premium' : pct >= 25 ? 'discount' : 'extreme discount';
  return { pct, zone };
}

/** Deviations of a consolidation: dir −1 = below its low (sell program), +1 = above its high (buy program). */
export function consolidationDeviations(hi: number, lo: number, dir: 1 | -1, n: number): number[] {
  const h = hi - lo;
  return Array.from({ length: n }, (_, k) => (dir === -1 ? lo - (k + 1) * h : hi + (k + 1) * h));
}

export interface PredRange {
  hi: number;
  lo: number;
  hiI: number;
  loI: number;
  /** First bar of the range (the older of the two major swings). */
  startI: number;
  /** −1 = the high came first (a sell program into the low), +1 = the low came first. */
  legDir: 1 | -1;
  /** The extreme was a stop run through equal lows / highs: the wick price, before anchoring. */
  wickLo?: number;
  wickHi?: number;
}

export interface PredConsolidation {
  i0: number;
  i1: number;
  hi: number;
  lo: number;
  dir: 1 | -1;
  devs: Array<{ n: number; p: number; conf?: string }>;
}

export interface PredOB {
  kind: 'bear' | 'bull';
  i0: number;
  i1: number;
  top: number;
  bot: number;
  mt: number;
  status: 'untouched' | 'respected' | 'failed';
  star: boolean;
}

export interface PredFvg {
  dir: 1 | -1;
  i: number;
  top: number;
  bot: number;
  ce: number;
  balanced: boolean;
}

export interface PredLiq {
  kind: 'high' | 'low';
  i: number;
  p: number;
  swept: boolean;
  /** Part of an equal highs / lows pair. */
  eq: boolean;
}

export interface PredSignal {
  dir: 1 | -1;
  i: number;
  entry: number;
  stop: number;
  /** 50 DRT, 25 / 75 DRT, range extreme. */
  targets: number[];
  target: number;
  at9: boolean;
  obI: number;
  exitI?: number;
  exit?: number;
  r?: number;
  how: 'open' | 'target' | 'stop' | 'time';
}

export interface PredResult {
  range?: PredRange;
  levels?: DrtLevels;
  zone?: { pct: number; zone: PredZone };
  cons?: PredConsolidation;
  obs: PredOB[];
  fvgs: PredFvg[];
  liq: PredLiq[];
  /** Bars holding 09:00 New York. */
  nineBars: number[];
  /** 9 AM turn on the latest day: the 9:00 bar is the day's extreme so far, in the extreme zone. */
  nineTurn?: { i: number; kind: 'high' | 'low' };
  signals: PredSignal[];
  keyLevels: { pdh?: number; pdl?: number; pwh?: number; pwl?: number };
}

function pivots(b: readonly DrtBar[], j: number, k: number): { h: boolean; l: boolean } {
  let h = true;
  let l = true;
  for (let d = 1; d <= k; d++) {
    if (!(b[j].h > b[j - d].h && b[j].h >= b[j + d].h)) h = false;
    if (!(b[j].l < b[j - d].l && b[j].l <= b[j + d].l)) l = false;
  }
  return { h, l };
}

const DAY = 86_400_000;
const dayKey = (t: number) => Math.floor(t / DAY);
const weekKey = (t: number) => Math.floor((t / DAY + 3) / 7); // weeks from Monday (1970-01-01 was a Thursday)

/** Prior day / week high and low at bar i (completed periods only). */
function keyLevelsAt(b: readonly DrtBar[], i: number): PredResult['keyLevels'] {
  const out: PredResult['keyLevels'] = {};
  for (const [key, hiK, loK] of [[dayKey, 'pdh', 'pdl'], [weekKey, 'pwh', 'pwl']] as const) {
    const cur = key(b[i].t);
    let prev: number | undefined;
    let hi = -Infinity;
    let lo = Infinity;
    for (let x = i; x >= 0; x--) {
      const k = key(b[x].t);
      if (k === cur) continue;
      if (prev === undefined) prev = k;
      if (k !== prev) break;
      hi = Math.max(hi, b[x].h);
      lo = Math.min(lo, b[x].l);
    }
    if (prev !== undefined) {
      out[hiK] = hi;
      out[loK] = lo;
    }
  }
  return out;
}

/** Running extremes since the range start and the last stop-run anchoring (same results, computed incrementally). */
interface RangeCache {
  startI: number;
  upto: number;
  hi: number;
  lo: number;
  hiI: number;
  loI: number;
  anchorKey: string;
  aLo?: number;
  aHi?: number;
}

/** The dealing range at bar i from the last two confirmed major swings, with stop-run anchoring. */
function rangeAt(b: readonly DrtBar[], i: number, lastH: number, lastL: number, intLows: number[], intHighs: number[], atr: number, p: PredParams, cache?: RangeCache): PredRange | undefined {
  if (lastH < 0 || lastL < 0) return undefined;
  const startI = Math.min(lastH, lastL);
  let hi = -Infinity;
  let lo = Infinity;
  let hiI = startI;
  let loI = startI;
  if (cache && cache.startI === startI && cache.upto === i - 1) {
    ({ hi, lo, hiI, loI } = cache);
    if (b[i].h > hi) {
      hi = b[i].h;
      hiI = i;
    }
    if (b[i].l < lo) {
      lo = b[i].l;
      loI = i;
    }
  } else
    for (let x = startI; x <= i; x++) {
      if (b[x].h > hi) {
        hi = b[x].h;
        hiI = x;
      }
      if (b[x].l < lo) {
        lo = b[x].l;
        loI = x;
      }
    }
  if (cache) Object.assign(cache, { startI, upto: i, hi, lo, hiI, loI });
  const r: PredRange = { hi, lo, hiI, loI, startI, legDir: hiI < loI ? -1 : 1 };
  // The anchoring only changes with the extremes, the swing lists, the ATR and the 3-bar close-back window.
  const anchorKey = `${hiI}|${loI}|${intLows.length}|${intHighs.length}|${Math.min(i, loI + 3)}|${Math.min(i, hiI + 3)}|${atr}`;
  if (cache && cache.anchorKey === anchorKey) {
    if (cache.aLo !== undefined) {
      r.wickLo = lo;
      r.lo = cache.aLo;
    }
    if (cache.aHi !== undefined) {
      r.wickHi = hi;
      r.hi = cache.aHi;
    }
    return r;
  }
  if (cache) Object.assign(cache, { anchorKey, aLo: undefined, aHi: undefined });
  if (p.stopRun && Number.isFinite(atr)) {
    const tol = p.eqTolAtr * atr;
    // Equal lows (≥ 2 internal swing lows within tol) that the extreme's wick ran through, closing back above them
    // within 3 bars: anchor the low to them.
    const eqLevel = (swings: number[], ext: number, extI: number, side: 1 | -1): number | undefined => {
      const before = swings.filter((s) => s < extI && s >= extI - 200);
      let best: number | undefined;
      for (let a = 0; a < before.length; a++)
        for (let c = a + 1; c < before.length; c++) {
          const pa = side === -1 ? b[before[a]].l : b[before[a]].h;
          const pc = side === -1 ? b[before[c]].l : b[before[c]].h;
          if (Math.abs(pa - pc) > tol) continue;
          const lvl = side === -1 ? Math.min(pa, pc) : Math.max(pa, pc);
          // The wick must have run just through them (within one ATR), not be a far older level.
          if (side === -1 ? !(ext < lvl && lvl - ext <= atr) : !(ext > lvl && ext - lvl <= atr)) continue;
          let back = false;
          for (let x = extI; x <= Math.min(i, extI + 3); x++) if (side === -1 ? b[x].c > lvl : b[x].c < lvl) back = true;
          if (back && (best === undefined || (side === -1 ? lvl < best : lvl > best))) best = lvl;
        }
      return best;
    };
    const aLo = eqLevel(intLows, lo, loI, -1);
    if (aLo !== undefined) {
      r.wickLo = lo;
      r.lo = aLo;
    }
    const aHi = eqLevel(intHighs, hi, hiI, 1);
    if (aHi !== undefined) {
      r.wickHi = hi;
      r.hi = aHi;
    }
    if (cache) Object.assign(cache, { aLo, aHi });
  }
  return r;
}

/**
 * The initial consolidation at the leg's origin: a window of consMin–consMax bars whose high − low ≤ consK × ATR.
 * Preferred: the longest window containing the origin extreme (the lesson's box holds the DR high). When the origin is
 * a V-turn (no base around the extreme itself), the qualifying base nearest to it on the leg's side — the last base
 * before the impulse left (up to consMax bars after the origin).
 */
function consolidationAt(b: readonly DrtBar[], r: PredRange, atr: number[], p: PredParams, i: number): { i0: number; i1: number; hi: number; lo: number } | undefined {
  const origin = r.legDir === -1 ? r.hiI : r.loI;
  const windowAt = (start: number, end: number) => {
    if (start < 0 || end > i || end - start + 1 < p.consMin) return undefined;
    const A = atr[end];
    if (!Number.isFinite(A)) return undefined;
    let hi = -Infinity;
    let lo = Infinity;
    for (let x = start; x <= end; x++) {
      hi = Math.max(hi, b[x].h);
      lo = Math.min(lo, b[x].l);
    }
    return hi - lo <= p.consK * A ? { i0: start, i1: end, hi, lo } : undefined;
  };
  // 1. Containing the origin extreme: the longest such window.
  for (let n = p.consMax; n >= p.consMin; n--)
    for (let end = Math.min(i, origin + n - 1); end >= origin; end--) {
      const w = windowAt(end - n + 1, end);
      if (w && w.i0 <= origin) return w;
    }
  // 2. Otherwise the nearest base after the origin (on the leg, before the impulse), the longest at that distance.
  for (let gap = 1; gap <= p.consMax; gap++)
    for (let n = p.consMax; n >= p.consMin; n--) {
      const w = windowAt(origin + gap, origin + gap + n - 1);
      if (w) return w;
    }
  return undefined;
}

/** Bearish / bullish DRT order blocks of a range, with their MT state at bar i. */
function orderBlocksAt(b: readonly DrtBar[], r: PredRange, lv: DrtLevels, i: number): PredOB[] {
  const out: PredOB[] = [];
  for (const kind of ['bear', 'bull'] as const) {
    let k = -1;
    for (let x = r.startI; x < i; x++) {
      const up = b[x].c > b[x].o;
      if (kind === 'bear' ? up && b[x].h >= lv.l75 && (k < 0 || b[x].h > b[k].h) : !up && b[x].c < b[x].o && b[x].l <= lv.l25 && (k < 0 || b[x].l < b[k].l)) k = x;
    }
    if (k < 0) continue;
    // Merge consecutive same-colour candles that sit in the same extreme zone ("two consecutive down-close candles"),
    // at most 3 candles in all.
    let i0 = k;
    let i1 = k;
    const same = (x: number) => (kind === 'bear' ? b[x].c > b[x].o && b[x].h >= lv.l75 : b[x].c < b[x].o && b[x].l <= lv.l25);
    while (i1 - i0 < 2 && i0 - 1 >= r.startI && same(i0 - 1)) i0--;
    while (i1 - i0 < 2 && i1 + 1 < i && same(i1 + 1)) i1++;
    let top = -Infinity;
    let bot = Infinity;
    for (let x = i0; x <= i1; x++) {
      if (kind === 'bear') {
        top = Math.max(top, b[x].h);
        bot = Math.min(bot, b[x].o);
      } else {
        top = Math.max(top, b[x].o);
        bot = Math.min(bot, b[x].l);
      }
    }
    const mt = (top + bot) / 2;
    let touched = false;
    let failed = false;
    for (let x = i1 + 1; x <= i; x++) {
      if (kind === 'bear' ? b[x].h >= mt : b[x].l <= mt) touched = true;
      if (kind === 'bear' ? b[x].c > mt : b[x].c < mt) failed = true;
    }
    out.push({ kind, i0, i1, top, bot, mt, status: failed ? 'failed' : touched ? 'respected' : 'untouched', star: false });
  }
  return out;
}

/** Everything the chart, the scanner and a backtest need, from closed bars. */
export function runDrtPredictor(b: readonly DrtBar[], p: PredParams = DEFAULT_PRED): PredResult {
  const n = b.length;
  const atr = drtAtr(b);
  const res: PredResult = { obs: [], fvgs: [], liq: [], nineBars: [], signals: [], keyLevels: {} };
  if (n < 2 * p.pivot + 20) return res;
  let lastH = -1;
  let lastL = -1;
  const intHighs: number[] = [];
  const intLows: number[] = [];
  const usedOb = new Set<string>();
  let pos: PredSignal | null = null;
  let range: PredRange | undefined;
  let lv: DrtLevels | undefined;
  let obs: PredOB[] = [];
  const rc: RangeCache = { startI: -1, upto: -1, hi: -Infinity, lo: Infinity, hiI: -1, loI: -1, anchorKey: '' };
  const nyMin = b.map((x) => nyTime(x.t).min);
  const step = n > 1 ? Math.max(60_000, b[1].t - b[0].t) : 60_000;
  /** Bar x holds the 9:00 New York minute (or is the bar right before / after it). */
  const nineIdx: number[] = [];
  for (let x = 0; x < n; x++) {
    const m = nyMin[x];
    const span = step / 60_000;
    if ((m <= p.nineMin && p.nineMin < m + span) || (m > p.nineMin - span && m <= p.nineMin)) {
      if (!nineIdx.length || nineIdx[nineIdx.length - 1] !== x) nineIdx.push(x);
    }
  }
  const nineSet = new Set(nineIdx);
  const near9 = (x: number) => nineSet.has(x) || nineSet.has(x - 1) || nineSet.has(x + 1);

  for (let i = 0; i < n; i++) {
    const bar = b[i];
    // Manage the open program trade.
    const held = pos as PredSignal | null;
    if (held && i > held.i) {
      const t = held;
      const hitStop = t.dir === 1 ? bar.l <= t.stop : bar.h >= t.stop;
      const hitTgt = t.dir === 1 ? bar.h >= t.target : bar.l <= t.target;
      const risk = Math.abs(t.entry - t.stop);
      if (hitStop || hitTgt) {
        const px = hitStop ? (t.dir === 1 ? Math.min(t.stop, bar.o) : Math.max(t.stop, bar.o)) : t.target;
        Object.assign(t, { exitI: i, exit: px, r: ((px - t.entry) * t.dir) / risk, how: hitStop ? 'stop' : 'target' });
        pos = null;
      } else if (i - t.i >= p.maxHold) {
        Object.assign(t, { exitI: i, exit: bar.c, r: ((bar.c - t.entry) * t.dir) / risk, how: 'time' });
        pos = null;
      }
    }
    // Swings known at this bar.
    const j = i - p.pivot;
    if (j >= p.pivot) {
      const pv = pivots(b, j, p.pivot);
      if (pv.h) lastH = j;
      if (pv.l) lastL = j;
    }
    const ji = i - p.intPivot;
    if (ji >= p.intPivot) {
      const pv = pivots(b, ji, p.intPivot);
      if (pv.h) intHighs.push(ji);
      if (pv.l) intLows.push(ji);
    }
    range = rangeAt(b, i, lastH, lastL, intLows, intHighs, atr[i], p, rc);
    if (!range) continue;
    lv = drtLevels(range.hi, range.lo);
    // Order blocks are only needed when a program can fire here (price in an extreme zone, no position) and at the end.
    const canFire = !pos && Number.isFinite(atr[i]) && (bar.h >= lv.l75 || bar.l <= lv.l25);
    if (canFire || i === n - 1) obs = orderBlocksAt(b, range, lv, i);
    // Programs on this bar's close.
    if (!canFire) continue;
    for (const ob of obs) {
      const key = `${ob.kind}${ob.i0}`;
      if (usedOb.has(key) || ob.status === 'failed' || ob.i1 >= i) continue;
      const dir: 1 | -1 = ob.kind === 'bear' ? -1 : 1;
      const inZone = dir === -1 ? bar.h >= lv.l75 : bar.l <= lv.l25;
      const touch = dir === -1 ? bar.h >= ob.mt : bar.l <= ob.mt;
      const confirm = dir === -1 ? bar.c < bar.o && bar.c < ob.mt : bar.c > bar.o && bar.c > ob.mt;
      if (!inZone || !touch || !confirm) continue;
      if (p.require9am && !near9(i)) continue;
      const stop = dir === -1 ? ob.top + p.slBufAtr * atr[i] : ob.bot - p.slBufAtr * atr[i];
      const targets = dir === -1 ? [lv.l50, lv.l25, lv.lo] : [lv.l50, lv.l75, lv.hi];
      const target = p.target === '50' ? targets[0] : p.target === '25' ? targets[1] : targets[2];
      if ((bar.c - stop) * dir <= 0 || (target - bar.c) * dir <= 0) continue;
      usedOb.add(key);
      const s: PredSignal = { dir, i, entry: bar.c, stop, targets, target, at9: near9(i), obI: ob.i0, how: 'open' };
      res.signals.push(s);
      pos = s;
      break;
    }
  }

  // Snapshot at the last bar.
  const L = n - 1;
  res.keyLevels = keyLevelsAt(b, L);
  if (!range || !lv) return res;
  res.range = range;
  res.levels = lv;
  res.zone = drtZone(b[L].c, range.hi, range.lo);
  res.obs = obs;
  const A = atr[L];
  // Consolidation + deviations at the leg's origin.
  const c = consolidationAt(b, range, atr, p, L);
  if (c) {
    const dir = range.legDir;
    const kl = res.keyLevels;
    const refs: Array<[string, number | undefined]> = [
      ['25 DRT', lv.l25],
      ['50 DRT', lv.l50],
      ['75 DRT', lv.l75],
      ['DR low', lv.lo],
      ['DR high', lv.hi],
      ['PDH', kl.pdh],
      ['PDL', kl.pdl],
      ['PWH', kl.pwh],
      ['PWL', kl.pwl],
    ];
    const tol = p.confTolAtr * (Number.isFinite(A) ? A : 0);
    res.cons = {
      ...c,
      dir,
      devs: consolidationDeviations(c.hi, c.lo, dir, p.devs).map((dp, k) => {
        const hit = refs.find(([, v]) => v !== undefined && Math.abs(v - dp) <= tol);
        return { n: k + 1, p: dp, conf: hit?.[0] };
      }),
    };
  }
  // Fair value gaps inside the range, balanced once price trades through the CE.
  for (let x = Math.max(2, range.startI + 2); x <= L; x++) {
    const Ax = atr[x];
    const minSz = p.fvgMinAtr * (Number.isFinite(Ax) ? Ax : 0);
    for (const dir of [1, -1] as const) {
      const top = dir === 1 ? b[x].l : b[x - 2].l;
      const bot = dir === 1 ? b[x - 2].h : b[x].h;
      if (!(top - bot > minSz)) continue;
      const ce = (top + bot) / 2;
      let balanced = false;
      for (let y = x + 1; y <= L && !balanced; y++) if (dir === 1 ? b[y].l <= ce : b[y].h >= ce) balanced = true;
      res.fvgs.push({ dir, i: x - 1, top, bot, ce, balanced });
    }
  }
  for (const ob of res.obs) ob.star = res.fvgs.some((f) => f.ce >= ob.bot && f.ce <= ob.top && f.i < ob.i0 + 3);
  // Internal range liquidity and equal highs / lows.
  const tolEq = p.eqTolAtr * (Number.isFinite(A) ? A : 0);
  for (const [kind, list] of [['high', intHighs], ['low', intLows]] as const) {
    const inside = list.filter((x) => x >= range!.startI && b[x][kind === 'high' ? 'h' : 'l'] <= range!.hi && b[x][kind === 'high' ? 'h' : 'l'] >= range!.lo);
    for (const x of inside) {
      const pr = kind === 'high' ? b[x].h : b[x].l;
      let swept = false;
      for (let y = x + p.intPivot + 1; y <= L && !swept; y++) if (kind === 'high' ? b[y].h > pr : b[y].l < pr) swept = true;
      const eq = inside.some((o) => o !== x && Math.abs((kind === 'high' ? b[o].h : b[o].l) - pr) <= tolEq);
      res.liq.push({ kind, i: x, p: pr, swept, eq });
    }
  }
  // 9:00 a.m. bars and the latest 9 AM turn.
  res.nineBars = nineIdx.filter((x) => x <= L);
  const last9 = res.nineBars.filter((x) => nineSet.has(x)).pop();
  if (last9 !== undefined) {
    const d = nyTime(b[last9].t).day;
    let dayHi = -Infinity;
    let dayLo = Infinity;
    for (let x = 0; x <= L; x++)
      if (nyTime(b[x].t).day === d) {
        dayHi = Math.max(dayHi, b[x].h);
        dayLo = Math.min(dayLo, b[x].l);
      }
    if (b[last9].h >= dayHi && b[last9].h >= lv.l75) res.nineTurn = { i: last9, kind: 'high' };
    else if (b[last9].l <= dayLo && b[last9].l <= lv.l25) res.nineTurn = { i: last9, kind: 'low' };
  }
  return res;
}

export interface PredStatus {
  kind: 'trade' | 'signal' | 'watch' | 'none';
  signal?: PredSignal;
  barsAgo?: number;
  /** For 'watch': price is in an extreme zone at an order block that has not failed. */
  ob?: PredOB;
}

/** The newest state for the scanner: an open program, a recent one, or price sitting at a live OB in an extreme zone. */
export function predictorStatus(res: PredResult, n: number, recentBars = 10): PredStatus {
  const L = n - 1;
  const open = res.signals.find((s) => s.how === 'open');
  if (open) return { kind: 'trade', signal: open, barsAgo: L - open.i };
  const last = res.signals[res.signals.length - 1];
  if (last && L - last.i <= recentBars) return { kind: 'signal', signal: last, barsAgo: L - last.i };
  const z = res.zone?.zone;
  const ob = res.obs.find((o) => o.status !== 'failed' && ((o.kind === 'bear' && z === 'extreme premium') || (o.kind === 'bull' && z === 'extreme discount')));
  if (ob) return { kind: 'watch', ob };
  return { kind: 'none' };
}

/**
 * The consolidation at the origin of a hand-drawn leg (the DRT Predictor fib): the same search as the Predictor's
 * (a base holding the leg's origin extreme, else the nearest base on the leg), looking only at bars up to the leg's end.
 * hiI / loI = bar indices of the leg's high and low; legDir −1 = the high came first.
 */
export function consolidationForLeg(b: readonly DrtBar[], hiI: number, loI: number, legDir: 1 | -1, p: PredParams = DEFAULT_PRED): { i0: number; i1: number; hi: number; lo: number } | undefined {
  if (hiI < 0 || loI < 0 || hiI >= b.length || loI >= b.length) return undefined;
  const r: PredRange = { hi: b[hiI].h, lo: b[loI].l, hiI, loI, startI: Math.min(hiI, loI), legDir };
  return consolidationAt(b, r, drtAtr(b), p, Math.max(hiI, loI));
}
