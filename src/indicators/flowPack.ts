/**
 * Flow pack — order-flow & volume computations (pure, no DOM):
 *  1. CVD / price swing divergences (regular + hidden) with pivot confirmation (no look-ahead) and a
 *     "developing" divergence on the forming bar;
 *  2. delta analysis (per-bar delta, Δ%, intrabar max/min, close-in-delta-range, session CVD, average buy/sell
 *     delta, extremes, exhaustion, divergence and extreme-absorption flags + stats);
 *  3. absorption-candle classification (delta-shaped candle and absorption / effort-without-result flags);
 *  4. order-book pressure series (per-bar book imbalance, smoothing, flips, price/pressure divergences);
 *  5. volume-extreme setup markers (extreme volume + close location + delta agreement + at a level).
 *
 * Conventions: every value at bar i depends only on bars[0..i]; events that need later bars (pivots) carry
 * `confirmedAt`, the first bar index at which they are knowable. Bars flagged `approx` (candle-derived history
 * with estimated delta) propagate an `approx` flag so the UI can show "≈" / lower confidence.
 */
import { isPivotHigh, isPivotLow } from '../core/swings';
import type { FootprintBar } from '../core/types';

export type Dir = 'bull' | 'bear';

const meanOf = (xs: readonly number[]): number => (xs.length ? xs.reduce((s, x) => s + x, 0) / xs.length : 0);

// ───────────────────────────────────────── 1. Swing divergences ─────────────────────────────────────────

export interface DivergenceConfig {
  /** Bars left / right of a pivot (right = confirmation delay). */
  left: number;
  right: number;
  /** Max / min bars between the two compared pivots. */
  maxGap: number;
  minGap: number;
  regular: boolean;
  hidden: boolean;
}

export const DEFAULT_DIV: DivergenceConfig = { left: 3, right: 3, maxGap: 60, minGap: 3, regular: true, hidden: true };

export interface SwingDivergence {
  /** regular: price makes the more extreme swing, oscillator does not (reversal hint);
   *  hidden: oscillator makes the more extreme swing, price does not (continuation hint). */
  type: 'regular' | 'hidden';
  dir: Dir;
  /** Pivot bar indexes (earlier, later). */
  from: number;
  to: number;
  /** First bar index where the later pivot (and so the divergence) is confirmed: to + right. */
  confirmedAt: number;
  priceFrom: number;
  priceTo: number;
  oscFrom: number;
  oscTo: number;
  /** Any bar in (from, to] is approximate → the oscillator change is an estimate. */
  approx: boolean;
}

/**
 * Divergences between price swings and an oscillator sampled at the same bars (CVD, book pressure …).
 *  bear regular: price HH, osc LH · bear hidden: price LH, osc HH
 *  bull regular: price LL, osc HL · bull hidden: price HL, osc LL
 * Only pivots confirmed inside `highs.length` bars are used, so running this on a prefix never reports
 * anything a longer series would contradict (no repainting).
 */
