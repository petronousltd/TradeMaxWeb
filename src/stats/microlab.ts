/**
 * Microstructure Lab — the no-chart toolkit of López de Prado, "Advances in High Frequency Strategies" (2011),
 * as pure functions over bars, volume buckets and tape prints. Everything returns numbers and tables.
 *
 *  Ch. I    Bulk Volume Classification, equal-volume buckets, VPIN and its CDF
 *  Ch. II   VAR(1) of |r| and log VPIN: eigenvalues → stable / steady / explosive
 *  Ch. III  crash-risk score (VPIN CDF, VPIN slope, VAR regime, range widening)
 *  Ch. VI   OU half-life, z-score with Hurst + ADF filters
 *  Ch. VII  Sharpe, non-normal standard error, PSR, MinTRL
 *  Risk     Kelly (capped), vol targeting, VaR / CVaR (historical, parametric, Cornish-Fisher)
 *  Flow     who is trading: block / institutional / mid / retail tiers from tape print sizes
 *  Engine   per-model signals (−1 / 0 / +1), PSR weights, net score, vetoes, the decision row
 *
 * All thresholds live in ML_DEFAULTS (the prompt's config.yaml). No look-ahead: a signal at bucket i uses data up to
 * bucket i and is scored on the return of bucket i + 1.
 */
import { normCdf } from '../report/metrics';
import { normInv } from '../report/optimizer';
import { benfordDistance, blockEntropy, burstRatio, isRoundSize, kyleLambda, runsZ, signPersistence } from '../indicators/quantumFlow';
import { adfTest, halfLife, hurst, mackinnonCrit, mean, multiOls, std } from '../quant/stats';

// ── Config (the prompt's config.yaml) ───────────────────────────────────────

export interface MlConfig {
  /** Buckets per day (V = average daily volume ÷ this). */
  bucketsPerDay: number;
  /** VPIN window, buckets. */
  vpinN: number;
  /** BVC CDF: 'normal' or Student-t with `tDf` degrees of freedom. */
  bvcDist: 'normal' | 't';
  tDf: number;
  /** VPIN CDF alert levels. */
  alerts: [number, number, number];
  /** z-score window (buckets), Hurst window. */
  zWindow: number;
  hurstWindow: number;
  /** VAR(1) window and the |λ| band counted as "steady" (unit root). */
  varWindow: number;
  steadyBand: number;
  /** Rolling OFI window (buckets). */
  ofiWindow: number;
  /** Momentum lookbacks in daily bars (1 / 3 / 6 / 12 months). */
  momLookbacks: [number, number, number, number];
  /** Stop k × σ_bucket, Kelly cap, risk per trade (fraction of equity). */
  stopK: number;
  kellyCap: number;
  riskPct: number;
  /** Equity for sizing ($) and $ per point of the instrument. */
  equity: number;
  pointValue: number;
  /** Final side thresholds on the net score. */
  netLong: number;
  netShort: number;
  /** Share of the sample used to weight the models (the rest is the out-of-sample test). */
  trainShare: number;
  /** Size tiers of the tape: block ≥ p(blockPct), institutional ≥ p(instPct), retail ≤ p(retailPct). */
  blockPct: number;
  instPct: number;
  retailPct: number;
}

export const ML_DEFAULTS: MlConfig = {
  bucketsPerDay: 50,
  vpinN: 50,
  bvcDist: 'normal',
  tDf: 4,
  alerts: [0.8, 0.9, 0.95],
  zWindow: 100,
  hurstWindow: 500,
  varWindow: 500,
  steadyBand: 0.02,
  ofiWindow: 10,
  momLookbacks: [21, 63, 126, 252],
  stopK: 2,
  kellyCap: 0.25,
  riskPct: 0.01,
  equity: 100_000,
  pointValue: 1,
  netLong: 0.5,
  netShort: -0.5,
  trainShare: 0.6,
  blockPct: 0.99,
  instPct: 0.9,
  retailPct: 0.5,
};

// ── Inputs ──────────────────────────────────────────────────────────────────

/** A time bar. `buy` = exact aggressive buy volume when the source has it (footprint); else BVC estimates it. */
export interface MlBar {
  t: number;
  o: number;
  h: number;
  l: number;
  c: number;
  v: number;
  buy?: number;
}

export interface Bucket {
  i: number;
  tStart: number;
  tEnd: number;
  /** Price at the close of the bucket, high / low inside it. */
  close: number;
  high: number;
  low: number;
  v: number;
  vBuy: number;
  vSell: number;
  /** Close-to-close change from the previous bucket. */
  dP: number;
  method: 'exact' | 'bvc';
}

// ── Small maths ─────────────────────────────────────────────────────────────

const clamp = (x: number, a: number, b: number) => Math.max(a, Math.min(b, x));

/** Student-t CDF (regularised incomplete beta via continued fraction). */
export function tCdf(t: number, df: number): number {
  const x = df / (df + t * t);
  const ib = incBeta(x, df / 2, 0.5);
  return t >= 0 ? 1 - ib / 2 : ib / 2;
}
function lnGamma(z: number): number {
  const g = [76.18009172947146, -86.50532032941677, 24.01409824083091, -1.231739572450155, 0.1208650973866179e-2, -0.5395239384953e-5];
  let y = z;
  let tmp = z + 5.5;
  tmp -= (z + 0.5) * Math.log(tmp);
  let ser = 1.000000000190015;
  for (const c of g) ser += c / ++y;
  return -tmp + Math.log((2.5066282746310005 * ser) / z);
}
function betaCf(x: number, a: number, b: number): number {
  const tiny = 1e-30;
  let c = 1;
  let d = 1 - ((a + b) * x) / (a + 1);
  d = 1 / (Math.abs(d) < tiny ? tiny : d);
  let h = d;
  for (let m = 1; m <= 300; m++) {
    const m2 = 2 * m;
    let an = (m * (b - m) * x) / ((a + m2 - 1) * (a + m2));
    d = 1 + an * d;
    d = 1 / (Math.abs(d) < tiny ? tiny : d);
    c = 1 + an / c;
    c = Math.abs(c) < tiny ? tiny : c;
    h *= d * c;
    an = (-(a + m) * (a + b + m) * x) / ((a + m2) * (a + m2 + 1));
    d = 1 + an * d;
    d = 1 / (Math.abs(d) < tiny ? tiny : d);
    c = 1 + an / c;
    c = Math.abs(c) < tiny ? tiny : c;
    const del = d * c;
    h *= del;
    if (Math.abs(del - 1) < 1e-12) break;
  }
  return h;
}
function incBeta(x: number, a: number, b: number): number {
  if (x <= 0) return 0;
  if (x >= 1) return 1;
  const bt = Math.exp(lnGamma(a + b) - lnGamma(a) - lnGamma(b) + a * Math.log(x) + b * Math.log(1 - x));
  return x < (a + 1) / (a + b + 2) ? (bt * betaCf(x, a, b)) / a : 1 - (bt * betaCf(1 - x, b, a)) / b;
}

/** Mean, sample SD, skewness and raw kurtosis (normal = 3). */
export function moments(x: readonly number[]): { mean: number; sd: number; skew: number; kurt: number } {
  const n = x.length;
  const m = mean(x as number[]);
  let m2 = 0;
  let m3 = 0;
  let m4 = 0;
  for (const v of x) {
    const d = v - m;
    m2 += d * d;
    m3 += d * d * d;
    m4 += d * d * d * d;
  }
  m2 /= n;
  m3 /= n;
  m4 /= n;
  return { mean: m, sd: Math.sqrt((m2 * n) / Math.max(1, n - 1)), skew: m2 > 0 ? m3 / m2 ** 1.5 : 0, kurt: m2 > 0 ? m4 / (m2 * m2) : 3 };
}

/** Jarque-Bera normality test (statistic, p-value from χ²(2) = exp(−JB/2)). */
export function jarqueBera(x: readonly number[]): { jb: number; p: number; skew: number; kurt: number } {
  const { skew, kurt } = moments(x);
  const jb = (x.length / 6) * (skew * skew + (kurt - 3) ** 2 / 4);
  return { jb, p: Math.exp(-jb / 2), skew, kurt };
}

// ── Ch. I: classification, buckets, VPIN ───────────────────────────────────

/** Tick rule: +1 if the price rose, −1 if it fell, the previous label when unchanged. */
export function tickRule(prices: readonly number[]): Array<1 | -1> {
  const out: Array<1 | -1> = [];
  let last: 1 | -1 = 1;
  for (let i = 0; i < prices.length; i++) {
    if (i > 0 && prices[i] > prices[i - 1]) last = 1;
    else if (i > 0 && prices[i] < prices[i - 1]) last = -1;
    out.push(last);
  }
  return out;
}

/** Bulk Volume Classification: the buy share of a bar's volume = F(ΔP / σ_ΔP). */
export function bvcBuyShare(dP: number, sigma: number, cfg: Pick<MlConfig, 'bvcDist' | 'tDf'> = ML_DEFAULTS): number {
  if (!(sigma > 0)) return 0.5;
  const z = dP / sigma;
  return cfg.bvcDist === 't' ? tCdf(z, cfg.tDf) : normCdf(z);
}

/**
 * Equal-volume buckets of size V. A bar that overflows a bucket is split across buckets in proportion to its volume
 * (its buy share carried with it). Bars with an exact `buy` use it; the rest are classified by BVC.
 */
export function volumeBuckets(bars: readonly MlBar[], V: number, cfg: Pick<MlConfig, 'bvcDist' | 'tDf'> = ML_DEFAULTS): Bucket[] {
  const out: Bucket[] = [];
  if (!(V > 0) || bars.length < 2) return out;
  const sigma = std(bars.slice(1).map((b, k) => b.c - bars[k].c));
  let cur: Bucket | undefined;
  let prevClose = bars[0].o;
  for (let k = 0; k < bars.length; k++) {
    const b = bars[k];
    if (!(b.v > 0)) continue;
    const exact = b.buy !== undefined && Number.isFinite(b.buy);
    const share = exact ? clamp(b.buy! / b.v, 0, 1) : bvcBuyShare(k ? b.c - bars[k - 1].c : b.c - b.o, sigma, cfg);
    let left = b.v;
    while (left > 1e-12) {
      if (!cur) cur = { i: out.length, tStart: b.t, tEnd: b.t, close: b.c, high: b.h, low: b.l, v: 0, vBuy: 0, vSell: 0, dP: 0, method: exact ? 'exact' : 'bvc' };
      const take = Math.min(left, V - cur.v);
      cur.v += take;
      cur.vBuy += take * share;
      cur.vSell += take * (1 - share);
      cur.tEnd = b.t;
      cur.close = b.c;
      cur.high = Math.max(cur.high, b.h);
      cur.low = Math.min(cur.low, b.l);
      if (!exact) cur.method = 'bvc';
      left -= take;
      if (cur.v >= V - 1e-9) {
        cur.dP = cur.close - prevClose;
        prevClose = cur.close;
        out.push(cur);
        cur = undefined;
      }
    }
  }
  return out;
}

