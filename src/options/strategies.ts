/**
 * Multi-leg option strategies for the Option tab: templates, a strike picker by delta / width, and risk metrics.
 *  - Legs are per-share prices; one contract = 100 shares (US equity / ETF options). Stock legs are in shares.
 *  - analyze(): P&L at the first expiry over a log-spaced price grid (±6 σ), later legs valued by BSM at their
 *    remaining time; max profit / loss (unbounded detected from the tail slopes), breakevens, probability of
 *    profit and expected value under the risk-neutral lognormal (no drift view — a fair-odds baseline, not a
 *    forecast), return on risk, P(max profit), aggregated Greeks, and Reg-T-style buying power.
 *  - pnlAt(): P&L at any price and date with an IV shift (the scenario / heat-map grid).
 * Pure functions, no I/O.
 */
import type { UsChain, UsContract } from './chain';
import { ofExpiry, strikesOf } from './chain';
import { bsm, yearsBetween, YEAR_MS, type Right } from './pricing';

export const MULT = 100;

export interface OptLeg {
  kind: Right | 'stock';
  /** Signed quantity: + long, − short. Contracts for options, shares for stock. */
  qty: number;
  strike?: number;
  expiry?: number;
  expDate?: string;
  /** Entry price per share (option premium, or the stock price). */
  price: number;
  iv?: number;
  occ?: string;
}

export type Outlook = 'bullish' | 'bearish' | 'neutral' | 'volatile' | 'income';

export interface Template {
  key: string;
  name: string;
  outlook: Outlook;
  /** Defined risk (max loss known up front). */
  defined: boolean;
  /** Needs a second (later) expiry. */
  twoExpiries?: boolean;
  /** One line on when professionals use it. */
  use: string;
}

export const TEMPLATES: Template[] = [
  { key: 'long_call', name: 'Long call', outlook: 'bullish', defined: true, use: 'Directional upside with limited risk; buy when IV is low.' },
  { key: 'long_put', name: 'Long put', outlook: 'bearish', defined: true, use: 'Directional downside or a hedge; buy when IV is low.' },
  { key: 'covered_call', name: 'Covered call', outlook: 'income', defined: false, use: 'Own 100 shares, sell an OTM call (~0.30Δ, 30–45 DTE) for income.' },
  { key: 'cash_secured_put', name: 'Cash-secured put', outlook: 'income', defined: false, use: 'Get paid to buy shares lower (~0.30Δ); the first leg of the wheel.' },
  { key: 'protective_put', name: 'Protective put', outlook: 'bullish', defined: true, use: 'Insure 100 shares against a drop.' },
  { key: 'collar', name: 'Collar', outlook: 'neutral', defined: true, use: 'Shares + long put paid for by a short call: low-cost protection.' },
  { key: 'bull_call_spread', name: 'Bull call debit spread', outlook: 'bullish', defined: true, use: 'Cheaper upside: buy ATM call, sell a higher call.' },
  { key: 'bear_put_spread', name: 'Bear put debit spread', outlook: 'bearish', defined: true, use: 'Cheaper downside: buy ATM put, sell a lower put.' },
  { key: 'bull_put_spread', name: 'Bull put credit spread', outlook: 'bullish', defined: true, use: 'Sell an OTM put (~0.30Δ), buy a lower one; high POP, defined risk.' },
  { key: 'bear_call_spread', name: 'Bear call credit spread', outlook: 'bearish', defined: true, use: 'Sell an OTM call (~0.30Δ), buy a higher one.' },
  { key: 'iron_condor', name: 'Iron condor', outlook: 'neutral', defined: true, use: 'Sell ~0.16Δ put and call spreads: range-bound, high IV rank, 30–45 DTE.' },
  { key: 'iron_butterfly', name: 'Iron butterfly', outlook: 'neutral', defined: true, use: 'Sell the ATM straddle, buy wings: pinned markets, larger credit.' },
  { key: 'short_strangle', name: 'Short strangle', outlook: 'neutral', defined: false, use: 'Sell ~0.16Δ put and call; undefined risk — size small.' },
  { key: 'short_straddle', name: 'Short straddle', outlook: 'neutral', defined: false, use: 'Sell ATM put and call; maximum theta, undefined risk.' },
  { key: 'long_straddle', name: 'Long straddle', outlook: 'volatile', defined: true, use: 'Expecting a big move either way (low IV before an event).' },
  { key: 'long_strangle', name: 'Long strangle', outlook: 'volatile', defined: true, use: 'Cheaper big-move bet with OTM options.' },
  { key: 'call_butterfly', name: 'Long call butterfly', outlook: 'neutral', defined: true, use: 'Cheap bet on a pin at the middle strike.' },
  { key: 'bwb_put', name: 'Broken-wing put butterfly', outlook: 'bullish', defined: true, use: 'Put butterfly with a wider lower wing: credit, no upside risk.' },
  { key: 'jade_lizard', name: 'Jade lizard', outlook: 'bullish', defined: false, use: 'Short put + bear call spread; credit ≥ call width = no upside risk.' },
  { key: 'call_calendar', name: 'Call calendar', outlook: 'neutral', defined: true, twoExpiries: true, use: 'Sell front, buy back month at the same strike: theta + vega long.' },
  { key: 'pmcc', name: "Poor man's covered call", outlook: 'bullish', defined: true, twoExpiries: true, use: 'Deep ITM back-month call (~0.80Δ) + short front OTM call.' },
  { key: 'put_ratio', name: 'Put ratio spread (1×2)', outlook: 'neutral', defined: false, use: 'Buy 1 put, sell 2 lower: credit or small debit, risk below.' },
];

