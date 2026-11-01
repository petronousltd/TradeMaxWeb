/**
 * Flow pack — cross-market, volatility and risk computations (pure, no DOM):
 *  6. rolling correlation of log returns between two bar series over several windows + regime flags;
 *  7. realised volatility (close-to-close, Parkinson), ATR / ATR%, percentile rank (for the DVOL table);
 *  8. ATR risk: ATR now / at a past bar / historical average, and an ATR-multiple stop table that reuses the
 *     existing Position size maths (marketplaceSuite.positionSize) so both tools always agree;
 *  9. paper trade manager: risk-based plan (ticks / ATR / structure / both), breakeven + trailing stop
 *     updates, and the daily risk gate (max loss, max consecutive losses, max trades).
 */
import type { FootprintBar } from '../core/types';
import { atr as atrSimple, DEFAULT_SIZING, positionSize, SizingConfig } from './marketplaceSuite';

// ───────────────────────────────────────── 6. Correlation ─────────────────────────────────────────

export function logReturns(closes: readonly number[]): number[] {
  const out: number[] = [];
  for (let i = 1; i < closes.length; i++) out.push(closes[i] > 0 && closes[i - 1] > 0 ? Math.log(closes[i] / closes[i - 1]) : NaN);
  return out;
}

/** Pearson correlation; undefined when fewer than 3 finite pairs or a zero variance. */
export function pearson(a: readonly number[], b: readonly number[]): number | undefined {
  let n = 0;
  let sa = 0;
  let sb = 0;
  for (let i = 0; i < a.length; i++) {
    if (!Number.isFinite(a[i]) || !Number.isFinite(b[i])) continue;
    n++;
    sa += a[i];
    sb += b[i];
  }
  if (n < 3) return undefined;
  const ma = sa / n;
  const mb = sb / n;
  let cov = 0;
  let va = 0;
  let vb = 0;
  for (let i = 0; i < a.length; i++) {
    if (!Number.isFinite(a[i]) || !Number.isFinite(b[i])) continue;
    const da = a[i] - ma;
    const db = b[i] - mb;
    cov += da * db;
    va += da * da;
    vb += db * db;
  }
  if (!(va > 0) || !(vb > 0)) return undefined;
  return Math.max(-1, Math.min(1, cov / Math.sqrt(va * vb)));
}

export interface BarClose {
  start: number;
  close: number;
}

/** Closes of both series on the bar starts they share (ascending). */
export function alignCloses(a: readonly BarClose[], b: readonly BarClose[]): { ts: number[]; a: number[]; b: number[] } {
  const mb = new Map<number, number>();
  for (const x of b) mb.set(x.start, x.close);
  const ts: number[] = [];
  const av: number[] = [];
  const bv: number[] = [];
  for (const x of [...a].sort((p, q) => p.start - q.start)) {
    const y = mb.get(x.start);
    if (y === undefined) continue;
    ts.push(x.start);
    av.push(x.close);
    bv.push(y);
  }
  return { ts, a: av, b: bv };
}

export interface CorrelationCell {
  window: number;
  /** Correlation of the last `window` returns (undefined = not enough data). */
  value?: number;
  /** Same window one bar earlier (for the change arrow). */
  prev?: number;
  /** Returns actually used. */
  n: number;
}

export function correlationWindows(closesA: readonly number[], closesB: readonly number[], windows: readonly number[]): CorrelationCell[] {
  const ra = logReturns(closesA);
  const rb = logReturns(closesB);
  return windows.map((w) => {
    const n = Math.min(w, ra.length);
    const value = n >= Math.min(w, 10) && n >= 3 ? pearson(ra.slice(-n), rb.slice(-n)) : undefined;
    const prev = ra.length > n && n >= 3 ? pearson(ra.slice(-n - 1, -1), rb.slice(-n - 1, -1)) : undefined;
    return { window: w, value, prev, n };
  });
}

export interface RegimeConfig {
  strong: number;
  weak: number;
  /** Flag when the shortest and longest windows differ by at least this much. */
  gap: number;
}

export const DEFAULT_REGIME: RegimeConfig = { strong: 0.7, weak: 0.3, gap: 0.5 };

export type Regime = 'aligned' | 'breakdown' | 'inverse' | 'weak' | 'n/a';

