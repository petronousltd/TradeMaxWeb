/**
 * CRT Model + Location — Candle Range Theory as the two @cyforex2 lessons teach it ("CRT Explained" and "Where to use the
 * CRT model", Pack 20). Pure and DOM-free; drawn by src/ui/crtLocMount.ts, scanned by ./crtLocScan.ts, backtested by
 * the Report ('crt-loc'). Described for a sell; a buy is the mirror. (The vendor-replica CRT Pro is ./crt.ts.)
 *
 * 1. Range → sweep → entry (CRT timeframe, default 1H, closed candles only):
 *    - every candle is a range: its high is the CRH, its low the CRL (the liquidity);
 *    - the next candle sweeps above the CRH and CLOSES BACK INSIDE the range → bearish CRT, known at its close; a close
 *      above the CRH = invalid (the next candle becomes the range to watch); a candle sweeping both ends is skipped;
 *    - waitClose (default): nothing happens before the sweep candle closes. Off = live mode: the setup starts as soon as
 *      the forming candle has swept and a chart bar closed back inside; it is invalidated if that candle then closes
 *      beyond the range (pending orders cancelled);
 *    - optional quality: range ≥ minRangeAtr × ATR 14, sweep beyond the end ≤ maxSweepAtr × ATR (0 = off).
 * 2. Which candles (rangeMode):
 *    - 'poi' (default, lesson 2 "where to use"): only at a point of interest; at least minLoc of the enabled locations:
 *      (a) supply / demand: a base (1–baseMax candles, body ≤ baseBody × range) before a displacement candle
 *          ≥ dispAtr × ATR (context TF, default = the CRT timeframe: the lesson marks them on the 1H chart) — an area that pushed price away at least minReact times (the
 *          displacement + later rejections: a candle trading into it and closing back out); the sweep wick trades in it;
 *          invalid after a close through;
 *      (b) end of a pullback: in a trend, the impulse leg (swing low 100 % → high 0 %); the CRT forms at one of its
 *          levels — the range and its sweep (near end → sweep extreme) reach into the fibMin–fibMax band (50–78.6 %)
 *          without taking the impulse's start; the range must be a pullback (counter-trend) candle; the deepest of 50 / 61.8 / 78.6 the sweep reached is shown;
 *      (c) major level: pivots of the context TF (lvlPivot) clustered within lvlTol × ATR; touches ≥ lvlTouches
 *          ("rejected multiple times"), both support and resistance (lvlFlip), touched within lvlRecent candles
 *          ("recently respected"); the sweep trades through it and closes back;
 *    - 'any': any candle;
 *    - 'ny' (lesson 1 "CRT trading rules"): the CRT-TF candle just before the New York open (nyStart, UK time) is the
 *      range; entries only in the NY session; tagged CT when against the trend (the lesson: "we are trading against the
 *      trend").
 * 3. Trend (trendMode): the CRT-TF structure — up once a close breaks the last confirmed swing high (swingLen), down
 *    once a close breaks the last swing low. 'with' (lesson 1 "CRT + market direction", default): only trades with the
 *    trend, and (pullbackCandle) the range must be a counter-trend candle — in an uptrend a bearish candle whose low is
 *    swept, in a downtrend a bullish candle whose high is swept; a close beyond it → invalid, the next candle is the
 *    range. 'any': both directions, counter-trend ones tagged CT. 'off'. pdFilter: sells only from premium (the range
 *    above the middle of the current swing leg), buys only from discount.
 * 4. Mistakes (lesson 1 section 4), each a toggle: chop (ADX 14 < chopAdx, or the last chopAlt candles alternate colour
 *    with overlapping ranges); breakout (the range candle closed out of a consBars-candle consolidation no wider than
 *    consAtr × ATR — the move continues through the CRH); htfLevel ('stop': an unswept daily high / low or a major level
 *    within htfGapAtr × ATR beyond the sweep — price is drawn through the stop; 'path': one between the range ends — in
 *    the way of the target; 'both'); news (blackout windows passed in: no new orders inside them).
 * 5. Entry (the chart's candles, default 5m), after the sweep:
 *    - 'fvg' (default): the first fair value gap in the trade's direction formed after the sweep extreme; sell limit at
 *      its near edge (at market when price is already beyond it); 'deepest': the FVG deepest in premium (discount for
 *      buys), moved to a deeper one while unfilled; 'market': at the sweep candle's close; 'wick': price trades into the
 *      FVG and a candle rejects it with a long wick (≥ wickMin of its range) → at market on that close;
 *    - needShift: first a chart-TF close below the last confirmed swing low (ltfPivot); stack: every new FVG adds an
 *      order (up to stackMax) without cancelling the first;
 *    - skipHalf (lesson 2): once price has covered half the range since the sweep, it is too late to enter at market —
 *      wait for a pullback into an FVG (a limit there still counts; 'market' entries are skipped as late);
 *      a limit not filled before the target = missed; entryWindow bars to place the order, entryBars for it to fill;
 *      a close beyond the sweep extreme = invalid.
 * 6. Stop and targets: stop beyond the FVG (slMode 'fvg', lesson 2: "stop loss above the zone, but not too close" /
 *    "below the gap"), the sweep extreme ('sweep', lesson 1) or the S/D zone / level ('zone') +
 *    slBufPips ("not too close"). Target: the opposite end of the range (tpMode 'range': CRL / CRH) or the next liquidity
 *    beyond it ('liq': the last confirmed CRT-TF swing low / high beyond the CRL / CRH); minRR. partial: close
 *    partialPct % at partialR R (1:1) and move the stop to break-even (beAfter) — the trade is risk-free.
 * Sessions (UK time, BST aware), direction, spread (pips, taken off each trade's R). Non-repainting: higher-timeframe
 * candles count only from the first chart bar after they close; pivots once their right side has closed; orders fill
 * from the next bar; a bar touching the stop and the target counts the stop. Signals only.
 */
import { tfBucketStart } from '../core/timeframes';
import { autoPip } from './sniperDemand';

export interface CrtLocBar {
  t: number;
  o: number;
  h: number;
  l: number;
  c: number;
}

export type CrtLocRangeMode = 'poi' | 'any' | 'ny';
export type CrtLocTrendMode = 'with' | 'any' | 'off';
export type CrtLocEntryMode = 'fvg' | 'deepest' | 'market' | 'wick';
export type CrtLocSession = 'all' | 'ldnny' | 'ldn' | 'ny';
export type CrtLocLoc = 'sd' | 'pullback' | 'level';

export interface CrtLocParams {
  // 1. CRT
  waitClose: boolean;
  minRangeAtr: number;
  maxSweepAtr: number;
  // 2. Which candles
  rangeMode: CrtLocRangeMode;
  minLoc: number;
  useSD: boolean;
  usePB: boolean;
  useML: boolean;
  dispAtr: number;
  baseMax: number;
  baseBody: number;
  minReact: number;
  zoneMaxAge: number;
  fibMin: number;
  fibMax: number;
  lvlPivot: number;
  lvlTol: number;
  lvlTouches: number;
  lvlFlip: boolean;
  lvlRecent: number;
  // 3. Trend
  swingLen: number;
  trendMode: CrtLocTrendMode;
  pullbackCandle: boolean;
  pdFilter: boolean;
  // 4. Mistakes
  chop: boolean;
  chopAdx: number;
  chopAlt: number;
  breakout: boolean;
  consBars: number;
  consAtr: number;
  htfLevel: 'off' | 'stop' | 'path' | 'both';
  htfGapAtr: number;
  news: boolean;
  // 5. Entry
  entryMode: CrtLocEntryMode;
  needShift: boolean;
  ltfPivot: number;
  wickMin: number;
  stack: boolean;
  stackMax: number;
  skipHalf: boolean;
  entryWindow: number;
  entryBars: number;
  // 6. Stop / target
  slMode: 'sweep' | 'fvg' | 'zone';
  slBufPips: number;
  pip: number;
  tpMode: 'range' | 'liq';
  minRR: number;
  partial: boolean;
  partialR: number;
  partialPct: number;
  beAfter: boolean;
  maxHold: number;
  session: CrtLocSession;
  ldnStart: number;
  ldnEnd: number;
  nyStart: number;
  nyEnd: number;
  dirs: 'both' | 'long' | 'short';
  spreadPips: number;
}

