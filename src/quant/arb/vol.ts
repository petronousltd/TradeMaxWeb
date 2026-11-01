import { blackScholes, OptionQuote } from '../../analysis/options';
import { interp, mean, rollingZ, stdev, YEAR_MS } from './stats';

/**
 * Options & volatility analytics (pure). Conventions: r = q = 0 (Deribit options are priced on the expiry's
 * forward), vols as fractions, call delta from Black-Scholes on the forward with each option's own IV.
 * Put delta = call delta − 1, so the 25Δ put sits at call delta 0.75.
 */

export interface SmilePoint {
  strike: number;
  /** ln(K / F). */
  k: number;
  iv: number;
  /** Black-Scholes call delta at this strike (0..1, decreasing in K). */
  callDelta: number;
  /** OTM option used (put below the forward, call at/above). */
  type: 'call' | 'put';
  /** Mark price, USD. */
  priceUsd: number;
}

export interface Smile {
  expiry: number;
  /** Years to expiry. */
  T: number;
  forward: number;
  points: SmilePoint[];
}

/** Builds one smile per expiry from OTM quotes (puts below the forward, calls at/above), sorted by strike. */
export function buildSmiles(options: readonly OptionQuote[], now: number, minDays = 0.5): Smile[] {
  const byExp = new Map<number, OptionQuote[]>();
  for (const o of options) {
    if (o.expiry - now < minDays * 86_400_000 || !(o.iv > 0) || !(o.underlying > 0)) continue;
    let a = byExp.get(o.expiry);
    if (!a) byExp.set(o.expiry, (a = []));
    a.push(o);
  }
  const out: Smile[] = [];
  for (const [expiry, qs] of byExp) {
    const forward = mean(qs.map((q) => q.underlying));
    const T = (expiry - now) / YEAR_MS;
    const points: SmilePoint[] = [];
    for (const q of qs) {
      const otm = q.strike < forward ? 'put' : 'call';
      if (q.type !== otm) continue;
      const callDelta = blackScholes({ type: 'call', S: forward, K: q.strike, T, sigma: q.iv }).delta;
      points.push({ strike: q.strike, k: Math.log(q.strike / forward), iv: q.iv, callDelta, type: otm, priceUsd: q.markUsd });
    }
    points.sort((a, b) => a.strike - b.strike);
    if (points.length >= 3) out.push({ expiry, T, forward, points });
  }
  return out.sort((a, b) => a.expiry - b.expiry);
}

/** IV at log-moneyness k (linear in k, flat extrapolation). */
export function ivAtK(s: Smile, k: number): number {
  return interp(s.points.map((p) => [p.k, p.iv] as const), k);
}

/** ATM-forward IV (k = 0). */
export const atmIv = (s: Smile): number => ivAtK(s, 0);

/** IV at a call delta (0..1) by interpolating IV against delta across strikes. */
export function ivAtCallDelta(s: Smile, callDelta: number): number {
  const pts = s.points.map((p) => [p.callDelta, p.iv] as const).sort((a, b) => a[0] - b[0]);
  return interp(pts, callDelta);
}

export interface SkewStats {
  expiry: number;
  T: number;
  days: number;
  forward: number;
  atm: number;
  call25: number;
  put25: number;
  /** 25Δ risk reversal: IV(25Δ call) − IV(25Δ put). Negative = puts richer (downside skew). */
  rr25: number;
  /** 25Δ butterfly: (IV25C + IV25P)/2 − ATM. Positive = convex smile (fat tails priced). */
  bf25: number;
}

export function skewStats(s: Smile): SkewStats {
  const atm = atmIv(s);
  const call25 = ivAtCallDelta(s, 0.25);
  const put25 = ivAtCallDelta(s, 0.75);
  return { expiry: s.expiry, T: s.T, days: s.T * 365, forward: s.forward, atm, call25, put25, rr25: call25 - put25, bf25: (call25 + put25) / 2 - atm };
}

/** Delta buckets used for the surface grid (call delta). 0.75/0.9 are the 25Δ/10Δ puts. */
export const SURFACE_DELTAS = [0.1, 0.25, 0.4, 0.5, 0.6, 0.75, 0.9] as const;

/** Expiry × delta IV grid (rows = expiries). */
export function ivSurface(smiles: readonly Smile[], deltas: readonly number[] = SURFACE_DELTAS): Array<{ expiry: number; days: number; ivs: number[] }> {
  return smiles.map((s) => ({ expiry: s.expiry, days: s.T * 365, ivs: deltas.map((d) => ivAtCallDelta(s, d)) }));
}

// ── Realised volatility ─────────────────────────────────────────────────────