/** Regime from the shortest vs the longest window: breakdown = long-term tight, short-term decoupled. */
export function correlationRegime(cells: readonly CorrelationCell[], cfg: RegimeConfig = DEFAULT_REGIME): Regime {
  const vals = cells.filter((c) => c.value !== undefined);
  if (vals.length < 2) return vals.length === 1 ? (vals[0].value! >= cfg.strong ? 'aligned' : vals[0].value! <= -cfg.strong ? 'inverse' : 'weak') : 'n/a';
  const s = vals[0].value!;
  const l = vals[vals.length - 1].value!;
  if ((l >= cfg.strong && s < cfg.weak) || Math.abs(s - l) >= cfg.gap) return 'breakdown';
  if (s >= cfg.strong && l >= cfg.strong) return 'aligned';
  if (s <= -cfg.strong && l <= -cfg.strong) return 'inverse';
  return 'weak';
}

/** Correlation leg spec: "chart" | "auto" (peer chosen from the chart symbol) | "<feed kind> <symbol>". */
export function parseLeg(spec: string, chartSymbol: string): { chart: true } | { kind: string; symbol: string } | undefined {
  const s = spec.trim();
  if (!s) return undefined;
  if (/^chart$/i.test(s)) return { chart: true };
  if (/^auto$/i.test(s)) {
    const c = chartSymbol.toUpperCase();
    if (/XYZ100|NQ|NDX|NAS/.test(c)) return { kind: 'hyperliquid', symbol: 'xyz:SP500' };
    if (/SP500|\bES\b|SPX|SPY/.test(c)) return { kind: 'hyperliquid', symbol: 'xyz:XYZ100' };
    if (/BTC|XBT/.test(c)) return { kind: 'hyperliquid', symbol: 'ETH' };
    return { kind: 'hyperliquid', symbol: 'BTC' };
  }
  const m = /^([a-z0-9]+)\s+(\S+)$/i.exec(s);
  return m ? { kind: m[1].toLowerCase(), symbol: m[2] } : undefined;
}

// ───────────────────────────────────────── 7. Realised volatility ─────────────────────────────────────────

/** Bars per year for a timeframe on a 24×365 calendar (crypto; adjust hours/days for session markets). */
export function periodsPerYear(tfMs: number, hoursPerDay = 24, daysPerYear = 365): number {
  return (daysPerYear * hoursPerDay * 3_600_000) / tfMs;
}

/** Annualised close-to-close volatility of the last `n` log returns (sample σ, divisor n−1). */
export function rvCloseToClose(closes: readonly number[], n: number, ppy: number): number | undefined {
  const r = logReturns(closes.slice(-(n + 1))).filter(Number.isFinite);
  if (r.length < 2) return undefined;
  const m = r.reduce((s, x) => s + x, 0) / r.length;
  const v = r.reduce((s, x) => s + (x - m) ** 2, 0) / (r.length - 1);
  return Math.sqrt(v * ppy);
}

/** Annualised Parkinson (high–low range) volatility of the last `n` bars. */
export function rvParkinson(highs: readonly number[], lows: readonly number[], n: number, ppy: number): number | undefined {
  const from = Math.max(0, highs.length - n);
  let s = 0;
  let k = 0;
  for (let i = from; i < highs.length; i++) {
    if (!(highs[i] > 0) || !(lows[i] > 0) || highs[i] < lows[i]) continue;
    s += Math.log(highs[i] / lows[i]) ** 2;
    k++;
  }
  if (k < 2) return undefined;
  return Math.sqrt((s / (4 * Math.LN2 * k)) * ppy);
}

/** Share (0..100) of `values` strictly below `v`. */
export function percentileRank(values: readonly number[], v: number): number | undefined {
  const xs = values.filter(Number.isFinite);
  if (!xs.length) return undefined;
  return (100 * xs.filter((x) => x < v).length) / xs.length;
}

// ───────────────────────────────────────── 8. ATR risk ─────────────────────────────────────────

/** ATR (same definition as Position size: mean true range of the last n bars) as known at bar `idx`. */
export function atrAt(bars: readonly FootprintBar[], idx: number, n = 14): number | undefined {
  if (idx < 1 || idx >= bars.length) return undefined;
  return atrSimple(bars.slice(Math.max(0, idx - n - 1), idx + 1), n);
}

