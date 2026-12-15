/**
 * Option pricing for US listed equity / ETF options (Option tab).
 *  - bsm(): Black-Scholes-Merton with rate r and continuous dividend yield q, first- and second-order Greeks
 *    (delta, gamma, theta/day, vega/vol-point, rho/rate-point, vanna, charm/day, vomma).
 *  - american(): Barone-Adesi-Whaley (1987) quadratic approximation for American exercise (US single-stock and ETF
 *    options are American); never below the European value or intrinsic.
 *  - impliedVol(): IV from a premium — Newton-Raphson on vega with a bisection fallback, European model (the market
 *    convention for quoted IVs); undefined when the premium is outside the no-arbitrage bounds.
 *  - Probabilities under the risk-neutral lognormal: P(ITM at expiry) = N(±d2), P(touch before expiry) ≈ 2·P(ITM)
 *    (reflection principle, capped at 1), P(S_T between a and b), expected move ±S·σ·√T.
 * Pure functions, no I/O. Times are in years (365-day year); vols and rates are fractions (0.25 = 25 %).
 */
import { normCdf, normPdf } from '../analysis/options';

export type Right = 'call' | 'put';
export const YEAR_MS = 365 * 86_400_000;

export interface PriceIn {
  right: Right;
  S: number;
  K: number;
  /** Years to expiry. */
  T: number;
  sigma: number;
  r?: number;
  q?: number;
}

export interface FullGreeks {
  price: number;
  delta: number;
  gamma: number;
  /** Per calendar day. */
  theta: number;
  /** Per 1 vol point (σ + 0.01). */
  vega: number;
  /** Per 1 rate point (r + 0.01). */
  rho: number;
  /** ∂Δ/∂σ per vol point. */
  vanna: number;
  /** ∂Δ/∂t per calendar day (delta decay). */
  charm: number;
  /** Vega change for +1 vol point. */
  vomma: number;
  d1: number;
  d2: number;
}

const ZERO: Omit<FullGreeks, 'price' | 'delta'> = { gamma: 0, theta: 0, vega: 0, rho: 0, vanna: 0, charm: 0, vomma: 0, d1: 0, d2: 0 };

/** Black-Scholes-Merton price and Greeks. At T ≤ 0 or σ ≤ 0: intrinsic value, step delta, other Greeks 0. */
export function bsm(o: PriceIn): FullGreeks {
  const { right, S, K, T, sigma } = o;
  const r = o.r ?? 0;
  const q = o.q ?? 0;
  const call = right === 'call';
  if (!(T > 0) || !(sigma > 0) || !(S > 0) || !(K > 0)) {
    const intrinsic = Math.max(0, call ? S - K : K - S);
    return { ...ZERO, price: intrinsic, delta: call ? (S > K ? 1 : 0) : S < K ? -1 : 0 };
  }
  const sqT = Math.sqrt(T);
  const vs = sigma * sqT;
  const d1 = (Math.log(S / K) + (r - q + 0.5 * sigma * sigma) * T) / vs;
  const d2 = d1 - vs;
  const dq = Math.exp(-q * T);
  const dr = Math.exp(-r * T);
  const pdf = normPdf(d1);
  const Nd1 = normCdf(d1);
  const Nd2 = normCdf(d2);
  const price = call ? S * dq * Nd1 - K * dr * Nd2 : K * dr * normCdf(-d2) - S * dq * normCdf(-d1);
  const delta = call ? dq * Nd1 : dq * (Nd1 - 1);
  const gamma = (dq * pdf) / (S * vs);
  const vegaRaw = S * dq * pdf * sqT;
  const decay = (-S * dq * pdf * sigma) / (2 * sqT);
  const thetaYear = call ? decay - r * K * dr * Nd2 + q * S * dq * Nd1 : decay + r * K * dr * normCdf(-d2) - q * S * dq * normCdf(-d1);
  const rhoRaw = call ? K * T * dr * Nd2 : -K * T * dr * normCdf(-d2);
  const vannaRaw = (-dq * pdf * d2) / sigma;
  // Charm = −∂Δ/∂T (delta change as one year passes); per day below.
  const charmCore = dq * pdf * ((2 * (r - q) * T - d2 * vs) / (2 * T * vs));
  const charmYear = call ? q * dq * Nd1 - charmCore : -q * dq * normCdf(-d1) - charmCore;
  const vommaRaw = (vegaRaw * d1 * d2) / sigma;
  return {
    price,
    delta,
    gamma,
    theta: thetaYear / 365,
    vega: vegaRaw / 100,
    rho: rhoRaw / 100,
    vanna: vannaRaw / 100,
    charm: charmYear / 365,
    vomma: vommaRaw / 10_000,
    d1,
    d2,
  };
}