export function template(key: string): Template | undefined {
  return TEMPLATES.find((t) => t.key === key);
}

export interface BuildParams {
  expDate: string;
  /** Back month for calendars / diagonals. */
  backDate?: string;
  /** Target |delta| of the short strike(s). Default per template. */
  delta?: number;
  /** Wing width in strikes (1 = next listed strike). */
  width?: number;
  qty?: number;
  /** Price legs at mid (default) or natural (buy at ask, sell at bid). */
  fill?: 'mid' | 'natural';
}

function fillPrice(c: UsContract, side: 1 | -1, fill: 'mid' | 'natural'): number {
  if (fill === 'natural') {
    const px = side > 0 ? c.ask : c.bid;
    if (px !== undefined && px > 0) return px;
  }
  return c.fair ?? c.mark;
}

function legOf(c: UsContract, qty: number, fill: 'mid' | 'natural'): OptLeg {
  return { kind: c.right, qty, strike: c.strike, expiry: c.expiry, expDate: c.expDate, price: fillPrice(c, qty > 0 ? 1 : -1, fill), iv: c.ivs ?? c.iv, occ: c.occ };
}

/** Quoted contract of `right` whose |Δ| is nearest `target`. */
export function byDelta(cs: readonly UsContract[], target: number): UsContract | undefined {
  let best: UsContract | undefined;
  for (const c of cs) {
    if (!c.greeks || !(c.mark > 0)) continue;
    if (!best || Math.abs(Math.abs(c.greeks.delta) - target) < Math.abs(Math.abs(best.greeks!.delta) - target)) best = c;
  }
  return best;
}

/** Contract `steps` listed strikes away from `from` (+ up, − down) in the same expiry / right. */
function stepStrike(cs: readonly UsContract[], from: UsContract, steps: number): UsContract | undefined {
  const sorted = cs.filter((c) => c.mark > 0 || c.bid !== undefined).sort((a, b) => a.strike - b.strike);
  const i = sorted.findIndex((c) => c.strike === from.strike);
  if (i < 0) return undefined;
  return sorted[Math.max(0, Math.min(sorted.length - 1, i + steps))];
}

function nearestStrike(cs: readonly UsContract[], k: number): UsContract | undefined {
  let best: UsContract | undefined;
  for (const c of cs) if (c.mark > 0 && (!best || Math.abs(c.strike - k) < Math.abs(best.strike - k))) best = c;
  return best;
}

/**
 * Legs for template `key` from the chain: short strikes by delta, wings `width` listed strikes further out.
 * Throws with a readable reason when the chain has no suitable quotes.
 */
