/**
 * OF Fib Entry — order-flow zone + Fibonacci stop entry ("bottom tick with no candle close or iFVG", @chicago_trades,
 * ES 27 Oct 2026). The trade in the video: buyer zone 7,709.75–7,712.50 ("592" vs 8, 7, 7 nearby) → Fib 0 at the zone
 * bottom, 1 at its top → price taps the 1 → buy stop at 1.618 = 7,714.25 → filled on the bounce → stop at Fib 0
 * 7,709.75, target the high of day 7,744.75 (6.78R).
 *
 *   1. Zones ("simplified order flow"). The video's numbers are resting liquidity from a third-party tool, which no
 *      chart history holds. Stand-in: traded volume at price over the last `lookbackBars` closed candles (0 = the
 *      current day), in buckets of `bucketTicks` ticks. Buyers = volume that hit the bid (passive buyers getting
 *      filled; `buyerVol` 'aggressive' uses the ask instead), sellers the other side; 'delta' ranks by net side volume.
 *      A bucket is strong when its side volume is ≥ `strengthMult` × the median of the ±`neighbours` buckets around it;
 *      a run of strong buckets is a zone. Size = its side volume ÷ `sizeDiv` (the big number), rank = its place among
 *      the zones of its side (the small number). ★ = size ≥ `minRatio` × the mean of the (up to) 3 largest zones within
 *      `nearTicks` — "592 vs 8, 7, 7". Strong on both sides within `neutralPct` % = contested (grey). Manual zones
 *      (typed from a DOM / heatmap tool) are always ★.
 *   2. Fib on the ★ zone nearest price: long 0 = zone bottom, 1 = top, level x = 0 + x·(top − bottom); short mirrored
 *      (0 = top). Levels 0, 0.382, 0.618, 1, 1.272, 1.618, rounded to the tick.
 *   3. Tap: the first candle (inside the session window) whose low reaches the 1. The buy stop goes to 1.618 and
 *      works from the next candle. Step-down: the stop sits `stepGap` ladder rungs above the deepest level reached
 *      since the tap (tap 1 → 1.618, 0.618 → 1.272, 0.382 → 1, 0 → 0.618) and never moves up. Cancelled ("absorbed")
 *      when a candle closes below 0 or trades `cancelTicks` below it, after `maxBars` without a fill, or at the end
 *      of the session window / day. One trade per zone per day.
 *   4. Stop at Fib 0 (or a buffer / fixed ticks). Target: the day's high since the RTH open at the time of the fill
 *      (low for shorts); when that is under `minRR` × risk away, the next opposite zone or `fixedR`. Size: risk cash ÷
 *      (risk × $ per point), capped at `maxContracts`. Flat at `flatTime`.
 * A candle that both fills the order and reaches the cancel line is a fill that stopped out (worst case). Pure: closed
 * candles in, zones / setups / events / stats out. No order is ever placed.
 */
import { pbdLocal } from './pbdRanges';