// ── American exercise: Barone-Adesi-Whaley ────────────────────────────────────

function bawQ(call: boolean, T: number, sigma: number, r: number, q: number, perpetual = false): number {
  const s2 = sigma * sigma;
  const M = (2 * r) / s2;
  const N = (2 * (r - q)) / s2;
  const Kk = perpetual ? 1 : 1 - Math.exp(-r * T);
  const root = Math.sqrt((N - 1) ** 2 + (4 * M) / Kk);
  return call ? (-(N - 1) + root) / 2 : (-(N - 1) - root) / 2;
}

/** Critical price S* (Newton iteration on the BAW boundary condition). */
function bawCritical(right: Right, K: number, T: number, sigma: number, r: number, q: number): number {
  const call = right === 'call';
  const qq = bawQ(call, T, sigma, r, q);
  const qInf = bawQ(call, T, sigma, r, q, true);
  const sInf = K / (1 - 1 / qInf);
  const sq = sigma * Math.sqrt(T);
  const h = call ? -((r - q) * T + 2 * sq) * (K / (sInf - K)) : ((r - q) * T - 2 * sq) * (K / (K - sInf));
  let Si = call ? K + (sInf - K) * (1 - Math.exp(h)) : sInf + (K - sInf) * Math.exp(h);
  const dq = Math.exp(-q * T);
  for (let i = 0; i < 200; i++) {
    const e = bsm({ right, S: Si, K, T, sigma, r, q });
    const n1 = normCdf(call ? e.d1 : -e.d1);
    const lhs = call ? Si - K : K - Si;
    const rhs = call ? e.price + ((1 - dq * n1) * Si) / qq : e.price - ((1 - dq * n1) * Si) / qq;
    if (Math.abs(lhs - rhs) / K < 1e-8) return Si;
    const pd = (dq * normPdf(e.d1)) / sq;
    const slope = call ? dq * n1 * (1 - 1 / qq) + (1 - pd) / qq : -dq * n1 * (1 - 1 / qq) - (1 + pd) / qq;
    const next = call ? (K + rhs - slope * Si) / (1 - slope) : (K - rhs + slope * Si) / (1 + slope);
    if (!Number.isFinite(next) || next <= 0) break;
    Si = next;
  }
  return Si;
}

/**
 * American option value (Barone-Adesi-Whaley). Calls with q ≤ 0 are never exercised early (= European), nor puts
 * with r ≤ 0. Returns {price, earlyPremium, boundary}; boundary is the critical stock price past which immediate
 * exercise is optimal.
 */
export function american(o: PriceIn): { price: number; earlyPremium: number; boundary?: number } {
  const r = o.r ?? 0;
  const q = o.q ?? 0;
  const eu = bsm(o);
  const { right, S, K, T, sigma } = o;
  if (!(T > 0) || !(sigma > 0)) return { price: eu.price, earlyPremium: 0 };
  if ((right === 'call' && q <= 0) || (right === 'put' && r <= 0)) return { price: eu.price, earlyPremium: 0 };
  const call = right === 'call';
  const qq = bawQ(call, T, sigma, r, q);
  const Sx = bawCritical(right, K, T, sigma, r, q);
  if (!(Sx > 0) || !Number.isFinite(Sx)) return { price: eu.price, earlyPremium: 0 };
  const ex = bsm({ right, S: Sx, K, T, sigma, r, q });
  const dq = Math.exp(-q * T);
  let price: number;
  if (call) price = S >= Sx ? S - K : eu.price + (Sx / qq) * (1 - dq * normCdf(ex.d1)) * (S / Sx) ** qq;
  else price = S <= Sx ? K - S : eu.price - (Sx / qq) * (1 - dq * normCdf(-ex.d1)) * (S / Sx) ** qq;
  price = Math.max(price, eu.price, call ? S - K : K - S);
  return { price, earlyPremium: Math.max(0, price - eu.price), boundary: Sx };
}

