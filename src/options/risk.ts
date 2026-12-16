/**
 * Option portfolio risk (the Option tab's Risk desk), full revaluation with Black-Scholes-Merton (`pnlAt`), never a
 * Greek approximation:
 *   • $ Greeks and SPY beta-weighted delta.
 *   • Spot × IV scenario matrix at a horizon.
 *   • 1-day historical-simulation VaR / ES from the underlyings' own aligned daily returns (sticky-strike, or with a
 *     spot-vol rule: IV changes `volPtsPer1Pct` points per 1 % fall).
 *   • Historical stress days (index close-to-close move and VIX change; single names shocked by β × index move).
 *   • Portfolio-margin estimate on FINRA Rule 4210(g) ranges (TIMS-style worst loss over 10 equal steps, with the
 *     $37.50-per-contract minimum), next to the strategy-based (Reg T) figure.
 * Valuation uses each leg's current IV (re-mark legs from the chain before calling).
 */
import { alignedReturns, beta, historicalTail, type TailRisk } from '../risk/core';
import { MULT, pnlAt, positionGreeks, type Env, type OptLeg } from './strategies';

export interface RiskBook {
  id: string;
  symbol: string;
  name: string;
  legs: OptLeg[];
  spot: number;
  /** Beta of the underlying to the S&P 500 (SPY daily returns); 1 when unknown. */
  beta?: number;
}

const DAY = 86_400_000;

export interface DollarGreeks {
  /** Share-equivalent delta. */
  delta: number;
  /** $ P&L per 1 % up-move from delta. */
  delta1pct: number;
  /** $ P&L from gamma for a 1 % move (½ Γ (1 % S)²). */
  gamma1pct: number;
  theta: number;
  vega: number;
  rho: number;
  /** Delta in SPY share equivalents (Δ · S · β / SPY). */
  spyDelta?: number;
}

export function dollarGreeks(legs: readonly OptLeg[], S: number, env: Env, b = 1, spySpot?: number): DollarGreeks {
  const g = positionGreeks(legs, S, env);
  const m = 0.01 * S;
  return {
    delta: g.delta,
    delta1pct: g.delta * m,
    gamma1pct: 0.5 * g.gamma * m * m,
    theta: g.theta,
    vega: g.vega,
    rho: g.rho,
    spyDelta: spySpot && spySpot > 0 ? (g.delta * S * b) / spySpot : undefined,
  };
}

/** Value change of a book: revalued at spot·(1+move), IV + ivPts/100, `horizon` ms later, minus its value now. */
export function revalue(book: RiskBook, move: number, ivPts: number, horizon: number, env: Env): number {
  const base = pnlAt(book.legs, book.spot, env.now, env, 0);
  const at = env.now + horizon;
  return pnlAt(book.legs, book.spot * (1 + move), at, { ...env, now: at }, ivPts / 100) - base;
}

/** P&L matrix [ivShock][spotShock] for the whole portfolio; each book's move is β-scaled when `useBeta`. */
export function scenarioMatrix(books: readonly RiskBook[], moves: readonly number[], ivPts: readonly number[], horizon: number, envOf: (sym: string) => Env, useBeta = false): number[][] {
  return ivPts.map((v) => moves.map((m) => books.reduce((a, b) => a + revalue(b, useBeta ? m * (b.beta ?? 1) : m, v, horizon, envOf(b.symbol)), 0)));
}

export interface HistVar {
  pnl: number[];
  /** Per conf level. */
  tail: Record<'95' | '99' | 'es975', number>;
  days: number;
  from?: number;
  to?: number;
}

/**
 * 1-day historical simulation: every common trading day's log return of each underlying is applied to today's spot
 * (and an IV change of −volPtsPer1Pct × return% when non-zero), books revalued one day later.
 */