/** Mean of ATR(n) over the last `window` bars ending at `idx` — a steadier "historical" ATR. */
export function atrHistoricalAvg(bars: readonly FootprintBar[], idx: number, n = 14, window = 100): number | undefined {
  let s = 0;
  let k = 0;
  for (let i = Math.max(1, idx - window + 1); i <= idx; i++) {
    const a = atrAt(bars, i, n);
    if (a !== undefined) (s += a), k++;
  }
  return k ? s / k : undefined;
}

export interface AtrRiskConfig {
  account: number;
  riskPct: number;
  /** Custom $ risk per trade; 0 = account × risk %. */
  riskUsd: number;
  /** 0 = row size. */
  tickSize: number;
  /** $ per tick per contract/unit; 0 = tick size (1 $ per price point). */
  tickValue: number;
  lotStep: number;
  multiples: number[];
}

export const DEFAULT_ATR_RISK: AtrRiskConfig = { account: 10_000, riskPct: 1, riskUsd: 0, tickSize: 0, tickValue: 0, lotStep: 0.001, multiples: [0.5, 1, 1.5, 2, 3] };

export interface AtrRiskRow {
  mult: number;
  /** Stop distance in price and ticks. */
  dist: number;
  ticks: number;
  qty: number;
  /** Actual $ risk at that qty and % of the account. */
  riskUsd: number;
  riskPct: number;
  longStop: number;
  shortStop: number;
}

export interface AtrRiskResult {
  budget: number;
  tick: number;
  tickValue: number;
  atr: number;
  atrPct: number;
  rows: AtrRiskRow[];
}

/** ATR-multiple stop table; quantities come from the Position size engine (slMode 'atr'). */
export function atrRiskTable(cfg: AtrRiskConfig, price: number, atrValue: number, rowSize: number): AtrRiskResult {
  const custom = cfg.riskUsd > 0;
  const base: SizingConfig = {
    ...DEFAULT_SIZING,
    account: custom ? cfg.riskUsd : cfg.account,
    riskPct: custom ? 100 : cfg.riskPct,
    tickSize: cfg.tickSize,
    tickValue: cfg.tickValue,
    lotStep: cfg.lotStep,
    slMode: 'atr',
  };
  let budget = 0;
  let tick = rowSize;
  let tickValue = rowSize;
  const rows = cfg.multiples.map((mult) => {
    const z = positionSize({ ...base, atrMult: mult }, { price, rowSize, barHigh: price, barLow: price, atr: atrValue });
    budget = z.budget;
    tick = z.tick;
    tickValue = z.tickValue;
    return {
      mult,
      dist: z.long.slTicks * z.tick,
      ticks: z.long.slTicks,
      qty: z.long.qty,
      riskUsd: z.long.risk,
      riskPct: cfg.account > 0 ? (100 * z.long.risk) / cfg.account : 0,
      longStop: z.long.sl,
      shortStop: z.short.sl,
    };
  });
  return { budget, tick, tickValue, atr: atrValue, atrPct: price > 0 ? (100 * atrValue) / price : 0, rows };
}

// ───────────────────────────────────────── 9. Paper trade manager ─────────────────────────────────────────

export type StopMode = 'ticks' | 'atr' | 'structure' | 'both';
export type TrailMode = 'off' | 'ticks' | 'atr' | 'structure';

export interface TmConfig {
  account: number;
  riskPct: number;
  /** Custom $ risk; 0 = account × risk %. */
  riskUsd: number;
  tickSize: number;
  tickValue: number;
  lotStep: number;
  /** 0 = no cap. */
  maxQty: number;
  stopMode: StopMode;
  stopTicks: number;
  atrLen: number;
  atrMult: number;
  structPivot: number;
  /** Ticks beyond the structure level (stops) and for trailing structure. */
  bufferTicks: number;
  /** Target in R (0 = no target). */
  targetR: number;
  /** Move stop to entry ± offset once +beAtR R is reached (0 = off). */
  beAtR: number;
  beOffsetTicks: number;
  trail: TrailMode;
  trailStartR: number;
  trailTicks: number;
  trailAtrMult: number;
  /** Daily lock limits (0 = off). maxDailyLoss is in $. */
  maxDailyLoss: number;
  maxConsecLosses: number;
  maxTrades: number;
}