export const CRTLOC_DEFAULTS: CrtLocParams = {
  waitClose: true,
  minRangeAtr: 0,
  maxSweepAtr: 0,
  rangeMode: 'poi',
  minLoc: 1,
  useSD: true,
  usePB: true,
  useML: true,
  dispAtr: 1.5,
  baseMax: 3,
  baseBody: 0.5,
  minReact: 2,
  zoneMaxAge: 300,
  fibMin: 0.5,
  fibMax: 0.786,
  lvlPivot: 5,
  lvlTol: 0.25,
  lvlTouches: 3,
  lvlFlip: true,
  lvlRecent: 50,
  swingLen: 5,
  trendMode: 'with',
  pullbackCandle: true,
  pdFilter: false,
  chop: true,
  chopAdx: 15,
  chopAlt: 6,
  breakout: true,
  consBars: 10,
  consAtr: 3,
  htfLevel: 'stop',
  htfGapAtr: 0.5,
  news: true,
  entryMode: 'fvg',
  needShift: false,
  ltfPivot: 2,
  wickMin: 0.5,
  stack: false,
  stackMax: 3,
  skipHalf: true,
  entryWindow: 24,
  entryBars: 24,
  slMode: 'fvg',
  slBufPips: 2,
  pip: 0,
  tpMode: 'range',
  minRR: 1,
  partial: true,
  partialR: 1,
  partialPct: 50,
  beAfter: true,
  maxHold: 288,
  session: 'all',
  ldnStart: 7,
  ldnEnd: 10,
  nyStart: 13,
  nyEnd: 17,
  dirs: 'both',
  spreadPips: 0,
};

export interface CrtLocZone {
  dir: 1 | -1;
  top: number;
  bot: number;
  /** First base candle start; known at the displacement's close. */
  t: number;
  tKnown: number;
  /** Times (known) of each push away: the displacement, then each rejection. */
  reacts: number[];
  failT?: number;
}
export interface CrtLocLevel {
  price: number;
  touches: Array<{ t: number; tKnown: number; role: 1 | -1 }>;
}
export interface CrtLocFvg {
  top: number;
  bot: number;
  /** Chart bar index of the gap's third candle (known at its close) and of its first. */
  i: number;
  i0: number;
  failI?: number;
}

export type CrtLocTradeStatus = 'pending' | 'open' | 'closed' | 'expired' | 'missed' | 'cancelled' | 'skipped';
export interface CrtLocTrade {
  status: CrtLocTradeStatus;
  skip?: string;
  dir: 1 | -1;
  entry: number;
  sl: number;
  tp: number;
  rr: number;
  /** The 1R price (where partialPct % is closed when partial is on). */
  oneR: number;
  from: 'limit' | 'market';
  mode: CrtLocEntryMode;
  zone?: { top: number; bot: number; i: number; i0: number };
  /** Index of its setup in result.setups. */
  si: number;
  iArm: number;
  tArm: number;
  iFill?: number;
  iExit?: number;
  tExit?: number;
  how?: 'tp' | 'sl' | 'be' | 'timeout';
  r?: number;
  partialI?: number;
  costR?: number;
  pips: number;
}

export type CrtLocStatus = 'rejected' | 'watching' | 'traded' | 'no-entry' | 'missed' | 'late' | 'invalid' | 'replaced';
export interface CrtLocSetup {
  dir: 1 | -1;
  /** Range candle start, sweep candle start (CRT timeframe). */
  tRange: number;
  tSweep: number;
  crh: number;
  crl: number;
  rangeBull: boolean;
  /** The sweep extreme and the sweep candle's close (live mode: the close so far). */
  sweepPrice: number;
  sweepClose: number;
  /** First chart bar it counts from; when it became known. */
  iArm: number;
  tKnown: number;
  live: boolean;
  confirmed: boolean;
  trend: 0 | 1 | -1;
  ct: boolean;
  ny: boolean;
  locs: CrtLocLoc[];
  sd?: CrtLocZone;
  fib?: { hi: number; lo: number; tHi: number; tLo: number; reached: number };
  level?: { price: number; touches: number; flip: boolean };
  pd?: { hi: number; lo: number; side: 'premium' | 'discount' };
  rejects: string[];
  status: CrtLocStatus;
  note?: string;
  /** Chart bar of the sweep extreme (−1 = before the chart). */
  extI: number;
  fvgs: CrtLocFvg[];
  shift?: { i: number; level: number };
  trades: CrtLocTrade[];
  tEnd?: number;
}
export interface CrtLocInvalid {
  dir: 1 | -1;
  tRange: number;
  tSweep: number;
  crh: number;
  crl: number;
  close: number;
}

export interface CrtLocStats {
  candles: number;
  sweeps: number;
  invalid: number;
  setups: number;
  rejected: number;
  rejectBy: Record<string, number>;
  trades: number;
  wins: number;
  losses: number;
  winRate: number;
  totalR: number;
  avgR: number;
  byLoc: Record<string, { n: number; wins: number; r: number }>;
}
export interface CrtLocResult {
  tf: number;
  ctxTf: number;
  setups: CrtLocSetup[];
  invalids: CrtLocInvalid[];
  zones: CrtLocZone[];
  levels: CrtLocLevel[];
  /** Unswept daily highs / lows at the end (the htfLevel filter's levels). */
  daily: Array<{ price: number; t: number; dir: 1 | -1 }>;
  trades: CrtLocTrade[];
  current?: CrtLocSetup;
  trend: 0 | 1 | -1;
  /** The current CRT-TF swing leg (premium / discount). */
  leg?: { hi: number; lo: number; tHi: number; tLo: number };
  pip: number;
  stats: CrtLocStats;
}

interface Candle {
  t: number;
  o: number;
  h: number;
  l: number;
  c: number;
  /** Chart bar index at whose close the candle is complete (−1 = before the chart). */
  k: number;
}

/** Chart bar length (ms): the median positive gap over the last 200 bars, so a weekend / session gap before the last bar
 *  does not change it (the last gap alone would make a forming higher-TF candle look complete). */
export function crtLocBarMs(bars: readonly { t: number }[]): number {
  const g: number[] = [];
  for (let i = Math.max(1, bars.length - 200); i < bars.length; i++) if (bars[i].t > bars[i - 1].t) g.push(bars[i].t - bars[i - 1].t);
  g.sort((x, y) => x - y);
  return g.length ? g[g.length >> 1] : 0;
}

/**
 * Closed candles of `tf`: the given real history (`ext`) for the times before the chart's first complete bucket, then
 * the chart's own complete buckets; each processed at the close of the last chart bar ending at or before its close.
 */
export function crtLocCandles(bars: readonly CrtLocBar[], tf: number, ext?: readonly CrtLocBar[]): Candle[] {
  const n = bars.length;
  if (!n) return [];
  const barMs = crtLocBarMs(bars) || tf;
  const own: Array<Candle & { i0: number }> = [];
  for (let i = 0; i < n; i++) {
    const b = bars[i];
    const t = tfBucketStart(b.t, tf);
    const g = own[own.length - 1];
    if (g && g.t === t) {
      g.h = Math.max(g.h, b.h);
      g.l = Math.min(g.l, b.l);
      g.c = b.c;
      g.k = i;
    } else own.push({ t, o: b.o, h: b.h, l: b.l, c: b.c, k: i, i0: i });
  }
  let list = own.slice(own.length && bars[own[0].i0].t === own[0].t ? 0 : 1);
  const last = list[list.length - 1];
  if (last && bars[last.k].t + barMs < last.t + tf) list = list.slice(0, -1);
  const mine: Candle[] = list.map(({ t, o, h, l, c, k }) => ({ t, o, h, l, c, k }));
  const from = mine.length ? mine[0].t : Infinity;
  const end = bars[n - 1].t + barMs;
  const lastIdxBefore = (close: number) => {
    let lo = 0;
    let hi = n - 1;
    let ans = -1;
    while (lo <= hi) {
      const m = (lo + hi) >> 1;
      if (bars[m].t + barMs <= close) {
        ans = m;
        lo = m + 1;
      } else hi = m - 1;
    }
    return ans;
  };
  const pre: Candle[] = (ext ?? [])
    .filter((x) => x.t < from && x.t + tf <= end && Number.isFinite(x.c))
    .sort((a, b) => a.t - b.t)
    .map((x) => ({ t: x.t, o: x.o, h: x.h, l: x.l, c: x.c, k: lastIdxBefore(x.t + tf) }));
  const seen = new Set<number>();
  return [...pre, ...mine].filter((x) => (seen.has(x.t) ? false : (seen.add(x.t), true)));
}