export interface OfBar {
  t: number;
  o: number;
  h: number;
  l: number;
  c: number;
  v?: number;
  /** Footprint rows: [price, bid volume (sells hitting the bid), ask volume (buys lifting the offer)]. */
  rows?: ReadonlyArray<readonly [number, number, number]>;
}
export type OfSource = 'volume' | 'delta' | 'manual';
export type OfSides = 'both' | 'long' | 'short';
export type OfSlMode = 'fib0' | 'buffer' | 'ticks';
export type OfTpMode = 'hod' | 'zone' | 'fixedR' | 'partial';
export interface OfManualZone {
  lo: number;
  hi: number;
  size: number;
  side: 1 | -1;
}
export interface OfParams {
  source: OfSource;
  /** Who counts as the buyers at a price: 'passive' = volume that hit the bid, 'aggressive' = volume that lifted the offer. */
  buyerVol: 'passive' | 'aggressive';
  tickSize: number;
  /**
   * Work in a tick of at least 1/16 of the median candle range (first 200 candles), rounded to 1 / 2 / 2.5 / 5 × 10ⁿ,
   * so zones, stops and the cancel line keep the video's proportions on markets quoted far finer than ES (ES 1–5 min
   * keeps 0.25).
   */
  autoScale: boolean;
  bucketTicks: number;
  /** Closed candles in the volume histogram; 0 = the current day (in `tz`). */
  lookbackBars: number;
  strengthMult: number;
  neighbours: number;
  minRatio: number;
  nearTicks: number;
  sizeDiv: number;
  neutralPct: number;
  manual: OfManualZone[];
  levels: number[];
  orderType: 'stop' | 'stopLimit';
  limitTicks: number;
  stepGap: number;
  cancelTicks: number;
  maxBars: number;
  sides: OfSides;
  useSession: boolean;
  tz: string;
  /** Taps count from / to (HH:MM in `tz`); a working order is cancelled at the end. */
  sessStart: string;
  sessEnd: string;
  /** Day high / low for the target counts from this time (RTH open). */
  rthStart: string;
  /** Open trades close here (HH:MM in `tz`; empty = hold). */
  flatTime: string;
  slMode: OfSlMode;
  slBufferTicks: number;
  slTicks: number;
  tpMode: OfTpMode;
  minRR: number;
  fixedR: number;
  riskCash: number;
  maxContracts: number;
  pointValue: number;
  /** $ per contract per side. */
  commission: number;
  /** Ticks of slippage on stop fills and stop / market exits. */
  slipTicks: number;
}
export const OF_LEVELS = [0, 0.382, 0.618, 1, 1.272, 1.618];
export const OF_DEFAULTS: OfParams = {
  source: 'volume',
  // Prompt §A: buy volume = the candle's volume when it closed up (close ≥ open), or the volume that lifted the offer.
  buyerVol: 'aggressive',
  tickSize: 0.25,
  autoScale: true,
  bucketTicks: 4,
  // The session (0 = today's candles), as the prompt builds the histogram "over the session".
  lookbackBars: 0,
  // The prompt's numbers ("592 vs 8, 7, 7"): strong ≥ 5× the median of ±10 buckets, ★ ≥ 10× the 3 strongest nearby.
  // Traded volume rarely stands out that much; OF_CALIBRATED (1.6× / 1.5×) is the looser preset.
  strengthMult: 5,
  neighbours: 10,
  minRatio: 10,
  nearTicks: 80,
  sizeDiv: 1,
  neutralPct: 20,
  manual: [],
  levels: [...OF_LEVELS],
  orderType: 'stop',
  limitTicks: 2,
  stepGap: 2,
  cancelTicks: 4,
  maxBars: 30,
  sides: 'both',
  useSession: true,
  tz: 'America/New_York',
  sessStart: '09:30',
  sessEnd: '11:30',
  rthStart: '09:30',
  flatTime: '16:00',
  slMode: 'fib0',
  slBufferTicks: 2,
  slTicks: 18,
  tpMode: 'hod',
  minRR: 2,
  fixedR: 2,
  riskCash: 750,
  maxContracts: 3,
  pointValue: 50,
  commission: 2.25,
  slipTicks: 1,
};

/** The prompt's thresholds ("592 vs 8, 7, 7"): strong ≥ 5× the neighbour median, ★ ≥ 10× the nearby zones. */
export const OF_STRICT: Pick<OfParams, 'strengthMult' | 'minRatio'> = { strengthMult: 5, minRatio: 10 };
export const OF_CALIBRATED: Pick<OfParams, 'strengthMult' | 'minRatio'> = { strengthMult: 1.6, minRatio: 1.5 };

export interface OfZone {
  lo: number;
  hi: number;
  /** 1 buyers (green), −1 sellers (pink), 0 contested (grey). */
  side: 1 | -1 | 0;
  /** Side volume ÷ sizeDiv (the big number). */
  size: number;
  /** 1 = the strongest zone of its side. */
  rank: number;
  /** Size ÷ the mean of the up-to-3 largest zones nearby (Infinity for a manual zone, 0 with no neighbour). */
  ratio: number;
  star: boolean;
  manual?: boolean;
  /** No other zone within nearTicks (★ by itself). */
  alone?: boolean;
}
export type OfEventType = 'ZONE_NEW' | 'ZONE_TAP' | 'STOP_PLACED' | 'STOP_MOVED' | 'FILLED' | 'CANCEL_ABSORBED' | 'CANCELLED' | 'TP_HOD' | 'TP' | 'SL' | 'FLAT';
export interface OfEvent {
  i: number;
  type: OfEventType;
  dir: 1 | -1;
  price?: number;
  text: string;
}
export type OfState = 'waiting' | 'live' | 'filled' | 'cancelled' | 'closed';
export interface OfSetup {
  dir: 1 | -1;
  zone: OfZone;
  /** Fib prices in ascending level order (tick-rounded); `levels` holds the level of each. */
  fib: number[];
  levels: number[];
  fib0: number;
  fib1: number;
  state: OfState;
  /** First candle the zone was the candidate. */
  iZone: number;
  iTap?: number;
  /** Index into `levels` the order works at. */
  stopIdx?: number;
  order?: number;
  /** Order price history: [candle it applies from, price]. */
  moves: Array<[number, number]>;
  deepest?: number;
  iFill?: number;
  entry?: number;
  /** Fib level name the fill came from ("1.618"). */
  fillLevel?: string;
  sl?: number;
  tp?: number;
  tpLabel?: string;
  /** Partial mode: the first half's target. */
  tp1?: number;
  half?: boolean;
  qty?: number;
  iExit?: number;
  exit?: number;
  /** Result in R (partial: the average of both halves). */
  r?: number;
  usd?: number;
  why?: string;
}
export interface OfStats {
  taps: number;
  fills: number;
  absorbed: number;
  cancelled: number;
  trades: number;
  wins: number;
  winRate: number;
  avgR: number;
  sumR: number;
  pf: number;
  maxDdR: number;
  usd: number;
  fillRate: number;
  cancelRate: number;
}
export interface OfResult {
  setups: OfSetup[];
  events: OfEvent[];
  /** Zones of the histogram after the last closed candle (whole range). */
  zones: OfZone[];
  now: { long?: OfSetup; short?: OfSetup };
  stats: OfStats;
  bucket: number;
  /** The tick the run worked in (tickSize, or larger with autoScale). */
  tick: number;
}