export function historicalVar(books: readonly RiskBook[], bars: Readonly<Record<string, ReadonlyArray<{ t: number; close: number }>>>, envOf: (sym: string) => Env, volPtsPer1Pct = 0, maxDays = 500): HistVar {
  const syms = [...new Set(books.map((b) => b.symbol))].filter((s) => (bars[s]?.length ?? 0) > 20);
  const empty: HistVar = { pnl: [], tail: { '95': NaN, '99': NaN, es975: NaN }, days: 0 };
  if (!syms.length) return empty;
  const al = alignedReturns(syms.map((s) => bars[s]));
  const n = al.t.length;
  const start = Math.max(0, n - maxDays);
  const pnl: number[] = [];
  for (let d = start; d < n; d++) {
    let s = 0;
    for (const b of books) {
      const j = syms.indexOf(b.symbol);
      if (j < 0) continue;
      const r = Math.expm1(al.cols[j][d]);
      s += revalue(b, r, volPtsPer1Pct ? -volPtsPer1Pct * r * 100 : 0, DAY, envOf(b.symbol));
    }
    pnl.push(s);
  }
  const t95: TailRisk = historicalTail(pnl, 0.95);
  const t99 = historicalTail(pnl, 0.99);
  const t975 = historicalTail(pnl, 0.975);
  return { pnl, tail: { '95': t95.var, '99': t99.var, es975: t975.es }, days: pnl.length, from: al.t[start], to: al.t[n - 1] };
}

/** β of each symbol's daily returns to SPY's (common days); NaN-free (1 when too little data). */
export function betasToSpy(bars: Readonly<Record<string, ReadonlyArray<{ t: number; close: number }>>>, spy: ReadonlyArray<{ t: number; close: number }>, last = 250): Record<string, number> {
  const out: Record<string, number> = {};
  for (const [s, b] of Object.entries(bars)) {
    if (s === 'SPY' || s === 'SPX' || s === 'XSP') {
      out[s] = 1;
      continue;
    }
    const al = alignedReturns([b, spy]);
    const k = Math.max(0, al.t.length - last);
    const v = beta(al.cols[0].slice(k), al.cols[1].slice(k));
    out[s] = Number.isFinite(v) ? v : 1;
  }
  return out;
}

export interface StressScenario {
  id: string;
  name: string;
  date: string;
  /** S&P 500 close-to-close move (fraction). */
  spx: number;
  /** VIX change on the day, points (1987: VXO). */
  volPts: number;
  note: string;
}

/** Index moves and VIX changes from the day's official closes. */
export const STRESS_SCENARIOS: readonly StressScenario[] = [
  { id: 'bm87', name: 'Black Monday', date: '1987-10-19', spx: -0.2047, volPts: 113.8, note: 'S&P 500 −20.47 %; VXO 36.4 → 150.2 (no VIX yet)' },
  { id: 'gfc08', name: 'TARP vote fails (GFC)', date: '2008-09-29', spx: -0.0879, volPts: 12.0, note: 'S&P 500 −8.79 %; VIX 34.7 → 46.7' },
  { id: 'rally08', name: 'Bank-rescue rally', date: '2008-10-13', spx: 0.1158, volPts: -15.0, note: 'S&P 500 +11.58 %; VIX 70.0 → 55.0' },
  { id: 'flash10', name: 'Flash crash', date: '2010-05-06', spx: -0.0324, volPts: 7.9, note: 'S&P 500 −3.24 % (−6.9 % intraday); VIX 24.9 → 32.8' },
  { id: 'volm18', name: 'Volmageddon', date: '2018-02-05', spx: -0.041, volPts: 20.0, note: 'S&P 500 −4.10 %; VIX 17.3 → 37.3 (short-vol ETPs wiped out)' },
  { id: 'covid20', name: 'COVID crash', date: '2020-03-16', spx: -0.1198, volPts: 24.9, note: 'S&P 500 −11.98 %; VIX 57.8 → 82.7 (record close)' },
  { id: 'yen24', name: 'Yen carry unwind', date: '2024-08-05', spx: -0.03, volPts: 15.2, note: 'S&P 500 −3.00 %; VIX 23.4 → 38.6' },
  { id: 'tariff25', name: 'Tariff shock', date: '2025-04-04', spx: -0.0597, volPts: 15.3, note: 'S&P 500 −5.97 %; VIX 30.0 → 45.3' },
  { id: 'pause25', name: 'Tariff-pause rally', date: '2025-04-09', spx: 0.0952, volPts: -18.7, note: 'S&P 500 +9.52 %; VIX 52.3 → 33.6' },
];

/** Portfolio P&L for a stress day: each book moved by β × index move, IVs by the VIX change, revalued 1 day later. */
export function stressPnl(books: readonly RiskBook[], s: StressScenario, envOf: (sym: string) => Env): { total: number; bySymbol: Record<string, number> } {
  const bySymbol: Record<string, number> = {};
  let total = 0;
  for (const b of books) {
    const move = Math.max(-0.95, s.spx * (b.beta ?? 1));
    const v = revalue(b, move, s.volPts, DAY, envOf(b.symbol));
    bySymbol[b.symbol] = (bySymbol[b.symbol] ?? 0) + v;
    total += v;
  }
  return { total, bySymbol };
}