export function buildStrategy(chain: UsChain, key: string, p: BuildParams): OptLeg[] {
  const fill = p.fill ?? 'mid';
  const n = Math.max(1, Math.round(p.qty ?? 1));
  const w = Math.max(1, Math.round(p.width ?? 1));
  const calls = ofExpiry(chain, p.expDate, 'call');
  const puts = ofExpiry(chain, p.expDate, 'put');
  const S = chain.spot;
  const need = (c: UsContract | undefined, what: string): UsContract => {
    if (!c) throw new Error(`no quoted ${what} in ${p.expDate}`);
    return c;
  };
  const stock = (shares: number): OptLeg => ({ kind: 'stock', qty: shares, price: S });
  const atmC = () => need(nearestStrike(calls, S), 'ATM call');
  const atmP = () => need(nearestStrike(puts, S), 'ATM put');
  const d = (def: number) => p.delta ?? def;
  switch (key) {
    case 'long_call':
      return [legOf(need(byDelta(calls, d(0.5)), 'call'), n, fill)];
    case 'long_put':
      return [legOf(need(byDelta(puts, d(0.5)), 'put'), n, fill)];
    case 'covered_call':
      return [stock(100 * n), legOf(need(byDelta(calls, d(0.3)), 'call'), -n, fill)];
    case 'cash_secured_put':
      return [legOf(need(byDelta(puts, d(0.3)), 'put'), -n, fill)];
    case 'protective_put':
      return [stock(100 * n), legOf(need(byDelta(puts, d(0.3)), 'put'), n, fill)];
    case 'collar':
      return [stock(100 * n), legOf(need(byDelta(puts, d(0.25)), 'put'), n, fill), legOf(need(byDelta(calls, d(0.25)), 'call'), -n, fill)];
    case 'bull_call_spread': {
      const lo = atmC();
      return [legOf(lo, n, fill), legOf(need(stepStrike(calls, lo, w), 'upper call'), -n, fill)];
    }
    case 'bear_put_spread': {
      const hi = atmP();
      return [legOf(hi, n, fill), legOf(need(stepStrike(puts, hi, -w), 'lower put'), -n, fill)];
    }
    case 'bull_put_spread': {
      const sp = need(byDelta(puts, d(0.3)), 'short put');
      return [legOf(sp, -n, fill), legOf(need(stepStrike(puts, sp, -w), 'long put'), n, fill)];
    }
    case 'bear_call_spread': {
      const sc = need(byDelta(calls, d(0.3)), 'short call');
      return [legOf(sc, -n, fill), legOf(need(stepStrike(calls, sc, w), 'long call'), n, fill)];
    }
    case 'iron_condor': {
      const sp = need(byDelta(puts, d(0.16)), 'short put');
      const sc = need(byDelta(calls, d(0.16)), 'short call');
      // Equal dollar wings: the wider of the two sides' `width`-strike steps, matched on the other side.
      const lp0 = need(stepStrike(puts, sp, -w), 'long put');
      const lc0 = need(stepStrike(calls, sc, w), 'long call');
      const dw = Math.max(sp.strike - lp0.strike, lc0.strike - sc.strike);
      const lp = need(nearestStrike(puts.filter((x) => x.strike < sp.strike), sp.strike - dw), 'long put');
      const lc = need(nearestStrike(calls.filter((x) => x.strike > sc.strike), sc.strike + dw), 'long call');
      return [legOf(lp, n, fill), legOf(sp, -n, fill), legOf(sc, -n, fill), legOf(lc, n, fill)];
    }
    case 'iron_butterfly': {
      const c = atmC();
      const pp = need(puts.find((x) => x.strike === c.strike), 'ATM put');
      const lp0 = need(stepStrike(puts, pp, -w), 'long put');
      const lc0 = need(stepStrike(calls, c, w), 'long call');
      const dw = Math.max(pp.strike - lp0.strike, lc0.strike - c.strike);
      const lp = need(nearestStrike(puts.filter((x) => x.strike < pp.strike), pp.strike - dw), 'long put');
      const lc = need(nearestStrike(calls.filter((x) => x.strike > c.strike), c.strike + dw), 'long call');
      return [legOf(lp, n, fill), legOf(pp, -n, fill), legOf(c, -n, fill), legOf(lc, n, fill)];
    }
    case 'short_strangle':
      return [legOf(need(byDelta(puts, d(0.16)), 'put'), -n, fill), legOf(need(byDelta(calls, d(0.16)), 'call'), -n, fill)];
    case 'short_straddle': {
      const c = atmC();
      return [legOf(need(puts.find((x) => x.strike === c.strike), 'ATM put'), -n, fill), legOf(c, -n, fill)];
    }
    case 'long_straddle': {
      const c = atmC();
      return [legOf(need(puts.find((x) => x.strike === c.strike), 'ATM put'), n, fill), legOf(c, n, fill)];
    }
    case 'long_strangle':
      return [legOf(need(byDelta(puts, d(0.25)), 'put'), n, fill), legOf(need(byDelta(calls, d(0.25)), 'call'), n, fill)];
    case 'call_butterfly': {
      const mid = atmC();
      return [legOf(need(stepStrike(calls, mid, -w), 'lower call'), n, fill), legOf(mid, -2 * n, fill), legOf(need(stepStrike(calls, mid, w), 'upper call'), n, fill)];
    }
    case 'bwb_put': {
      const mid = need(byDelta(puts, d(0.3)), 'body put');
      return [legOf(need(stepStrike(puts, mid, w), 'upper put'), n, fill), legOf(mid, -2 * n, fill), legOf(need(stepStrike(puts, mid, -2 * w), 'lower put'), n, fill)];
    }
    case 'jade_lizard': {
      const sp = need(byDelta(puts, d(0.3)), 'short put');
      const sc = need(byDelta(calls, 0.2), 'short call');
      return [legOf(sp, -n, fill), legOf(sc, -n, fill), legOf(need(stepStrike(calls, sc, w), 'long call'), n, fill)];
    }
    case 'call_calendar': {
      if (!p.backDate) throw new Error('pick a back-month expiry');
      const f = atmC();
      const back = need(ofExpiry(chain, p.backDate, 'call').find((x) => x.strike === f.strike), 'back-month call at the same strike');
      return [legOf(f, -n, fill), legOf(back, n, fill)];
    }
    case 'pmcc': {
      if (!p.backDate) throw new Error('pick a back-month expiry (LEAPS ideally)');
      const longC = need(byDelta(ofExpiry(chain, p.backDate, 'call'), 0.8), 'deep ITM back-month call');
      const shortC = need(byDelta(calls, d(0.3)), 'short front call');
      return [legOf(longC, n, fill), legOf(shortC, -n, fill)];
    }
    case 'put_ratio': {
      const lp = need(byDelta(puts, 0.4), 'long put');
      return [legOf(lp, n, fill), legOf(need(stepStrike(puts, lp, -Math.max(2, w)), 'short puts'), -2 * n, fill)];
    }
    default:
      throw new Error(`unknown strategy ${key}`);
  }
}