export function swingDivergences(
  highs: readonly number[],
  lows: readonly number[],
  oscHigh: readonly number[],
  oscLow: readonly number[],
  cfg: DivergenceConfig = DEFAULT_DIV,
  approx?: readonly boolean[],
): SwingDivergence[] {
  const out: SwingDivergence[] = [];
  const n = highs.length;
  const H = highs as number[];
  const L = lows as number[];
  let lastHi: number | undefined;
  let lastLo: number | undefined;
  const isApprox = (a: number, b: number) => {
    if (!approx) return false;
    for (let k = a + 1; k <= b; k++) if (approx[k]) return true;
    return false;
  };
  const push = (type: SwingDivergence['type'], dir: Dir, from: number, to: number, pf: number, pt: number, of: number, ot: number) =>
    out.push({ type, dir, from, to, confirmedAt: to + cfg.right, priceFrom: pf, priceTo: pt, oscFrom: of, oscTo: ot, approx: isApprox(from, to) });
  for (let i = cfg.left; i + cfg.right < n; i++) {
    if (isPivotHigh(H, i, cfg.left, cfg.right)) {
      if (lastHi !== undefined && i - lastHi >= cfg.minGap && i - lastHi <= cfg.maxGap && Number.isFinite(oscHigh[i]) && Number.isFinite(oscHigh[lastHi])) {
        const p0 = H[lastHi];
        const p1 = H[i];
        const o0 = oscHigh[lastHi];
        const o1 = oscHigh[i];
        if (cfg.regular && p1 > p0 && o1 < o0) push('regular', 'bear', lastHi, i, p0, p1, o0, o1);
        else if (cfg.hidden && p1 < p0 && o1 > o0) push('hidden', 'bear', lastHi, i, p0, p1, o0, o1);
      }
      lastHi = i;
    }
    if (isPivotLow(L, i, cfg.left, cfg.right)) {
      if (lastLo !== undefined && i - lastLo >= cfg.minGap && i - lastLo <= cfg.maxGap && Number.isFinite(oscLow[i]) && Number.isFinite(oscLow[lastLo])) {
        const p0 = L[lastLo];
        const p1 = L[i];
        const o0 = oscLow[lastLo];
        const o1 = oscLow[i];
        if (cfg.regular && p1 < p0 && o1 > o0) push('regular', 'bull', lastLo, i, p0, p1, o0, o1);
        else if (cfg.hidden && p1 > p0 && o1 < o0) push('hidden', 'bull', lastLo, i, p0, p1, o0, o1);
      }
      lastLo = i;
    }
  }
  return out;
}

/** Last confirmed pivot high / low index (confirmed within the series). */
export function lastConfirmedPivots(highs: readonly number[], lows: readonly number[], left: number, right: number): { hi?: number; lo?: number } {
  let hi: number | undefined;
  let lo: number | undefined;
  for (let i = highs.length - 1 - right; i >= left && (hi === undefined || lo === undefined); i--) {
    if (hi === undefined && isPivotHigh(highs as number[], i, left, right)) hi = i;
    if (lo === undefined && isPivotLow(lows as number[], i, left, right)) lo = i;
  }
  return { hi, lo };
}

/**
 * Live (unconfirmed) regular divergence on the last bar: the forming bar has already exceeded the last confirmed
 * swing while the oscillator has not. It is shown as "developing" — it may vanish before the bar's pivot confirms.
 */
export function developingDivergence(
  highs: readonly number[],
  lows: readonly number[],
  oscHigh: readonly number[],
  oscLow: readonly number[],
  cfg: DivergenceConfig = DEFAULT_DIV,
): SwingDivergence | undefined {
  const n = highs.length;
  if (n < cfg.left + cfg.right + 2) return undefined;
  const i = n - 1;
  const { hi, lo } = lastConfirmedPivots(highs, lows, cfg.left, cfg.right);
  if (hi !== undefined && i - hi >= cfg.minGap && i - hi <= cfg.maxGap && highs[i] > highs[hi] && oscHigh[i] < oscHigh[hi])
    return { type: 'regular', dir: 'bear', from: hi, to: i, confirmedAt: i + cfg.right, priceFrom: highs[hi], priceTo: highs[i], oscFrom: oscHigh[hi], oscTo: oscHigh[i], approx: false };
  if (lo !== undefined && i - lo >= cfg.minGap && i - lo <= cfg.maxGap && lows[i] < lows[lo] && oscLow[i] > oscLow[lo])
    return { type: 'regular', dir: 'bull', from: lo, to: i, confirmedAt: i + cfg.right, priceFrom: lows[lo], priceTo: lows[i], oscFrom: oscLow[lo], oscTo: oscLow[i], approx: false };
  return undefined;
}

