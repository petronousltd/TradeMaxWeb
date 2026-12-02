/**
 * SZS Model — "Story · Zone · Strat", the intra-session breakout model from a trader's video (pure, DOM-free).
 * Chart layer: src/ui/szsModelMount.ts; scanner row: ./szsScan.ts.
 *
 * 1. Story / bias (per session): the previous completed daily candle and the last completed 4H candle before the
 *    session both closed bullish → bullish session (longs only); both bearish → bearish (shorts only). Mixed → the
 *    "story" decides: the weekly market structure (higher highs + higher lows = up, lower highs + lower lows = down,
 *    else chop = no trade), falling back to the daily, then the 4H structure when there are too few weekly candles.
 *    (Or skip mixed sessions.) The video's weekly fundamentals are not automated.
 * 2. Zone / market positioning: support and resistance are marked on candle BODIES — a resistance is a bullish
 *    candle followed by a bearish one (level = the higher body top of the pair), a support the mirror — on the daily
 *    and 4H ("the two magic timeframes") and on 15m / 1H for targets. A level only breaks on a CLOSE beyond it on
 *    its own timeframe (wicks through it strengthen it). No longs at an unbroken daily / 4H resistance (within
 *    `atLevelAtr` × that timeframe's ATR below it, or above it before that timeframe closed above it — "come back
 *    tomorrow"); mirrored for shorts.
 * 3. Strat (entry timeframe = the chart's, 5m or 15m), inside a session window (London open, NYSE open for an hour,
 *    power hour, Asia — New York time):
 *    - a range / structure: a body resistance (bull candle → bear candle) with at least `minOpp` bearish candles after
 *      it, nothing closed above it, `minRangeBars`…`maxRangeBars` candles long;
 *    - a convicting breakout: a bullish candle closes above it (body ≥ `bodyMin` of its range, size ≤ `maxBreakRange`
 *      × the range height — "no more than 50 % of the range");
 *    - the "rubber band": a candle dips (lower wick ≥ `wickMinAtr` × ATR; a tiny "nipple" wick does not count) and
 *      then price breaks the breakout candle's high → buy stop fills there. A close back inside the range before the
 *      fill cancels it ("invalidates the breakout"); so does a break of the high with no dip first.
 *    - stop below the breakout candle's low; target 1:1 (the video's default), or the next 15m / 1H resistance,
 *      or whichever comes first; stop to breakeven at 1R when the target is further; flat `flatAfterMin` after the
 *      window ends. One trade per session window.
 *
 * Intrabar order: on the fill candle the dip is assumed to come before the high (the video's sequence); on that
 * candle only a close below the stop counts as stopped. Shorts run the same code on negated prices. Every decision at
 * bar i uses bars ≤ i only (no look-ahead, no repaint). Daily / 4H / weekly candles are UTC-aligned (built from the
 * chart's bars, or real history when passed in).
 */
import { DAY, HOUR, MIN, TF_WEEK } from '../core/timeframes';
import { nyTime } from './nyOrbFvg';
import { aggregate } from './poiCisd';

export interface SzBar {
  t: number;
  o: number;
  h: number;
  l: number;
  c: number;
}

export interface SzsWindow {
  name: string;
  /** New York minutes: breakouts from / until (exclusive). */
  start: number;
  end: number;
  on: boolean;
}

export type SzsTarget = '1r' | 'level' | 'first';
export type SzsMixed = 'story' | 'skip';

export interface SzsParams {
  windows: SzsWindow[];
  mixed: SzsMixed;
  /** Opposing candles inside the range (2 = the video's minimum). */
  minOpp: number;
  minRangeBars: number;
  maxRangeBars: number;
  /** Breakout candle: body share of its range, and its size ≤ this × the range height (0 = off). */
  bodyMin: number;
  maxBreakRange: number;
  /** The dip's lower wick ≥ this × ATR 14 (nipple-wick filter). */
  wickMinAtr: number;
  /** Candles after the breakout to wait for the dip + break. */
  maxWait: number;
  stopBufAtr: number;
  /** Skip when the stop is wider than this × ATR (0 = off). */
  maxRiskAtr: number;
  target: SzsTarget;
  /** R multiple of the 1:1 target (1 = 1:1). */
  rr: number;
  /** Level target: the next level at least this many R away. */
  minLevelR: number;
  beAt1R: boolean;
  /** Daily / 4H zone filter, and how close counts as "at" the level (× that timeframe's ATR). */
  zoneFilter: boolean;
  useH4Zone: boolean;
  atLevelAtr: number;
  /** Close the trade this many minutes after its window ends. */
  flatAfterMin: number;
  /** Intraday level timeframes for targets, minutes (only those ≥ the chart's are used). */
  levelTfs: number[];
}