/** VPIN_τ = Σ|V_S − V_B| over the last n buckets ÷ (n·V). NaN until n buckets exist. */
export function vpinSeries(buckets: readonly Bucket[], n: number): number[] {
  const out: number[] = [];
  let sumImb = 0;
  let sumV = 0;
  for (let i = 0; i < buckets.length; i++) {
    sumImb += Math.abs(buckets[i].vSell - buckets[i].vBuy);
    sumV += buckets[i].v;
    if (i >= n) {
      sumImb -= Math.abs(buckets[i - n].vSell - buckets[i - n].vBuy);
      sumV -= buckets[i - n].v;
    }
    out.push(i >= n - 1 && sumV > 0 ? sumImb / sumV : NaN);
  }
  return out;
}

/** Empirical CDF of each value against the values before it (no look-ahead); NaN until `minHist` values exist. */
export function expandingCdf(x: readonly number[], minHist = 20): number[] {
  const seen: number[] = [];
  return x.map((v) => {
    if (!Number.isFinite(v)) return NaN;
    let lo = 0;
    let hi = seen.length;
    while (lo < hi) {
      const m = (lo + hi) >> 1;
      if (seen[m] <= v) lo = m + 1;
      else hi = m;
    }
    const r = seen.length >= minHist ? lo / seen.length : NaN;
    seen.splice(lo, 0, v);
    return r;
  });
}

export const alertLevel = (cdf: number, a: MlConfig['alerts'] = ML_DEFAULTS.alerts): 0 | 1 | 2 | 3 => (cdf >= a[2] ? 3 : cdf >= a[1] ? 2 : cdf >= a[0] ? 1 : 0);

// ── Ch. II: VAR(1) toxicity → volatility ───────────────────────────────────

export interface VarSystem {
  a: [[number, number], [number, number]];
  eig: [number, number];
  /** Largest |λ|. */
  rho: number;
  regime: 'stable' | 'steady' | 'explosive';
  n: number;
}

/** y_t = c + A·y_{t−1} with y = (|r|, log VPIN). Eigenvalues of A decide the regime. */
export function varSystem(absR: readonly number[], logVpin: readonly number[], band = ML_DEFAULTS.steadyBand): VarSystem | undefined {
  const Y1: number[] = [];
  const Y2: number[] = [];
  const X: number[][] = [];
  for (let t = 1; t < absR.length; t++) {
    if (![absR[t], logVpin[t], absR[t - 1], logVpin[t - 1]].every(Number.isFinite)) continue;
    Y1.push(absR[t]);
    Y2.push(logVpin[t]);
    X.push([1, absR[t - 1], logVpin[t - 1]]);
  }
  if (X.length < 30) return undefined;
  const b1 = multiOls(Y1, X).b;
  const b2 = multiOls(Y2, X).b;
  const a: VarSystem['a'] = [
    [b1[1], b1[2]],
    [b2[1], b2[2]],
  ];
  return { a, ...eigRegime(a, band), n: X.length };
}

/** Eigenvalues of a 2×2 matrix and the regime of their largest modulus. */
export function eigRegime(a: VarSystem['a'], band = ML_DEFAULTS.steadyBand): Pick<VarSystem, 'eig' | 'rho' | 'regime'> {
  const tr = a[0][0] + a[1][1];
  const det = a[0][0] * a[1][1] - a[0][1] * a[1][0];
  const disc = (tr * tr) / 4 - det;
  const eig: [number, number] = disc >= 0 ? [tr / 2 + Math.sqrt(disc), tr / 2 - Math.sqrt(disc)] : [Math.sqrt(det), Math.sqrt(det)];
  const rho = Math.max(Math.abs(eig[0]), Math.abs(eig[1]));
  return { eig, rho, regime: rho < 1 - band ? 'stable' : rho <= 1 + band ? 'steady' : 'explosive' };
}

// ── Ch. VII: Sharpe, PSR, MinTRL ───────────────────────────────────────────

export interface SharpeStats {
  n: number;
  sr: number;
  srAnn: number;
  skew: number;
  kurt: number;
  seNormal: number;
  seNonNormal: number;
  ciLow: number;
  ciHigh: number;
  psr: number;
  minTrl: number;
}

/** Non-normality penalty term: 1 − γ3·SR + (γ4 − 1)/4·SR². */
export const srPenalty = (sr: number, skew: number, kurt: number): number => 1 - skew * sr + ((kurt - 1) / 4) * sr * sr;

/** PSR(SR*) = Φ[(SR − SR*)·√(n − 1) ÷ √(1 − γ3·SR + (γ4 − 1)/4·SR²)] (per-period SR). */
export function psr(sr: number, n: number, skew: number, kurt: number, srStar = 0): number {
  const pen = srPenalty(sr, skew, kurt);
  if (n < 2 || !(pen > 0)) return NaN;
  return normCdf(((sr - srStar) * Math.sqrt(n - 1)) / Math.sqrt(pen));
}

/** MinTRL = 1 + [1 − γ3·SR + (γ4 − 1)/4·SR²]·(Z_α ÷ (SR − SR*))² (observations). */
export function minTrl(sr: number, skew: number, kurt: number, srStar = 0, alpha = 0.05): number {
  if (!(sr > srStar)) return Infinity;
  const z = normInv(1 - alpha);
  return 1 + srPenalty(sr, skew, kurt) * (z / (sr - srStar)) ** 2;
}

export function sharpeStats(rets: readonly number[], periodsPerYear: number, srStar = 0): SharpeStats | undefined {
  const r = rets.filter(Number.isFinite);
  if (r.length < 5) return undefined;
  const m = moments(r);
  const sr = m.sd > 0 ? m.mean / m.sd : 0;
  const n = r.length;
  const seNormal = Math.sqrt((1 + 0.5 * sr * sr) / (n - 1));
  const seNonNormal = Math.sqrt(Math.max(0, srPenalty(sr, m.skew, m.kurt)) / (n - 1));
  return {
    n,
    sr,
    srAnn: sr * Math.sqrt(periodsPerYear),
    skew: m.skew,
    kurt: m.kurt,
    seNormal,
    seNonNormal,
    ciLow: sr - 1.959964 * seNonNormal,
    ciHigh: sr + 1.959964 * seNonNormal,
    psr: psr(sr, n, m.skew, m.kurt, srStar),
    minTrl: minTrl(sr, m.skew, m.kurt, srStar),
  };
}

// ── Risk ────────────────────────────────────────────────────────────────────

export interface RiskStats {
  sigma: number;
  kelly: number;
  kellyCapped: number;
  /** 95 % one-period VaR as a positive loss fraction. */
  var95: { hist: number; param: number; cf: number };
  cvar95: number;
}

/** Per-period returns → Kelly f* = μ/σ² (capped), 95 % VaR by three methods, historical CVaR. */
export function riskStats(rets: readonly number[], cap = ML_DEFAULTS.kellyCap): RiskStats | undefined {
  const r = rets.filter(Number.isFinite);
  if (r.length < 20) return undefined;
  const m = moments(r);
  const sorted = [...r].sort((a, b) => a - b);
  const k = Math.max(0, Math.ceil(0.05 * sorted.length) - 1);
  const tail = sorted.slice(0, k + 1);
  const z = normInv(0.05);
  const s = m.skew;
  const ex = m.kurt - 3;
  const zcf = z + ((z * z - 1) * s) / 6 + ((z ** 3 - 3 * z) * ex) / 24 - ((2 * z ** 3 - 5 * z) * s * s) / 36;
  const kelly = m.sd > 0 ? m.mean / (m.sd * m.sd) : 0;
  return {
    sigma: m.sd,
    kelly,
    kellyCapped: clamp(kelly, -cap, cap),
    var95: { hist: -sorted[k], param: -(m.mean + z * m.sd), cf: -(m.mean + zcf * m.sd) },
    cvar95: -mean(tail),
  };
}

// ── Flow by participant (tape) ─────────────────────────────────────────────

export interface Print {
  ts: number;
  side: 'buy' | 'sell';
  size: number;
  price: number;
  /** Price rows swept (> 1 = took several levels: urgent, usually institutional). */
  levels?: number;
}

export type Tier = 'block' | 'institutional' | 'mid' | 'retail';
export const TIER_LABEL: Record<Tier, string> = { block: 'Block / whale', institutional: 'Institutional', mid: 'Active traders', retail: 'Retail' };

export interface TierFlow {
  tier: Tier;
  minSize: number;
  count: number;
  buy: number;
  sell: number;
  net: number;
  /** Share of all volume. */
  share: number;
  /** Net ÷ (buy + sell), −1 … +1. */
  imbalance: number;
  vwapBuy: number;
  vwapSell: number;
  sweeps: number;
}

const pctOf = (sorted: readonly number[], p: number) => sorted[Math.min(sorted.length - 1, Math.max(0, Math.floor(p * sorted.length)))];

/** Splits the tape by print size percentile: block ≥ p99, institutional ≥ p90, retail ≤ median, the rest mid. */
export function flowByTier(prints: readonly Print[], cfg: Pick<MlConfig, 'blockPct' | 'instPct' | 'retailPct'> = ML_DEFAULTS): { tiers: TierFlow[]; cut: { block: number; inst: number; retail: number }; n: number } | undefined {
  const ps = prints.filter((p) => p.size > 0 && Number.isFinite(p.price));
  if (ps.length < 30) return undefined;
  const sizes = ps.map((p) => p.size).sort((a, b) => a - b);
  const cut = { block: pctOf(sizes, cfg.blockPct), inst: pctOf(sizes, cfg.instPct), retail: pctOf(sizes, cfg.retailPct) };
  const tierOf = (s: number): Tier => (s >= cut.block && cut.block > cut.inst ? 'block' : s >= cut.inst && cut.inst > cut.retail ? 'institutional' : s <= cut.retail ? 'retail' : 'mid');
  const acc = new Map<Tier, { count: number; buy: number; sell: number; pb: number; ps: number; sweeps: number }>();
  let total = 0;
  for (const p of ps) {
    const t = tierOf(p.size);
    const a = acc.get(t) ?? { count: 0, buy: 0, sell: 0, pb: 0, ps: 0, sweeps: 0 };
    a.count++;
    if (p.side === 'buy') {
      a.buy += p.size;
      a.pb += p.size * p.price;
    } else {
      a.sell += p.size;
      a.ps += p.size * p.price;
    }
    if ((p.levels ?? 1) > 1) a.sweeps++;
    acc.set(t, a);
    total += p.size;
  }
  const order: Tier[] = ['block', 'institutional', 'mid', 'retail'];
  const minOf: Record<Tier, number> = { block: cut.block, institutional: cut.inst, mid: cut.retail, retail: 0 };
  const tiers = order
    .filter((t) => acc.has(t))
    .map((t) => {
      const a = acc.get(t)!;
      const v = a.buy + a.sell;
      return { tier: t, minSize: minOf[t], count: a.count, buy: a.buy, sell: a.sell, net: a.buy - a.sell, share: total ? v / total : 0, imbalance: v ? (a.buy - a.sell) / v : 0, vwapBuy: a.buy ? a.pb / a.buy : NaN, vwapSell: a.sell ? a.ps / a.sell : NaN, sweeps: a.sweeps };
    });
  return { tiers, cut, n: ps.length };
}