/** 1 / 2 / 2.5 / 5 × 10ⁿ at or above x. */
export function ofNiceStep(x: number): number {
  if (!(x > 0)) return 0;
  const p = 10 ** Math.floor(Math.log10(x));
  for (const m of [1, 2, 2.5, 5, 10]) if (p * m >= x - 1e-12) return Number((p * m).toPrecision(6));
  return p * 10;
}
/**
 * The working tick: tickSize, raised to 1/16 of the median range of the first 200 candles when autoScale is on and the
 * market is finely quoted (the tick is under 1/64 of that range and under 0.001% of price: crypto, synthetics, forex
 * CFDs). Exchange ticks (ES / NQ 0.25, gold 0.1 …) are kept, so their levels stay on real prices. Taken from the first
 * candles once, so it does not change while the chart runs.
 */
export function ofTick(bars: readonly OfBar[], P: Pick<OfParams, 'tickSize' | 'autoScale'>): number {
  const base = P.tickSize > 0 ? P.tickSize : 0.25;
  if (!P.autoScale || !bars.length) return base;
  const rg = bars
    .slice(0, 200)
    .map((b) => b.h - b.l)
    .filter((x) => x > 0)
    .sort((a, b) => a - b);
  if (!rg.length) return base;
  const med = rg[Math.floor(rg.length / 2)];
  const px = Math.abs(bars[0].c);
  if (!(base < med / 64 && base < px * 1e-5)) return base;
  return Math.max(base, ofNiceStep(med / 16));
}

export const ofRound = (x: number, tick: number): number => (tick > 0 ? Number((Math.round(x / tick + 1e-9) * tick).toFixed(10)) : x);
export const ofHm = (s: string, def: number): number => {
  const m = /^(\d{1,2}):(\d{2})$/.exec((s ?? '').trim());
  if (!m) return def;
  const v = Number(m[1]) * 60 + Number(m[2]);
  return v >= 0 && v < 1440 ? v : def;
};
export const ofLevName = (x: number): string => String(Number(x.toFixed(3)));

/** Fib prices of a zone for `dir` (long: 0 = bottom, short: 0 = top), tick-rounded. */
export function ofFib(lo: number, hi: number, dir: 1 | -1, levels: readonly number[], tick: number): number[] {
  const R = hi - lo;
  // Round the distance from Fib 0, then apply the direction, so a short is the exact mirror of a long.
  return levels.map((x) => (dir === 1 ? ofRound(lo + ofRound(x * R, tick), tick) : ofRound(hi - ofRound(x * R, tick), tick)));
}

/** Bucket → [bid, ask, candles in it]; a bucket goes when its last candle leaves (no floating-point residue). */
type Hist = Map<number, [number, number, number]>;
function addBar(h: Hist, b: OfBar, bucket: number, sign: 1 | -1): void {
  const seen = new Set<number>();
  const put = (p: number, bid: number, ask: number) => {
    const k = Math.floor(p / bucket + 1e-9);
    const first = !seen.has(k);
    seen.add(k);
    const e = h.get(k);
    if (e) {
      e[0] += sign * bid;
      e[1] += sign * ask;
      if (first) e[2] += sign;
      if (e[2] <= 0) h.delete(k);
    } else if (sign > 0) h.set(k, [bid, ask, 1]);
  };
  if (b.rows?.length) {
    for (const [p, bid, ask] of b.rows) put(p, bid, ask);
    return;
  }
  // No footprint (prompt §A): the candle's volume spread evenly over its range, all buy volume when it closed up
  // (close ≥ open), all sell volume when it closed down. Stored as [hit the bid, lifted the offer].
  const v = b.v ?? 0;
  if (!(v > 0)) return;
  const k0 = Math.floor(b.l / bucket + 1e-9);
  const k1 = Math.floor(b.h / bucket + 1e-9);
  const n = k1 - k0 + 1;
  const up = b.c >= b.o;
  for (let k = k0; k <= k1; k++) put((k + 0.5) * bucket, up ? 0 : v / n, up ? v / n : 0);
}