function atrSeries(c: readonly { h: number; l: number; c: number }[], n = 14): number[] {
  const out: number[] = [];
  let a = 0;
  for (let i = 0; i < c.length; i++) {
    const tr = i ? Math.max(c[i].h - c[i].l, Math.abs(c[i].h - c[i - 1].c), Math.abs(c[i].l - c[i - 1].c)) : c[i].h - c[i].l;
    a = i < n ? (a * i + tr) / (i + 1) : (a * (n - 1) + tr) / n;
    out.push(a);
  }
  return out;
}
/** Wilder ADX (n = 14); NaN until enough candles. Value i uses candles ≤ i only. */
export function adxSeries(c: readonly { h: number; l: number; c: number }[], n = 14): number[] {
  const out: number[] = new Array(c.length).fill(NaN);
  let tr = 0;
  let pdm = 0;
  let mdm = 0;
  let adx = NaN;
  const dxs: number[] = [];
  for (let i = 1; i < c.length; i++) {
    const up = c[i].h - c[i - 1].h;
    const dn = c[i - 1].l - c[i].l;
    const t = Math.max(c[i].h - c[i].l, Math.abs(c[i].h - c[i - 1].c), Math.abs(c[i].l - c[i - 1].c));
    const pp = up > dn && up > 0 ? up : 0;
    const mm = dn > up && dn > 0 ? dn : 0;
    if (i <= n) {
      tr += t;
      pdm += pp;
      mdm += mm;
    } else {
      tr = tr - tr / n + t;
      pdm = pdm - pdm / n + pp;
      mdm = mdm - mdm / n + mm;
    }
    if (i < n) continue;
    const pdi = tr > 0 ? (100 * pdm) / tr : 0;
    const mdi = tr > 0 ? (100 * mdm) / tr : 0;
    const dx = pdi + mdi > 0 ? (100 * Math.abs(pdi - mdi)) / (pdi + mdi) : 0;
    if (Number.isNaN(adx)) {
      dxs.push(dx);
      if (dxs.length === n) adx = dxs.reduce((s, x) => s + x, 0) / n;
    } else adx = (adx * (n - 1) + dx) / n;
    out[i] = adx;
  }
  return out;
}

const pivHi = (b: readonly { h: number }[], i: number, k: number) => {
  if (i - k < 0 || i + k >= b.length) return false;
  for (let j = i - k; j <= i + k; j++) if (j !== i && (j < i ? b[j].h >= b[i].h : b[j].h > b[i].h)) return false;
  return true;
};
const pivLo = (b: readonly { l: number }[], i: number, k: number) => {
  if (i - k < 0 || i + k >= b.length) return false;
  for (let j = i - k; j <= i + k; j++) if (j !== i && (j < i ? b[j].l <= b[i].l : b[j].l < b[i].l)) return false;
  return true;
};

/** UK local hour (London, BST: last Sunday of March → last Sunday of October, 01:00 UTC). */
export function ukHour(t: number): number {
  const d = new Date(t);
  const y = d.getUTCFullYear();
  const lastSun = (m: number) => {
    const x = new Date(Date.UTC(y, m + 1, 0, 1));
    x.setUTCDate(x.getUTCDate() - x.getUTCDay());
    return x.getTime();
  };
  const bst = t >= lastSun(2) && t < lastSun(9);
  return (d.getUTCHours() + (bst ? 1 : 0) + d.getUTCMinutes() / 60) % 24;
}
export const inCrtLocSession = (t: number, p: Pick<CrtLocParams, 'session' | 'ldnStart' | 'ldnEnd' | 'nyStart' | 'nyEnd'>, s: CrtLocSession = p.session): boolean => {
  if (s === 'all') return true;
  const h = ukHour(t);
  const ldn = h >= p.ldnStart && h < p.ldnEnd;
  const ny = h >= p.nyStart && h < p.nyEnd;
  return s === 'ldn' ? ldn : s === 'ny' ? ny : ldn || ny;
};
/** The CRT-TF candle [t, t + tf) is the one just before the New York open: the NY open falls in the next candle. */
export const isNyRangeCandle = (t: number, tf: number, nyStart: number): boolean => {
  const hc = ukHour(t + tf);
  const d = (((nyStart - hc) % 24) + 24) % 24;
  return d < tf / 3_600_000 - 1e-9;
};

export interface CrtLocRunOpts {
  /** CRT timeframe (default 1H) and the context timeframe for zones / levels (default: the CRT timeframe). */
  tf?: number;
  ctxTf?: number;
  /** Real history of the CRT TF, the context TF and the daily candles (reaches further back than the chart). */
  ext?: readonly CrtLocBar[];
  extCtx?: readonly CrtLocBar[];
  extDaily?: readonly CrtLocBar[];
  /** News blackout windows (epoch ms): no new orders inside (when params.news). */
  blackouts?: ReadonlyArray<{ from: number; to: number }>;
}

const DAY = 86_400_000;