export const SZS_WINDOWS: SzsWindow[] = [
  { name: 'Asia', start: 20 * 60, end: 21 * 60, on: false },
  { name: 'London', start: 3 * 60, end: 4 * 60, on: true },
  { name: 'NYSE', start: 9 * 60 + 30, end: 10 * 60 + 30, on: true },
  { name: 'Power hour', start: 15 * 60, end: 16 * 60, on: false },
];

export const SZS_DEFAULTS: SzsParams = {
  windows: SZS_WINDOWS.map((w) => ({ ...w })),
  mixed: 'story',
  minOpp: 2,
  minRangeBars: 3,
  maxRangeBars: 30,
  bodyMin: 0.5,
  maxBreakRange: 0.5,
  wickMinAtr: 0.1,
  maxWait: 6,
  stopBufAtr: 0,
  maxRiskAtr: 3,
  target: '1r',
  rr: 1,
  minLevelR: 0.5,
  beAt1R: true,
  zoneFilter: true,
  useH4Zone: true,
  atLevelAtr: 0.25,
  flatAfterMin: 120,
  levelTfs: [15, 60],
};

/** A higher-timeframe candle with its close time. */
export interface SzHtf extends SzBar {
  end: number;
}

/** A body support / resistance: side 1 = resistance (above), −1 = support. Times are when it became known / broke. */
export interface SzsLevel {
  tf: number;
  side: 1 | -1;
  price: number;
  /** The pivot candle's open time (drawn from here). */
  t0: number;
  known: number;
  /** Close time of the candle that closed through it (Infinity = still unbroken). */
  broke: number;
}

export type SzsBiasKind = 'bull' | 'bear' | 'mixed' | 'none';
export interface SzsBias {
  kind: SzsBiasKind;
  /** Direction traded (0 = none). */
  dir: 0 | 1 | -1;
  day?: 1 | -1;
  h4?: 1 | -1;
  /** Structure used for the story: weekly / daily / 4H trend. */
  story?: { tf: string; trend: 0 | 1 | -1 };
  text: string;
}

export type SzsStatus = 'waiting' | 'open' | 'win' | 'loss' | 'be' | 'flat' | 'invalid' | 'expired' | 'nipple' | 'skip';
export interface SzsSetup {
  dir: 1 | -1;
  window: string;
  day: string;
  /** Pivot candle of the range, breakout candle, fill and exit candle indexes. */
  iRange: number;
  iBreak: number;
  iFill?: number;
  iExit?: number;
  rangeTop: number;
  rangeBot: number;
  /** Buy / sell stop (the breakout candle's high / low). */
  trigger: number;
  entry: number;
  stop0: number;
  target: number;
  targetWhy: string;
  rr: number;
  status: SzsStatus;
  /** Realised R of a closed trade. */
  r: number;
  /** A low of the range was swept and closed back inside before the breakout (bonus). */
  sweep: boolean;
  bias: string;
  /** Why it was skipped / cancelled. */
  why?: string;
}

export interface SzsResult {
  setups: SzsSetup[];
  /** Filled setups (open or closed). */
  trades: SzsSetup[];
  /** Bias of the current / next session. */
  bias: SzsBias;
  /** Daily / 4H levels (and the intraday target levels) as of the last bar. */
  levels: SzsLevel[];
  /** The session window the last bar is in (or the next one). */
  window?: { name: string; active: boolean };
  /** What the model waits for now. */
  stage: string;
  barMs: number;
}

const DIR_TXT = (d: 1 | -1 | undefined) => (d === 1 ? 'bullish' : d === -1 ? 'bearish' : '?');

/** New York day / minute, cached per UTC hour (NY offsets are whole hours). */
function nyClock(): (t: number) => { day: string; min: number } {
  const cache = new Map<number, { day: string; min: number }>();
  return (t) => {
    const h = Math.floor(t / HOUR);
    let c = cache.get(h);
    if (!c) {
      c = nyTime(h * HOUR);
      cache.set(h, c);
    }
    return { day: c.day, min: c.min + Math.floor((t - h * HOUR) / MIN) };
  };
}