/** CVD as high/low arrays (running total + intrabar max/min delta), same definition as the chart's CVD pane. */
export function cvdHighLow(bars: readonly FootprintBar[]): { hi: number[]; lo: number[]; close: number[] } {
  const hi: number[] = [];
  const lo: number[] = [];
  const close: number[] = [];
  let cum = 0;
  for (const b of bars) {
    hi.push(cum + b.maxDelta);
    lo.push(cum + b.minDelta);
    cum += b.delta;
    close.push(cum);
  }
  return { hi, lo, close };
}

/** Price/CVD divergences on footprint bars (oscillator = CVD high at pivot highs, CVD low at pivot lows). */
export function cvdDivergences(bars: readonly FootprintBar[], cfg: DivergenceConfig = DEFAULT_DIV): SwingDivergence[] {
  const c = cvdHighLow(bars);
  return swingDivergences(
    bars.map((b) => b.high),
    bars.map((b) => b.low),
    c.hi,
    c.lo,
    cfg,
    bars.map((b) => !!b.approx),
  );
}

// ───────────────────────────────────────── 2. Delta analysis ─────────────────────────────────────────

export interface DeltaStatsConfig {
  /** Bars used for the average buy / sell delta (prior bars only). */
  lookback: number;
  /** Extreme = delta ≥ k × average buy delta (or ≤ k × average sell delta). */
  extremeK: number;
  /** Ignore extremes below this absolute delta. */
  minDelta: number;
  /** Exhaustion: intrabar extreme was ≥ threshold but the close kept < this share of it. */
  exhaustKeep: number;
  /** Extreme absorption: the opposite side closes beyond the extreme bar within this many bars. */
  absorbBars: number;
  /** Bar divergence: |delta| / volume must be at least this. */
  divMinShare: number;
}

export const DEFAULT_DELTA_STATS: DeltaStatsConfig = { lookback: 50, extremeK: 2, minDelta: 0, exhaustKeep: 0.4, absorbBars: 3, divMinShare: 0.1 };

export interface DeltaBarStat {
  delta: number;
  /** 100 · delta / volume. */
  pct: number;
  maxDelta: number;
  minDelta: number;
  /** Where the close delta sits inside its intrabar range: 0 = at min, 1 = at max. */
  closeInRange: number;
  /** Session cumulative delta (resets on new session). */
  sessionCvd: number;
  /** Average positive / negative delta of the prior `lookback` bars (avgSell ≤ 0). */
  avgBuy: number;
  avgSell: number;
  extreme?: Dir;
  /** Intrabar extreme faded: bull = sellers spiked then were absorbed; bear = buyers spiked then faded. */
  exhaustion?: Dir;
  /** Close direction opposes delta sign (effort without result). bull = up close with net selling. */
  divergence?: Dir;
  /** Flag on the bar where an earlier extreme was overcome: bear = buy extreme overcome by sellers. */
  absorption?: { dir: Dir; from: number };
  /** First bar of a new session (session CVD restarted here). */
  newSession: boolean;
  approx: boolean;
}

export interface DeltaSummary {
  last?: DeltaBarStat;
  sessionCvd: number;
  sessionExtremes: { buy: number; sell: number };
  /** Share (0..1) of approximate bars inside the lookback window. */
  approxShare: number;
}