export function runCrtLoc(bars: readonly CrtLocBar[], params: Partial<CrtLocParams> = {}, o: CrtLocRunOpts = {}): CrtLocResult {
  const p: CrtLocParams = { ...CRTLOC_DEFAULTS, ...params };
  const tf = o.tf ?? 3_600_000;
  const ctxTf = o.ctxTf ?? tf;
  const n = bars.length;
  const H = crtLocCandles(bars, tf, o.ext);
  const Z = crtLocCandles(bars, ctxTf, o.extCtx);
  const D = crtLocCandles(bars, DAY, o.extDaily);
  const AH = atrSeries(H);
  const AZ = atrSeries(Z);
  const XH = adxSeries(H);
  const pip = p.pip > 0 ? p.pip : autoPip(bars[n - 1]?.c ?? 1);
  const buf = p.slBufPips * pip;
  const barMs = crtLocBarMs(bars) || 60_000;
  const allow = (d: 1 | -1) => p.dirs === 'both' || (p.dirs === 'long' ? d === 1 : d === -1);
  const blk = o.blackouts ?? [];
  const inNews = (t: number) => p.news && blk.some((w) => t >= w.from && t < w.to);

  const group = (C: readonly Candle[]) => {
    const m = new Map<number, number[]>();
    C.forEach((c, j) => m.set(c.k, [...(m.get(c.k) ?? []), j]));
    return m;
  };
  const hAt = group(H);
  const zAt = group(Z);
  const dAt = group(D);
  const idxAt = (t: number) => {
    let lo = 0;
    let hi = n - 1;
    let ans = -1;
    while (lo <= hi) {
      const m = (lo + hi) >> 1;
      if (bars[m].t <= t) {
        ans = m;
        lo = m + 1;
      } else hi = m - 1;
    }
    return ans;
  };
  /** Index of the last context candle closed by time t (−1 = none). */
  const zIdxAt = (t: number) => {
    let lo = 0;
    let hi = Z.length - 1;
    let ans = -1;
    while (lo <= hi) {
      const m = (lo + hi) >> 1;
      if (Z[m].t + ctxTf <= t) {
        ans = m;
        lo = m + 1;
      } else hi = m - 1;
    }
    return ans;
  };

  const setups: CrtLocSetup[] = [];
  const invalids: CrtLocInvalid[] = [];
  const trades: CrtLocTrade[] = [];
  const zones: CrtLocZone[] = [];
  const levels: CrtLocLevel[] = [];
  const dLevels: Array<{ price: number; t: number; dir: 1 | -1; swept: boolean }> = [];
  const zAge = new Map<CrtLocZone, number>();
  const hHighs: Array<{ j: number; price: number }> = [];
  const hLows: Array<{ j: number; price: number }> = [];
  const broken = new Set<{ j: number; price: number }>();
  let trend: 0 | 1 | -1 = 0;
  let sweeps = 0;
  let lSH: { i: number; price: number } | undefined;
  let lSL: { i: number; price: number } | undefined;

  interface Watch {
    S: CrtLocSetup;
    si: number;
    i0: number;
    orders: number;
    lastFvgI: number;
    /** Price has covered half the range since the sweep extreme (no market entries any more when skipHalf). */
    half: boolean;
  }
  const watches: Watch[] = [];

  const closeT = (T: CrtLocTrade, i: number, how: CrtLocTrade['how'], rFinal: number) => {
    T.status = 'closed';
    T.iExit = i;
    T.tExit = bars[i].t;
    T.how = how;
    const share = T.partialI !== undefined ? Math.min(1, Math.max(0, p.partialPct / 100)) : 0;
    const risk = Math.abs(T.entry - T.sl);
    T.costR = p.spreadPips > 0 && risk > 0 ? (p.spreadPips * pip) / risk : 0;
    T.r = share * p.partialR + (1 - share) * rFinal - T.costR;
  };
  const endWatch = (w: Watch, st: CrtLocStatus, t: number, note?: string) => {
    const k = watches.indexOf(w);
    if (k >= 0) watches.splice(k, 1);
    if (w.S.status === 'watching') {
      w.S.status = st;
      w.S.tEnd = t;
      if (note) w.S.note = note;
    }
  };
  const cancelPending = (S: CrtLocSetup, t: number, why: string) => {
    for (const T of S.trades)
      if (T.status === 'pending') {
        T.status = 'cancelled';
        T.skip = why;
        T.tExit = t;
      }
  };

  /** A finished context-TF candle: supply / demand zones and major-level pivots. */
  const onCtx = (q: number) => {
    const c = Z[q];
    const a = AZ[q] > 0 ? AZ[q] : c.h - c.l;
    const tClose = c.t + ctxTf;
    for (const z of zones) {
      if (z.failT !== undefined) continue;
      const ag = (zAge.get(z) ?? 0) + 1;
      zAge.set(z, ag);
      if (z.dir === -1 ? c.c > z.top : c.c < z.bot) z.failT = c.t;
      else if (ag > p.zoneMaxAge) z.failT = c.t;
      else if (z.tKnown <= c.t) {
        // A rejection: this candle traded into the zone and closed back out on the near side (once per visit).
        const into = (x: Candle) => (z.dir === -1 ? x.h >= z.bot : x.l <= z.top);
        const prevIn = q > 0 && Z[q - 1].t >= z.tKnown && into(Z[q - 1]);
        if (into(c) && !prevIn && (z.dir === -1 ? c.c < z.bot : c.c > z.top)) z.reacts.push(tClose);
      }
    }
    // A new zone: base (1–baseMax small candles) before a displacement candle (this one).
    const body = Math.abs(c.c - c.o);
    if (q >= 1 && body >= p.dispAtr * a) {
      const d: 1 | -1 = c.c < c.o ? -1 : 1;
      let top = -Infinity;
      let bot = Infinity;
      let cnt = 0;
      let t0 = c.t;
      for (let x = q - 1; x >= Math.max(0, q - Math.max(1, Math.floor(p.baseMax))); x--) {
        const b = Z[x];
        const rg = b.h - b.l;
        if (!(rg > 0) || Math.abs(b.c - b.o) > p.baseBody * rg) break;
        top = Math.max(top, b.h);
        bot = Math.min(bot, b.l);
        t0 = b.t;
        cnt++;
      }
      // Supply sits before a drop, demand before a rally.
      if (cnt > 0 && top > bot) {
        const z: CrtLocZone = { dir: d, top, bot, t: t0, tKnown: tClose, reacts: [tClose] };
        zones.push(z);
        zAge.set(z, 0);
      }
    }
    // Major levels from confirmed context-TF pivots, clustered within lvlTol × ATR.
    const k = Math.max(1, Math.floor(p.lvlPivot));
    if (q - k >= 0) {
      const add = (price: number, role: 1 | -1) => {
        const tol = p.lvlTol * a;
        let L = levels.find((x) => Math.abs(x.price - price) <= tol);
        if (!L) {
          L = { price, touches: [] };
          levels.push(L);
        } else L.price = (L.price * L.touches.length + price) / (L.touches.length + 1);
        L.touches.push({ t: Z[q - k].t, tKnown: tClose, role });
      };
      if (pivHi(Z, q - k, k)) add(Z[q - k].h, -1);
      if (pivLo(Z, q - k, k)) add(Z[q - k].l, 1);
    }
  };
  const onDaily = (x: number) => {
    const c = D[x];
    dLevels.push({ price: c.h, t: c.t, dir: -1, swept: false }, { price: c.l, t: c.t, dir: 1, swept: false });
    if (dLevels.length > 60) dLevels.splice(0, dLevels.length - 60);
  };

  /** Major levels as of time t (known by then, touched within lvlRecent context candles). */
  const majorAt = (t: number) => {
    const out: Array<{ price: number; touches: number; flip: boolean }> = [];
    const lastQ = zIdxAt(t);
    for (const L of levels) {
      const tt = L.touches.filter((x) => x.tKnown <= t);
      if (tt.length < Math.max(1, p.lvlTouches)) continue;
      const flip = tt.some((x) => x.role === 1) && tt.some((x) => x.role === -1);
      if (p.lvlFlip && !flip) continue;
      const lastT = Math.max(...tt.map((x) => x.t));
      if (lastQ >= 0 && Z[lastQ].t - lastT > p.lvlRecent * ctxTf) continue;
      out.push({ price: L.price, touches: tt.length, flip });
    }
    return out;
  };

  /** The current swing leg (last confirmed swing high and low). */
  const legNow = () => {
    const sh = hHighs[hHighs.length - 1];
    const sl = hLows[hLows.length - 1];
    if (!sh || !sl) return undefined;
    return { hi: sh.price, lo: sl.price, tHi: H[sh.j].t, tLo: H[sl.j].t };
  };

  /**
   * A setup from range candle jr and the sweep (h, l, c) of direction d, known at chart bar k (it counts from k + 1).
   * All context (trend, zones, levels, daily, swings) is as of now — nothing after bar k is used.
   */
  const build = (jr: number, sw: { t: number; h: number; l: number; c: number }, d: 1 | -1, k: number, live: boolean, extI: number): CrtLocSetup => {
    const r = H[jr];
    const crh = r.h;
    const crl = r.l;
    const a = AH[jr] > 0 ? AH[jr] : crh - crl;
    const tNow = k >= 0 ? bars[k].t + barMs : sw.t + tf;
    const S: CrtLocSetup = {
      dir: d,
      tRange: r.t,
      tSweep: sw.t,
      crh,
      crl,
      rangeBull: r.c >= r.o,
      sweepPrice: d === -1 ? sw.h : sw.l,
      sweepClose: sw.c,
      iArm: k + 1,
      tKnown: tNow,
      live,
      confirmed: !live,
      trend,
      ct: trend !== 0 && trend !== d,
      ny: false,
      locs: [],
      rejects: [],
      status: 'watching',
      extI,
      fvgs: [],
      trades: [],
    };
    const rej = (why: string) => S.rejects.push(why);
    if (!allow(d)) rej('direction');
    if (p.minRangeAtr > 0 && crh - crl < p.minRangeAtr * a) rej('range too small');
    if (p.maxSweepAtr > 0 && (d === -1 ? sw.h - crh : crl - sw.l) > p.maxSweepAtr * a) rej('sweep too deep');
    // Which candles.
    if (p.rangeMode === 'ny') {
      S.ny = isNyRangeCandle(r.t, tf, p.nyStart);
      if (!S.ny) rej('not the candle before the NY open');
    } else if (p.trendMode === 'with') {
      if (trend !== d) rej(trend === 0 ? 'no trend yet' : 'against the trend');
      if (p.pullbackCandle && (d === 1 ? r.c > r.o : r.c < r.o)) rej('range is not a pullback candle');
    }
    // Premium / discount of the current swing leg.
    const leg = legNow();
    if (leg && leg.hi > leg.lo) {
      const mid = (leg.hi + leg.lo) / 2;
      S.pd = { hi: leg.hi, lo: leg.lo, side: (crh + crl) / 2 >= mid ? 'premium' : 'discount' };
      if (p.pdFilter && (d === -1 ? S.pd.side !== 'premium' : S.pd.side !== 'discount')) rej(d === -1 ? 'not in premium' : 'not in discount');
    } else if (p.pdFilter) rej('no swing leg for premium / discount');
    // Locations (a) supply / demand.
    if (p.useSD) {
      const z = zones.find(
        (x) =>
          x.failT === undefined &&
          x.dir === d &&
          x.tKnown <= r.t &&
          x.reacts.filter((t) => t <= r.t + tf).length >= Math.max(1, p.minReact) &&
          (d === -1 ? x.bot <= sw.h && x.top >= crh : x.top >= sw.l && x.bot <= crl),
      );
      if (z) {
        S.sd = z;
        S.locs.push('sd');
      }
    }
    // (b) end of a pullback: the latest swing low below the CRL (high above the CRH) → the extreme since it.
    if (p.usePB && trend === d) {
      const sws = d === 1 ? hLows : hHighs;
      for (let x = sws.length - 1; x >= Math.max(0, sws.length - 6); x--) {
        const s0 = sws[x];
        if (s0.j >= jr) continue;
        if (d === 1 ? !(s0.price < crl) : !(s0.price > crh)) continue;
        let ex = s0.price;
        let exJ = s0.j;
        for (let y = s0.j; y <= jr; y++)
          if (d === 1 ? H[y].h > ex : H[y].l < ex) {
            ex = d === 1 ? H[y].h : H[y].l;
            exJ = y;
          }
        const span = Math.abs(ex - s0.price);
        if (!(span > 0)) break;
        const depth = (v: number) => (d === 1 ? (ex - v) / span : (v - ex) / span);
        // The lesson: "wait for price to pull back to one of these levels" and the CRT forms there — the range + sweep
        // (from the range's near end to the sweep extreme) reaches into the fibMin–fibMax band, without taking the
        // impulse's start (100 %: the trend would be broken).
        const dNear = depth(d === 1 ? crh : crl);
        const dSweep = depth(d === 1 ? sw.l : sw.h);
        if (dSweep >= p.fibMin - 1e-9 && dNear <= p.fibMax + 1e-9 && dSweep < 1) {
          const lv = [0.5, 0.618, 0.786].filter((v) => dSweep >= v - 1e-9);
          S.fib = { hi: d === 1 ? ex : s0.price, lo: d === 1 ? s0.price : ex, tHi: H[d === 1 ? exJ : s0.j].t, tLo: H[d === 1 ? s0.j : exJ].t, reached: lv.length ? lv[lv.length - 1] : dSweep };
          S.locs.push('pullback');
        }
        break;
      }
    }
    // (c) major level the sweep traded through and closed back from.
    if (p.useML) {
      const zq = zIdxAt(tNow);
      const tol = p.lvlTol * (zq >= 0 && AZ[zq] > 0 ? AZ[zq] : a);
      const m = majorAt(tNow).find((L) => (d === -1 ? L.price >= crh - tol && L.price <= sw.h && sw.c < L.price : L.price <= crl + tol && L.price >= sw.l && sw.c > L.price));
      if (m) {
        S.level = m;
        S.locs.push('level');
      }
    }
    if (p.rangeMode === 'poi') {
      const on = [p.useSD, p.usePB, p.useML].filter(Boolean).length;
      const need = Math.min(Math.max(0, p.minLoc), on);
      if (need > 0 && S.locs.length < need) rej('not at a point of interest');
    }
    // Mistakes.
    if (p.chop) {
      // Live: the sweep candle is still forming (H[jr + 1] is its future, or missing at the live edge) → candles ≤ jr only.
      const top = live ? jr : jr + 1;
      const adx = XH[top] ?? XH[jr];
      let alt = 0;
      for (let y = top; y >= 1 && alt < p.chopAlt; y--) {
        const c0 = H[y - 1];
        const c1 = H[y];
        const flip = c0.c >= c0.o !== c1.c >= c1.o;
        const lap = c1.l <= c0.h && c1.h >= c0.l;
        if (flip && lap) alt++;
        else break;
      }
      if ((Number.isFinite(adx) && adx < p.chopAdx) || (p.chopAlt > 0 && alt >= p.chopAlt)) rej('choppy market');
    }
    if (p.breakout && jr - p.consBars >= 0 && p.consBars > 0) {
      let hi = -Infinity;
      let lo = Infinity;
      for (let y = jr - p.consBars; y < jr; y++) {
        hi = Math.max(hi, H[y].h);
        lo = Math.min(lo, H[y].l);
      }
      const ac = AH[jr - 1] > 0 ? AH[jr - 1] : a;
      if (hi - lo <= p.consAtr * ac && (r.c > hi || r.c < lo)) rej('breakout candle');
    }
    if (p.htfLevel !== 'off') {
      const gap = p.htfGapAtr * a;
      const lvls = [...dLevels.filter((x) => !x.swept && x.t + DAY <= tNow).map((x) => x.price), ...majorAt(tNow).map((x) => x.price)];
      const ext = d === -1 ? sw.h : sw.l;
      const beyond = lvls.some((v) => (d === -1 ? v > ext && v <= ext + gap : v < ext && v >= ext - gap));
      const lo = Math.min(crl, crh);
      const edge = 0.1 * (crh - crl);
      const inPath = lvls.some((v) => (d === -1 ? v > crl + edge && v < Math.min(crh, sw.c) - edge : v < crh - edge && v > Math.max(lo, sw.c) + edge));
      if ((p.htfLevel === 'stop' || p.htfLevel === 'both') && beyond) rej('HTF level beyond the stop');
      if ((p.htfLevel === 'path' || p.htfLevel === 'both') && inPath) rej('HTF level in the way');
    }
    if (S.rejects.length) S.status = 'rejected';
    return S;
  };

  /** Bar x for a watch: earlier FVGs closed through, an FVG completing at x (after the sweep extreme), the shift. */
  const scan = (w: Watch, x: number) => {
    const S = w.S;
    const d = S.dir;
    const b = bars[x];
    for (const g of S.fvgs) if (g.failI === undefined && (d === -1 ? b.c > g.top : b.c < g.bot)) g.failI = x;
    if (x - 2 >= Math.max(0, S.extI)) {
      const c0 = bars[x - 2];
      if (d === -1 && b.h < c0.l) S.fvgs.push({ top: c0.l, bot: b.h, i: x, i0: x - 2 });
      if (d === 1 && b.l > c0.h) S.fvgs.push({ top: b.l, bot: c0.h, i: x, i0: x - 2 });
    }
    if (!S.shift) {
      const s = d === -1 ? lSL : lSH;
      if (s && x > S.extI && (d === -1 ? b.c < s.price : b.c > s.price)) S.shift = { i: x, level: s.price };
    }
  };

  const register = (S: CrtLocSetup) => {
    const si = setups.length;
    setups.push(S);
    if (S.status !== 'watching') return;
    // A newer setup replaces the older watches (their pending limits are cancelled; open trades run).
    for (const w of [...watches]) {
      cancelPending(w.S, S.tKnown, 'newer CRT');
      endWatch(w, w.S.trades.length ? 'traded' : 'replaced', S.tKnown, 'newer CRT');
    }
    const w: Watch = { S, si, i0: S.iArm - 1, orders: 0, lastFvgI: -1, half: false };
    watches.push(w);
    // Catch up: FVGs formed between the sweep extreme and now (inside the sweep candle), then the entry at this close.
    for (let x = Math.max(0, S.extI); x <= w.i0; x++) scan(w, x);
    // Since the sweep extreme: the target already reached (missed), or half the range covered (no market entry).
    if (S.extI >= 0) {
      const mid = (S.crh + S.crl) / 2;
      for (let x = S.extI + 1; x <= w.i0; x++) {
        const b = bars[x];
        if (p.entryMode !== 'market' && (S.dir === -1 ? b.l <= S.crl : b.h >= S.crh)) return endWatch(w, 'missed', bars[w.i0].t, 'target reached before the entry');
        if (S.dir === -1 ? b.l <= mid : b.h >= mid) w.half = true;
      }
    }
    tryEnter(w, w.i0);
  };

  const mkTrade = (w: Watch, i: number, entry0: number, zone: CrtLocTrade['zone'], mode: CrtLocEntryMode, atMarket: boolean): CrtLocTrade => {
    const S = w.S;
    const d = S.dir;
    const b = bars[i];
    let entry = entry0;
    let from: CrtLocTrade['from'] = atMarket ? 'market' : 'limit';
    if (!atMarket && (entry - b.c) * d >= 0) {
      entry = b.c;
      from = 'market';
    }
    let sl = S.sweepPrice - d * buf;
    if (p.slMode === 'fvg' && zone) sl = (d === -1 ? zone.top : zone.bot) - d * buf;
    else if (p.slMode === 'zone') {
      const z = S.sd ? (d === -1 ? S.sd.top : S.sd.bot) : S.level ? S.level.price : S.sweepPrice;
      sl = (d === -1 ? Math.max(z, S.sweepPrice) : Math.min(z, S.sweepPrice)) - d * buf;
    }
    let tp = d === -1 ? S.crl : S.crh;
    if (p.tpMode === 'liq') {
      const list = d === -1 ? hLows : hHighs;
      for (let x = list.length - 1; x >= 0; x--)
        if (d === -1 ? list[x].price < S.crl : list[x].price > S.crh) {
          tp = list[x].price;
          break;
        }
    }
    const risk = (entry - sl) * d;
    const rr = risk > 0 ? ((tp - entry) * d) / risk : 0;
    const T: CrtLocTrade = {
      status: 'pending',
      dir: d,
      entry,
      sl,
      tp,
      rr,
      oneR: entry + d * p.partialR * Math.max(0, risk),
      from,
      mode,
      ...(zone ? { zone } : {}),
      si: w.si,
      iArm: i,
      tArm: b.t,
      pips: Math.abs(entry - sl) / pip,
    };
    if (!(risk > 0)) {
      T.status = 'skipped';
      T.skip = 'the stop is not beyond the entry';
    } else if ((tp - entry) * d <= 0) {
      T.status = 'skipped';
      T.skip = 'price already at the target';
    } else if (rr < p.minRR) {
      T.status = 'skipped';
      T.skip = `reward : risk ${rr.toFixed(2)} < ${p.minRR}`;
    } else if (from === 'market') {
      T.status = 'open';
      T.iFill = i;
    }
    S.trades.push(T);
    if (T.status !== 'skipped') trades.push(T);
    w.orders++;
    return T;
  };

  /** Entry decision at the close of bar i. */
  const tryEnter = (w: Watch, i: number) => {
    if (i < 0) return;
    const S = w.S;
    const d = S.dir;
    const b = bars[i];
    if (!inCrtLocSession(b.t, p, S.ny ? 'ny' : p.session) || inNews(b.t)) return;
    if (p.needShift && !S.shift) return;
    const late = p.skipHalf && w.half;
    if (p.entryMode === 'market') {
      if (w.orders === 0) {
        if (late) return endWatch(w, 'late', b.t, 'half the range already filled — too late to enter at market');
        mkTrade(w, i, b.c, undefined, 'market', true);
        endWatch(w, 'traded', b.t);
      }
      return;
    }
    /** Price already beyond the FVG's near edge: the limit would fill at market — not once half the range is filled. */
    const beyond = (g: { top: number; bot: number }) => late && ((d === -1 ? g.bot : g.top) - b.c) * d >= 0;
    const valid = S.fvgs.filter((g) => g.failI === undefined && g.i <= i && g.i > w.lastFvgI && (p.entryMode === 'wick' || !beyond(g)));
    if (!valid.length) return;
    const edge = (g: { top: number; bot: number }) => (d === -1 ? g.bot : g.top);
    const zoneOf = (g: CrtLocFvg) => ({ top: g.top, bot: g.bot, i: g.i, i0: g.i0 });
    const busy = S.trades.some((T) => T.status === 'pending' || T.status === 'open');
    if (p.entryMode === 'wick') {
      if (w.orders > 0 && (!p.stack || busy || w.orders >= p.stackMax)) return;
      const rg = b.h - b.l;
      const wick = d === -1 ? b.h - Math.max(b.o, b.c) : Math.min(b.o, b.c) - b.l;
      for (const g of valid)
        if (g.i < i && rg > 0 && (d === -1 ? b.h >= g.bot && b.c < g.bot : b.l <= g.top && b.c > g.top) && wick >= p.wickMin * rg) {
          mkTrade(w, i, b.c, zoneOf(g), 'wick', true);
          w.lastFvgI = g.i;
          if (!p.stack) endWatch(w, 'traded', b.t);
          return;
        }
      return;
    }
    if (p.entryMode === 'deepest') {
      const g = valid.reduce((x, y) => ((edge(y) - edge(x)) * -d > 0 ? y : x));
      const P = S.trades.find((T) => T.status === 'pending');
      if (P && P.zone) {
        if (!((edge(g) - edge(P.zone)) * -d > 0)) return;
        P.status = 'cancelled';
        P.skip = 'moved to a deeper FVG';
        P.tExit = b.t;
      } else if (w.orders > 0) return;
      mkTrade(w, i, edge(g), zoneOf(g), 'deepest', false);
      return;
    }
    // 'fvg': the first FVG after the sweep (stack: each new one adds an order).
    if (w.orders > 0 && (!p.stack || w.orders >= p.stackMax)) return;
    const g = valid[0];
    mkTrade(w, i, edge(g), zoneOf(g), 'fvg', false);
    w.lastFvgI = g.i;
    if (!p.stack) endWatch(w, 'traded', b.t);
  };

  /** A finished CRT-TF candle (at the close of chart bar k): structure, then the CRT of (j − 1, j). */
  const onH = (j: number, k: number) => {
    const c = H[j];
    const sk = Math.max(1, Math.floor(p.swingLen));
    if (j - sk >= 0) {
      if (pivHi(H, j - sk, sk)) hHighs.push({ j: j - sk, price: H[j - sk].h });
      if (pivLo(H, j - sk, sk)) hLows.push({ j: j - sk, price: H[j - sk].l });
    }
    const lh = hHighs[hHighs.length - 1];
    const ll = hLows[hLows.length - 1];
    if (lh && !broken.has(lh) && c.c > lh.price) {
      broken.add(lh);
      trend = 1;
    }
    if (ll && !broken.has(ll) && c.c < ll.price) {
      broken.add(ll);
      trend = -1;
    }
    // Live setups on this candle: confirmed or invalid now.
    for (const S of setups)
      if (S.live && !S.confirmed && S.tSweep === c.t) {
        const ok = S.dir === -1 ? c.h > S.crh && c.c < S.crh && c.c > S.crl && c.l >= S.crl : c.l < S.crl && c.c > S.crl && c.c < S.crh && c.h <= S.crh;
        if (ok) {
          S.confirmed = true;
          S.sweepPrice = S.dir === -1 ? c.h : c.l;
          S.sweepClose = c.c;
        } else {
          const why = 'sweep candle closed beyond the range';
          const w = watches.find((x) => x.S === S);
          cancelPending(S, c.t + tf, why);
          if (w) endWatch(w, 'invalid', c.t + tf, why);
          if (S.status !== 'rejected') S.status = 'invalid';
          S.note = why;
        }
      }
    if (j < 1) return;
    const r = H[j - 1];
    const upS = c.h > r.h;
    const dnS = c.l < r.l;
    if (upS || dnS) sweeps++;
    if (upS && dnS) return;
    const d: 1 | -1 | 0 = upS ? -1 : dnS ? 1 : 0;
    if (!d) return;
    if (!(c.c < r.h && c.c > r.l)) {
      if (k >= 0) invalids.push({ dir: d, tRange: r.t, tSweep: c.t, crh: r.h, crl: r.l, close: c.c });
      return;
    }
    if (k < 0) return;
    if (setups.some((S) => S.tRange === r.t && S.dir === d)) return;
    // The sweep extreme's chart bar (the first reaching it inside the sweep candle).
    let extI = -1;
    for (let x = Math.max(0, idxAt(c.t)); x <= k; x++)
      if (bars[x].t >= c.t && (d === -1 ? bars[x].h >= c.h : bars[x].l <= c.l)) {
        extI = x;
        break;
      }
    register(build(j - 1, { t: c.t, h: c.h, l: c.l, c: c.c }, d, k, false, extI));
  };

  // Higher-timeframe history before the chart.
  for (const x of dAt.get(-1) ?? []) onDaily(x);
  for (const q of zAt.get(-1) ?? []) onCtx(q);
  for (const j of hAt.get(-1) ?? []) onH(j, -1);

  // Forming CRT-TF candle (live mode).
  let fT = NaN;
  let fH = -Infinity;
  let fL = Infinity;
  let fHi = -1;
  let fLi = -1;
  let lastJ = -1;
  for (let j = 0; j < H.length; j++) if (H[j].k < 0) lastJ = j;

  for (let i = 0; i < n; i++) {
    const b = bars[i];
    for (const L of dLevels) if (!L.swept && L.t + DAY <= b.t && (L.dir === -1 ? b.h > L.price : b.l < L.price)) L.swept = true;

    // 1) Trades: the stop first; the partial and the target count from the bar after the fill.
    for (const T of trades) {
      if (i <= T.iArm) continue;
      const d = T.dir;
      const S = setups[T.si];
      if (T.status === 'pending') {
        if (d === -1 ? b.h >= T.entry : b.l <= T.entry) {
          T.status = 'open';
          T.iFill = i;
          if (d === -1 ? b.h >= T.sl : b.l <= T.sl) closeT(T, i, 'sl', -1);
        } else if (d === -1 ? b.l <= T.tp : b.h >= T.tp) {
          T.status = 'missed';
          T.tExit = b.t;
        } else if (i - T.iArm >= p.entryBars) {
          T.status = 'expired';
          T.tExit = b.t;
        } else if (d === -1 ? b.c > S.sweepPrice : b.c < S.sweepPrice) {
          T.status = 'cancelled';
          T.skip = 'close beyond the sweep';
          T.tExit = b.t;
        }
      } else if (T.status === 'open' && T.iFill !== undefined && i > T.iFill) {
        const risk = (T.entry - T.sl) * d;
        const be = p.partial && p.beAfter && T.partialI !== undefined && T.partialI < i;
        const stop = be ? T.entry : T.sl;
        if (d === -1 ? b.h >= stop : b.l <= stop) closeT(T, i, be ? 'be' : 'sl', be ? 0 : -1);
        else {
          if (p.partial && p.partialR > 0 && p.partialR < T.rr && T.partialI === undefined && (d === -1 ? b.l <= T.oneR : b.h >= T.oneR)) T.partialI = i;
          if (d === -1 ? b.l <= T.tp : b.h >= T.tp) closeT(T, i, 'tp', T.rr);
          else if (i - T.iFill >= p.maxHold) closeT(T, i, 'timeout', ((b.c - T.entry) * d) / risk);
        }
      }
    }

    // 2) Watches: invalidation, target / half first, FVGs, then the entry at this close.
    for (const w of [...watches]) {
      if (i <= w.i0) continue;
      const S = w.S;
      const d = S.dir;
      scan(w, i);
      if (d === -1 ? b.c > S.sweepPrice : b.c < S.sweepPrice) {
        cancelPending(S, b.t, 'close beyond the sweep');
        endWatch(w, S.trades.length ? 'traded' : 'invalid', b.t, 'close beyond the sweep');
        continue;
      }
      if (!S.trades.length) {
        if (d === -1 ? b.l <= S.crl : b.h >= S.crh) {
          endWatch(w, 'missed', b.t, 'target reached before the entry');
          continue;
        }
        if (d === -1 ? b.l <= (S.crh + S.crl) / 2 : b.h >= (S.crh + S.crl) / 2) w.half = true;
      }
      tryEnter(w, i);
      if (watches.includes(w) && i - w.i0 >= p.entryWindow) endWatch(w, S.trades.length ? 'traded' : 'no-entry', b.t, S.trades.length ? undefined : `no entry within ${p.entryWindow} bars`);
    }

    // 3) Live mode: the forming CRT-TF candle swept the last closed one and this bar closed back inside.
    const tb = tfBucketStart(b.t, tf);
    if (tb !== fT) {
      fT = tb;
      fH = -Infinity;
      fL = Infinity;
    }
    if (b.h > fH) {
      fH = b.h;
      fHi = i;
    }
    if (b.l < fL) {
      fL = b.l;
      fLi = i;
    }
    if (!p.waitClose && lastJ >= 0 && H[lastJ].t + tf === tb && b.t + barMs < tb + tf) {
      const r = H[lastJ];
      const up = fH > r.h;
      const dn = fL < r.l;
      if (up !== dn && b.c < r.h && b.c > r.l) {
        const d: 1 | -1 = up ? -1 : 1;
        if (!setups.some((S) => S.tRange === r.t && S.dir === d)) register(build(lastJ, { t: tb, h: fH, l: fL, c: b.c }, d, i, true, up ? fHi : fLi));
      }
    }

    // 4) Chart-TF swings.
    const lk = Math.max(1, Math.floor(p.ltfPivot));
    if (i - lk >= 0) {
      if (pivHi(bars, i - lk, lk)) lSH = { i: i - lk, price: bars[i - lk].h };
      if (pivLo(bars, i - lk, lk)) lSL = { i: i - lk, price: bars[i - lk].l };
    }

    // 5) Candles closing with this bar (daily and context first, so the CRT sees them).
    for (const x of dAt.get(i) ?? []) onDaily(x);
    for (const q of zAt.get(i) ?? []) onCtx(q);
    for (const j of hAt.get(i) ?? []) {
      onH(j, i);
      lastJ = j;
    }
  }

  const closed = trades.filter((t) => t.status === 'closed' && t.r !== undefined);
  const wins = closed.filter((t) => (t.r ?? 0) > 0).length;
  const losses = closed.filter((t) => (t.r ?? 0) < 0).length;
  const totalR = closed.reduce((s, t) => s + (t.r ?? 0), 0);
  const rejectBy: Record<string, number> = {};
  for (const S of setups) for (const x of S.rejects) rejectBy[x] = (rejectBy[x] ?? 0) + 1;
  const byLoc: CrtLocStats['byLoc'] = {};
  for (const T of closed) {
    const S = setups[T.si];
    for (const k of S.locs.length ? S.locs : ['none']) {
      const e = (byLoc[k] ??= { n: 0, wins: 0, r: 0 });
      e.n++;
      if ((T.r ?? 0) > 0) e.wins++;
      e.r += T.r ?? 0;
    }
  }
  const leg = legNow();
  const cur = [...setups].reverse().find((S) => S.status !== 'rejected') ?? setups[setups.length - 1];
  return {
    tf,
    ctxTf,
    setups,
    invalids,
    zones,
    levels,
    daily: dLevels.filter((x) => !x.swept).map(({ price, t, dir }) => ({ price, t, dir })),
    trades,
    ...(cur ? { current: cur } : {}),
    trend,
    ...(leg ? { leg } : {}),
    pip,
    stats: {
      candles: H.filter((c) => c.k >= 0).length,
      sweeps,
      invalid: invalids.length,
      setups: setups.filter((S) => S.status !== 'rejected').length,
      rejected: setups.filter((S) => S.status === 'rejected').length,
      rejectBy,
      trades: closed.length,
      wins,
      losses,
      winRate: wins + losses ? (wins / (wins + losses)) * 100 : 0,
      totalR,
      avgR: closed.length ? totalR / closed.length : 0,
      byLoc,
    },
  };
}

