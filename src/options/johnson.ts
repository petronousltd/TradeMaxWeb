/**
 * Risk / return ratios for option income strategies — after Brian Johnson, "Option Strategy Risk/Return Ratios" (2014).
 *
 * All Greeks are strategy totals in $ (contracts × 100): Delta $ per $1, Gamma Δ$ per $1, Theta $ per calendar day,
 * Vega $ per vol point, Rho $ per rate point. HPD = holding period in calendar days (book default 3).
 *  - Theta Effect   TE  = Theta · HPD                                  (expected income, > 0)
 *  - Price risk     EPC = UP · (e^{IV·√(HPD/365)} − 1); DE = −|Δ|·EPC; GE = Γ·EPC²/2;   DTRRR = (DE + GE) / TE
 *  - Vol risk       DVIV = RMS of the last 5 daily changes of the vol index; ECIV = DVIV·√(HPD·5/7);
 *                   VE = −|Vega|·ECIV;                                                   VTRRR = VE / TE
 *  - Rate risk      DVRF = RMS of the last 22 daily changes of the 90-day T-bill; ECRF = DVRF·√(HPD·5/7);
 *                   RE = −|Rho|·ECRF;                                                    RTRRR = RE / TE
 * Every ratio is ≤ 0 ($ of expected adverse risk per $1 of theta income); closer to 0 is better. Only defined for
 * Theta > 0 and Gamma < 0. The book's illustrative warning level is −4.00 (each trader sets their own).
 * Adjust when a ratio breaches the warning level, choosing the candidate adjustment whose post-adjustment ratios are
 * best; exit at a more extreme level. Scenario ratios here use sticky-strike IVs (the book used OptionVue's
 * skew + CEV model, which it does not publish).
 */
import { positionGreeks, type Env, type OptLeg } from './strategies';

export const WARNING_LEVEL = -4;
export const DEFAULT_HPD = 3;

export const thetaEffect = (theta: number, hpd = DEFAULT_HPD) => theta * hpd;
export const expectedPriceChange = (up: number, iv: number, hpd = DEFAULT_HPD) => up * (Math.exp(iv * Math.sqrt(hpd / 365)) - 1);
export const deltaEffect = (delta: number, epc: number) => -Math.abs(delta) * epc;
export const gammaEffect = (gamma: number, epc: number) => (gamma * epc * epc) / 2;
/** Expected change over the holding period of a daily-RMS series (vol index or rate), trading-day scaled. */
export const expectedChange = (dailyRmsValue: number, hpd = DEFAULT_HPD) => dailyRmsValue * Math.sqrt((hpd * 5) / 7);

/** Root-mean-square of the last `window` day-on-day changes (relative to zero, not the mean). */
export function dailyRms(series: readonly number[], window: number): number | undefined {
  if (series.length < window + 1) return undefined;
  let s = 0;
  for (let i = series.length - window; i < series.length; i++) s += (series[i] - series[i - 1]) ** 2;
  return Math.sqrt(s / window);
}
/** DVIV: 5-day RMS of daily vol-index changes (vol points). */
export const dviv = (volIndex: readonly number[]) => dailyRms(volIndex, 5);
/** DVRF: 22-day RMS of daily 90-day T-bill changes (percentage points). */
export const dvrf = (tbill: readonly number[]) => dailyRms(tbill, 22);

export interface RatioIn {
  up: number;
  /** ATM IV, decimal (e.g. 0.206). */
  iv: number;
  delta: number;
  gamma: number;
  theta: number;
  vega: number;
  rho: number;
  /** Daily vol of implied vol, vol points. */
  dviv: number;
  /** Daily vol of the risk-free rate, percentage points. */
  dvrf: number;
  hpd?: number;
}

export interface Ratios {
  te: number;
  epc: number;
  de: number;
  ge: number;
  eciv: number;
  ve: number;
  ecrf: number;
  re: number;
  dtrrr: number;
  vtrrr: number;
  rtrrr: number;
  /** DTRRR + VTRRR + RTRRR (the optimiser's objective, maximise). */
  sum: number;
  /** False when Theta ≤ 0 or Gamma ≥ 0: the framework does not apply (book: never hold with Theta ≤ 0). */
  valid: boolean;
}