/** Close-to-close realised vol: sample std of log returns × √(periods per year). */
export function closeToCloseVol(closes: readonly number[], periodsPerYear: number): number {
  const r: number[] = [];
  for (let i = 1; i < closes.length; i++) if (closes[i] > 0 && closes[i - 1] > 0) r.push(Math.log(closes[i] / closes[i - 1]));
  return stdev(r) * Math.sqrt(periodsPerYear);
}

/** Parkinson high-low vol: √( Σ ln(H/L)² / (4 n ln 2) × periods per year ). */
export function parkinsonVol(highs: readonly number[], lows: readonly number[], periodsPerYear: number): number {
  let s = 0;
  let n = 0;
  for (let i = 0; i < Math.min(highs.length, lows.length); i++)
    if (highs[i] > 0 && lows[i] > 0) {
      const x = Math.log(highs[i] / lows[i]);
      s += x * x;
      n++;
    }
  return n ? Math.sqrt((s / (4 * n * Math.LN2)) * periodsPerYear) : NaN;
}

export interface Bar {
  t: number;
  o: number;
  h: number;
  l: number;
  c: number;
}

export interface VrpPoint {
  t: number;
  /** Implied (DVOL or ATM IV), fraction. */
  iv: number;
  /** Trailing close-to-close realised vol, fraction. */
  rvCc: number;
  /** Trailing Parkinson realised vol, fraction. */
  rvPk: number;
  /** iv − rvCc. */
  vrp: number;
  /** Rolling z-score of vrp. */
  z: number;
}

/**
 * Volatility risk premium history from daily bars and a daily implied series (matched by day).
 * RV is trailing over `window` days (backward-looking, as a forecast proxy). z-score over `zWindow` points.
 */
export function vrpSeries(bars: readonly Bar[], implied: ReadonlyArray<readonly [number, number]>, window = 30, zWindow = 60, periodsPerYear = 365): VrpPoint[] {
  const day = (t: number) => Math.floor(t / 86_400_000);
  const iv = new Map(implied.map(([t, v]) => [day(t), v]));
  const pts: Omit<VrpPoint, 'z'>[] = [];
  for (let i = window; i < bars.length; i++) {
    const v = iv.get(day(bars[i].t));
    if (v === undefined) continue;
    const win = bars.slice(i - window, i + 1);
    const rvCc = closeToCloseVol(win.map((b) => b.c), periodsPerYear);
    const rvPk = parkinsonVol(win.slice(1).map((b) => b.h), win.slice(1).map((b) => b.l), periodsPerYear);
    pts.push({ t: bars[i].t, iv: v, rvCc, rvPk, vrp: v - rvCc });
  }
  const z = rollingZ(pts.map((p) => p.vrp), Math.min(zWindow, Math.max(5, pts.length)));
  return pts.map((p, i) => ({ ...p, z: z[i] }));
}

// ── Variance swap ────────────────────────────────────────────────────────────

export interface StrikePrice {
  strike: number;
  call?: number;
  put?: number;
}

/**
 * Variance-swap fair strike by discrete log-contract replication (Demeterfi-Derman-Kamal-Zou, r = 0):
 *   σ²_K = (2/T) Σ_i (ΔK_i / K_i²) Q(K_i) − (1/T) (F/K₀ − 1)²
 * K₀ = highest strike ≤ F; Q = put below K₀, call above, (put + call)/2 at K₀; ΔK_i = (K_{i+1} − K_{i−1})/2
 * (one-sided at the ends). Returns variance and vol (fractions). Truncation of the strike range biases low.
 */
export function varianceSwapStrike(strikes: readonly StrikePrice[], forward: number, T: number): { variance: number; vol: number; k0: number; used: number } {
  const ks = [...strikes].filter((s) => s.strike > 0).sort((a, b) => a.strike - b.strike);
  if (ks.length < 3 || !(T > 0)) return { variance: NaN, vol: NaN, k0: NaN, used: 0 };
  let i0 = 0;
  for (let i = 0; i < ks.length; i++) if (ks[i].strike <= forward) i0 = i;
  const k0 = ks[i0].strike;
  let sum = 0;
  let used = 0;
  for (let i = 0; i < ks.length; i++) {
    const K = ks[i].strike;
    const dK = i === 0 ? ks[1].strike - K : i === ks.length - 1 ? K - ks[i - 1].strike : (ks[i + 1].strike - ks[i - 1].strike) / 2;
    let q: number | undefined;
    if (i < i0) q = ks[i].put;
    else if (i > i0) q = ks[i].call;
    else q = ks[i].put !== undefined && ks[i].call !== undefined ? (ks[i].put! + ks[i].call!) / 2 : ks[i].put ?? ks[i].call;
    if (q === undefined || !Number.isFinite(q)) continue;
    sum += (dK / (K * K)) * q;
    used++;
  }
  const variance = (2 / T) * sum - (1 / T) * (forward / k0 - 1) ** 2;
  return { variance, vol: variance > 0 ? Math.sqrt(variance) : NaN, k0, used };
}

