import { YEAR_MS } from './stats';

/**
 * Futures basis and term structure (pure).
 *   basis       = F / S − 1
 *   annualised  = (F / S − 1) × (1 year / T)            (simple)
 *   log basis   = ln(F / S) / T                           (continuously compounded implied carry)
 *   calendar    = forward rate between expiries i < j: (F_j / F_i − 1) × (1 year / (T_j − T_i))
 * Contango: F > S (positive basis); backwardation: F < S.
 */

export interface FuturePoint {
  venue: string;
  instrument: string;
  expiry: number;
  /** Future price (mark or mid), USD. */
  price: number;
}

export interface BasisPoint extends FuturePoint {
  days: number;
  basis: number;
  annualised: number;
  logAnnualised: number;
  state: 'contango' | 'backwardation' | 'flat';
}

/** Annualised simple basis of a future against `spot` with `ms` to expiry. */
export function annualisedBasis(future: number, spot: number, ms: number): number {
  return spot > 0 && ms > 0 ? (future / spot - 1) * (YEAR_MS / ms) : NaN;
}

/** Basis curve for a set of dated futures, sorted by expiry. Expired contracts are dropped. */
export function basisCurve(futures: readonly FuturePoint[], spot: number, now: number, flatBps = 1): BasisPoint[] {
  return futures
    .filter((f) => f.expiry > now && f.price > 0)
    .sort((a, b) => a.expiry - b.expiry)
    .map((f) => {
      const ms = f.expiry - now;
      const basis = f.price / spot - 1;
      return {
        ...f,
        days: ms / 86_400_000,
        basis,
        annualised: annualisedBasis(f.price, spot, ms),
        logAnnualised: Math.log(f.price / spot) / (ms / YEAR_MS),
        state: Math.abs(basis) * 1e4 < flatBps ? 'flat' : basis > 0 ? 'contango' : 'backwardation',
      };
    });
}

export interface CalendarSpread {
  near: BasisPoint;
  far: BasisPoint;
  /** F_far − F_near, USD. */
  spread: number;
  /** Implied forward rate between the two expiries (simple, annualised). */
  forwardRate: number;
  /** True when the far contract trades below the near (inverted calendar). */
  inverted: boolean;
}

/** Calendar spreads between consecutive expiries of one venue's curve (curve must be sorted by expiry). */
export function calendarSpreads(curve: readonly BasisPoint[]): CalendarSpread[] {
  const out: CalendarSpread[] = [];
  for (let i = 1; i < curve.length; i++) {
    const near = curve[i - 1];
    const far = curve[i];
    const dt = far.expiry - near.expiry;
    if (dt <= 0) continue;
    out.push({ near, far, spread: far.price - near.price, forwardRate: (far.price / near.price - 1) * (YEAR_MS / dt), inverted: far.price < near.price });
  }
  return out;
}

export interface CashCarryInput {
  spot: number;
  future: number;
  expiry: number;
  now: number;
  /** Position size in coins. */
  qty: number;
  spotFeeBps: number;
  futFeeBps: number;
  /** Initial margin on the short future as a fraction of its notional (0.1 = 10×). */
  marginPct: number;
  /**
   * Hold to delivery (only the entry fees on both legs; the future settles into the index) or close both legs
   * early (entry + exit fees).
   */
  holdToExpiry?: boolean;
  /** Annual cost of the USD tied up in spot + margin (opportunity / borrow), fraction. Default 0. */
  fundingCostApr?: number;
}

export interface CashCarryResult {
  days: number;
  /** Locked gross P&L per coin: F − S. */
  grossPerCoin: number;
  grossUsd: number;
  feesUsd: number;
  financingUsd: number;
  netUsd: number;
  /** Capital deployed: spot cost + futures margin. */
  capital: number;
  /** Net return on capital over the holding period. */
  periodReturn: number;
  /** Net return annualised (simple). */
  apr: number;
  /** Gross annualised basis before fees and margin drag. */
  grossApr: number;
  /** APR lost to fees and margin relative to the gross basis. */
  dragApr: number;
}

/** Cash-and-carry: buy spot, short the dated future, deliver/close at expiry. Locks F − S less costs. */
export function cashAndCarry(i: CashCarryInput): CashCarryResult {
  const ms = Math.max(1, i.expiry - i.now);
  const years = ms / YEAR_MS;
  const grossPerCoin = i.future - i.spot;
  const grossUsd = grossPerCoin * i.qty;
  const legs = i.holdToExpiry === false ? 2 : 1;
  const feesUsd = legs * ((i.spot * i.spotFeeBps + i.future * i.futFeeBps) / 1e4) * i.qty;
  const capital = i.spot * i.qty + i.future * i.qty * i.marginPct;
  const financingUsd = capital * (i.fundingCostApr ?? 0) * years;
  const netUsd = grossUsd - feesUsd - financingUsd;
  const periodReturn = capital > 0 ? netUsd / capital : NaN;
  const grossApr = annualisedBasis(i.future, i.spot, ms);
  const apr = periodReturn / years;
  return { days: ms / 86_400_000, grossPerCoin, grossUsd, feesUsd, financingUsd, netUsd, capital, periodReturn, apr, grossApr, dragApr: grossApr - apr };
}