function atrOf(b: readonly SzBar[], n = 14): Float64Array {
  const out = new Float64Array(b.length);
  let a = 0;
  for (let i = 0; i < b.length; i++) {
    const tr = i ? Math.max(b[i].h - b[i].l, Math.abs(b[i].h - b[i - 1].c), Math.abs(b[i].l - b[i - 1].c)) : b[i].h - b[i].l;
    a = i < n ? (a * i + tr) / (i + 1) : (a * (n - 1) + tr) / n;
    out[i] = a;
  }
  return out;
}

/** The bar interval (smallest positive step among the first bars). */
export function szsBarMs(bars: readonly SzBar[]): number {
  let m = Infinity;
  for (let i = 1; i < Math.min(bars.length, 200); i++) {
    const d = bars[i].t - bars[i - 1].t;
    if (d > 0 && d < m) m = d;
  }
  return Number.isFinite(m) ? m : MIN;
}

/** Closed higher-timeframe candles from the chart's bars. */
export function szsHtf(bars: readonly SzBar[], tf: number): SzHtf[] {
  return aggregate(bars, tf).map((a) => ({ t: a.t, o: a.o, h: a.h, l: a.l, c: a.c, end: a.t + tf }));
}

const neg = (b: SzBar): SzBar => ({ t: b.t, o: -b.o, h: -b.l, l: -b.h, c: -b.c });
const negH = (b: SzHtf): SzHtf => ({ ...neg(b), end: b.end });

/** Body levels of one timeframe's candles (resistance: bull → bear; support: bear → bull). */
export function bodyLevels(c: readonly SzHtf[], tf: number): SzsLevel[] {
  const out: SzsLevel[] = [];
  // Block max / min of the closes: the first close beyond a level in O(n / 64 + 64).
  const BS = 64;
  const nb = Math.ceil(c.length / BS);
  const bMax = new Float64Array(nb).fill(-Infinity);
  const bMin = new Float64Array(nb).fill(Infinity);
  for (let m = 0; m < c.length; m++) {
    const k = (m / BS) | 0;
    if (c[m].c > bMax[k]) bMax[k] = c[m].c;
    if (c[m].c < bMin[k]) bMin[k] = c[m].c;
  }
  const firstBeyond = (from: number, price: number, side: 1 | -1): number => {
    let m = from;
    while (m < c.length) {
      const k = (m / BS) | 0;
      if (m % BS === 0 && (side === 1 ? bMax[k] <= price : bMin[k] >= price)) {
        m += BS;
        continue;
      }
      if (side === 1 ? c[m].c > price : c[m].c < price) return m;
      m++;
    }
    return -1;
  };
  for (let j = 0; j + 1 < c.length; j++) {
    const a = c[j];
    const b = c[j + 1];
    let side: 1 | -1 | 0 = 0;
    let price = NaN;
    if (a.c > a.o && b.c < b.o) {
      side = 1;
      price = Math.max(a.c, b.o);
    } else if (a.c < a.o && b.c > b.o) {
      side = -1;
      price = Math.min(a.c, b.o);
    }
    if (!side) continue;
    const m = firstBeyond(j + 2, price, side);
    const broke = m < 0 ? Infinity : c[m].end;
    out.push({ tf, side, price, t0: a.t, known: b.end, broke });
  }
  return out;
}

/** Trend of swing highs / lows (1-candle pivots): HH + HL = 1, LH + LL = −1, else 0; undefined = too few swings. */
export function structureTrend(c: readonly SzBar[]): 0 | 1 | -1 | undefined {
  const hs: number[] = [];
  const ls: number[] = [];
  for (let i = 1; i + 1 < c.length; i++) {
    if (c[i].h > c[i - 1].h && c[i].h >= c[i + 1].h) hs.push(c[i].h);
    if (c[i].l < c[i - 1].l && c[i].l <= c[i + 1].l) ls.push(c[i].l);
  }
  if (hs.length < 2 || ls.length < 2) return undefined;
  const [h1, h2] = hs.slice(-2);
  const [l1, l2] = ls.slice(-2);
  if (h2 > h1 && l2 > l1) return 1;
  if (h2 < h1 && l2 < l1) return -1;
  return 0;
}