export function deltaStats(bars: readonly FootprintBar[], isNewSession: (i: number) => boolean = () => false, cfg: DeltaStatsConfig = DEFAULT_DELTA_STATS): DeltaBarStat[] {
  const out: DeltaBarStat[] = [];
  let cum = 0;
  for (let i = 0; i < bars.length; i++) {
    const b = bars[i];
    const newSession = i > 0 && isNewSession(i);
    if (newSession) cum = 0;
    cum += b.delta;
    let sb = 0;
    let nb = 0;
    let ss = 0;
    let ns = 0;
    for (let j = Math.max(0, i - cfg.lookback); j < i; j++) {
      const d = bars[j].delta;
      if (d > 0) (sb += d), nb++;
      else if (d < 0) (ss += d), ns++;
    }
    const avgBuy = nb ? sb / nb : 0;
    const avgSell = ns ? ss / ns : 0;
    const range = b.maxDelta - b.minDelta;
    const st: DeltaBarStat = {
      delta: b.delta,
      pct: b.volume > 0 ? (100 * b.delta) / b.volume : 0,
      maxDelta: b.maxDelta,
      minDelta: b.minDelta,
      closeInRange: range > 0 ? (b.delta - b.minDelta) / range : 0.5,
      sessionCvd: cum,
      newSession,
      avgBuy,
      avgSell,
      approx: !!b.approx,
    };
    const enough = nb + ns >= 5;
    const buyTh = cfg.extremeK * avgBuy;
    const sellTh = cfg.extremeK * avgSell;
    if (enough) {
      if (avgBuy > 0 && b.delta >= buyTh && b.delta >= cfg.minDelta) st.extreme = 'bull';
      else if (avgSell < 0 && b.delta <= sellTh && -b.delta >= cfg.minDelta) st.extreme = 'bear';
      // Exhaustion: an intrabar extreme the close did not keep.
      if (avgBuy > 0 && b.maxDelta >= buyTh && b.maxDelta >= cfg.minDelta && b.delta < cfg.exhaustKeep * b.maxDelta) st.exhaustion = 'bear';
      else if (avgSell < 0 && b.minDelta <= sellTh && -b.minDelta >= cfg.minDelta && b.delta > cfg.exhaustKeep * b.minDelta) st.exhaustion = 'bull';
    }
    if (b.volume > 0 && Math.abs(b.delta) / b.volume >= cfg.divMinShare) {
      if (b.close > b.open && b.delta < 0) st.divergence = 'bull';
      else if (b.close < b.open && b.delta > 0) st.divergence = 'bear';
    }
    // Extreme absorption: an extreme in the last `absorbBars` bars overcome by this bar's close.
    for (let j = i - 1; j >= Math.max(0, i - cfg.absorbBars); j--) {
      const e = out[j].extreme;
      if (!e) continue;
      const already = out.slice(j + 1, i).some((s) => s.absorption?.from === j);
      if (already) continue;
      if (e === 'bull' && b.close < bars[j].low) st.absorption = { dir: 'bear', from: j };
      else if (e === 'bear' && b.close > bars[j].high) st.absorption = { dir: 'bull', from: j };
      if (st.absorption) break;
    }
    out.push(st);
  }
  return out;
}

export function deltaSummary(stats: readonly DeltaBarStat[], sessionStart: number, lookback: number): DeltaSummary {
  const last = stats[stats.length - 1];
  let buy = 0;
  let sell = 0;
  for (let i = Math.max(0, sessionStart); i < stats.length; i++) {
    if (stats[i].extreme === 'bull') buy++;
    else if (stats[i].extreme === 'bear') sell++;
  }
  const win = stats.slice(-lookback);
  return {
    last,
    sessionCvd: last?.sessionCvd ?? 0,
    sessionExtremes: { buy, sell },
    approxShare: win.length ? win.filter((s) => s.approx).length / win.length : 0,
  };
}

// ───────────────────────────────────────── 3. Absorption candle ─────────────────────────────────────────

export interface AbsorptionCandleConfig {
  /** Bars used to calibrate price-per-delta for the delta-shaped candle. */
  lookback: number;
  /** |delta| / volume needed before a bar is classified at all. */
  minShare: number;
  /** Effort without result: actual body < this share of the delta-implied body (same direction). */
  effortRatio: number;
}

export const DEFAULT_ABS_CANDLE: AbsorptionCandleConfig = { lookback: 50, minShare: 0.15, effortRatio: 0.35 };

export type AbsorptionClass = 'absorbBuy' | 'absorbSell' | 'effort' | 'aligned' | 'neutral';