// ── Valuation ─────────────────────────────────────────────────────────────────

export interface Env {
  r: number;
  q: number;
  /** Valuation time, ms. */
  now: number;
}

function legValue(l: OptLeg, S: number, at: number, env: Env, ivShift = 0): number {
  if (l.kind === 'stock') return S;
  const T = Math.max(0, ((l.expiry ?? at) - at) / YEAR_MS);
  return bsm({ right: l.kind, S, K: l.strike ?? S, T, sigma: Math.max(0.01, (l.iv ?? 0.3) + ivShift), r: env.r, q: env.q }).price;
}

const unitOf = (l: OptLeg) => (l.kind === 'stock' ? 1 : MULT);

/** P&L in $ at underlying `S`, time `at` (ms) and IV shifted by `ivShift` (fraction). */
export function pnlAt(legs: readonly OptLeg[], S: number, at: number, env: Env, ivShift = 0): number {
  let s = 0;
  for (const l of legs) s += l.qty * unitOf(l) * (legValue(l, S, Math.min(at, l.expiry ?? at), env, ivShift) - l.price);
  return s;
}

/** Net premium: + debit paid, − credit received ($). */
export function netDebit(legs: readonly OptLeg[]): number {
  return legs.reduce((a, l) => a + l.qty * unitOf(l) * l.price, 0);
}

export interface PosGreeks {
  delta: number;
  gamma: number;
  theta: number;
  vega: number;
  rho: number;
}

/** Position Greeks in $-per-unit terms: delta = share-equivalent, theta $/day, vega $/vol point, gamma Δ per $1. */
export function positionGreeks(legs: readonly OptLeg[], S: number, env: Env): PosGreeks {
  const g = { delta: 0, gamma: 0, theta: 0, vega: 0, rho: 0 };
  for (const l of legs) {
    if (l.kind === 'stock') {
      g.delta += l.qty;
      continue;
    }
    const T = yearsBetween(env.now, l.expiry ?? env.now);
    const x = bsm({ right: l.kind, S, K: l.strike ?? S, T, sigma: l.iv ?? 0.3, r: env.r, q: env.q });
    const k = l.qty * MULT;
    g.delta += k * x.delta;
    g.gamma += k * x.gamma;
    g.theta += k * x.theta;
    g.vega += k * x.vega;
    g.rho += k * x.rho;
  }
  return g;
}