/** Major levels as drawn: the ones that qualify at the end. */
export function crtLocMajorLevels(r: CrtLocResult, p: Partial<CrtLocParams> = {}): Array<{ price: number; touches: number; flip: boolean; tFirst: number }> {
  const q: CrtLocParams = { ...CRTLOC_DEFAULTS, ...p };
  return r.levels
    .map((L) => ({ price: L.price, touches: L.touches.length, flip: L.touches.some((x) => x.role === 1) && L.touches.some((x) => x.role === -1), tFirst: Math.min(...L.touches.map((x) => x.t)) }))
    .filter((L) => L.touches >= q.lvlTouches && (!q.lvlFlip || L.flip));
}

const LOC_NAME: Record<CrtLocLoc, string> = { sd: 'supply / demand', pullback: 'end of pullback', level: 'major level' };
export const crtLocLocName = (l: CrtLocLoc, d: 1 | -1): string => (l === 'sd' ? (d === -1 ? 'supply' : 'demand') : LOC_NAME[l]);

/** Where the latest setup stands, for the scanner (higher rank = more actionable). */
export function crtLocStage(r: CrtLocResult): { stage: string; rank: number } {
  const S = r.current;
  if (!S) return { stage: 'Waiting for a CRT', rank: 0 };
  const T = S.trades[S.trades.length - 1];
  if (T?.status === 'open') return { stage: 'In trade', rank: 7 };
  if (T?.status === 'pending') return { stage: 'Limit waiting', rank: 6 };
  if (S.status === 'watching') return S.fvgs.some((g) => g.failI === undefined) ? { stage: 'FVG formed · waiting for the entry', rank: 5 } : { stage: 'Swept · waiting for the FVG', rank: 4 };
  if (S.status === 'rejected') return { stage: `Swept · filtered (${S.rejects[0]})`, rank: 1 };
  return { stage: `Last CRT ${S.status}`, rank: 0 };
}