export interface AbsorptionCandle {
  /** Delta-shaped candle (price units) anchored at the bar open. */
  open: number;
  close: number;
  high: number;
  low: number;
  /** delta / volume, −1..1. */
  share: number;
  /** absorbBuy: strong buying, price closed flat/down (passive sellers absorbed) — bearish.
   *  absorbSell: strong selling, price closed flat/up — bullish. effort: same direction but the move is far
   *  smaller than the delta implies. */
  cls: AbsorptionClass;
  approx: boolean;
}

/** Price-per-delta scale over the window (Σ|close−open| / Σ|delta|), 0 when undefined. */
export function pricePerDelta(bars: readonly FootprintBar[], end: number, lookback: number): number {
  let sm = 0;
  let sd = 0;
  for (let j = Math.max(0, end - lookback); j < end; j++) {
    sm += Math.abs(bars[j].close - bars[j].open);
    sd += Math.abs(bars[j].delta);
  }
  return sd > 0 ? sm / sd : 0;
}

export function classifyAbsorption(b: Pick<FootprintBar, 'open' | 'close' | 'delta' | 'volume'>, k: number, cfg: AbsorptionCandleConfig = DEFAULT_ABS_CANDLE): AbsorptionClass {
  const share = b.volume > 0 ? b.delta / b.volume : 0;
  if (Math.abs(share) < cfg.minShare || b.delta === 0) return 'neutral';
  const move = b.close - b.open;
  if (b.delta > 0 && move <= 0) return 'absorbBuy';
  if (b.delta < 0 && move >= 0) return 'absorbSell';
  const implied = Math.abs(b.delta) * k;
  if (k > 0 && Math.abs(move) < cfg.effortRatio * implied) return 'effort';
  return 'aligned';
}

/** Delta-shaped candle + class for bar i (calibrated on the prior `lookback` bars only). */
export function absorptionCandleAt(bars: readonly FootprintBar[], i: number, cfg: AbsorptionCandleConfig = DEFAULT_ABS_CANDLE): AbsorptionCandle {
  const b = bars[i];
  // Calibration uses prior bars only (the first bar calibrates on itself, to avoid an empty window).
  const k = pricePerDelta(bars, i > 0 ? i : 1, cfg.lookback);
  return {
    open: b.open,
    close: b.open + b.delta * k,
    high: b.open + b.maxDelta * k,
    low: b.open + b.minDelta * k,
    share: b.volume > 0 ? b.delta / b.volume : 0,
    cls: classifyAbsorption(b, k, cfg),
    approx: !!b.approx,
  };
}

export function absorptionCandles(bars: readonly FootprintBar[], cfg: AbsorptionCandleConfig = DEFAULT_ABS_CANDLE): AbsorptionCandle[] {
  return bars.map((_, i) => absorptionCandleAt(bars, i, cfg));
}

// ───────────────────────────────────────── 4. Book pressure ─────────────────────────────────────────

export interface PressureAgg {
  /** Bar start (ms). */
  start: number;
  sum: number;
  n: number;
  last: number;
  min: number;
  max: number;
}

/** Imbalance of resting size in the first `levels` rows on each side of the book: (bid − ask)/(bid + ask). */
export function rowsImbalance(liquidity: ReadonlyMap<number, number>, bidRow: number, askRow: number, levels: number): number | undefined {
  let bid = 0;
  let ask = 0;
  for (let k = 0; k < levels; k++) {
    bid += liquidity.get(bidRow - k) ?? 0;
    ask += liquidity.get(askRow + k) ?? 0;
  }
  return bid + ask > 0 ? (bid - ask) / (bid + ask) : undefined;
}

/** Accumulates imbalance samples into per-bar aggregates (keyed by floor(ts / tf) · tf). */
export class PressureStore {
  readonly bars = new Map<number, PressureAgg>();
  lastTs = -Infinity;

  constructor(
    readonly tfMs: number,
    readonly maxBars = 3000,
  ) {}