/**
 * Zones of a volume histogram (bucket index → [bid, ask]). Only buckets within `span` buckets of `center` are
 * examined when both are given (the engine looks near price; the chart looks everywhere).
 */
export function detectZones(h: ReadonlyMap<number, readonly number[]>, P: OfParams, bucket: number, center?: number, span?: number): OfZone[] {
  if (!h.size) return [];
  let kMin = Infinity;
  let kMax = -Infinity;
  for (const k of h.keys()) {
    if (k < kMin) kMin = k;
    if (k > kMax) kMax = k;
  }
  const N = Math.max(1, Math.floor(P.neighbours));
  let a0 = kMin;
  let a1 = kMax;
  if (center !== undefined && span !== undefined) {
    // Also the buckets the ★ test compares against (nearTicks beyond the window), so it matches the full-chart view.
    const w = span + Math.ceil((P.nearTicks * P.tickSize) / bucket);
    a0 = Math.max(kMin, center - w);
    a1 = Math.min(kMax, center + w);
    if (a0 > a1) return [];
  }
  const b0 = Math.max(kMin, a0 - N);
  const b1 = Math.min(kMax, a1 + N);
  const len = b1 - b0 + 1;
  const buy = new Float64Array(len);
  const sell = new Float64Array(len);
  const passive = P.buyerVol !== 'aggressive';
  for (let k = b0; k <= b1; k++) {
    const e = h.get(k);
    if (!e) continue;
    const bv = passive ? e[0] : e[1];
    const sv = passive ? e[1] : e[0];
    buy[k - b0] = P.source === 'delta' ? Math.max(0, bv - sv) : Math.max(0, bv);
    sell[k - b0] = P.source === 'delta' ? Math.max(0, sv - bv) : Math.max(0, sv);
  }
  const mean = (arr: Float64Array) => {
    let s = 0;
    let c = 0;
    for (const x of arr)
      if (x > 0) {
        s += x;
        c++;
      }
    return c ? s / c : 0;
  };
  // A median of empty neighbours is 0: a tenth of the average busy bucket stands in, so a thin print is not a zone.
  const floorB = 0.1 * mean(buy);
  const floorS = 0.1 * mean(sell);
  const tmp: number[] = [];
  const strong = (arr: Float64Array, j: number, fl: number) => {
    const x = arr[j];
    if (!(x > 0)) return false;
    tmp.length = 0;
    for (let d = 1; d <= N; d++) {
      tmp.push(j - d >= 0 ? arr[j - d] : 0);
      tmp.push(j + d < len ? arr[j + d] : 0);
    }
    tmp.sort((p, q) => p - q);
    const m = (tmp[tmp.length / 2 - 1] + tmp[tmp.length / 2]) / 2;
    return x >= P.strengthMult * Math.max(m, fl, 1e-12);
  };
  // Flag each bucket: 1 buyers, −1 sellers, 0 contested, NaN nothing.
  const flag: number[] = [];
  for (let k = a0; k <= a1; k++) {
    const j = k - b0;
    const sb = strong(buy, j, floorB);
    const ss = strong(sell, j, floorS);
    if (sb && ss) {
      const mx = Math.max(buy[j], sell[j]);
      flag.push(Math.abs(buy[j] - sell[j]) <= (P.neutralPct / 100) * mx ? 0 : buy[j] > sell[j] ? 1 : -1);
    } else flag.push(sb ? 1 : ss ? -1 : NaN);
  }
  const out: OfZone[] = [];
  for (let s = 0; s < flag.length; ) {
    const f = flag[s];
    if (Number.isNaN(f)) {
      s++;
      continue;
    }
    let e = s;
    while (e + 1 < flag.length && flag[e + 1] === f) e++;
    let vol = 0;
    for (let q = s; q <= e; q++) {
      const j = a0 + q - b0;
      vol += f === 1 ? buy[j] : f === -1 ? sell[j] : buy[j] + sell[j];
    }
    out.push({ lo: ofRound((a0 + s) * bucket, P.tickSize), hi: ofRound((a0 + e + 1) * bucket, P.tickSize), side: f as 1 | -1 | 0, size: vol / Math.max(1e-12, P.sizeDiv), rank: 0, ratio: 0, star: false });
    s = e + 1;
  }
  rankZones(out, P);
  return out;
}