/** The top-down checklist of the latest setup: [text, done]. */
export function crtLocChecklist(r: CrtLocResult, p: Partial<CrtLocParams>, f: (x: number) => string, w: (t: number) => string, tfC: string, tfE: string, today?: number): Array<[string, boolean]> {
  const q: CrtLocParams = { ...CRTLOC_DEFAULTS, ...p };
  const S = r.current;
  const out: Array<[string, boolean]> = [];
  const tr = r.trend === 1 ? 'up' : r.trend === -1 ? 'down' : 'none yet';
  out.push([`${tfC} trend: ${tr}${q.trendMode === 'with' ? ' · trade with it' : q.trendMode === 'any' ? ' · CT tagged' : ''}`, r.trend !== 0 || q.trendMode === 'off']);
  if (!S) {
    out.push([`${tfC}: waiting for a candle to sweep the previous range and close back inside`, false]);
    return out;
  }
  const bear = S.dir === -1;
  out.push([`Range ${w(S.tRange)} · CRH ${f(S.crh)} / CRL ${f(S.crl)}`, true]);
  out.push([`Sweep of the ${bear ? 'CRH' : 'CRL'} ${f(S.sweepPrice)} · ${S.confirmed ? `closed back inside ${f(S.sweepClose)}` : S.note ? '✗ closed beyond — invalid' : 'live, the candle has not closed yet'}`, S.confirmed]);
  if (q.rangeMode === 'ny') out.push([`NY-session range (the candle before ${q.nyStart}:00 UK)${S.ct ? ' · CT: against the trend' : ''}`, S.ny]);
  else if (q.rangeMode === 'poi') {
    const det: string[] = [];
    if (S.sd) det.push(`${bear ? 'supply' : 'demand'} ${f(S.sd.bot)}–${f(S.sd.top)} (pushed away ${S.sd.reacts.length}×)`);
    if (S.fib) det.push(`end of pullback · ${Math.round(S.fib.reached * 1000) / 10}%`);
    if (S.level) det.push(`major level ${f(S.level.price)} (${S.level.touches} touches${S.level.flip ? ', S/R flip' : ''})`);
    out.push([`Point of interest: ${det.length ? det.join(' · ') : 'none'}`, det.length > 0]);
  }
  if (q.trendMode !== 'off' && q.rangeMode !== 'ny') out.push([`${bear ? 'Sell' : 'Buy'} ${S.ct ? 'against' : S.trend ? 'with' : 'without'} the trend${q.pullbackCandle && q.trendMode === 'with' ? ` · range = ${S.rangeBull ? 'bullish' : 'bearish'} candle` : ''}`, !S.ct && S.trend !== 0]);
  if (S.pd) out.push([`${S.pd.side === 'premium' ? 'Premium' : 'Discount'} of the leg ${f(S.pd.lo)}–${f(S.pd.hi)}`, bear ? S.pd.side === 'premium' : S.pd.side === 'discount']);
  const MIS = ['choppy market', 'breakout candle', 'HTF level beyond the stop', 'HTF level in the way'];
  const mis = S.rejects.filter((x) => MIS.includes(x));
  out.push([mis.length ? `Mistake: ${mis.join(' · ')}` : 'No mistake (chop · breakout · HTF level)', !mis.length]);
  const other = S.rejects.filter((x) => !MIS.includes(x));
  if (other.length) out.push([`Filtered: ${other.join(' · ')}`, false]);
  const g = S.trades[S.trades.length - 1]?.zone ?? S.fvgs.find((x) => x.failI === undefined);
  out.push([g ? `${tfE} FVG ${f(g.bot)}–${f(g.top)}${q.needShift ? (S.shift ? ` · shift ${f(S.shift.level)} ✓` : ' · waiting for the shift') : ''}` : `${tfE}: waiting for the first FVG after the sweep`, !!g]);
  const T = S.trades[S.trades.length - 1];
  if (T) {
    const res =
      T.status === 'closed'
        ? ` → ${T.how === 'tp' ? 'TP' : T.how === 'sl' ? 'SL' : T.how === 'be' ? 'BE' : 'time'}${T.r !== undefined ? ` ${T.r >= 0 ? '+' : ''}${T.r.toFixed(2)}R` : ''}`
        : T.status === 'open'
          ? `${T.partialI !== undefined ? ` · ${q.partialPct}% closed, risk-free` : ''} · open`
          : T.status === 'pending'
            ? ' · waiting for the fill'
            : ` · ${T.status}${T.skip ? ` (${T.skip})` : ''}`;
    out.push([T.status === 'skipped' ? `No trade: ${T.skip}` : `${bear ? 'Sell' : 'Buy'} ${T.from === 'market' ? 'at market' : 'limit'} ${f(T.entry)} · SL ${f(T.sl)} · TP ${f(T.tp)} · ${T.rr.toFixed(1)}R${q.partial ? ` · ${q.partialPct}% at 1:${q.partialR} ${f(T.oneR)}` : ''}${res}`, T.status !== 'skipped']);
  } else if (S.status !== 'watching' && S.status !== 'rejected') out.push([`No trade: ${S.note ?? S.status}`, false]);
  if (today !== undefined) {
    const d0 = today - (today % 86_400_000);
    const tt = r.trades.filter((x) => x.status === 'closed' && x.tExit !== undefined && x.tExit >= d0);
    const wn = tt.filter((x) => (x.r ?? 0) > 0).length;
    const sum = tt.reduce((s, x) => s + (x.r ?? 0), 0);
    out.push([`Today: ${tt.length} trade${tt.length === 1 ? '' : 's'} · ${wn}W / ${tt.length - wn}L · ${sum >= 0 ? '+' : ''}${sum.toFixed(2)}R`, true]);
  }
  return out;
}