// ── Momentum (daily) ────────────────────────────────────────────────────────

/** Signs of the 1/3/6/12-month returns and their sum (−4 … +4). */
export function momentumVote(dailyCloses: readonly number[], look: MlConfig['momLookbacks'] = ML_DEFAULTS.momLookbacks): { rets: Array<number | undefined>; vote: number; n: number } {
  const last = dailyCloses.at(-1);
  const rets = look.map((L) => (last !== undefined && dailyCloses.length > L ? last / dailyCloses[dailyCloses.length - 1 - L] - 1 : undefined));
  return { rets, vote: rets.reduce<number>((s, r) => s + (r === undefined ? 0 : Math.sign(r)), 0), n: rets.filter((r) => r !== undefined).length };
}

// ── The models and the decision ────────────────────────────────────────────

export type ModelId = 'toxMom' | 'vpinFade' | 'crash' | 'zRev' | 'ofi' | 'momentum';
export const MODEL_LABEL: Record<ModelId, string> = {
  toxMom: 'VPIN + OFI (toxicity momentum)',
  vpinFade: 'VPIN fade (liquidity provision)',
  crash: 'Crash monitor',
  zRev: 'Z-score mean reversion',
  ofi: 'OFI scalp',
  momentum: 'Time-series momentum (daily bias)',
};

/** Everything known at one bucket. */
export interface BucketState {
  i: number;
  t: number;
  close: number;
  vpin: number;
  cdf: number;
  cdfSlope: number;
  /** Buy share of the bucket. */
  buyShare: number;
  /** Rolling order-flow imbalance (Σ V_B − V_S over ofiWindow) and its z vs its own history. */
  ofi: number;
  ofiZ: number;
  z: number;
  zMean: number;
  /** One-bucket price σ (price units). */
  sigma: number;
  hurst: number;
  adfP: number;
  halfLife: number;
  regime: VarSystem['regime'] | 'n/a';
  crash: number;
  /** Bucket range ÷ its median (liquidity proxy: wider = thinner book). */
  rangeX: number;
}

export interface ModelSignal {
  id: ModelId;
  signal: -1 | 0 | 1;
  reason: string;
}

const f0 = (x: number) => (Number.isFinite(x) ? x.toFixed(0) : '–');
const f1 = (x: number) => (Number.isFinite(x) ? x.toFixed(1) : '–');
const f2 = (x: number) => (Number.isFinite(x) ? x.toFixed(2) : '–');

/** One bucket's model votes (the prompt's LONG / SHORT table). `mom` = the daily momentum vote. */
export function modelSignals(s: BucketState, prev: BucketState | undefined, lastBuyShares: readonly number[], mom: number): ModelSignal[] {
  const out: ModelSignal[] = [];
  const rising = prev ? s.cdf > prev.cdf : false;
  const allBuy = lastBuyShares.length >= 3 && lastBuyShares.every((b) => b > 0.5);
  const allSell = lastBuyShares.length >= 3 && lastBuyShares.every((b) => b < 0.5);
  // 1. Toxicity momentum: informed flow arriving (CDF > 0.70 and rising) and pushing one way.
  if (s.cdf > 0.7 && rising && allBuy && s.ofiZ > 1) out.push({ id: 'toxMom', signal: 1, reason: `VPIN CDF ${f2(s.cdf)} rising, buyers won 3 buckets, OFI +${f1(s.ofiZ)}σ` });
  else if (s.cdf > 0.7 && rising && allSell && s.ofiZ < -1) out.push({ id: 'toxMom', signal: -1, reason: `VPIN CDF ${f2(s.cdf)} rising, sellers won 3 buckets, OFI ${f1(s.ofiZ)}σ` });
  else out.push({ id: 'toxMom', signal: 0, reason: s.cdf > 0.7 ? 'toxic, but no one-sided run' : `VPIN CDF ${f2(s.cdf)} ≤ 0.70` });
  // 2. VPIN fade: benign flow, stretched price → provide liquidity.
  if (s.cdf < 0.3 && s.z < -2) out.push({ id: 'vpinFade', signal: 1, reason: `benign flow (CDF ${f2(s.cdf)}), z ${f1(s.z)}` });
  else if (s.cdf < 0.3 && s.z > 2) out.push({ id: 'vpinFade', signal: -1, reason: `benign flow (CDF ${f2(s.cdf)}), z +${f1(s.z)}` });
  else out.push({ id: 'vpinFade', signal: 0, reason: s.cdf >= 0.3 ? `flow not benign (CDF ${f2(s.cdf)})` : `z ${f1(s.z)} inside ±2` });
  // 4. Crash monitor.
  if (s.crash > 0.8 && s.cdfSlope > 0 && s.buyShare < 0.4) out.push({ id: 'crash', signal: -1, reason: `crash score ${f2(s.crash)}, toxicity rising, sellers ${f0((1 - s.buyShare) * 100)}%` });
  else if (s.crash < 0.3 && s.cdf < 0.5 && s.z < -3) out.push({ id: 'crash', signal: 1, reason: `capitulation: crash score ${f2(s.crash)}, z ${f1(s.z)}` });
  else out.push({ id: 'crash', signal: 0, reason: `crash score ${f2(s.crash)}` });
  // 12. Z-score mean reversion with Hurst / ADF / regime / toxicity filters.
  const mrOk = s.hurst < 0.45 && s.adfP < 0.05 && s.regime === 'stable' && s.cdf < 0.8;
  if (mrOk && s.z < -2) out.push({ id: 'zRev', signal: 1, reason: `z ${f1(s.z)}, H ${f2(s.hurst)}, ADF p ${f2(s.adfP)}` });
  else if (mrOk && s.z > 2) out.push({ id: 'zRev', signal: -1, reason: `z +${f1(s.z)}, H ${f2(s.hurst)}, ADF p ${f2(s.adfP)}` });
  else out.push({ id: 'zRev', signal: 0, reason: !mrOk ? `filters: H ${f2(s.hurst)} ${s.hurst < 0.45 ? '✓' : '✗'} · ADF p ${f2(s.adfP)} ${s.adfP < 0.05 ? '✓' : '✗'} · ${s.regime}` : `z ${f1(s.z)} inside ±2` });
  // 14. OFI scalp.
  if (s.ofiZ > 2 && s.cdf < 0.9 && s.rangeX <= 1.5) out.push({ id: 'ofi', signal: 1, reason: `OFI +${f1(s.ofiZ)}σ, liquidity normal` });
  else if (s.ofiZ < -2 && s.cdf < 0.9 && s.rangeX <= 1.5) out.push({ id: 'ofi', signal: -1, reason: `OFI ${f1(s.ofiZ)}σ, liquidity normal` });
  else out.push({ id: 'ofi', signal: 0, reason: `OFI ${s.ofiZ >= 0 ? '+' : ''}${f1(s.ofiZ)}σ` });
  // 13. Daily momentum vote (the bias).
  out.push({ id: 'momentum', signal: mom >= 3 ? 1 : mom <= -3 ? -1 : 0, reason: `vote ${mom >= 0 ? '+' : ''}${mom} of 4` });
  return out;
}

export interface ModelScore {
  id: ModelId;
  /** Active buckets in the training part and their per-bucket Sharpe / PSR. */
  n: number;
  sr: number;
  psr: number;
  /** Weight = PSR, 0 when PSR < 0.5 or fewer than 10 observations. */
  w: number;
  winRate: number;
}

export interface Decision {
  t: number;
  netScore: number;
  side: 'LONG' | 'SHORT' | 'FLAT';
  vetoes: string[];
  contributing: string[];
  entry: number;
  stop: number;
  target: number;
  /** Time stop in buckets and in minutes (average bucket duration). */
  timeStopBuckets: number;
  timeStopMin: number;
  size: number;
  sizeNote: string;
  reason: string;
}

export interface LabResult {
  bars: number;
  V: number;
  bucketsPerYear: number;
  avgBucketMin: number;
  method: 'exact' | 'bvc' | 'mixed';
  buckets: Bucket[];
  states: BucketState[];
  normality: Array<{ type: string; n: number; skew: number; kurt: number; jb: number; p: number }>;
  varSys?: VarSystem;
  models: ModelScore[];
  signals: ModelSignal[];
  decision?: Decision;
  momentum: ReturnType<typeof momentumVote>;
  /** Out-of-sample test of the net signal (the part after trainShare). */
  oos?: SharpeStats & { trades: number; maxDd: number; winRate: number; bars: number };
  risk?: RiskStats;
  /** Market state on three horizons: 20 buckets, 100 buckets, 20 days. */
  market: { short?: MarketState; medium?: MarketState; daily?: MarketState };
  notes: string[];
}

const median = (x: readonly number[]) => {
  const s = x.filter(Number.isFinite).sort((a, b) => a - b);
  return s.length ? s[s.length >> 1] : NaN;
};

/**
 * Runs the whole lab on intraday bars (oldest first) plus optional daily closes for the momentum bias.
 * `V` defaults to average daily volume ÷ bucketsPerDay.
 */