  add(ts: number, imb: number): void {
    if (!Number.isFinite(imb) || ts <= this.lastTs) return;
    this.lastTs = ts;
    const start = Math.floor(ts / this.tfMs) * this.tfMs;
    let a = this.bars.get(start);
    if (!a) {
      a = { start, sum: 0, n: 0, last: imb, min: imb, max: imb };
      this.bars.set(start, a);
      if (this.bars.size > this.maxBars) this.bars.delete(this.bars.keys().next().value as number);
    }
    a.sum += imb;
    a.n++;
    a.last = imb;
    a.min = Math.min(a.min, imb);
    a.max = Math.max(a.max, imb);
  }
}

export interface PressureConfig {
  levels: number;
  /** EMA length for the smoothed pressure line. */
  smooth: number;
  /** Flip hysteresis: smoothed pressure must cross ±threshold to switch side. */
  threshold: number;
  divergence: boolean;
  pivot: number;
}

export const DEFAULT_PRESSURE: PressureConfig = { levels: 10, smooth: 5, threshold: 0.1, divergence: true, pivot: 3 };

export interface PressurePoint {
  /** Mean imbalance during the bar (NaN = no book samples). */
  avg: number;
  min: number;
  max: number;
  samples: number;
  smooth: number;
  /** Side in force after hysteresis. */
  side?: Dir;
  /** Side switched at this bar. */
  flip?: Dir;
}

/** Per-bar pressure series aligned to `bars`, with an EMA (gaps carry the EMA forward) and hysteresis flips. */
export function pressureSeries(bars: readonly Pick<FootprintBar, 'start'>[], store: ReadonlyMap<number, PressureAgg>, cfg: PressureConfig = DEFAULT_PRESSURE): PressurePoint[] {
  const a = 2 / (Math.max(1, cfg.smooth) + 1);
  let ema: number | undefined;
  let side: Dir | undefined;
  return bars.map((b) => {
    const s = store.get(b.start);
    const avg = s && s.n ? s.sum / s.n : NaN;
    if (Number.isFinite(avg)) ema = ema === undefined ? avg : ema + a * (avg - ema);
    const sm = ema ?? NaN;
    let flip: Dir | undefined;
    if (Number.isFinite(sm)) {
      const next: Dir | undefined = sm >= cfg.threshold ? 'bull' : sm <= -cfg.threshold ? 'bear' : side;
      if (next && side && next !== side) flip = next;
      side = next;
    }
    return { avg, min: s?.min ?? NaN, max: s?.max ?? NaN, samples: s?.n ?? 0, smooth: sm, side, flip };
  });
}

/** Regular price/pressure divergences (pressure fails to confirm a new swing extreme). */
export function pressureDivergences(bars: readonly FootprintBar[], p: readonly PressurePoint[], pivot: number): SwingDivergence[] {
  const osc = p.map((x) => x.smooth);
  return swingDivergences(
    bars.map((b) => b.high),
    bars.map((b) => b.low),
    osc,
    osc,
    { left: pivot, right: pivot, maxGap: 80, minGap: 3, regular: true, hidden: false },
  );
}

// ───────────────────────────────────────── 5. Volume-extreme setups ─────────────────────────────────────────

export type VolumeMethod = 'z' | 'sma' | 'pct';

export interface VolumeSetupConfig {
  lookback: number;
  method: VolumeMethod;
  /** z-score (method z), multiple of the SMA (sma) or percentile 0..100 (pct). */
  threshold: number;
  /** Require the close in the upper (bull) / lower (bear) third of the bar. */
  closeThird: boolean;
  /** Require delta in the setup direction with |delta|/volume ≥ deltaMinShare. */
  deltaAgree: boolean;
  deltaMinShare: number;
  /** Require the bar's extreme (low for bull, high for bear) within tolTicks of a level. */
  atLevel: boolean;
  tolTicks: number;
  /** Swing strength for swing levels. */
  pivot: number;
}

export const DEFAULT_VOL_SETUP: VolumeSetupConfig = { lookback: 50, method: 'z', threshold: 2, closeThird: true, deltaAgree: true, deltaMinShare: 0.05, atLevel: false, tolTicks: 4, pivot: 3 };