/** Ranks per side and the ★ test against the up-to-3 largest zones within nearTicks. */
function rankZones(zs: OfZone[], P: OfParams): void {
  for (const side of [1, -1, 0] as const) {
    const s = zs.filter((z) => z.side === side).sort((a, b) => b.size - a.size);
    s.forEach((z, k) => (z.rank = k + 1));
  }
  const near = P.nearTicks * P.tickSize;
  for (const z of zs) {
    if (z.manual) {
      z.ratio = Infinity;
      z.star = true;
      continue;
    }
    const mid = (z.lo + z.hi) / 2;
    const nb = zs
      .filter((o) => o !== z && Math.abs((o.lo + o.hi) / 2 - mid) <= near)
      .map((o) => o.size)
      .sort((a, b) => b - a)
      .slice(0, 3);
    if (!nb.length) {
      // Strong (≥ strengthMult × its neighbour buckets) with no other zone nearby: it stands out by itself.
      z.ratio = 0;
      z.alone = true;
      z.star = z.side !== 0;
      continue;
    }
    const avg = nb.reduce((a, b) => a + b, 0) / nb.length;
    z.ratio = avg > 0 ? z.size / avg : Infinity;
    z.star = z.side !== 0 && z.ratio >= P.minRatio;
  }
}

export function ofManualZones(P: OfParams): OfZone[] {
  const zs: OfZone[] = (P.manual ?? [])
    .filter((m) => Number.isFinite(m.lo) && Number.isFinite(m.hi) && m.hi > m.lo && (m.side === 1 || m.side === -1))
    .map((m) => ({ lo: m.lo, hi: m.hi, side: m.side, size: m.size || 0, rank: 0, ratio: Infinity, star: true, manual: true }));
  rankZones(zs, P);
  return zs;
}

export function ofStats(setups: readonly OfSetup[]): OfStats {
  const taps = setups.filter((s) => s.iTap !== undefined).length;
  const fills = setups.filter((s) => s.iFill !== undefined).length;
  const absorbed = setups.filter((s) => s.state === 'cancelled' && s.why === 'absorbed').length;
  const cancelled = setups.filter((s) => s.state === 'cancelled').length;
  const closed = setups.filter((s) => s.state === 'closed' && s.r !== undefined);
  let wins = 0;
  let sumR = 0;
  let gw = 0;
  let gl = 0;
  let peak = 0;
  let cum = 0;
  let dd = 0;
  let usd = 0;
  for (const s of closed) {
    const r = s.r!;
    if (r > 0) {
      wins++;
      gw += r;
    } else gl -= r;
    sumR += r;
    cum += r;
    peak = Math.max(peak, cum);
    dd = Math.max(dd, peak - cum);
    usd += s.usd ?? 0;
  }
  const n = closed.length;
  return { taps, fills, absorbed, cancelled, trades: n, wins, winRate: n ? wins / n : 0, avgR: n ? sumR / n : 0, sumR, pf: gl > 0 ? gw / gl : gw > 0 ? Infinity : 0, maxDdR: dd, usd, fillRate: taps ? fills / taps : 0, cancelRate: taps ? absorbed / taps : 0 };
}

/** Contracts for a risk of `riskPts`: risk cash ÷ (points × $/point), at least 1, at most maxContracts. */
export function ofQty(P: OfParams, riskPts: number): number {
  const cap = Math.max(1, Math.floor(P.maxContracts));
  if (!(riskPts > 0) || !(P.pointValue > 0)) return 1;
  return Math.max(1, Math.min(cap, Math.floor(P.riskCash / (riskPts * P.pointValue) + 1e-9)));
}