export function runLab(bars: readonly MlBar[], dailyCloses: readonly number[] = [], cfg: MlConfig = ML_DEFAULTS, V?: number): LabResult {
  const notes: string[] = [];
  const mom = momentumVote(dailyCloses, cfg.momLookbacks);
  const daily = marketState(dailyCloses, dailyCloses, dailyCloses, 20);
  const empty: LabResult = { bars: bars.length, V: 0, bucketsPerYear: 0, avgBucketMin: 0, method: 'bvc', buckets: [], states: [], normality: [], models: [], signals: [], momentum: mom, market: { daily }, notes };
  const vb = bars.filter((b) => b.v > 0 && Number.isFinite(b.c));
  if (vb.length < 50) {
    notes.push(vb.length ? `only ${vb.length} bars with volume: need 50+` : 'this feed has no traded volume: VPIN and flow need volume');
    return empty;
  }
  const spanDays = Math.max(1 / 24, (vb[vb.length - 1].t - vb[0].t) / 86_400_000);
  const days = new Set(vb.map((b) => Math.floor(b.t / 86_400_000))).size;
  const adv = vb.reduce((s, b) => s + b.v, 0) / Math.max(1, days);
  const VV = V && V > 0 ? V : adv / cfg.bucketsPerDay;
  const buckets = volumeBuckets(vb, VV, cfg);
  const start = cfg.vpinN + 20;
  if (buckets.length < start + 20) {
    notes.push(`${buckets.length} buckets of ${fmtNum(VV)}: need ${start + 20}+ (load more history or use more buckets per day)`);
    return { ...empty, V: VV, buckets };
  }
  const nEx = buckets.filter((b) => b.method === 'exact').length;
  const method = nEx === buckets.length ? 'exact' : nEx === 0 ? 'bvc' : 'mixed';
  const bucketsPerYear = (buckets.length / spanDays) * 365;
  const avgBucketMin = (spanDays * 1440) / buckets.length;

  // Normality by bar type: volume buckets should come closer to IID normal than time bars.
  const rTime = vb
    .slice(1)
    .map((b, k) => Math.log(b.c / vb[k].c))
    .filter(Number.isFinite);
  const rVol = buckets
    .slice(1)
    .map((b, k) => Math.log(b.close / buckets[k].close))
    .filter(Number.isFinite);
  const normality = [
    { type: 'Time bars', n: rTime.length, ...jarqueBera(rTime) },
    { type: 'Volume buckets', n: rVol.length, ...jarqueBera(rVol) },
  ];

  const market = {
    short: marketState(buckets.map((b) => b.close), buckets.map((b) => b.high), buckets.map((b) => b.low), 20),
    medium: marketState(buckets.map((b) => b.close), buckets.map((b) => b.high), buckets.map((b) => b.low), Math.min(100, buckets.length - 1)),
    daily,
  };
  const vp = vpinSeries(buckets, cfg.vpinN);
  const cdf = expandingCdf(vp);
  const closes = buckets.map((b) => b.close);
  const logP = closes.map(Math.log);
  const rets = closes.map((c, i) => (i ? Math.log(c / closes[i - 1]) : NaN));
  const ranges = buckets.map((b) => (b.high - b.low) / b.close);
  const imb = buckets.map((b) => b.vBuy - b.vSell);
  const ofi = imb.map((_, i) => (i + 1 >= cfg.ofiWindow ? imb.slice(i + 1 - cfg.ofiWindow, i + 1).reduce((s, x) => s + x, 0) : NaN));
  const varSys = varSystem(
    rets.slice(-cfg.varWindow).map(Math.abs),
    vp.slice(-cfg.varWindow).map((v) => (v > 0 ? Math.log(v) : NaN)),
    cfg.steadyBand,
  );
  if (!varSys) notes.push('VAR(1) needs 30+ buckets with VPIN');

  // Per-bucket state. Hurst / ADF / half-life are refreshed every 10 buckets (they move slowly).
  const states: BucketState[] = [];
  let slow = { hurst: NaN, adfP: NaN, hl: NaN };
  for (let i = 0; i < buckets.length; i++) {
    const win = closes.slice(Math.max(0, i + 1 - cfg.zWindow), i + 1);
    const m = mean(win);
    const sd = std(win);
    if (i % 10 === 0 || i === buckets.length - 1) {
      const hw = logP.slice(Math.max(0, i + 1 - cfg.hurstWindow), i + 1);
      if (hw.length >= 60 && win.length >= 30) slow = { hurst: hurst(hw, 20), adfP: adfTest(win, 1).pApprox, hl: halfLife(win) };
    }
    const ofiHist = ofi.slice(Math.max(0, i - 200), i + 1).filter(Number.isFinite);
    const ofiSd = std(ofiHist);
    const rangeX = ranges[i] / (median(ranges.slice(Math.max(0, i - 100), i + 1)) || NaN);
    const slope = i >= 5 && Number.isFinite(cdf[i]) && Number.isFinite(cdf[i - 5]) ? (cdf[i] - cdf[i - 5]) / 5 : 0;
    const st: BucketState = {
      i,
      t: buckets[i].tEnd,
      close: buckets[i].close,
      vpin: vp[i],
      cdf: cdf[i],
      cdfSlope: slope,
      buyShare: buckets[i].v ? buckets[i].vBuy / buckets[i].v : 0.5,
      ofi: ofi[i],
      ofiZ: ofiSd > 0 && Number.isFinite(ofi[i]) ? ofi[i] / ofiSd : 0,
      z: sd > 0 ? (closes[i] - m) / sd : 0,
      zMean: m,
      sigma: std(rets.slice(Math.max(1, i - 100), i + 1).filter(Number.isFinite)) * closes[i],
      hurst: slow.hurst,
      adfP: slow.adfP,
      halfLife: slow.hl,
      regime: varSys?.regime ?? 'n/a',
      crash: 0,
      rangeX: Number.isFinite(rangeX) ? rangeX : 1,
    };
    // Ch. III crash score: toxicity level, its slope, an explosive system, liquidity drying up (range widening).
    st.crash = Number.isFinite(st.cdf) ? clamp(0.45 * st.cdf + 0.2 * clamp(slope * 20 + 0.5, 0, 1) + 0.2 * (st.regime === 'explosive' ? 1 : st.regime === 'steady' ? 0.5 : 0) + 0.15 * clamp((st.rangeX - 1) / 2, 0, 1), 0, 1) : 0;
    states.push(st);
  }

  // Model votes per bucket, scored on the next bucket's return. Weights come from the training part only.
  const split = Math.floor(start + (buckets.length - start) * cfg.trainShare);
  const sigs: ModelSignal[][] = states.map((s, i) => (i < start ? [] : modelSignals(s, states[i - 1], states.slice(i - 2, i + 1).map((x) => x.buyShare), mom.vote)));
  const ids = Object.keys(MODEL_LABEL) as ModelId[];
  const models: ModelScore[] = ids.map((id) => {
    const r: number[] = [];
    for (let i = start; i < split && i + 1 < states.length; i++) {
      const s = sigs[i].find((x) => x.id === id)?.signal ?? 0;
      if (s) r.push(s * rets[i + 1]);
    }
    const ss = sharpeStats(r, bucketsPerYear);
    const p = ss?.psr ?? NaN;
    // The daily momentum vote is one number for the whole intraday window, so its "track record" here is just the
    // window's drift: it acts as the bias filter (veto) only, never as a weighted model.
    return { id, n: r.length, sr: ss?.sr ?? NaN, psr: p, w: id !== 'momentum' && r.length >= 10 && p >= 0.5 ? p : 0, winRate: r.length ? r.filter((x) => x > 0).length / r.length : NaN };
  });
  const wOf = new Map(models.map((m) => [m.id, m.w]));

  const liveVetoes: string[] = [];
  const decide = (i: number): { score: number; side: Decision['side']; vetoes: string[]; contributing: string[] } => {
    const st = states[i];
    const vetoes: string[] = [];
    const contributing: string[] = [];
    let num = 0;
    let den = 0;
    for (const m of sigs[i]) {
      let w = wOf.get(m.id) ?? 0;
      // Mean-reversion models are switched off in an explosive regime or toxic flow (exit stack rule 6).
      if ((m.id === 'zRev' || m.id === 'vpinFade') && (st.regime === 'explosive' || st.cdf > cfg.alerts[1])) w = 0;
      if (!w) continue;
      num += w * m.signal;
      den += w;
      if (m.signal) contributing.push(`${MODEL_LABEL[m.id]} ${m.signal > 0 ? '+1' : '−1'}`);
    }
    const score = den ? num / den : 0;
    let side: Decision['side'] = score >= cfg.netLong ? 'LONG' : score <= cfg.netShort ? 'SHORT' : 'FLAT';
    if (st.cdf > cfg.alerts[2]) vetoes.push(`VPIN CDF ${f2(st.cdf)} > ${cfg.alerts[2]}: flatten everything`);
    if (side === 'LONG' && st.crash > 0.8) vetoes.push(`crash score ${f2(st.crash)} > 0.8: no new longs`);
    // Hierarchy: intraday entries only with the daily bias.
    if ((side === 'LONG' && mom.vote <= -3) || (side === 'SHORT' && mom.vote >= 3)) vetoes.push('against the daily momentum bias');
    // Do not fade a strong intraday trend (only for the live bucket, where the state is known).
    const mk = i === states.length - 1 ? market.medium : undefined;
    if (mk && mk.confidence >= 0.6 && ((side === 'SHORT' && (mk.kind === 'rally' || mk.kind === 'breakoutUp')) || (side === 'LONG' && (mk.kind === 'selloff' || mk.kind === 'breakoutDown')))) vetoes.push(`against the ${MARKET_LABEL[mk.kind].toLowerCase()} (${mk.n} buckets)`);
    if (i === states.length - 1 && side !== 'FLAT') vetoes.push(...liveVetoes);
    if (vetoes.length) side = 'FLAT';
    return { score, side, vetoes, contributing };
  };

  // Out-of-sample: hold the decided side for the next bucket.
  const oosR: number[] = [];
  let trades = 0;
  let prevSide: Decision['side'] = 'FLAT';
  let eq = 1;
  let peak = 1;
  let maxDd = 0;
  for (let i = split; i + 1 < states.length; i++) {
    const d = decide(i);
    const pos = d.side === 'LONG' ? 1 : d.side === 'SHORT' ? -1 : 0;
    if (d.side !== 'FLAT' && d.side !== prevSide) trades++;
    prevSide = d.side;
    const r = pos * rets[i + 1];
    oosR.push(r);
    eq *= 1 + (Number.isFinite(r) ? r : 0);
    peak = Math.max(peak, eq);
    maxDd = Math.max(maxDd, 1 - eq / peak);
  }
  const active = oosR.filter((r) => r !== 0);
  const oosStats = sharpeStats(oosR, bucketsPerYear);
  const oos = oosStats ? { ...oosStats, trades, maxDd, winRate: active.length ? active.filter((r) => r > 0).length / active.length : NaN, bars: oosR.length } : undefined;

  // The live decision (the last bucket). Out-of-sample evidence against the combined signal vetoes it.
  if (oos && oos.bars >= 30 && oos.trades > 0 && oos.psr < 0.5) liveVetoes.push(`lost money out of sample (PSR ${f2(oos.psr)} < 0.50)`);
  const L = states.length - 1;
  const st = states[L];
  const d = decide(L);
  const risk = riskStats(rVol, cfg.kellyCap);
  const hl = Number.isFinite(st.halfLife) && st.halfLife > 0 && st.halfLife < 500 ? st.halfLife : 5;
  const timeStopBuckets = Math.max(2, Math.round(2 * hl));
  const dir = d.side === 'LONG' ? 1 : d.side === 'SHORT' ? -1 : 0;
  const stopDist = cfg.stopK * st.sigma;
  const mr = sigs[L].some((m) => (m.id === 'zRev' || m.id === 'vpinFade') && dir !== 0 && m.signal === dir);
  const target = dir === 0 ? NaN : mr ? st.zMean : st.close + dir * 2 * stopDist;
  // Size = min(1 %-risk size, capped-Kelly size), halved in the 0.80–0.90 toxicity band.
  const riskSize = stopDist > 0 ? (cfg.equity * cfg.riskPct) / (stopDist * cfg.pointValue) : 0;
  const fx2 = (x: number) => (x >= 0 ? '+' : '') + x.toFixed(2);
  // Kelly is signed by the drift: only the side the drift favours gets a Kelly size; against it Kelly says do not bet.
  const kf = risk ? dir * risk.kellyCapped : NaN;
  const kellySize = Number.isFinite(kf) && st.close > 0 ? (Math.max(0, kf) * cfg.equity) / (st.close * cfg.pointValue) : riskSize;
  let size = Math.min(riskSize, kellySize);
  let sizeNote = !dir ? 'no position' : kf <= 0 ? `Kelly ${fx2(risk!.kellyCapped)} is against this side: size 0` : `min(1 % risk ${fmtNum(riskSize)}, Kelly ${fmtNum(kellySize)})`;
  if (st.cdf >= cfg.alerts[0] && st.cdf < cfg.alerts[1]) {
    size /= 2;
    sizeNote += ' ÷ 2 (VPIN CDF 0.80–0.90)';
  }
  const decision: Decision = {
    t: st.t,
    netScore: d.score,
    side: d.side,
    vetoes: d.vetoes,
    contributing: d.contributing,
    entry: st.close,
    stop: dir ? st.close - dir * stopDist : NaN,
    target,
    timeStopBuckets,
    timeStopMin: timeStopBuckets * avgBucketMin,
    size: dir ? size : 0,
    sizeNote,
    reason:
      d.side !== 'FLAT'
        ? d.contributing.join(' · ')
        : d.vetoes.length
          ? d.vetoes.join(' · ')
          : models.every((m) => !m.w)
            ? 'no model has a positive track record (PSR ≥ 0.5) on this history: stand aside'
            : `net score ${f2(d.score)} inside ±${cfg.netLong}: no edge right now`,
  };
  if (method !== 'exact') notes.push('buy / sell volume estimated by Bulk Volume Classification (these bars carry no footprint)');
  return { bars: bars.length, V: VV, bucketsPerYear, avgBucketMin, method, buckets, states, normality, varSys, models, signals: sigs[L], decision, momentum: mom, oos, risk, market, notes };
}