export interface VolumeSetup {
  i: number;
  ts: number;
  dir: Dir;
  /** Volume score in the chosen method's unit. */
  score: number;
  extreme: boolean;
  conditions: { closeThird: boolean; deltaAgree: boolean; atLevel: boolean };
  /** All enabled conditions hold. */
  setup: boolean;
  level?: number;
  approx: boolean;
}

/** Volume score of bar i against the prior `lookback` bars. */
export function volumeScore(vols: readonly number[], i: number, lookback: number, method: VolumeMethod): number | undefined {
  const win = vols.slice(Math.max(0, i - lookback), i);
  if (win.length < 10) return undefined;
  const v = vols[i];
  if (method === 'sma') {
    const m = meanOf(win);
    return m > 0 ? v / m : undefined;
  }
  if (method === 'pct') return (100 * win.filter((x) => x < v).length) / win.length;
  const m = meanOf(win);
  const sd = Math.sqrt(meanOf(win.map((x) => (x - m) ** 2)));
  return sd > 0 ? (v - m) / sd : undefined;
}

/**
 * Levels known at bar i (no look-ahead): swing highs / lows confirmed before i, plus `extra` levels
 * (prior-session high/low etc.) that the caller supplies per bar.
 */
export function volumeSetups(
  bars: readonly FootprintBar[],
  tick: number,
  cfg: VolumeSetupConfig = DEFAULT_VOL_SETUP,
  extraLevels?: (i: number) => readonly number[],
  /** Only bars i ≥ from are evaluated (levels are still built from the start). */
  from = 0,
): VolumeSetup[] {
  const out: VolumeSetup[] = [];
  const vols = bars.map((b) => b.volume);
  const H = bars.map((b) => b.high);
  const Lo = bars.map((b) => b.low);
  const swingHi: number[] = [];
  const swingLo: number[] = [];
  const k = Math.max(1, cfg.pivot);
  for (let i = 0; i < bars.length; i++) {
    // Pivot at i−k becomes known at bar i.
    const p = i - k;
    if (p >= k) {
      if (isPivotHigh(H, p, k, k)) swingHi.push(H[p]);
      if (isPivotLow(Lo, p, k, k)) swingLo.push(Lo[p]);
      if (swingHi.length > 20) swingHi.shift();
      if (swingLo.length > 20) swingLo.shift();
    }
    if (i < from) continue;
    const score = volumeScore(vols, i, cfg.lookback, cfg.method);
    if (score === undefined || score < cfg.threshold) continue;
    const b = bars[i];
    const range = b.high - b.low;
    const loc = range > 0 ? (b.close - b.low) / range : 0.5;
    const dir: Dir = loc >= 0.5 ? 'bull' : 'bear';
    const closeThird = dir === 'bull' ? loc >= 2 / 3 : loc <= 1 / 3;
    const share = b.volume > 0 ? b.delta / b.volume : 0;
    const deltaAgree = dir === 'bull' ? share >= cfg.deltaMinShare : share <= -cfg.deltaMinShare;
    const tol = cfg.tolTicks * tick + 1e-9;
    const extreme = dir === 'bull' ? b.low : b.high;
    const levels = [...(dir === 'bull' ? swingLo : swingHi), ...(extraLevels?.(i) ?? [])];
    let level: number | undefined;
    for (const l of levels) if (Math.abs(l - extreme) <= tol && (level === undefined || Math.abs(l - extreme) < Math.abs(level - extreme))) level = l;
    const atLevel = level !== undefined;
    const setup = (!cfg.closeThird || closeThird) && (!cfg.deltaAgree || deltaAgree) && (!cfg.atLevel || atLevel);
    out.push({ i, ts: b.start, dir, score, extreme: true, conditions: { closeThird, deltaAgree, atLevel }, setup, level, approx: !!b.approx });
  }
  return out;
}