/** The lesson pack's alert events. */
export type CrtLocAlert = 'CRT_SWEEP_HIGH' | 'CRT_SWEEP_LOW' | 'LOCATION_OK' | 'REJECTED' | 'FVG_ENTRY_SET' | 'FILLED' | 'TP1_BE' | 'TP2' | 'SL' | 'CANCEL';

/** Webhook / MT5 JSON payload (signals only). */
export function crtLocAlertJson(ev: CrtLocAlert, S: CrtLocSetup, T: CrtLocTrade | undefined, symbol: string, tf: string, ts: number): string {
  return JSON.stringify({
    event: ev,
    dir: S.dir === 1 ? 'long' : 'short',
    crh: S.crh,
    crl: S.crl,
    sweep: S.sweepPrice,
    location: S.locs.map((l) => (l === 'sd' ? (S.dir === -1 ? 'supply' : 'demand') : l === 'level' ? 'major_level' : 'pullback')),
    ...(S.ct ? { ct: true } : {}),
    ...(S.rejects.length ? { rejected: S.rejects } : {}),
    ...(T && T.status !== 'skipped' ? { entry: T.entry, sl: T.sl, tp1: T.oneR, tp2: T.tp, rr: T.rr } : {}),
    ...(T?.r !== undefined ? { r: T.r } : {}),
    ticker: symbol,
    tf,
    time: new Date(ts).toISOString(),
  });
}