export interface SzsOpts {
  /** Real closed history (more than the chart holds); otherwise built from the chart's bars. */
  daily?: readonly SzBar[];
  h4?: readonly SzBar[];
  weekly?: readonly SzBar[];
}

const withEnd = (b: readonly SzBar[] | undefined, tf: number): SzHtf[] | undefined => (b?.length ? b.map((x) => ({ t: x.t, o: x.o, h: x.h, l: x.l, c: x.c, end: x.t + tf })) : undefined);
/** Index of the last candle closed by time `at` (−1 = none). */
function lastClosed(c: readonly SzHtf[], at: number): number {
  let lo = 0;
  let hi = c.length - 1;
  let r = -1;
  while (lo <= hi) {
    const m = (lo + hi) >> 1;
    if (c[m].end <= at) {
      r = m;
      lo = m + 1;
    } else hi = m - 1;
  }
  return r;
}

/** Session bias as of time `at` (the session's first candle open). */
export function szsBias(day: readonly SzHtf[], h4: readonly SzHtf[], wk: readonly SzHtf[], at: number, mixed: SzsMixed): SzsBias {
  const di = lastClosed(day, at);
  const hi = lastClosed(h4, at);
  if (di < 0 || hi < 0) return { kind: 'none', dir: 0, text: 'not enough daily / 4H history' };
  const dd: 1 | -1 | undefined = day[di].c > day[di].o ? 1 : day[di].c < day[di].o ? -1 : undefined;
  const hd: 1 | -1 | undefined = h4[hi].c > h4[hi].o ? 1 : h4[hi].c < h4[hi].o ? -1 : undefined;
  if (dd && dd === hd) return { kind: dd === 1 ? 'bull' : 'bear', dir: dd, day: dd, h4: hd, text: `${DIR_TXT(dd)} — previous daily and 4H both closed ${DIR_TXT(dd)}` };
  const base = { kind: 'mixed' as const, day: dd, h4: hd };
  const head = `mixed — daily ${DIR_TXT(dd)}, 4H ${DIR_TXT(hd)}`;
  if (mixed === 'skip') return { ...base, dir: 0, text: `${head} · mixed sessions skipped` };
  const cut = (c: readonly SzHtf[]) => {
    const k = lastClosed(c, at);
    return c.slice(Math.max(0, k - 40), k + 1);
  };
  for (const [name, c] of [
    ['weekly', wk],
    ['daily', day],
    ['4H', h4],
  ] as const) {
    const tr = structureTrend(cut(c));
    if (tr === undefined) continue;
    const story = { tf: name, trend: tr };
    if (!tr) return { ...base, dir: 0, story, text: `${head} · ${name} structure is chop → no trade` };
    return { ...base, dir: tr, story, text: `${head} · ${name} structure ${tr === 1 ? 'up (HH/HL)' : 'down (LH/LL)'} → ${tr === 1 ? 'longs' : 'shorts'}` };
  }
  return { ...base, dir: 0, text: `${head} · not enough history for the story` };
}

interface SideCtx {
  bars: readonly SzBar[];
  atr: Float64Array;
  barMs: number;
  /** Zone levels (daily, 4H) with their ATR at a time. */
  zone: Array<{ lv: SzsLevel[]; atrAt: (t: number) => number; name: string }>;
  intra: SzsLevel[];
}

/** The nearest unbroken resistance above `px` known by `at`, not below `minPx` (long side; negated for shorts). */
const nextRes = (lv: readonly SzsLevel[], px: number, at: number, minPx: number): SzsLevel | undefined => {
  let best: SzsLevel | undefined;
  for (const l of lv) if (l.side === 1 && l.known <= at && l.broke > at && l.price >= minPx && l.price > px && (!best || l.price < best.price)) best = l;
  return best;
};
const tfTxt = (m: number) => (m >= 1440 ? 'daily' : m >= 60 ? `${m / 60}H` : `${m}m`);