export const DEFAULT_TM: TmConfig = {
  account: 10_000,
  riskPct: 0.5,
  riskUsd: 0,
  tickSize: 0,
  tickValue: 0,
  lotStep: 0.001,
  maxQty: 0,
  stopMode: 'atr',
  stopTicks: 20,
  atrLen: 14,
  atrMult: 1.5,
  structPivot: 3,
  bufferTicks: 2,
  targetR: 2,
  beAtR: 1,
  beOffsetTicks: 1,
  trail: 'off',
  trailStartR: 1.5,
  trailTicks: 20,
  trailAtrMult: 1,
  maxDailyLoss: 200,
  maxConsecLosses: 3,
  maxTrades: 10,
};

export interface TmMarket {
  price: number;
  /** Row size (fallback tick). */
  rowSize: number;
  atr?: number;
  /** Last confirmed swing low / high (structure). */
  swingLow?: number;
  swingHigh?: number;
}

export interface TmPlan {
  ok: boolean;
  reason?: string;
  side: 'long' | 'short';
  entry: number;
  stop: number;
  target?: number;
  stopTicks: number;
  qty: number;
  riskUsd: number;
  budget: number;
  tick: number;
  tickValue: number;
}

const roundTo = (v: number, step: number) => Number((Math.round(v / step) * step).toFixed(10));
const decimals = (step: number) => {
  const s = String(step);
  return s.includes('e-') ? Number(s.split('e-')[1]) : (s.split('.')[1] ?? '').length;
};

export function tmTick(cfg: Pick<TmConfig, 'tickSize' | 'tickValue'>, rowSize: number): { tick: number; tickValue: number } {
  const tick = cfg.tickSize > 0 ? cfg.tickSize : rowSize;
  return { tick, tickValue: cfg.tickValue > 0 ? cfg.tickValue : tick };
}

/** Risk-based plan: stop distance from ticks / ATR / structure (both = the wider one), size from $ risk. */
export function tmPlan(cfg: TmConfig, side: 'long' | 'short', m: TmMarket): TmPlan {
  const { tick, tickValue } = tmTick(cfg, m.rowSize);
  const dir = side === 'long' ? 1 : -1;
  const entry = roundTo(m.price, tick);
  const budget = cfg.riskUsd > 0 ? cfg.riskUsd : (cfg.account * cfg.riskPct) / 100;
  const base: TmPlan = { ok: false, side, entry, stop: entry, stopTicks: 0, qty: 0, riskUsd: 0, budget, tick, tickValue };
  const dists: number[] = [];
  if (cfg.stopMode === 'ticks') dists.push(cfg.stopTicks * tick);
  if (cfg.stopMode === 'atr' || cfg.stopMode === 'both') {
    if (!(m.atr && m.atr > 0)) return { ...base, reason: 'ATR not available yet' };
    dists.push(m.atr * cfg.atrMult);
  }
  if (cfg.stopMode === 'structure' || cfg.stopMode === 'both') {
    const lvl = side === 'long' ? m.swingLow : m.swingHigh;
    if (lvl === undefined || (lvl - entry) * dir >= 0) return { ...base, reason: `no ${side === 'long' ? 'swing low below' : 'swing high above'} price` };
    dists.push(Math.abs(entry - lvl) + cfg.bufferTicks * tick);
  }
  const stopTicks = Math.max(1, Math.ceil(Number((Math.max(...dists) / tick).toFixed(6))));
  const stop = roundTo(entry - dir * stopTicks * tick, tick);
  const lot = cfg.lotStep > 0 ? cfg.lotStep : 1;
  const perUnit = stopTicks * tickValue;
  let qty = Number((Math.floor(budget / perUnit / lot + 1e-9) * lot).toFixed(decimals(lot)));
  if (cfg.maxQty > 0) qty = Math.min(qty, cfg.maxQty);
  if (!(qty > 0)) return { ...base, stop, stopTicks, reason: 'risk budget too small for one lot at this stop' };
  const target = cfg.targetR > 0 ? roundTo(entry + dir * cfg.targetR * stopTicks * tick, tick) : undefined;
  return { ok: true, side, entry, stop, target, stopTicks, qty, riskUsd: qty * perUnit, budget, tick, tickValue };
}