export function runOfFib(bars: readonly OfBar[], p: Partial<OfParams> = {}): OfResult {
  const P0: OfParams = { ...OF_DEFAULTS, ...p };
  const tick = ofTick(bars, P0);
  const P: OfParams = { ...P0, tickSize: tick };
  // Slippage is charged in the instrument's own tick, not the scaled working tick.
  const slipTick = P0.tickSize > 0 ? P0.tickSize : tick;
  const bucket = Math.max(1, Math.floor(P.bucketTicks)) * tick;
  let levels = (P.levels?.length ? [...P.levels] : [...OF_LEVELS]).filter((x) => Number.isFinite(x) && x >= 0);
  levels = [...new Set(levels)].sort((a, b) => a - b);
  if (!levels.includes(0)) levels.unshift(0);
  if (!levels.includes(1)) levels = [...levels, 1].sort((a, b) => a - b);
  const i0 = levels.indexOf(0);
  const i1 = levels.indexOf(1);
  const sStart = ofHm(P.sessStart, 570);
  const sEnd = ofHm(P.sessEnd, 690);
  const rth = ofHm(P.rthStart, 570);
  const flat = (P.flatTime ?? '').trim() ? ofHm(P.flatTime, -1) : -1;
  const span = Math.ceil((Math.max(P.nearTicks * 2, 200) * tick) / bucket);
  const gap = Math.max(0, Math.floor(P.stepGap));
  const hist: Hist = new Map();
  const setups: OfSetup[] = [];
  const events: OfEvent[] = [];
  // Zones traded or cancelled today, per side. A zone that overlaps one of them counts as the same zone (its edges
  // shift by a bucket as volume keeps printing), so one trade per zone per day holds.
  const used: { d: number; lo: number; hi: number }[] = [];
  const isUsed = (z: OfZone, d: number) => used.some((u) => u.d === d && z.lo < u.hi - 1e-9 && z.hi > u.lo + 1e-9);
  const markUsed = (z: OfZone, d: number) => used.push({ d, lo: z.lo, hi: z.hi });
  /** The zone each side last announced: one that blinks out and back (a bucket on the edge of strong) is not new. */
  const announced = new Map<number, string>();
  const cur = new Map<number, OfSetup>();
  const manual = P.source === 'manual' ? ofManualZones(P) : undefined;
  let dayKey = '';
  let dayHigh = -Infinity;
  let dayLow = Infinity;
  let rthHigh = -Infinity;
  let rthLow = Infinity;
  let histFrom = 0;
  let prevMin = -1;
  const fmt = (x: number) => String(Number(x.toFixed(6)));
  const ev = (i: number, type: OfEventType, s: OfSetup, text: string, price?: number) => events.push({ i, type, dir: s.dir, price, text });
  const close = (s: OfSetup, i: number, px: number, type: OfEventType, why: string, slip: boolean) => {
    const risk = Math.abs(s.entry! - s.sl!);
    const pts = s.half && s.tp1 !== undefined ? 0.5 * (s.tp1 - s.entry!) * s.dir + 0.5 * (px - s.entry!) * s.dir : (px - s.entry!) * s.dir;
    const q = s.qty ?? 1;
    s.exit = px;
    s.iExit = i;
    s.r = risk > 0 ? pts / risk : 0;
    // Slippage: the stop entry always, the exit when it is a stop or a market order (a target is a limit).
    s.usd = pts * P.pointValue * q - 2 * P.commission * q - P.slipTicks * slipTick * P.pointValue * q * (slip ? 2 : 1);
    s.state = 'closed';
    s.why = why;
    markUsed(s.zone, s.dir);
    cur.delete(s.dir);
    ev(i, type, s, `${why} @ ${fmt(px)} · ${s.r >= 0 ? '+' : ''}${s.r.toFixed(2)}R`, px);
  };
  const cancel = (s: OfSetup, i: number, why: string) => {
    s.state = 'cancelled';
    s.why = why;
    s.iExit = i;
    markUsed(s.zone, s.dir);
    cur.delete(s.dir);
    ev(i, why === 'absorbed' ? 'CANCEL_ABSORBED' : 'CANCELLED', s, why === 'absorbed' ? `zone absorbed, no retrace: ${s.dir === 1 ? 'buy' : 'sell'} stop pulled` : `order cancelled (${why})`);
  };
  /** Index of the lowest level price has reached (long: the first level at or above the deepest low). */
  const reached = (s: OfSetup, deep: number) => {
    for (let k = 0; k < s.fib.length; k++) if (s.dir === 1 ? deep <= s.fib[k] + 1e-9 : deep >= s.fib[k] - 1e-9) return k;
    return s.fib.length - 1;
  };

  const n = bars.length;
  for (let i = 0; i < n; i++) {
    const b = bars[i];
    const loc = pbdLocal(b.t, P.tz);
    const newDay = loc.day !== dayKey;
    if (newDay) {
      dayKey = loc.day;
      dayHigh = -Infinity;
      dayLow = Infinity;
      rthHigh = -Infinity;
      rthLow = Infinity;
      used.length = 0;
      if (P.lookbackBars <= 0) {
        hist.clear();
        histFrom = i;
      }
    }
    // The session may wrap past midnight (18:00 → 11:30). No new entries after the flat time of a day session.
    const inWin = sStart <= sEnd ? loc.min >= sStart && loc.min < sEnd : loc.min >= sStart || loc.min < sEnd;
    const pastFlat = flat >= 0 && sStart <= sEnd && flat > sStart && loc.min >= flat;
    const inSess = (!P.useSession || inWin) && !pastFlat;
    const prevC = i > 0 ? bars[i - 1].c : b.o;
    const crossedFlat = flat >= 0 && loc.min >= flat && (newDay || prevMin < flat);

    // Zones known before this candle (closed candles only).
    let zones: OfZone[] | undefined;
    const zonesNow = () => (zones ??= manual ?? detectZones(hist, P, bucket, Math.floor(prevC / bucket), span));

    for (const dir of [1, -1] as const) {
      if ((dir === 1 && P.sides === 'short') || (dir === -1 && P.sides === 'long')) continue;
      let s = cur.get(dir);
      // ── An open trade ──
      if (s?.state === 'filled') {
        if (newDay || crossedFlat) {
          close(s, i, b.o, 'FLAT', newDay ? 'day end' : 'flat time', true);
          continue;
        }
        if (dir === 1 ? b.l <= s.sl! : b.h >= s.sl!) {
          close(s, i, dir === 1 ? Math.min(b.o, s.sl!) : Math.max(b.o, s.sl!), 'SL', 'stop', true);
          continue;
        }
        if (s.tp1 !== undefined && !s.half && (dir === 1 ? b.h >= s.tp1 : b.l <= s.tp1)) {
          s.half = true;
          ev(i, 'TP', s, `half off @ ${fmt(s.tp1)}`, s.tp1);
        }
        if (dir === 1 ? b.h >= s.tp! : b.l <= s.tp!) close(s, i, s.tp!, s.tpLabel === 'HOD' || s.tpLabel === 'LOD' ? 'TP_HOD' : 'TP', `target ${s.tpLabel}`, false);
        continue;
      }
      // ── A working stop order ──
      if (s?.state === 'live') {
        if (newDay || !inSess) {
          cancel(s, i, 'session end');
          continue;
        }
        const op = s.order!;
        const trig = dir === 1 ? b.h >= op - 1e-9 : b.l <= op + 1e-9;
        const fillPx = dir === 1 ? Math.max(op, b.o) : Math.min(op, b.o);
        const lim = op + dir * P.limitTicks * tick;
        const fills = trig && (P.orderType === 'stop' || (dir === 1 ? fillPx <= lim + 1e-9 : fillPx >= lim - 1e-9));
        const cancelLine = s.fib0 - dir * P.cancelTicks * tick;
        const closedThrough = dir === 1 ? b.c < s.fib0 - 1e-9 : b.c > s.fib0 + 1e-9;
        const tradedThrough = dir === 1 ? b.l <= cancelLine + 1e-9 : b.h >= cancelLine - 1e-9;
        if (fills) {
          const entry = fillPx;
          const sl = P.slMode === 'ticks' ? ofRound(entry - dir * P.slTicks * tick, tick) : P.slMode === 'buffer' ? ofRound(s.fib0 - dir * P.slBufferTicks * tick, tick) : s.fib0;
          const risk = Math.abs(entry - sl);
          s.state = 'filled';
          s.iFill = i;
          s.entry = entry;
          s.fillLevel = ofLevName(levels[s.stopIdx!]);
          s.sl = sl;
          s.qty = ofQty(P, risk);
          // Target, fixed at the fill: the day's extreme since the RTH open (candles before this one).
          const ext = dir === 1 ? (rthHigh > -Infinity ? rthHigh : dayHigh) : rthLow < Infinity ? rthLow : dayLow;
          const opp = zonesNow()
            .filter((z) => z.side === -dir && (dir === 1 ? z.lo - entry : entry - z.hi) >= P.minRR * risk)
            .sort((a, z) => (dir === 1 ? a.lo - z.lo : z.hi - a.hi))[0];
          const oppPx = opp ? (dir === 1 ? opp.lo : opp.hi) : undefined;
          const oppLbl = dir === 1 ? 'seller zone' : 'buyer zone';
          const fixed = ofRound(entry + dir * P.fixedR * risk, tick);
          const extOk = Number.isFinite(ext) && dir * (ext - entry) >= P.minRR * risk;
          let tp = fixed;
          let lbl = `${P.fixedR}R`;
          if (P.tpMode === 'zone') {
            if (oppPx !== undefined) [tp, lbl] = [oppPx, oppLbl];
          } else if (P.tpMode !== 'fixedR') {
            if (extOk) [tp, lbl] = [ext, dir === 1 ? 'HOD' : 'LOD'];
            else if (oppPx !== undefined) [tp, lbl] = [oppPx, oppLbl];
          }
          s.tp = tp;
          s.tpLabel = lbl;
          if (P.tpMode === 'partial') {
            const t1 = ofRound(entry + dir * 1.618 * (s.zone.hi - s.zone.lo), tick);
            if (dir * (tp - t1) > 0) s.tp1 = t1;
          }
          ev(i, 'FILLED', s, `${dir === 1 ? 'buy' : 'sell'} stop filled @ ${fmt(entry)} (${s.fillLevel}) · SL ${fmt(sl)} · TP ${lbl} ${fmt(tp)} · ${(Math.abs(tp - entry) / Math.max(risk, 1e-12)).toFixed(2)}R · ${s.qty} contract(s)`, entry);
          // The fill candle, worst case: if it also traded at the stop loss (the order inside the candle is unknown),
          // the stop is taken as hit after the fill.
          if (dir === 1 ? b.l <= sl + 1e-9 : b.h >= sl - 1e-9) close(s, i, sl, 'SL', 'stop', true);
          continue;
        }
        if (closedThrough || tradedThrough) {
          cancel(s, i, 'absorbed');
          continue;
        }
        if (i - s.iTap! >= P.maxBars) {
          cancel(s, i, `no fill in ${P.maxBars} candles`);
          continue;
        }
        s.deepest = dir === 1 ? Math.min(s.deepest!, b.l) : Math.max(s.deepest!, b.h);
        const want = Math.min(s.fib.length - 1, reached(s, s.deepest) + gap);
        if (want < s.stopIdx!) {
          s.stopIdx = want;
          if (s.fib[want] === s.order) continue; // two levels on the same tick: nothing moves
          s.order = s.fib[want];
          s.moves.push([i + 1, s.order]);
          ev(i, 'STOP_MOVED', s, `${dir === 1 ? 'buy' : 'sell'} stop moved down the ladder to ${ofLevName(levels[want])} @ ${fmt(s.order)}`, s.order);
        }
        continue;
      }
      // ── Waiting for a tap: the ★ zone nearest price on this side ──
      const cand = zonesNow()
        .filter((z) => z.star && z.side === dir && !isUsed(z, dir) && (dir === 1 ? z.hi < prevC : z.lo > prevC))
        .sort((a, z) => (dir === 1 ? z.hi - a.hi : a.lo - z.lo))[0];
      if (!cand) {
        cur.delete(dir);
        continue;
      }
      if (!s || s.zone.lo !== cand.lo || s.zone.hi !== cand.hi) {
        const fib = ofFib(cand.lo, cand.hi, dir, levels, tick);
        s = { dir, zone: { ...cand }, fib, levels, fib0: fib[i0], fib1: fib[i1], state: 'waiting', iZone: i, moves: [] };
        cur.set(dir, s);
        const zk = `${cand.lo}|${cand.hi}`;
        if (announced.get(dir) !== zk) {
          announced.set(dir, zk);
          ev(i, 'ZONE_NEW', s, `${dir === 1 ? 'buyer' : 'seller'} zone ${fmt(cand.lo)}–${fmt(cand.hi)} · size ${cand.size.toFixed(0)} (${!Number.isFinite(cand.ratio) ? 'manual' : cand.alone ? '★ alone' : `★ ${cand.ratio.toFixed(1)}× neighbours`})`);
        }
      } else s.zone = { ...cand };
      if (!inSess) continue;
      if (!(dir === 1 ? b.l <= s.fib1 + 1e-9 : b.h >= s.fib1 - 1e-9)) continue;
      s.state = 'live';
      s.iTap = i;
      setups.push(s);
      s.deepest = dir === 1 ? b.l : b.h;
      s.stopIdx = Math.min(s.fib.length - 1, reached(s, s.deepest) + gap);
      s.order = s.fib[s.stopIdx];
      s.moves.push([i + 1, s.order]);
      ev(i, 'ZONE_TAP', s, `price tapped the 1 @ ${fmt(s.fib1)}`, s.fib1);
      ev(i, 'STOP_PLACED', s, `${dir === 1 ? 'buy' : 'sell'} stop @ ${fmt(s.order)} (${ofLevName(levels[s.stopIdx])})`, s.order);
      if (dir === 1 ? b.c < s.fib0 - 1e-9 || b.l <= s.fib0 - P.cancelTicks * tick + 1e-9 : b.c > s.fib0 + 1e-9 || b.h >= s.fib0 + P.cancelTicks * tick - 1e-9) cancel(s, i, 'absorbed');
    }

    // This candle joins the day's extremes and the histogram.
    dayHigh = Math.max(dayHigh, b.h);
    dayLow = Math.min(dayLow, b.l);
    if (loc.min >= rth) {
      rthHigh = Math.max(rthHigh, b.h);
      rthLow = Math.min(rthLow, b.l);
    }
    prevMin = loc.min;
    addBar(hist, b, bucket, 1);
    if (P.lookbackBars > 0 && i - histFrom + 1 > P.lookbackBars) {
      addBar(hist, bars[histFrom], bucket, -1);
      histFrom++;
    }
  }
  const zones = manual ?? detectZones(hist, P, bucket);
  return { setups, events, zones, now: { long: cur.get(1), short: cur.get(-1) }, stats: ofStats(setups), bucket, tick };
}