export function fmtNum(x: number): string {
  if (!Number.isFinite(x)) return '–';
  const a = Math.abs(x);
  return a >= 1e9 ? `${(x / 1e9).toFixed(2)}B` : a >= 1e6 ? `${(x / 1e6).toFixed(2)}M` : a >= 1e4 ? `${(x / 1e3).toFixed(1)}K` : a >= 100 ? x.toFixed(0) : a >= 1 ? x.toFixed(2) : x.toPrecision(3);
}

// ── Who is behind the flow: the Quantum Flow fingerprint of the tape ──────

export interface Fingerprint {
  n: number;
  /** Normalised 3-gram entropy of trade signs (0 = patterned program, 1 = noise). */
  entropy: number;
  /** Mean sign autocorrelation lags 1–5 (> 0.1 = a metaorder being worked). */
  persistence: number;
  /** Net side of the prints (−1 … +1, by count): the side a persistent metaorder is on. */
  netSide: number;
  runsZ: number;
  /** Kyle λ: price impact of an average-size print, in basis points. */
  lambdaBp: number;
  /** Benford distance of the sizes (0 natural … 1; > 0.1 = fixed-size bots / wash). NaN under 100 prints. */
  benford: number;
  /** Share of round-size prints (humans / simple algos); low = fragmented child orders. */
  roundShare: number;
  /** Busiest second ÷ average active second (sweeps / algo bursts). */
  burst: number;
  /** Plain-language reads, strongest first: [text, tone]. */
  reads: Array<[string, 'inst' | 'algo' | 'retail' | 'info']>;
}

/** The tape's participant fingerprint (who is trading, not which way next: these predict move size, not direction). */
export function fingerprint(prints: readonly Print[]): Fingerprint | undefined {
  const ps = prints.filter((p) => p.size > 0 && Number.isFinite(p.price));
  if (ps.length < 30) return undefined;
  const signs = ps.map((p) => (p.side === 'buy' ? 1 : -1));
  const signed = ps.map((p, i) => p.size * signs[i]);
  const prices = ps.map((p) => p.price);
  const sizes = ps.map((p) => p.size);
  const avg = sizes.reduce((s, x) => s + x, 0) / sizes.length;
  const lam = kyleLambda(prices, signed);
  const px = prices[prices.length - 1];
  const fp: Fingerprint = {
    n: ps.length,
    entropy: blockEntropy(signs),
    persistence: signPersistence(signs),
    netSide: signs.reduce((s, x) => s + x, 0) / signs.length,
    runsZ: runsZ(signs),
    lambdaBp: Number.isFinite(lam) && px > 0 ? (lam * avg * 1e4) / px : NaN,
    benford: benfordDistance(sizes),
    roundShare: sizes.filter(isRoundSize).length / sizes.length,
    burst: burstRatio(ps.map((p) => p.ts)),
    reads: [],
  };
  const side = fp.netSide > 0.05 ? 'buy' : fp.netSide < -0.05 ? 'sell' : 'both';
  if (fp.persistence > 0.1) fp.reads.push([`Metaorder at work: trade signs stay correlated (${fp.persistence.toFixed(2)}), the footprint of a large order being sliced${side !== 'both' ? ` — on the ${side} side` : ''}`, 'inst']);
  if (fp.entropy < 0.9) fp.reads.push([`Patterned flow (entropy ${fp.entropy.toFixed(2)}): an execution algorithm, not a random crowd`, 'algo']);
  if (fp.runsZ < -2) fp.reads.push([`Aggression arrives in clusters (runs z ${fp.runsZ.toFixed(1)}): sweeps / urgent buyers or sellers`, 'inst']);
  if (fp.burst > 5) fp.reads.push([`Trade bursts ${fp.burst.toFixed(1)}× the normal rate: algo or sweep activity`, 'algo']);
  if (fp.benford > 0.1) fp.reads.push([`Sizes break Benford's law (${fp.benford.toFixed(2)}): fixed-size bots or wash trading in the tape`, 'algo']);
  if (fp.roundShare < 0.3) fp.reads.push([`Only ${(fp.roundShare * 100).toFixed(0)}% round sizes: flow is fragmented child orders (institutional algos)`, 'inst']);
  else if (fp.roundShare > 0.7) fp.reads.push([`${(fp.roundShare * 100).toFixed(0)}% round sizes: mostly manual traders / simple algos (retail-like)`, 'retail']);
  if (Number.isFinite(fp.lambdaBp)) fp.reads.push([`Kyle λ ${fp.lambdaBp.toFixed(2)} bp per average print: ${fp.lambdaBp > 1 ? 'thin liquidity, moves come cheap' : 'deep liquidity, big size is absorbed'}`, 'info']);
  if (!fp.reads.some(([, t]) => t !== 'info')) fp.reads.unshift(['No algorithmic or metaorder footprint: the tape looks like ordinary two-sided flow', 'retail']);
  return fp;
}

// ── Market state: range, rally, sell-off, breakout, squeeze, chop ────────

export type MarketKind = 'rally' | 'selloff' | 'range' | 'breakoutUp' | 'breakoutDown' | 'squeeze' | 'chop' | 'drift';
export const MARKET_LABEL: Record<MarketKind, string> = {
  rally: 'Rally (uptrend)',
  selloff: 'Sell-off (downtrend)',
  range: 'Range',
  breakoutUp: 'Breakout up',
  breakoutDown: 'Breakdown',
  squeeze: 'Squeeze (compression)',
  chop: 'Volatile chop',
  drift: 'Weak drift',
};
export const MARKET_PLAY: Record<MarketKind, string> = {
  rally: 'Trend-follow: buy pullbacks toward the mean, trail the stop 1.5 × ATR; no fading, no shorts against it',
  selloff: 'Trend-follow: sell rallies toward the mean, trail the stop 1.5 × ATR; no catching knives',
  range: 'Mean-revert: buy the low edge, sell the high edge, target the middle; stop just outside the range',
  breakoutUp: 'Momentum: buy the retest of the old range high; failed breakout (close back inside) = exit',
  breakoutDown: 'Momentum: sell the retest of the old range low; close back inside = exit',
  squeeze: 'Wait: volatility is coiled; trade the first close outside the range in the flow direction',
  chop: 'Stand aside or cut size: big swings both ways, no edge for trend or reversion',
  drift: 'Low conviction: small size, follow the daily bias only',
};

export interface MarketState {
  /** Window in bars. */
  n: number;
  kind: MarketKind;
  /** Kaufman efficiency ratio |net move| ÷ path length (0 = pure chop, 1 = straight line). */
  efficiency: number;
  /** t-statistic of the log-price trend slope (|t| > 2 = a real trend). */
  trendT: number;
  /** Net % move over the window. */
  movePct: number;
  /** Recent ÷ window volatility (< 0.6 compression, > 1.5 expansion). */
  volRatio: number;
  /** Window high / low (before the last few bars) and where price sits in it, 0 = low, 1 = high. */
  hi: number;
  lo: number;
  pos: number;
  /** Bars the same state has held (looking back in 5-bar steps). */
  age: number;
  confidence: number;
  why: string;
}

function classify(c: readonly number[], h: readonly number[], l: readonly number[], end: number, n: number): Omit<MarketState, 'age'> | undefined {
  const s = end - n + 1;
  if (s < 1 || n < 10) return undefined;
  const lp = c.slice(s, end + 1).map(Math.log);
  let path = 0;
  for (let i = 1; i < lp.length; i++) path += Math.abs(lp[i] - lp[i - 1]);
  const net = lp[lp.length - 1] - lp[0];
  const efficiency = path > 0 ? Math.abs(net) / path : 0;
  // OLS t-stat of the log-price slope, its standard error widened for lag-1 autocorrelated residuals (AR(1) factor).
  const m = lp.length;
  const xm = (m - 1) / 2;
  const ym = lp.reduce((a, b) => a + b, 0) / m;
  let sxx = 0;
  let sxy = 0;
  for (let i = 0; i < m; i++) {
    sxx += (i - xm) ** 2;
    sxy += (i - xm) * (lp[i] - ym);
  }
  const b = sxy / sxx;
  const res = lp.map((y, i) => y - ym - b * (i - xm));
  const sse = res.reduce((a, r) => a + r * r, 0);
  let ac = 0;
  for (let i = 1; i < m; i++) ac += res[i] * res[i - 1];
  const rho = sse > 0 ? clamp(ac / sse, 0, 0.98) : 0;
  const se = Math.sqrt(sse / Math.max(1, m - 2) / sxx) * Math.sqrt((1 + rho) / (1 - rho));
  const trendT = se > 0 ? b / se : 0;
  const rets = lp.slice(1).map((y, i) => y - lp[i]);
  const k = Math.max(5, Math.floor(n / 5));
  const volRatio = std(rets.slice(-k)) / (std(rets) || NaN);
  const look = Math.max(3, Math.floor(n / 10));
  const hi = Math.max(...h.slice(s, end + 1 - look));
  const lo = Math.min(...l.slice(s, end + 1 - look));
  const px = c[end];
  const pos = hi > lo ? (px - lo) / (hi - lo) : 0.5;
  const vr = Number.isFinite(volRatio) ? volRatio : 1;
  let kind: MarketKind;
  let why: string;
  let confidence: number;
  if (px > hi && vr > 1.2) {
    kind = 'breakoutUp';
    why = `closed above the ${n}-bar high with volatility ${vr.toFixed(1)}× normal`;
    confidence = clamp(0.5 + (vr - 1.2), 0.5, 1);
  } else if (px < lo && vr > 1.2) {
    kind = 'breakoutDown';
    why = `closed below the ${n}-bar low with volatility ${vr.toFixed(1)}× normal`;
    confidence = clamp(0.5 + (vr - 1.2), 0.5, 1);
  } else if (Math.abs(trendT) > 2 && efficiency > 0.25) {
    kind = trendT > 0 ? 'rally' : 'selloff';
    why = `trend t ${trendT.toFixed(1)}, efficiency ${efficiency.toFixed(2)}, ${((Math.exp(net) - 1) * 100).toFixed(2)}%`;
    confidence = clamp((Math.abs(trendT) - 2) / 4 + efficiency, 0.4, 1);
  } else if (vr < 0.6 && efficiency < 0.3) {
    kind = 'squeeze';
    why = `recent volatility ${vr.toFixed(2)}× the window's, no direction (efficiency ${efficiency.toFixed(2)})`;
    confidence = clamp(1 - vr, 0.4, 1);
  } else if (efficiency < 0.15 && vr > 1.5) {
    kind = 'chop';
    why = `volatility ${vr.toFixed(1)}× normal but efficiency only ${efficiency.toFixed(2)}`;
    confidence = clamp(vr - 1, 0.4, 1);
  } else if (efficiency < 0.2 && Math.abs(trendT) < 1.5) {
    kind = 'range';
    why = `efficiency ${efficiency.toFixed(2)}, no significant trend (t ${trendT.toFixed(1)}), price at ${(pos * 100).toFixed(0)}% of the range`;
    confidence = clamp(1 - efficiency * 3 - Math.abs(trendT) / 3, 0.3, 1);
  } else {
    kind = 'drift';
    why = `trend t ${trendT.toFixed(1)}, efficiency ${efficiency.toFixed(2)}: neither a clean trend nor a range`;
    confidence = 0.3;
  }
  return { n, kind, efficiency, trendT, movePct: Math.exp(net) - 1, volRatio: vr, hi, lo, pos, confidence, why };
}