export function ratios(x: RatioIn): Ratios {
  const hpd = x.hpd ?? DEFAULT_HPD;
  const te = thetaEffect(x.theta, hpd);
  const epc = expectedPriceChange(x.up, x.iv, hpd);
  const de = deltaEffect(x.delta, epc);
  const ge = gammaEffect(x.gamma, epc);
  const eciv = expectedChange(x.dviv, hpd);
  const ve = -Math.abs(x.vega) * eciv;
  const ecrf = expectedChange(x.dvrf, hpd);
  const re = -Math.abs(x.rho) * ecrf;
  const valid = x.theta > 0 && x.gamma < 0;
  const div = (a: number) => (te > 0 ? a / te : -Infinity);
  const dtrrr = div(de + ge);
  const vtrrr = div(ve);
  const rtrrr = div(re);
  return { te, epc, de, ge, eciv, ve, ecrf, re, dtrrr, vtrrr, rtrrr, sum: dtrrr + vtrrr + rtrrr, valid };
}

export interface RatioEnv {
  hpd: number;
  dviv: number;
  dvrf: number;
  /** ATM IV at spot S (decimal). */
  ivAt: (S: number) => number;
}

export type PosRatios = Ratios & { delta: number; gamma: number; theta: number; vega: number; rho: number };

/** Ratios of a position at underlying S (Greeks revalued with the legs' own IVs, i.e. sticky strike). */
export function positionRatios(legs: readonly OptLeg[], S: number, env: Env, re: RatioEnv): PosRatios {
  const g = positionGreeks(legs, S, env);
  return { ...ratios({ up: S, iv: re.ivAt(S), ...g, dviv: re.dviv, dvrf: re.dvrf, hpd: re.hpd }), ...g };
}

/** The book's scenario grid: instantaneous price changes (book: −40…+40 on RUT ≈ ±4.4 %; scaled here to the spot). */
export function scenarioMoves(S: number, steps = 4, pctPerStep = 0.0111): number[] {
  return Array.from({ length: 2 * steps + 1 }, (_, i) => (i - steps) * pctPerStep * S);
}

export interface ScenarioRow {
  move: number;
  S: number;
  r: PosRatios;
}

export function ratioScenarios(legs: readonly OptLeg[], S: number, env: Env, re: RatioEnv, moves = scenarioMoves(S)): ScenarioRow[] {
  return moves.map((m) => ({ move: m, S: S + m, r: positionRatios(legs, S + m, env, re) }));
}

/** First move (searching outward from 0 in each direction) where DTRRR or VTRRR falls below `level`. */
export function warningCross(legs: readonly OptLeg[], S: number, env: Env, re: RatioEnv, level = WARNING_LEVEL, maxPct = 0.06): { down?: number; up?: number } {
  const out: { down?: number; up?: number } = {};
  for (const dir of [-1, 1] as const) {
    for (let i = 1; i <= 120; i++) {
      const m = dir * (i / 120) * maxPct * S;
      const r = positionRatios(legs, S + m, env, re);
      if (!r.valid || r.dtrrr < level || r.vtrrr < level) {
        out[dir < 0 ? 'down' : 'up'] = m;
        break;
      }
    }
  }
  return out;
}

export type Verdict = 'ok' | 'adjust' | 'exit' | 'invalid';

/** Johnson's management rule: adjust past the warning level, exit past the (more extreme) exit level, never hold with Theta ≤ 0. */
export function ratioVerdict(r: Ratios, warn = WARNING_LEVEL, exit = 2 * WARNING_LEVEL): Verdict {
  if (!r.valid) return 'invalid';
  const worst = Math.min(r.dtrrr, r.vtrrr);
  if (worst < exit) return 'exit';
  if (worst < warn) return 'adjust';
  return 'ok';
}

/** Pick the candidate (e.g. adjustments) whose ratios are best (largest DTRRR + VTRRR + RTRRR, valid only). */
export function bestByRatios<T>(cands: readonly T[], ratiosOf: (c: T) => Ratios): { best?: T; ranked: Array<{ c: T; r: Ratios }> } {
  const ranked = cands.map((c) => ({ c, r: ratiosOf(c) })).filter((x) => x.r.valid && Number.isFinite(x.r.sum));
  ranked.sort((a, b) => b.r.sum - a.r.sum);
  return { best: ranked[0]?.c, ranked };
}