export interface Analysis {
  /** + debit / − credit, $. */
  net: number;
  maxProfit: number;
  maxLoss: number;
  unlimitedProfit: boolean;
  unlimitedLoss: boolean;
  breakevens: number[];
  /** Probability of any profit at the first expiry (risk-neutral lognormal). */
  pop: number;
  /** P(P&L ≥ 99 % of max profit). */
  pMax: number;
  /** Expected P&L at expiry under the same distribution, $. */
  ev: number;
  /** maxProfit / |maxLoss| when both are bounded. */
  ror?: number;
  /** Reg-T style capital required, $ (defined risk: max loss; naked: the 20 %-rule estimate; stock at 100 %). */
  buyingPower: number;
  greeks: PosGreeks;
  /** Vol used for the distribution (premium-weighted IV of the option legs). */
  sigma: number;
  firstExpiry: number;
  /** Curve at the first expiry and at `now`, for charts. */
  curve: Array<{ S: number; expiry: number; now: number }>;
}

function nakedMargin(l: OptLeg, S: number): number {
  // Reg-T naked short option: max(20 % × S − OTM amount, 10 % × strike (put) / S (call)) + premium, per share.
  const K = l.strike ?? S;
  const otm = l.kind === 'call' ? Math.max(0, K - S) : Math.max(0, S - K);
  const floor = l.kind === 'call' ? 0.1 * S : 0.1 * K;
  return (Math.max(0.2 * S - otm, floor) + l.price) * MULT * Math.abs(l.qty);
}

/** Full risk profile of a position (see module comment). */
export interface AnalyzeOpts {
  points?: number;
  curve?: boolean;
  /**
   * Smile of the first expiry, K → IV. When given, probabilities come from the market's risk-neutral density
   * (Breeden-Litzenberger: F(K) = 1 + e^(rT) ∂C/∂K with C priced on the smile), so a trade priced at the mid has
   * EV ≈ 0 and narrow spreads get the skew-consistent POP. Without it a flat lognormal at `sigma` is used.
   */
  ivAt?: (K: number) => number | undefined;
  /** Flat vol for the distribution (e.g. realized vol for an "if realized vol persists" view). */
  sigma?: number;
}