/** Long-side setups of one session window (prices may be negated); returns setups in bar order. */
function longSetups(S: SideCtx, P: SzsParams, i0: number, i1: number, flatT: number, label: { window: string; day: string; bias: string }, dir: 1 | -1): SzsSetup[] {
  const { bars, atr, barMs } = S;
  const out: SzsSetup[] = [];
  const n = bars.length;
  const isBull = (k: number) => bars[k].c > bars[k].o;
  const isBear = (k: number) => bars[k].c < bars[k].o;
  const bodyTop = (k: number) => Math.max(bars[k].o, bars[k].c);
  let busyTo = -1;
  for (let b = i0; b <= i1; b++) {
    if (out.some((s) => s.iFill !== undefined)) break; // one trade per window
    if (b <= busyTo) continue; // a setup is still waiting for its trigger
    const B = bars[b];
    if (!isBull(b)) continue;
    // The range: the furthest body resistance (bull → bear) that holds every later body below it and B closes above.
    let run = -Infinity;
    let pick = -1;
    let opp = 0;
    for (let j = b - 2; j >= Math.max(0, b - P.maxRangeBars); j--) {
      run = Math.max(run, bodyTop(j + 1));
      if (isBear(j + 1)) opp++;
      if (!(isBull(j) && isBear(j + 1))) continue;
      const lvl = Math.max(bars[j].c, bars[j + 1].o);
      if (lvl < run || !(B.c > lvl)) continue;
      if (b - j < P.minRangeBars || opp < P.minOpp) continue;
      pick = j;
    }
    if (pick < 0) continue;
    const top = Math.max(bars[pick].c, bars[pick + 1].o);
    // Only the first close above this range.
    if (bars[b - 1].c > top) continue;
    let bot = Infinity;
    let sweep = false;
    for (let k = pick; k < b; k++) {
      if (k > pick && bars[k].l < bot && bars[k].c > bot) sweep = true;
      bot = Math.min(bot, bars[k].l);
    }
    const hgt = top - bot;
    const rng = B.h - B.l;
    const body = B.c - B.o;
    const base = {
      dir,
      window: label.window,
      day: label.day,
      iRange: pick,
      iBreak: b,
      rangeTop: top,
      rangeBot: bot,
      trigger: B.h,
      entry: B.h,
      stop0: B.l - P.stopBufAtr * atr[b],
      target: NaN,
      targetWhy: '',
      rr: 0,
      r: 0,
      sweep,
      bias: label.bias,
    };
    const skip = (why: string) => out.push({ ...base, status: 'skip', why });
    if (rng <= 0 || body / rng < P.bodyMin) {
      skip(`weak breakout candle (body ${((body / (rng || 1)) * 100).toFixed(0)}% of its range)`);
      continue;
    }
    if (P.maxBreakRange > 0 && hgt > 0 && rng > P.maxBreakRange * hgt) {
      skip(`breakout candle too big (${((rng / hgt) * 100).toFixed(0)}% of the range) — wait for a pullback`);
      continue;
    }
    const risk = base.entry - base.stop0;
    if (!(risk > 0)) continue;
    if (P.maxRiskAtr > 0 && atr[b] > 0 && risk > P.maxRiskAtr * atr[b]) {
      skip(`stop too wide (${(risk / atr[b]).toFixed(1)} × ATR)`);
      continue;
    }
    const now = B.t + barMs;
    if (P.zoneFilter) {
      let blocked = '';
      for (const z of S.zone) {
        const a = z.atrAt(now);
        if (!(a > 0)) continue;
        // "At" the level: just below it (within atLevelAtr × ATR), or above it before a close beyond it (≤ 1 ATR).
        const r = z.lv.find((l) => l.side === 1 && l.known <= now && l.broke > now && l.price >= base.entry - a && l.price <= base.entry + P.atLevelAtr * a);
        if (r) {
          blocked = `at an unbroken ${z.name} resistance (${Math.abs(r.price).toPrecision(6)}) — wait for a ${z.name} close beyond it`;
          break;
        }
      }
      if (blocked) {
        skip(blocked);
        continue;
      }
    }
    // Target.
    const oneR = base.entry + P.rr * risk;
    const lvl = nextRes(S.intra, base.entry + P.minLevelR * risk, now, -Infinity);
    let target = oneR;
    let why = `1:${P.rr}`;
    if (P.target === 'level' && lvl) {
      target = lvl.price;
      why = `next ${tfTxt(lvl.tf)} level`;
    } else if (P.target === 'first' && lvl && lvl.price < oneR) {
      target = lvl.price;
      why = `next ${tfTxt(lvl.tf)} level (before 1:${P.rr})`;
    }
    const s: SzsSetup = { ...base, target, targetWhy: why, rr: (target - base.entry) / risk, status: 'waiting' };
    out.push(s);
    // Trigger: a dip (lower wick) then a break of the breakout candle's high, before a close back inside the range.
    let dip = false;
    let k = b + 1;
    for (; k < n && k <= b + P.maxWait; k++) {
      const K = bars[k];
      const ownDip = K.o < s.trigger && K.o - K.l >= P.wickMinAtr * atr[b];
      if (K.h >= s.trigger) {
        if (dip || ownDip) {
          s.iFill = k;
          s.entry = Math.max(s.trigger, K.o);
          break;
        }
        s.status = 'nipple';
        s.why = 'broke the high with no dip first (nipple wick) — fake-out risk, skipped';
        s.iExit = k;
        break;
      }
      if (K.c <= top) {
        s.status = 'invalid';
        s.why = 'closed back inside the range — breakout invalidated';
        s.iExit = k;
        break;
      }
      if (Math.min(K.o, K.c) - K.l >= P.wickMinAtr * atr[b]) dip = true;
    }
    busyTo = s.iExit ?? s.iFill ?? k;
    if (s.status !== 'waiting') continue;
    if (s.iFill === undefined) {
      if (k > b + P.maxWait) {
        s.status = 'expired';
        s.why = `no dip + break within ${P.maxWait} candles`;
        s.iExit = b + P.maxWait;
      }
      continue; // otherwise still waiting at the last bar
    }
    // Manage the trade.
    const f = s.iFill;
    const R = s.entry - s.stop0;
    s.rr = (s.target - s.entry) / R;
    s.status = 'open';
    let stop = s.stop0;
    if (bars[f].c <= stop) {
      s.status = 'loss';
      s.iExit = f;
      s.r = (stop - s.entry) / R;
      continue;
    }
    let beArmed = P.beAt1R && s.rr > 1 && bars[f].c >= s.entry + R;
    for (let m = f + 1; m < n; m++) {
      const M = bars[m];
      if (M.t >= flatT) {
        s.status = 'flat';
        s.iExit = m;
        s.r = (M.o - s.entry) / R;
        break;
      }
      if (beArmed) stop = Math.max(stop, s.entry);
      if (M.l <= stop) {
        s.iExit = m;
        s.r = (stop - s.entry) / R;
        s.status = Math.abs(s.r) < 1e-9 ? 'be' : 'loss';
        break;
      }
      if (M.h >= s.target) {
        s.status = 'win';
        s.iExit = m;
        s.r = s.rr;
        break;
      }
      if (P.beAt1R && s.rr > 1 && M.h >= s.entry + R) beArmed = true;
    }
  }
  return out;
}