/** Market state over the last `n` bars, with how long it has held. */
export function marketState(close: readonly number[], high: readonly number[], low: readonly number[], n: number): MarketState | undefined {
  const end = close.length - 1;
  const cur = classify(close, high, low, end, n);
  if (!cur) return undefined;
  let age = 0;
  for (let e = end - 5; e >= n; e -= 5) {
    const p = classify(close, high, low, e, n);
    const same = p && (p.kind === cur.kind || (cur.kind.startsWith('breakout') && (p.kind === 'rally' || p.kind === 'selloff')));
    if (!same) break;
    age += 5;
  }
  return { ...cur, age };
}

// ── Outlook by horizon: now · today · this week · this month · this year ──

export type HorizonId = 'now' | 'day' | 'week' | 'month' | 'year';
export const HORIZON_LABEL: Record<HorizonId, string> = { now: 'Now (next hour)', day: 'Today', week: 'This week', month: 'This month', year: 'This year' };

/** One piece of evidence for a horizon: vote −1 (bearish) … +1 (bullish), weight = how much it counts. */
export interface Evidence {
  name: string;
  vote: number;
  w: number;
  note: string;
}

export interface HorizonRow {
  id: HorizonId;
  /** Weighted lean −1 … +1. */
  lean: number;
  side: 'Bullish' | 'Bearish' | 'Neutral';
  /** 0 … 1: strength of the lean × how much evidence there is × how much it agrees. */
  confidence: number;
  /** Share of the evidence weight on the lean's side. */
  agreement: number;
  evidence: Evidence[];
  /** 1-σ (≈ 68 %) and 2-σ (≈ 95 %) expected price range from realised volatility; not a direction. */
  range?: { sigmaPct: number; lo1: number; hi1: number; lo2: number; hi2: number };
  play: string;
}

/** Daily log-return σ from up to the last 60 daily closes. */
export function dailySigma(closes: readonly number[]): number {
  const c = closes.slice(-61).filter((x) => x > 0);
  if (c.length < 15) return NaN;
  const r = c.slice(1).map((x, i) => Math.log(x / c[i]));
  return std(r);
}

/**
 * Combines each horizon's evidence into a lean, a confidence and an expected range.
 * `days` = trading days per horizon (crypto: 1 / 7 / 30 / 365; others 1 / 5 / 21 / 252); `nowSigma` = 1-hour σ (log).
 * Votes are clipped to ±1; a horizon with less than 2 weight of evidence is capped at 50 % confidence.
 */
export function horizonOutlook(ev: Record<HorizonId, Evidence[]>, spot: number, sdDaily: number, nowSigma: number, days: Record<Exclude<HorizonId, 'now'>, number>): HorizonRow[] {
  const ids: HorizonId[] = ['now', 'day', 'week', 'month', 'year'];
  return ids.map((id) => {
    const list = ev[id].filter((e) => e.w > 0 && Number.isFinite(e.vote)).map((e) => ({ ...e, vote: clamp(e.vote, -1, 1) }));
    const W = list.reduce((s, e) => s + e.w, 0);
    const lean = W ? list.reduce((s, e) => s + e.w * e.vote, 0) / W : 0;
    const sgn = Math.sign(lean);
    const agreement = W && sgn ? list.filter((e) => Math.sign(e.vote) === sgn).reduce((s, e) => s + e.w, 0) / W : 0;
    const coverage = Math.min(1, W / 3);
    let confidence = Math.min(1, Math.abs(lean) * 1.5) * (0.5 + 0.5 * agreement) * coverage;
    if (W < 2) confidence = Math.min(confidence, 0.5);
    const side: HorizonRow['side'] = lean > 0.15 ? 'Bullish' : lean < -0.15 ? 'Bearish' : 'Neutral';
    const s = id === 'now' ? nowSigma : sdDaily * Math.sqrt(days[id]);
    const range =
      Number.isFinite(s) && s > 0 && spot > 0
        ? { sigmaPct: Math.exp(s) - 1, lo1: spot * Math.exp(-s), hi1: spot * Math.exp(s), lo2: spot * Math.exp(-2 * s), hi2: spot * Math.exp(2 * s) }
        : undefined;
    const strong = confidence >= 0.5;
    const play =
      side === 'Neutral' || confidence < 0.2
        ? id === 'now' || id === 'day'
          ? 'No edge: trade only the range edges or wait'
          : 'No clear lean: keep positions small, let the shorter horizons decide entries'
        : side === 'Bullish'
          ? strong
            ? id === 'now' || id === 'day' ? 'Lean long: buy pullbacks toward the mean, stop below the 1-σ low' : 'Lean long: hold / add on dips while it holds the 1-σ low'
            : 'Mild long lean: only longs that the shorter horizons confirm'
          : strong
            ? id === 'now' || id === 'day' ? 'Lean short: sell rallies toward the mean, stop above the 1-σ high' : 'Lean short: hold / add on rallies while it stays under the 1-σ high'
            : 'Mild short lean: only shorts that the shorter horizons confirm';
    return { id, lean, side, confidence, agreement, evidence: list, range, play };
  });
}

// ── Institutional reference levels: session VWAP and volume-profile value area ──

export interface ProfileLevels {
  /** Session start (UTC midnight of the day) and how many bars it holds. */
  day: number;
  bars: number;
  vwap: number;
  /** Volume-weighted σ of price around the VWAP. */
  sd: number;
  poc: number;
  vah: number;
  val: number;
  high: number;
  low: number;
}

/**
 * VWAP (±σ) and the 70 % value area (POC, VAH, VAL) of one session's bars. Each bar's volume is spread evenly over
 * its high–low range into `rows` price bins (not dumped on the close), the value area grows from the POC towards the
 * heavier neighbour as in the Market Profile convention.
 */
export function profileLevels(bars: readonly MlBar[], rows = 120): Omit<ProfileLevels, 'day' | 'bars'> | undefined {
  const bs = bars.filter((b) => b.v > 0 && b.h >= b.l);
  if (bs.length < 10) return undefined;
  let pv = 0;
  let v = 0;
  for (const b of bs) {
    const tp = (b.h + b.l + b.c) / 3;
    pv += tp * b.v;
    v += b.v;
  }
  const vwap = pv / v;
  let s2 = 0;
  for (const b of bs) s2 += b.v * ((b.h + b.l + b.c) / 3 - vwap) ** 2;
  const high = Math.max(...bs.map((b) => b.h));
  const low = Math.min(...bs.map((b) => b.l));
  const step = high > low ? (high - low) / rows : 1;
  const hist = new Float64Array(rows + 1);
  for (const b of bs) {
    const i0 = Math.min(rows - 1, Math.floor((b.l - low) / step));
    const i1 = Math.min(rows - 1, Math.floor((b.h - low) / step));
    const share = b.v / (i1 - i0 + 1);
    for (let i = i0; i <= i1; i++) hist[i] += share;
  }
  let p = 0;
  for (let i = 1; i <= rows; i++) if (hist[i] > hist[p]) p = i;
  const target = v * 0.7;
  let lo = p;
  let hi = p;
  let acc = hist[p];
  while (acc < target && (lo > 0 || hi < rows)) {
    const up = hi < rows ? hist[hi + 1] : -1;
    const dn = lo > 0 ? hist[lo - 1] : -1;
    if (up >= dn) acc += hist[++hi];
    else acc += hist[--lo];
  }
  const mid = (i: number) => low + (i + 0.5) * step;
  return { vwap, sd: Math.sqrt(s2 / v), poc: mid(p), vah: Math.min(high, low + (hi + 1) * step), val: Math.max(low, low + lo * step), high, low };
}

/** Today's and the previous session's levels (UTC days) from intraday bars (oldest first). */
export function sessionLevels(bars: readonly MlBar[]): { today?: ProfileLevels; prev?: ProfileLevels } {
  if (!bars.length) return {};
  const dayOf = (t: number) => Math.floor(t / 86_400_000) * 86_400_000;
  const last = dayOf(bars[bars.length - 1].t);
  const pick = (d: number): ProfileLevels | undefined => {
    const b = bars.filter((x) => dayOf(x.t) === d);
    const l = profileLevels(b);
    return l ? { ...l, day: d, bars: b.length } : undefined;
  };
  // The previous session = the latest earlier day with bars (skips weekends and holidays).
  let prevDay: number | undefined;
  for (let i = bars.length - 1; i >= 0; i--) {
    const d = dayOf(bars[i].t);
    if (d < last) {
      prevDay = d;
      break;
    }
  }
  return { today: pick(last), prev: prevDay === undefined ? undefined : pick(prevDay) };
}

// ── Traps: a break of a key level that fails (stop hunt / liquidity grab) ──

export interface Trap {
  /** bullTrap = broke above a level and fell back below it (bearish); bearTrap = broke below and came back (bullish). */
  kind: 'bullTrap' | 'bearTrap';
  levelName: string;
  level: number;
  /** The sweep's extreme (highest high of a bull trap, lowest low of a bear trap). */
  extreme: number;
  /** Time of the sweep's extreme bar. */
  t: number;
  /** Bars (of the bars passed in) since the extreme. */
  barsAgo: number;
  /** How far past the level it went, in stop-distances. */
  depth: number;
}