export function analyze(legs: readonly OptLeg[], S: number, env: Env, o: AnalyzeOpts = {}): Analysis {
  const opts = legs.filter((l) => l.kind !== 'stock');
  const firstExpiry = opts.length ? Math.min(...opts.map((l) => l.expiry ?? env.now)) : env.now + 30 * 86_400_000;
  const T = yearsBetween(env.now, firstExpiry);
  const wsum = opts.reduce((a, l) => a + Math.abs(l.qty) * l.price, 0);
  const legSigma = wsum > 0 ? opts.reduce((a, l) => a + Math.abs(l.qty) * l.price * (l.iv ?? 0.3), 0) / wsum : opts[0]?.iv ?? 0.3;
  const atmIv = o.ivAt?.(S);
  const sigma = o.sigma ?? (atmIv !== undefined && atmIv > 0 ? atmIv : legSigma);
  // The grid is never narrower than ±30 %; the probabilities use the real spread (a trade expiring today is not a 5 % one).
  const sd = Math.max(0.05, sigma * Math.sqrt(T));
  const sdReal = Math.max(1e-4, sigma * Math.sqrt(T));
  const mu = (env.r - env.q - 0.5 * sigma * sigma) * T;
  // Log-spaced grid ±6σ, plus every strike so kinks are exact.
  const N = o.points ?? 600;
  const xs: number[] = [];
  for (let i = 0; i <= N; i++) xs.push(S * Math.exp(mu + sd * (-6 + (12 * i) / N)));
  for (const l of opts) if (l.strike && l.strike > xs[0] && l.strike < xs[N]) xs.push(l.strike);
  xs.sort((a, b) => a - b);
  const atExp = xs.map((x) => pnlAt(legs, x, firstExpiry, env));
  const wantCurve = o.curve !== false;
  const nowCurve = wantCurve ? xs.map((x) => pnlAt(legs, x, env.now, env)) : [];
  // Tails: slope beyond the grid decides unbounded profit / loss.
  const hiSlope = pnlAt(legs, xs[N] * 4, firstExpiry, env) - atExp[atExp.length - 1];
  const loVal = pnlAt(legs, 1e-6, firstExpiry, env);
  let maxProfit = Math.max(...atExp, loVal);
  let maxLoss = Math.min(...atExp, loVal);
  const unlimitedProfit = hiSlope > 1e-6 * Math.max(1, Math.abs(maxProfit));
  // Only a net short upside can lose without limit (a long later call covers a short one; its model value lagging the
  // stock by the dividend is not a loss that grows forever).
  const upside = legs.reduce((a, l) => a + (l.kind === 'call' ? l.qty : l.kind === 'stock' ? l.qty / MULT : 0), 0);
  const unlimitedLoss = upside < -1e-9 && hiSlope < -1e-6 * Math.max(1, Math.abs(maxLoss));
  if (unlimitedProfit) maxProfit = Infinity;
  if (unlimitedLoss) maxLoss = -Infinity;
  const breakevens: number[] = [];
  for (let i = 1; i < xs.length; i++) {
    const a = atExp[i - 1];
    const b = atExp[i];
    if ((a < 0 && b >= 0) || (a >= 0 && b < 0)) {
      if (a === b) continue;
      const x = xs[i - 1] + ((0 - a) / (b - a)) * (xs[i] - xs[i - 1]);
      if (!breakevens.some((y) => Math.abs(y - x) < S * 1e-4)) breakevens.push(x);
    }
  }
  // Probability mass per grid cell (lognormal), trapezoid on the cell midpoint.
  let pop = 0;
  let pMax = 0;
  let ev = 0;
  let mass = 0;
  const lognCdf = (x: number) => {
    const z = (Math.log(x / S) - mu) / sdReal;
    return 0.5 * (1 + erf(z / Math.SQRT2));
  };
  const cdfAt = o.ivAt && o.sigma === undefined ? smileCdf(S, T, env, o.ivAt) : undefined;
  // Monotone, clamped CDF on the grid (the smile can be noisy between listed strikes).
  const F = new Float64Array(xs.length);
  let run = 0;
  for (let i = 0; i < xs.length; i++) {
    const v = cdfAt ? cdfAt(xs[i]) : lognCdf(xs[i]);
    run = Math.max(run, Math.min(1, Math.max(0, Number.isFinite(v) ? v : run)));
    F[i] = run;
  }
  const cdfIdx = (i: number) => F[i];
  const finiteMax = Number.isFinite(maxProfit) ? maxProfit : Infinity;
  for (let i = 1; i < xs.length; i++) {
    const p = cdfIdx(i) - cdfIdx(i - 1);
    if (!(p > 0)) continue;
    const v = (atExp[i] + atExp[i - 1]) / 2;
    mass += p;
    ev += p * v;
    if (v > 0) pop += p;
    if (finiteMax !== Infinity && v >= finiteMax * 0.99 - 1e-9 && finiteMax > 0) pMax += p;
  }
  // Tails outside ±6σ carry ~2e-9 probability: ignore, renormalise.
  if (mass > 0) {
    pop /= mass;
    pMax /= mass;
    ev /= mass;
  }
  const net = netDebit(legs);
  // Buying power: defined risk → max loss; otherwise stock at cost + naked shorts not covered by longs / shares.
  let bp: number;
  if (!unlimitedLoss && Number.isFinite(maxLoss) && !opts.some((l) => l.qty < 0 && l.kind === 'put' && !coveredPut(l, legs))) bp = Math.max(0, -maxLoss);
  else {
    bp = 0;
    for (const l of legs) {
      if (l.kind === 'stock') bp += Math.max(0, l.qty) * l.price;
      else if (l.qty < 0) {
        if (l.kind === 'put' && !coveredPut(l, legs)) bp += Math.max(nakedMargin(l, S), 0);
        else if (l.kind === 'call' && !coveredCall(l, legs)) bp += nakedMargin(l, S);
      } else bp += l.qty * MULT * l.price;
    }
    bp = Math.max(bp, Number.isFinite(maxLoss) ? -maxLoss : 0);
  }
  // Cash-secured put: the cash for 100 shares at the strike minus the credit.
  if (opts.length === 1 && legs.length === 1 && opts[0].kind === 'put' && opts[0].qty < 0) bp = Math.abs(opts[0].qty) * MULT * ((opts[0].strike ?? 0) - opts[0].price);
  const ror = Number.isFinite(maxProfit) && Number.isFinite(maxLoss) && maxLoss < 0 ? maxProfit / -maxLoss : undefined;
  const step = Math.max(1, Math.floor(xs.length / 240));
  const curve: Analysis['curve'] = [];
  if (wantCurve) for (let i = 0; i < xs.length; i += step) curve.push({ S: xs[i], expiry: atExp[i], now: nowCurve[i] });
  return { net, maxProfit, maxLoss, unlimitedProfit, unlimitedLoss, breakevens, pop, pMax, ev, ror, buyingPower: bp, greeks: wantCurve ? positionGreeks(legs, S, env) : { delta: 0, gamma: 0, theta: 0, vega: 0, rho: 0 }, sigma, firstExpiry, curve };
}