const flip = (s: SzsSetup): SzsSetup => ({
  ...s,
  rangeTop: -s.rangeBot,
  rangeBot: -s.rangeTop,
  trigger: -s.trigger,
  entry: -s.entry,
  stop0: -s.stop0,
  target: -s.target,
});

/** Run the model over closed bars (oldest first). */
export function runSzsModel(bars: readonly SzBar[], params: Partial<SzsParams> = {}, opts: SzsOpts = {}): SzsResult {
  const P: SzsParams = { ...SZS_DEFAULTS, ...params, windows: (params.windows ?? SZS_DEFAULTS.windows).map((w) => ({ ...w })) };
  const n = bars.length;
  const barMs = szsBarMs(bars);
  if (n < 30) return { setups: [], trades: [], bias: { kind: 'none', dir: 0, text: 'no data' }, levels: [], stage: 'Not enough candles', barMs };
  const ny = nyClock();
  const day = withEnd(opts.daily, DAY) ?? szsHtf(bars, DAY);
  const h4 = withEnd(opts.h4, 4 * HOUR) ?? szsHtf(bars, 4 * HOUR);
  const wk = withEnd(opts.weekly, TF_WEEK) ?? szsHtf(bars, TF_WEEK);
  const chartMin = barMs / MIN;
  const intraTfs = P.levelTfs.filter((m) => m >= chartMin - 1e-9);
  const intraC = intraTfs.map((m) => (Math.abs(m - chartMin) < 1e-9 ? bars.map((b) => ({ ...b, end: b.t + barMs })) : szsHtf(bars, m * MIN)));
  const atrD = atrOf(day);
  const atrH = atrOf(h4);
  const atrAt = (c: readonly SzHtf[], a: Float64Array) => (t: number) => {
    const i = lastClosed(c, t);
    return i >= 0 ? a[i] : 0;
  };
  const ctxFor = (sign: 1 | -1): SideCtx => {
    const B = sign === 1 ? bars : bars.map(neg);
    const zone = [{ lv: bodyLevels(sign === 1 ? day : day.map(negH), 1440), atrAt: atrAt(day, atrD), name: 'daily' }];
    if (P.useH4Zone) zone.push({ lv: bodyLevels(sign === 1 ? h4 : h4.map(negH), 240), atrAt: atrAt(h4, atrH), name: '4H' });
    const intra = intraC.flatMap((c, k) => bodyLevels(sign === 1 ? c : c.map(negH), intraTfs[k]));
    return { bars: B, atr: atrOf(B), barMs, zone, intra };
  };
  const ctx = { 1: ctxFor(1), [-1]: ctxFor(-1) } as Record<1 | -1, SideCtx>;

  // Session windows: consecutive bars of one NY day inside an enabled window.
  const wins = P.windows.filter((w) => w.on && w.end > w.start);
  const setups: SzsSetup[] = [];
  let lastBias: SzsBias = { kind: 'none', dir: 0, text: 'no session yet' };
  const clk = bars.map((b) => ny(b.t));
  let i = 0;
  while (i < n) {
    const c = clk[i];
    const w = wins.find((x) => c.min >= x.start && c.min < x.end);
    if (!w) {
      i++;
      continue;
    }
    let j = i;
    while (j + 1 < n && clk[j + 1].day === c.day && clk[j + 1].min >= w.start && clk[j + 1].min < w.end) j++;
    const bias = szsBias(day, h4, wk, bars[i].t, P.mixed);
    lastBias = bias;
    const flatT = bars[i].t + (w.end - c.min + P.flatAfterMin) * MIN;
    if (bias.dir) {
      const side = bias.dir;
      const got = longSetups(ctx[side], P, i, j, flatT, { window: w.name, day: c.day, bias: bias.text }, side);
      setups.push(...(side === 1 ? got : got.map(flip)));
    }
    i = j + 1;
  }

  // Now: the current window (or the next one) and its bias.
  const lc = clk[n - 1];
  const inWin = wins.find((x) => lc.min >= x.start && lc.min < x.end);
  const nextMin = (lc.min + barMs / MIN) % 1440;
  const upcoming = inWin ?? [...wins].sort((a, b) => ((a.start - nextMin + 1440) % 1440) - ((b.start - nextMin + 1440) % 1440))[0];
  const nowT = bars[n - 1].t + barMs;
  const bias = inWin ? lastBias : szsBias(day, h4, wk, nowT, P.mixed);
  const levels: SzsLevel[] = [];
  for (const z of ctx[1].zone) for (const l of z.lv) if (l.known <= nowT && l.broke > nowT) levels.push(l);
  for (const l of ctx[1].intra) if (l.known <= nowT && l.broke > nowT) levels.push(l);
  const px = (v: number) => Number(v.toPrecision(6)).toString();
  const live = [...setups].reverse().find((s) => s.status === 'open' || s.status === 'waiting');
  const stage = live
    ? live.status === 'open'
      ? `In trade — ${live.dir === 1 ? 'long' : 'short'} from ${px(live.entry)}, stop ${px(live.stop0)}, target ${px(live.target)}`
      : `Breakout closed — ${live.dir === 1 ? 'buy' : 'sell'} stop at ${px(live.trigger)}, waiting for the dip + break`
    : inWin
      ? bias.dir
        ? `${inWin.name} window open — waiting for a range and a close ${bias.dir === 1 ? 'above' : 'below'} it`
        : `${inWin.name} window open — no bias, no trade`
      : upcoming
        ? `Waiting for the ${upcoming.name} window (${String(Math.floor(upcoming.start / 60)).padStart(2, '0')}:${String(upcoming.start % 60).padStart(2, '0')} NY)`
        : 'No session window enabled';
  return {
    setups,
    trades: setups.filter((s) => s.iFill !== undefined),
    bias,
    levels: levels.sort((a, b) => b.tf - a.tf || a.price - b.price).slice(0, 400),
    window: upcoming ? { name: upcoming.name, active: !!inWin } : undefined,
    stage,
    barMs,
  };
}