/**
 * Finds the freshest trap in the last `window` bars: price came from inside a level, traded through it by at least
 * `minPen` and the last close is back on the original side by at least `minPen`. Levels: today's VAH / VAL, the prior
 * session's high / low / VAH / VAL and the swing high / low of the bars before the window.
 */
export function detectTrap(bars: readonly MlBar[], o: { stopDist: number; today?: ProfileLevels; prev?: ProfileLevels; window?: number; swing?: number }): Trap | undefined {
  const W = o.window ?? 12;
  const S = o.swing ?? 60;
  const n = bars.length;
  if (n < W + 5 || !(o.stopDist > 0)) return undefined;
  const minPen = 0.15 * o.stopDist;
  const pre = bars.slice(Math.max(0, n - W - S), n - W);
  const lv: Array<[string, number]> = [];
  if (o.today) lv.push(['today VAH', o.today.vah], ['today VAL', o.today.val]);
  if (o.prev) lv.push(['prior high', o.prev.high], ['prior low', o.prev.low], ['prior VAH', o.prev.vah], ['prior VAL', o.prev.val]);
  if (pre.length >= 5) lv.push(['swing high', Math.max(...pre.map((b) => b.h))], ['swing low', Math.min(...pre.map((b) => b.l))]);
  const win = bars.slice(n - W);
  const before = bars[n - W - 1].c;
  const last = bars[n - 1].c;
  let best: Trap | undefined;
  for (const [name, L] of lv) {
    if (!(L > 0)) continue;
    // Bull trap: from below, through it, back below.
    if (before < L) {
      let k = -1;
      for (let i = 0; i < win.length; i++) if (win[i].h > L + minPen && (k < 0 || win[i].h > win[k].h)) k = i;
      if (k >= 0 && k < win.length - 1 && last < L - minPen) {
        const t: Trap = { kind: 'bullTrap', levelName: name, level: L, extreme: win[k].h, t: win[k].t, barsAgo: win.length - 1 - k, depth: (win[k].h - L) / o.stopDist };
        if (!best || t.barsAgo < best.barsAgo) best = t;
      }
    }
    // Bear trap: from above, through it, back above.
    if (before > L) {
      let k = -1;
      for (let i = 0; i < win.length; i++) if (win[i].l < L - minPen && (k < 0 || win[i].l < win[k].l)) k = i;
      if (k >= 0 && k < win.length - 1 && last > L + minPen) {
        const t: Trap = { kind: 'bearTrap', levelName: name, level: L, extreme: win[k].l, t: win[k].t, barsAgo: win.length - 1 - k, depth: (L - win[k].l) / o.stopDist };
        if (!best || t.barsAgo < best.barsAgo) best = t;
      }
    }
  }
  return best;
}

export const TRAP_LABEL: Record<Trap['kind'], string> = { bullTrap: 'Bull trap', bearTrap: 'Bear trap' };

// ── Trade setup: entry / stop-loss / take-profit for the chart ──

export type TrapMode = 'off' | 'warn' | 'trade';

export interface TradeSetup {
  /** active = the desk's live signal; trap = fading a fresh trap; planned = a pullback plan in the direction of the lean. */
  status: 'active' | 'trap' | 'planned';
  side: 'LONG' | 'SHORT';
  entry: number;
  stop: number;
  target: number;
  /** Reward / risk. */
  rr: number;
  /** Where the entry, stop and target come from. */
  entryFrom: string;
  stopFrom: string;
  targetFrom: string;
  /** What has to happen before it is taken (planned), or the vetoes that block it. */
  note: string;
  /** A trap against this side (do not take it blindly). */
  warn?: string;
}

/**
 * Builds the setup drawn on the chart. A live LONG / SHORT decision is used as it is. With traps set to 'trade', a fresh
 * trap (≤ 6 bars old) is faded: enter at the market, stop beyond the sweep's extreme, target the next level. Otherwise,
 * when the outlook leans one way, it plans a pullback entry at the nearest session level on the right side of price
 * (VAL, VWAP ±1σ, VWAP, POC), a stop one stop-distance beyond it (pushed past a nearby swing when traps are on, so
 * a stop hunt does not take it) and the nearest level the other way as the target (at least 1.5 R, else 2 R).
 * No lean, no setup. With traps on, any setup on the trapped side carries a warning.
 */
export function tradeSetup(o: {
  decision?: Decision;
  lean: 'Bullish' | 'Bearish' | 'Neutral';
  close: number;
  /** Stop distance in price (desk: stopK × bucket σ). */
  stopDist: number;
  levels?: ProfileLevels;
  trap?: Trap;
  trapMode?: TrapMode;
  /** Recent swing low / high (stop-hunt buffer for planned stops). */
  swingLow?: number;
  swingHigh?: number;
}): TradeSetup | undefined {
  const { decision: d, close, stopDist, levels: lv } = o;
  if (!(close > 0) || !(stopDist > 0)) return undefined;
  const mode = o.trapMode ?? 'off';
  const tr = mode !== 'off' ? o.trap : undefined;
  const rr = (e: number, s: number, t: number) => Math.abs(t - e) / Math.max(1e-12, Math.abs(e - s));
  const trapWarn = (side: 'LONG' | 'SHORT') =>
    tr && ((side === 'LONG' && tr.kind === 'bullTrap') || (side === 'SHORT' && tr.kind === 'bearTrap'))
      ? `${TRAP_LABEL[tr.kind]} ${tr.barsAgo} bars ago: price broke ${tr.kind === 'bullTrap' ? 'above' : 'below'} ${tr.levelName} and failed. Buyers / sellers on this side were just trapped`
      : undefined;
  if (d && d.side !== 'FLAT' && Number.isFinite(d.stop) && Number.isFinite(d.target)) {
    return { status: 'active', side: d.side, entry: d.entry, stop: d.stop, target: d.target, rr: rr(d.entry, d.stop, d.target), entryFrom: 'market (last price)', stopFrom: 'stop-distance (2σ of the volume bucket)', targetFrom: '2 × the stop distance, or the mean for a reversion trade', note: d.vetoes.length ? `vetoed: ${d.vetoes.join('; ')}` : "the desk's live signal", warn: trapWarn(d.side) };
  }
  const lvl: Array<[string, number]> = lv
    ? [
        ['VAL', lv.val],
        ['VAH', lv.vah],
        ['POC', lv.poc],
        ['VWAP', lv.vwap],
        ['VWAP−1σ', lv.vwap - lv.sd],
        ['VWAP+1σ', lv.vwap + lv.sd],
      ]
    : [];
  const ok = lvl.filter(([, p]) => Number.isFinite(p) && p > 0);
  const targetFor = (dir: number, entry: number, risk: number): [string, number] => {
    const ahead = ok.filter(([, p]) => dir * (p - entry) >= 1.5 * risk).sort((a, b) => Math.abs(a[1] - entry) - Math.abs(b[1] - entry));
    return ahead[0] ?? ['2 R', entry + dir * 2 * risk];
  };
  // Fade a fresh trap: the trapped side's stops sit beyond the level and fuel the move back.
  if (tr && mode === 'trade' && tr.barsAgo <= 6) {
    const dir = tr.kind === 'bearTrap' ? 1 : -1;
    const side = dir > 0 ? 'LONG' : 'SHORT';
    const entry = close;
    const stop = tr.extreme - dir * 0.25 * stopDist;
    const risk = Math.abs(entry - stop);
    if (risk > 0 && dir * (entry - stop) > 0) {
      const [targetFrom, target] = targetFor(dir, entry, risk);
      const against = o.lean !== 'Neutral' && (o.lean === 'Bullish' ? -1 : 1) === dir;
      return {
        status: 'trap',
        side,
        entry,
        stop,
        target,
        rr: rr(entry, stop, target),
        entryFrom: `market, after the ${TRAP_LABEL[tr.kind].toLowerCase()} at ${tr.levelName}`,
        stopFrom: `beyond the sweep ${tr.kind === 'bearTrap' ? 'low' : 'high'} (+¼ stop-distance)`,
        targetFrom,
        note: `${TRAP_LABEL[tr.kind]}: price ran ${tr.kind === 'bullTrap' ? 'above' : 'below'} ${tr.levelName} by ${tr.depth.toFixed(1)} stop-distances and closed back ${tr.kind === 'bullTrap' ? 'under' : 'over'} it ${tr.barsAgo} bars ago. A pattern trade, not the desk's signal${against ? `; it goes against the ${o.lean.toLowerCase()} lean, so use a smaller size` : ''}`,
      };
    }
  }
  if (o.lean === 'Neutral') return undefined;
  const dir = o.lean === 'Bullish' ? 1 : -1;
  const side = dir > 0 ? 'LONG' : 'SHORT';
  // Entry: the nearest level on the pullback side within 3 stop-distances; else half a stop-distance away.
  const pull = ok.filter(([, p]) => dir * (close - p) > 0 && Math.abs(close - p) <= 3 * stopDist).sort((a, b) => Math.abs(close - a[1]) - Math.abs(close - b[1]));
  const [entryFrom, entry] = pull[0] ?? ['½ stop-distance pullback', close - dir * 0.5 * stopDist];
  let stop = entry - dir * stopDist;
  let stopFrom = 'one stop-distance (2σ of the volume bucket) beyond the entry';
  // Traps on: a swing just beyond the stop is where the hunt goes, so the stop moves past it (up to 2 stop-distances).
  const sw = dir > 0 ? o.swingLow : o.swingHigh;
  if (mode !== 'off' && sw !== undefined && Number.isFinite(sw)) {
    const beyond = sw - dir * 0.25 * stopDist;
    if (dir * (entry - sw) > 0 && dir * (stop - beyond) > 0 && Math.abs(entry - beyond) <= 2 * stopDist) {
      stop = beyond;
      stopFrom = `beyond the swing ${dir > 0 ? 'low' : 'high'} ${sw.toPrecision(6)} (stop-hunt buffer)`;
    }
  }
  const [targetFrom, target] = targetFor(dir, entry, Math.abs(entry - stop));
  return {
    status: 'planned',
    side,
    entry,
    stop,
    target,
    rr: rr(entry, stop, target),
    entryFrom,
    stopFrom,
    targetFrom,
    note: `${o.lean} lean, no live signal: limit ${dir > 0 ? 'buy' : 'sell'} at ${entryFrom}, take it only if the desk confirms ${side} with no veto`,
    warn: trapWarn(side),
  };
}

// ── Desk analytics (terminal-style functions): correlation matrix, volatility cone, seasonality ──

const logRets = (c: readonly number[]) => {
  const r: number[] = [];
  for (let i = 1; i < c.length; i++) if (c[i] > 0 && c[i - 1] > 0) r.push(Math.log(c[i] / c[i - 1]));
  return r;
};