/**
 * Risk-neutral CDF from a smile: F(K) = 1 + e^(rT) · ∂C/∂K, the call priced at σ(K) (central difference, step 0.2 %
 * of spot). Falls back to N(−d2) at a strike the smile does not cover.
 */
export function smileCdf(S: number, T: number, env: Env, ivAt: (K: number) => number | undefined): (K: number) => number {
  const h = S * 0.002;
  const C = (K: number) => {
    const v = ivAt(K);
    return bsm({ right: 'call', S, K, T, sigma: v !== undefined && v > 0 ? v : 0.3, r: env.r, q: env.q }).price;
  };
  const ert = Math.exp(env.r * T);
  return (K: number) => (K <= h ? 0 : 1 + (ert * (C(K + h) - C(K - h))) / (2 * h));
}

/** A short put is covered by a long put with expiry ≥ it, at any strike: the loss is bounded (credit or debit vertical, condor wing). */
function coveredPut(l: OptLeg, legs: readonly OptLeg[]): boolean {
  const need = -l.qty;
  const have = legs.filter((x) => x.kind === 'put' && x.qty > 0 && (x.expiry ?? 0) >= (l.expiry ?? 0)).reduce((a, x) => a + x.qty, 0);
  return have >= need;
}

/** A short call is covered by shares or a long call (any strike, later-or-equal expiry). */
function coveredCall(l: OptLeg, legs: readonly OptLeg[]): boolean {
  const need = -l.qty;
  const shares = legs.filter((x) => x.kind === 'stock' && x.qty > 0).reduce((a, x) => a + x.qty, 0) / MULT;
  const calls = legs.filter((x) => x.kind === 'call' && x.qty > 0 && (x.expiry ?? 0) >= (l.expiry ?? 0)).reduce((a, x) => a + x.qty, 0);
  return shares + calls >= need;
}

/** Abramowitz-Stegun 7.1.26 erf (|error| < 1.5e-7). */
export function erf(x: number): number {
  const s = x < 0 ? -1 : 1;
  const a = Math.abs(x);
  const t = 1 / (1 + 0.3275911 * a);
  const y = 1 - ((((1.061405429 * t - 1.453152027) * t + 1.421413741) * t - 0.284496736) * t + 0.254829592) * t * Math.exp(-a * a);
  return s * y;
}

/** Strategy name from its legs when it matches no template (shown in positions). */
export function describeLegs(legs: readonly OptLeg[]): string {
  return legs
    .map((l) => (l.kind === 'stock' ? `${l.qty > 0 ? '+' : ''}${l.qty} sh` : `${l.qty > 0 ? '+' : ''}${l.qty} ${l.expDate?.slice(5) ?? ''} ${l.strike}${l.kind === 'call' ? 'C' : 'P'}`))
    .join(' / ');
}

/** Listed strikes of an expiry near spot (for the builder's strike pickers). */
export function strikeChoices(chain: UsChain, expDate: string, around = 30): number[] {
  const ks = strikesOf(chain, expDate);
  const i = ks.findIndex((k) => k >= chain.spot);
  const c = i < 0 ? ks.length - 1 : i;
  return ks.slice(Math.max(0, c - around), c + around);
}