// ── Implied volatility ─────────────────────────────────────────────────────────

/**
 * Implied vol (European BSM) for `premium`; undefined when the premium is below the discounted intrinsic value or
 * at/above the upper bound, or the contract has expired. Result in [0.005, 5].
 */
export function impliedVol(premium: number, o: Omit<PriceIn, 'sigma'>): number | undefined {
  const { right, S, K, T } = o;
  const r = o.r ?? 0;
  const q = o.q ?? 0;
  if (!(premium > 0) || !(T > 0) || !(S > 0) || !(K > 0)) return undefined;
  const dq = Math.exp(-q * T);
  const dr = Math.exp(-r * T);
  const lower = Math.max(0, right === 'call' ? S * dq - K * dr : K * dr - S * dq);
  const upper = right === 'call' ? S * dq : K * dr;
  if (premium < lower - 1e-9 || premium >= upper) return undefined;
  const px = (v: number) => bsm({ right, S, K, T, sigma: v, r, q });
  let lo = 0.005;
  let hi = 5;
  if (px(lo).price - premium >= 0) return lo;
  if (px(hi).price - premium < 0) return undefined;
  // Brenner-Subrahmanyam seed, then Newton with bisection safeguards.
  let v = Math.min(hi, Math.max(lo, Math.sqrt((2 * Math.PI) / T) * (premium / S)));
  for (let i = 0; i < 80; i++) {
    const g = px(v);
    const diff = g.price - premium;
    if (Math.abs(diff) < Math.max(1e-13, 1e-10 * premium)) return v;
    if (diff > 0) hi = v;
    else lo = v;
    const vega = g.vega * 100;
    let nv = vega > 1e-10 ? v - diff / vega : (lo + hi) / 2;
    if (!(nv > lo && nv < hi)) nv = (lo + hi) / 2;
    if (Math.abs(nv - v) < 1e-10) return nv;
    v = nv;
  }
  return v;
}

// ── Probabilities ───────────────────────────────────────────────────────────

/** Risk-neutral P(S_T > K) under the lognormal with drift r − q. */
export function probAbove(S: number, K: number, T: number, sigma: number, r = 0, q = 0): number {
  if (!(K > 0)) return 1;
  if (!(T > 0) || !(sigma > 0)) return S > K ? 1 : 0;
  const d2 = (Math.log(S / K) + (r - q - 0.5 * sigma * sigma) * T) / (sigma * Math.sqrt(T));
  return normCdf(d2);
}

/** P(lo < S_T < hi). */
export function probBetween(S: number, lo: number, hi: number, T: number, sigma: number, r = 0, q = 0): number {
  if (hi <= lo) return 0;
  return Math.max(0, probAbove(S, lo, T, sigma, r, q) - probAbove(S, hi, T, sigma, r, q));
}

/** P(price touches K before expiry) ≈ 2 × P(finishing beyond K), capped at 1 (reflection principle). */
export function probTouch(S: number, K: number, T: number, sigma: number, r = 0, q = 0): number {
  if (S === K) return 1;
  const pBeyond = K > S ? probAbove(S, K, T, sigma, r, q) : 1 - probAbove(S, K, T, sigma, r, q);
  return Math.min(1, 2 * pBeyond);
}

/** One-standard-deviation expected move ±S·σ·√T. */
export function expectedMove(S: number, sigma: number, T: number): number {
  return S > 0 && sigma > 0 && T > 0 ? S * sigma * Math.sqrt(T) : 0;
}

/** Years from `now` to `expiry` (ms), floored at 1 minute so near-expiry maths stays finite. */
export function yearsBetween(now: number, expiry: number): number {
  return Math.max(60_000, expiry - now) / YEAR_MS;
}