/** Variance-swap strike from one expiry's chain quotes (USD marks). */
export function varianceSwapFromChain(options: readonly OptionQuote[], expiry: number, now: number): { variance: number; vol: number; k0: number; used: number; forward: number; T: number } {
  const sel = options.filter((o) => o.expiry === expiry);
  const forward = mean(sel.map((o) => o.underlying));
  const T = (expiry - now) / YEAR_MS;
  const m = new Map<number, StrikePrice>();
  for (const o of sel) {
    let r = m.get(o.strike);
    if (!r) m.set(o.strike, (r = { strike: o.strike }));
    r[o.type] = o.markUsd;
  }
  return { ...varianceSwapStrike([...m.values()], forward, T), forward, T };
}

// ── Correlation proxy, tail hedges, calendars ───────────────────────────────

/**
 * PROXY implied correlation between BTC and ETH: ρ ≈ (σ_B² + σ_E² − σ_X²) / (2 σ_B σ_E), where σ_B, σ_E are implied
 * (ATM, same tenor) and σ_X is the vol of the ETH/BTC cross. No ETH/BTC options are listed, so σ_X is REALISED —
 * this mixes implied and realised vol and is a proxy only. `clamped` flags values outside [−1, 1].
 */
export function impliedCorrelationProxy(ivA: number, ivB: number, crossVol: number): { rho: number; clamped: boolean } {
  const raw = (ivA * ivA + ivB * ivB - crossVol * crossVol) / (2 * ivA * ivB);
  return { rho: Math.max(-1, Math.min(1, raw)), clamped: raw > 1 || raw < -1 };
}

export interface TailHedgeRow {
  expiry: number;
  days: number;
  otmPct: number;
  strike: number;
  iv: number;
  /** Put premium, USD per 1 coin of notional. */
  premium: number;
  /** Premium as % of spot notional. */
  costPct: number;
  /** costPct ÷ T (annualised carry of rolling the hedge). */
  annualPct: number;
}

/** Cost of OTM puts at S × (1 − x) for each smile and OTM level (BS on the forward with smile-interpolated IV). */
export function tailHedgeTable(smiles: readonly Smile[], spot: number, otm: readonly number[] = [0.05, 0.1, 0.15, 0.2]): TailHedgeRow[] {
  const out: TailHedgeRow[] = [];
  for (const s of smiles)
    for (const x of otm) {
      const strike = spot * (1 - x);
      const iv = ivAtK(s, Math.log(strike / s.forward));
      const premium = blackScholes({ type: 'put', S: s.forward, K: strike, T: s.T, sigma: iv }).price;
      const costPct = (premium / spot) * 100;
      out.push({ expiry: s.expiry, days: s.T * 365, otmPct: x * 100, strike, iv, premium, costPct, annualPct: costPct / s.T });
    }
  return out;
}

/** Forward vol between two expiries: √((σ₂²T₂ − σ₁²T₁) / (T₂ − T₁)); NaN when total variance decreases (arbitrage). */
export function forwardVol(iv1: number, T1: number, iv2: number, T2: number): number {
  const v = (iv2 * iv2 * T2 - iv1 * iv1 * T1) / (T2 - T1);
  return T2 > T1 && v > 0 ? Math.sqrt(v) : NaN;
}

export interface IvCalendar {
  near: SkewStats;
  far: SkewStats;
  /** far ATM − near ATM (vol points as fraction). */
  ivSpread: number;
  forwardVol: number;
  /** Long far / short near ATM-forward(near) call: debit, USD per coin. */
  debit: number;
  /** Net vega per 1 vol point (both legs shifted equally). */
  netVega: number;
  /** Net theta per day. */
  netTheta: number;
}

/** ATM calendar spreads between consecutive expiries (strike = near forward). */
export function ivCalendars(smiles: readonly Smile[]): IvCalendar[] {
  const out: IvCalendar[] = [];
  for (let i = 1; i < smiles.length; i++) {
    const a = smiles[i - 1];
    const b = smiles[i];
    const sa = skewStats(a);
    const sb = skewStats(b);
    const K = a.forward;
    const ivFar = ivAtK(b, Math.log(K / b.forward));
    const near = blackScholes({ type: 'call', S: a.forward, K, T: a.T, sigma: sa.atm });
    const far = blackScholes({ type: 'call', S: b.forward, K, T: b.T, sigma: ivFar });
    out.push({ near: sa, far: sb, ivSpread: sb.atm - sa.atm, forwardVol: forwardVol(sa.atm, a.T, sb.atm, b.T), debit: far.price - near.price, netVega: far.vega - near.vega, netTheta: far.theta - near.theta });
  }
  return out;
}