export interface TmPosition {
  side: 'long' | 'short';
  entry: number;
  stop: number;
  /** Initial risk per unit (|entry − initial stop|). */
  risk: number;
}

export interface TmUpdate {
  stop: number;
  reason: 'breakeven' | 'trail';
}

/**
 * Stop management for an open position: breakeven at +beAtR and trailing after +trailStartR.
 * Returns the tighter stop, or undefined when nothing changes. Stops only ever move in the trade's favour
 * and never through the current price.
 */
export function tmManage(cfg: TmConfig, pos: TmPosition, m: TmMarket): TmUpdate | undefined {
  const { tick } = tmTick(cfg, m.rowSize);
  const dir = pos.side === 'long' ? 1 : -1;
  if (!(pos.risk > 0) || !Number.isFinite(pos.risk)) return undefined;
  const r = ((m.price - pos.entry) * dir) / pos.risk;
  let best = pos.stop;
  let reason: TmUpdate['reason'] | undefined;
  const better = (c: number) => (c - best) * dir > 1e-9 && (m.price - c) * dir > 0;
  if (cfg.beAtR > 0 && r >= cfg.beAtR) {
    const be = roundTo(pos.entry + dir * cfg.beOffsetTicks * tick, tick);
    if (better(be)) (best = be), (reason = 'breakeven');
  }
  if (cfg.trail !== 'off' && r >= cfg.trailStartR) {
    let c: number | undefined;
    if (cfg.trail === 'ticks') c = m.price - dir * cfg.trailTicks * tick;
    else if (cfg.trail === 'atr' && m.atr) c = m.price - dir * m.atr * cfg.trailAtrMult;
    else if (cfg.trail === 'structure') {
      const lvl = pos.side === 'long' ? m.swingLow : m.swingHigh;
      if (lvl !== undefined) c = lvl - dir * cfg.bufferTicks * tick;
    }
    if (c !== undefined) {
      c = roundTo(c, tick);
      if (better(c)) (best = c), (reason = 'trail');
    }
  }
  return reason ? { stop: best, reason } : undefined;
}

export interface GateState {
  blocked: boolean;
  reason?: string;
  realised: number;
  trades: number;
  consecLosses: number;
}

/** Daily lock from today's realised exits (in time order). */
export function riskGate(cfg: Pick<TmConfig, 'maxDailyLoss' | 'maxConsecLosses' | 'maxTrades'>, exits: ReadonlyArray<{ pnl: number }>): GateState {
  const realised = exits.reduce((s, e) => s + e.pnl, 0);
  let consec = 0;
  for (let i = exits.length - 1; i >= 0 && exits[i].pnl < 0; i--) consec++;
  const st: GateState = { blocked: false, realised, trades: exits.length, consecLosses: consec };
  if (cfg.maxDailyLoss > 0 && -realised >= cfg.maxDailyLoss) return { ...st, blocked: true, reason: `daily loss cap reached (${realised.toFixed(2)} ≤ −${cfg.maxDailyLoss})` };
  if (cfg.maxConsecLosses > 0 && consec >= cfg.maxConsecLosses) return { ...st, blocked: true, reason: `${consec} consecutive losses` };
  if (cfg.maxTrades > 0 && exits.length >= cfg.maxTrades) return { ...st, blocked: true, reason: `max ${cfg.maxTrades} trades per day` };
  return st;
}

/** Last confirmed swing low / high strictly below / above `price` (pivot strength k, closed bars only). */
export function structureLevels(bars: readonly FootprintBar[], k: number, price: number): { swingLow?: number; swingHigh?: number } {
  let swingLow: number | undefined;
  let swingHigh: number | undefined;
  for (let i = bars.length - 1 - k; i >= k && (swingLow === undefined || swingHigh === undefined); i--) {
    let hi = true;
    let lo = true;
    for (let j = i - k; j <= i + k; j++) {
      if (j === i) continue;
      if (bars[j].high >= bars[i].high) hi = false;
      if (bars[j].low <= bars[i].low) lo = false;
    }
    if (hi && swingHigh === undefined && bars[i].high > price) swingHigh = bars[i].high;
    if (lo && swingLow === undefined && bars[i].low < price) swingLow = bars[i].low;
  }
  return { swingLow, swingHigh };
}