/** FINRA 4210(g) portfolio-margin price ranges: [down, up] as fractions. */
export function pmRange(symbol: string): [number, number] {
  const s = symbol.toUpperCase();
  if (['SPX', 'XSP', 'NDX', 'XND', 'DJX', 'OEX', 'XEO', 'SPY', 'QQQ', 'DIA'].includes(s)) return [-0.08, 0.06]; // high-cap broad-based
  if (['RUT', 'MRUT', 'IWM'].includes(s)) return [-0.1, 0.1]; // non-high-cap broad-based
  return [-0.15, 0.15]; // equities, narrow indices
}

export interface PmResult {
  requirement: number;
  worstLoss: number;
  worstMove: number;
  range: [number, number];
  /** Loss at each valuation point (move, P&L). */
  points: Array<[number, number]>;
  minimum: number;
}

/**
 * TIMS-style estimate: worst P&L over 10 equal steps across the range (11 points, at current IVs, immediate), floored
 * at $37.50 per option contract. Real broker / OCC TIMS figures add vol shocks and offsets — treat as an estimate.
 */
export function portfolioMargin(legs: readonly OptLeg[], S: number, env: Env, symbol: string): PmResult {
  const range = pmRange(symbol);
  const base = pnlAt(legs, S, env.now, env, 0);
  const points: Array<[number, number]> = [];
  for (let i = 0; i <= 10; i++) {
    const m = range[0] + ((range[1] - range[0]) * i) / 10;
    points.push([m, pnlAt(legs, S * (1 + m), env.now, env, 0) - base]);
  }
  const worst = points.reduce((a, p) => (p[1] < a[1] ? p : a), points[0]);
  const contracts = legs.filter((l) => l.kind !== 'stock').reduce((a, l) => a + Math.abs(l.qty), 0);
  const minimum = 0.375 * MULT * contracts;
  return { requirement: Math.max(minimum, -worst[1]), worstLoss: worst[1], worstMove: worst[0], range, points, minimum };
}

export interface RiskLimits {
  /** Account equity, $. */
  equity: number;
  /** Max loss of one trade, % of equity. */
  maxTradeRiskPct: number;
  /** Max |β-weighted delta| as % of equity ($ per 1 % SPY move × 100). */
  maxDeltaPct: number;
  /** Max |vega| $ per vol point as % of equity. */
  maxVegaPct: number;
  /** Max 1-day 99 % VaR as % of equity. */
  maxVarPct: number;
  /** Max buying power used, % of equity. */
  maxBpPct: number;
}

export const DEFAULT_LIMITS: RiskLimits = { equity: 100_000, maxTradeRiskPct: 2, maxDeltaPct: 30, maxVegaPct: 0.5, maxVarPct: 3, maxBpPct: 50 };

export interface LimitCheck {
  name: string;
  value: number;
  limit: number;
  ok: boolean;
  unit: '$' | '%';
}

export function checkLimits(l: RiskLimits, m: { spyDeltaUsd: number; vega: number; var99: number; bp: number }): LimitCheck[] {
  const pct = (x: number) => (l.equity > 0 ? (100 * x) / l.equity : Infinity);
  const rows: LimitCheck[] = [
    { name: 'β-weighted delta notional', value: pct(Math.abs(m.spyDeltaUsd)), limit: l.maxDeltaPct, ok: false, unit: '%' },
    { name: 'Vega ($ / vol pt)', value: pct(Math.abs(m.vega)), limit: l.maxVegaPct, ok: false, unit: '%' },
    { name: '1-day VaR 99 %', value: pct(m.var99), limit: l.maxVarPct, ok: false, unit: '%' },
    { name: 'Buying power used', value: pct(m.bp), limit: l.maxBpPct, ok: false, unit: '%' },
  ];
  for (const r of rows) r.ok = !(r.value > r.limit);
  return rows;
}

/** Pre-trade sizing: contracts-multiple of the trade so its max loss fits the per-trade risk limit. */
export function maxQtyForRisk(maxLossPerUnit: number, l: RiskLimits): number {
  const budget = (l.equity * l.maxTradeRiskPct) / 100;
  return maxLossPerUnit > 0 && Number.isFinite(maxLossPerUnit) ? Math.floor(budget / maxLossPerUnit + 1e-9) : 0;
}