/** Pearson correlation of the last `n` daily log returns (series aligned on their latest close). */
export function corrMatrix(series: Record<string, readonly number[]>, n = 60): { syms: string[]; m: number[][]; n: number } {
  const syms = Object.keys(series).filter((k) => series[k].length >= 12);
  const rets = syms.map((k) => logRets(series[k]));
  const len = Math.min(n, ...rets.map((r) => r.length));
  const tail = rets.map((r) => r.slice(-len));
  const corr = (a: number[], b: number[]) => {
    const ma = a.reduce((s, x) => s + x, 0) / a.length;
    const mb = b.reduce((s, x) => s + x, 0) / b.length;
    let sab = 0;
    let saa = 0;
    let sbb = 0;
    for (let i = 0; i < a.length; i++) {
      sab += (a[i] - ma) * (b[i] - mb);
      saa += (a[i] - ma) ** 2;
      sbb += (b[i] - mb) ** 2;
    }
    return saa > 0 && sbb > 0 ? sab / Math.sqrt(saa * sbb) : NaN;
  };
  const m = tail.map((a, i) => tail.map((b, j) => (i === j ? 1 : len >= 10 ? corr(a, b) : NaN)));
  return { syms, m, n: syms.length ? len : 0 };
}

export interface VolConeRow {
  window: number;
  now: number;
  min: number;
  median: number;
  max: number;
  /** Share of past windows with lower vol than now (0–1). */
  pct: number;
}

/** Realised volatility cone: annualised vol now for each window vs its own history (rolling). */
export function volCone(closes: readonly number[], annDays = 252, windows = [10, 20, 60, 120]): VolConeRow[] {
  const r = logRets(closes);
  const out: VolConeRow[] = [];
  for (const w of windows) {
    if (r.length < w + 5) continue;
    const vols: number[] = [];
    for (let e = w; e <= r.length; e++) {
      const s = r.slice(e - w, e);
      const m = s.reduce((a, x) => a + x, 0) / w;
      vols.push(Math.sqrt((s.reduce((a, x) => a + (x - m) ** 2, 0) / (w - 1)) * annDays));
    }
    const now = vols[vols.length - 1];
    const sorted = [...vols].sort((a, b) => a - b);
    out.push({ window: w, now, min: sorted[0], median: sorted[Math.floor(sorted.length / 2)], max: sorted[sorted.length - 1], pct: vols.filter((v) => v < now).length / vols.length });
  }
  return out;
}

export interface SeasonRow {
  key: number;
  n: number;
  /** Mean log return (fraction). */
  mean: number;
  /** Share of positive returns. */
  hit: number;
  /** t-statistic of the mean. */
  t: number;
}

/** Average return and hit rate grouped by a time key (UTC weekday 0–6, hour 0–23 or month 0–11). */
export function seasonality(bars: ReadonlyArray<{ t: number; c: number }>, by: 'weekday' | 'hour' | 'month'): SeasonRow[] {
  const g = new Map<number, number[]>();
  for (let i = 1; i < bars.length; i++) {
    const a = bars[i - 1].c;
    const b = bars[i].c;
    if (!(a > 0 && b > 0)) continue;
    const d = new Date(bars[i].t);
    const k = by === 'weekday' ? d.getUTCDay() : by === 'hour' ? d.getUTCHours() : d.getUTCMonth();
    if (!g.has(k)) g.set(k, []);
    g.get(k)!.push(Math.log(b / a));
  }
  return [...g.entries()]
    .sort((x, y) => x[0] - y[0])
    .map(([key, xs]) => {
      const n = xs.length;
      const mean = xs.reduce((s, x) => s + x, 0) / n;
      const sd = n > 1 ? Math.sqrt(xs.reduce((s, x) => s + (x - mean) ** 2, 0) / (n - 1)) : NaN;
      return { key, n, mean, hit: xs.filter((x) => x > 0).length / n, t: sd > 0 ? mean / (sd / Math.sqrt(n)) : NaN };
    });
}

// ── Relative value: pair spread, hedge ratio, cointegration (RV / HS) ──

export interface PairStat {
  n: number;
  /** Hedge ratio: log A ≈ α + β log B (OLS on the window). */
  beta: number;
  /** Spread z-score now (spread − mean) / sd over the window. */
  z: number;
  /** Engle-Granger: Dickey-Fuller t-statistic of the spread (more negative = more mean-reverting). */
  adfT: number;
  /** Cointegrated at 5 %: t below the two-variable Engle-Granger critical value, MacKinnon (2010) for n − 1 (≈ −3.39 at n = 120). */
  coint: boolean;
  /** Mean-reversion half-life of the spread, in bars (NaN when it does not revert). */
  halfLife: number;
  /** Correlation of the log returns. */
  corr: number;
}

/** Pair statistics on the last `n` aligned closes of two series (aligned on their latest close). */
export function pairStats(a: readonly number[], b: readonly number[], n = 120): PairStat | undefined {
  const len = Math.min(n, a.length, b.length);
  if (len < 30) return undefined;
  const la = a.slice(-len).map(Math.log);
  const lb = b.slice(-len).map(Math.log);
  if (la.some((x) => !Number.isFinite(x)) || lb.some((x) => !Number.isFinite(x))) return undefined;
  const mean = (x: number[]) => x.reduce((s, v) => s + v, 0) / x.length;
  const ma = mean(la);
  const mb = mean(lb);
  let sab = 0;
  let sbb = 0;
  for (let i = 0; i < len; i++) {
    sab += (la[i] - ma) * (lb[i] - mb);
    sbb += (lb[i] - mb) ** 2;
  }
  if (!(sbb > 0)) return undefined;
  const beta = sab / sbb;
  const alpha = ma - beta * mb;
  const sp = la.map((x, i) => x - alpha - beta * lb[i]);
  const ms = mean(sp);
  const sd = Math.sqrt(sp.reduce((s, v) => s + (v - ms) ** 2, 0) / (len - 1));
  const z = sd > 0 ? (sp[len - 1] - ms) / sd : NaN;
  // Dickey-Fuller on the spread: Δs_t = γ s_{t−1} + e (no constant: the OLS spread has mean 0).
  let sxy = 0;
  let sxx = 0;
  for (let i = 1; i < len; i++) {
    sxy += sp[i - 1] * (sp[i] - sp[i - 1]);
    sxx += sp[i - 1] ** 2;
  }
  const g = sxx > 0 ? sxy / sxx : 0;
  let sse = 0;
  for (let i = 1; i < len; i++) sse += (sp[i] - sp[i - 1] - g * sp[i - 1]) ** 2;
  const se = Math.sqrt(sse / (len - 2) / sxx);
  const adfT = se > 0 ? g / se : NaN;
  // γ ≤ −1: the spread flips sign every bar (reverts within one bar).
  const halfLife = g <= -1 ? 1 : g < 0 ? Math.max(1, -Math.log(2) / Math.log(1 + g)) : NaN;
  const ra: number[] = [];
  const rb: number[] = [];
  for (let i = 1; i < len; i++) {
    ra.push(la[i] - la[i - 1]);
    rb.push(lb[i] - lb[i - 1]);
  }
  const mra = mean(ra);
  const mrb = mean(rb);
  let c1 = 0;
  let c2 = 0;
  let c3 = 0;
  for (let i = 0; i < ra.length; i++) {
    c1 += (ra[i] - mra) * (rb[i] - mrb);
    c2 += (ra[i] - mra) ** 2;
    c3 += (rb[i] - mrb) ** 2;
  }
  return { n: len, beta, z, adfT, coint: adfT < mackinnonCrit(len - 1, 2)['5%'], halfLife, corr: c2 > 0 && c3 > 0 ? c1 / Math.sqrt(c2 * c3) : NaN };
}

// ── Economic surprise index per currency (like the Citi Economic Surprise Index) ──

export interface SurpriseObs {
  ts: number;
  currency: string;
  /** +1 better than forecast, −1 worse, 0 in line. */
  sign: 1 | -1 | 0;
  /** Impact weight (High 3, Medium 1). */
  w: number;
}

/** Impact-weighted, exponentially decayed mean of surprise signs per currency (−1 … +1), with the count used. */
export function surpriseIndex(obs: readonly SurpriseObs[], now: number, halfLifeDays = 7, maxDays = 30): Array<{ currency: string; index: number; n: number }> {
  const acc = new Map<string, { num: number; den: number; n: number }>();
  for (const o of obs) {
    const age = (now - o.ts) / 86_400_000;
    if (age < 0 || age > maxDays || !(o.w > 0)) continue;
    const k = o.w * Math.pow(0.5, age / halfLifeDays);
    const a = acc.get(o.currency) ?? { num: 0, den: 0, n: 0 };
    a.num += k * o.sign;
    a.den += k;
    a.n++;
    acc.set(o.currency, a);
  }
  return [...acc.entries()].map(([currency, a]) => ({ currency, index: a.den ? a.num / a.den : 0, n: a.n })).sort((x, y) => y.index - x.index);
}

// ── Policy-rate path from Fed funds futures (like WIRP / FedWatch) ──

export const FUT_MONTH_CODE = ['F', 'G', 'H', 'J', 'K', 'M', 'N', 'Q', 'U', 'V', 'X', 'Z'];

export interface RatePathRow {
  /** First day of the contract month (UTC ms). */
  month: number;
  /** Implied average rate for the month, % (100 − price). */
  rate: number;
  /** Change vs the current effective rate, basis points. */
  bp: number;
  /** The same in 25 bp moves (negative = cuts). */
  moves: number;
}

/** Implied monthly path: each Fed funds future settles on 100 − the month's average effective rate. */
export function ratePath(quotes: ReadonlyArray<{ month: number; price: number }>, effr: number): RatePathRow[] {
  return quotes
    .filter((q) => q.price > 50 && q.price < 100)
    .sort((a, b) => a.month - b.month)
    .map((q) => {
      const rate = 100 - q.price;
      const bp = (rate - effr) * 100;
      return { month: q.month, rate, bp, moves: bp / 25 };
    });
}

/**
 * FedWatch method for a meeting inside a contract month: the month's average = (d·pre + (N−d)·post) / N, so
 * post = (N·avg − d·pre) / (N − d). Returns the implied post-meeting rate and the probability of each outcome in
 * 25 bp steps (the nearest two steps around the implied move).
 */
export function meetingOdds(monthAvg: number, preRate: number, meetingDay: number, daysInMonth: number): { post: number; moveBp: number; outcomes: Array<{ bp: number; p: number }> } | undefined {
  const N = daysInMonth;
  const d = meetingDay - 1;
  if (!(N > 0) || d < 0 || d >= N - 1) return undefined;
  const post = (N * monthAvg - d * preRate) / (N - d);
  const moveBp = (post - preRate) * 100;
  const lo = Math.floor(moveBp / 25) * 25;
  const hi = lo + 25;
  const pHi = (moveBp - lo) / 25;
  const outcomes = [
    { bp: lo, p: 1 - pHi },
    { bp: hi, p: pHi },
  ].filter((o) => o.p > 0.005);
  return { post, moveBp, outcomes };
}
