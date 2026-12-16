/**
 * GARCH-family volatility models for option trading — after K. Juttmann, "GARCH models in option trading"
 * (AENORM 56, 2007).
 *
 *  - Returns: r_t = 100 · ln(S_t / S_{t−1}) (daily, percent); ε_t = r_t − μ, ε_t = z_t σ_t, z ~ IID(0,1).
 *  - GARCH(1,1):  σ²_t = ω + α ε²_{t−1} + β σ²_{t−1}                          (ω > 0, α, β ≥ 0)
 *  - TARCH:       σ²_t = ω + α ε²_{t−1} + γ ε²_{t−1} I[ε_{t−1} < 0] + β σ²_{t−1}  (bad news raises vol more)
 *  - CTARCH:      σ²_t = m_t + α(ε²_{t−1} − m_{t−1}) + γ(ε²_{t−1} − m_{t−1}) I[ε_{t−1} < 0] + β(σ²_{t−1} − m_{t−1})
 *                 m_t  = ω + ρ(m_{t−1} − ω) + φ(ε²_{t−1} − σ²_{t−1})            (time-varying long-run level, ρ ≈ 0.99–1)
 *  - Estimation: maximum likelihood with Student-t errors (the paper found t errors fit better than normal),
 *    Nelder–Mead on transformed (unconstrained) parameters.
 *  - Trading rule: forecast the average variance over the option's remaining life; if the GARCH forecast is above
 *    the option's implied vol go long a delta-neutral portfolio (option + Δ hedge) for one day, else short it.
 *    The filtered rule trades only when |forecast − IV| exceeds a threshold. Daily return
 *    R_t = (Π_{t+1} − Π_t) / S_t for a long position, the negative for a short one.
 * Pure maths, no DOM.
 */

export type GarchKind = 'garch' | 'tarch' | 'ctarch';

export interface GarchParams {
  kind: GarchKind;
  mu: number;
  omega: number;
  alpha: number;
  beta: number;
  /** Leverage (asymmetry) term; 0 for plain GARCH. */
  gamma: number;
  /** CTARCH only: persistence of the long-run component. */
  rho: number;
  /** CTARCH only: reaction of the long-run component to the latest surprise. */
  phi: number;
  /** Student-t degrees of freedom (> 2). */
  nu: number;
}

export interface GarchFit {
  params: GarchParams;
  logLik: number;
  /** Conditional variance σ²_t per observation (percent² per day), same length as the returns. */
  variance: number[];
  /** Long-run component m_t (CTARCH) or the constant unconditional variance (GARCH / TARCH). */
  longRun: number[];
  /** One-step-ahead variance after the last return. */
  next: number;
  /** Next long-run level (CTARCH), else the unconditional variance. */
  nextLongRun: number;
  /** α + γ/2 + β: how slowly a shock fades. */
  persistence: number;
  n: number;
}

/** Daily percent log returns, as the paper defines them. */
export function pctLogReturns(closes: readonly number[]): number[] {
  const out: number[] = [];
  for (let i = 1; i < closes.length; i++) if (closes[i] > 0 && closes[i - 1] > 0) out.push(100 * Math.log(closes[i] / closes[i - 1]));
  return out;
}

const mean = (x: readonly number[]) => x.reduce((a, b) => a + b, 0) / Math.max(1, x.length);
const variance = (x: readonly number[]) => {
  const m = mean(x);
  return x.reduce((a, b) => a + (b - m) ** 2, 0) / Math.max(1, x.length - 1);
};

/** ln Γ(x), Lanczos (g = 7). */
export function lnGamma(x: number): number {
  const c = [0.99999999999980993, 676.5203681218851, -1259.1392167224028, 771.32342877765313, -176.61502916214059, 12.507343278686905, -0.13857109526572012, 9.9843695780195716e-6, 1.5056327351493116e-7];
  if (x < 0.5) return Math.log(Math.PI / Math.sin(Math.PI * x)) - lnGamma(1 - x);
  x -= 1;
  let a = c[0];
  const t = x + 7.5;
  for (let i = 1; i < 9; i++) a += c[i] / (x + i);
  return 0.5 * Math.log(2 * Math.PI) + (x + 0.5) * Math.log(t) - t + Math.log(a);
}

/** Variance recursion for given parameters. */
export function garchFilter(eps: readonly number[], p: GarchParams, init = variance(eps)): { variance: number[]; longRun: number[]; next: number; nextLongRun: number } {
  const n = eps.length;
  const v: number[] = new Array(n);
  const m: number[] = new Array(n);
  const uncond = p.kind === 'ctarch' ? p.omega : p.omega / Math.max(1e-9, 1 - p.alpha - p.gamma / 2 - p.beta);
  v[0] = init;
  m[0] = p.kind === 'ctarch' ? p.omega : uncond;
  const step = (i: number): [number, number] => {
    const e2 = eps[i] ** 2;
    const neg = eps[i] < 0 ? 1 : 0;
    if (p.kind === 'ctarch') {
      const mt = p.omega + p.rho * (m[i] - p.omega) + p.phi * (e2 - v[i]);
      const vt = mt + (p.alpha + p.gamma * neg) * (e2 - m[i]) + p.beta * (v[i] - m[i]);
      return [Math.max(1e-8, vt), mt];
    }
    const g = p.kind === 'tarch' ? p.gamma : 0;
    return [Math.max(1e-8, p.omega + (p.alpha + g * neg) * e2 + p.beta * v[i]), uncond];
  };
  for (let i = 1; i < n; i++) [v[i], m[i]] = step(i - 1);
  const [next, nextLongRun] = n ? step(n - 1) : [init, uncond];
  return { variance: v, longRun: m, next, nextLongRun };
}

/** Student-t log-likelihood of standardized residuals with unit variance. */
function tLogLik(eps: readonly number[], v: readonly number[], nu: number): number {
  const c = lnGamma((nu + 1) / 2) - lnGamma(nu / 2) - 0.5 * Math.log(Math.PI * (nu - 2));
  let s = 0;
  for (let i = 0; i < eps.length; i++) s += c - 0.5 * Math.log(v[i]) - ((nu + 1) / 2) * Math.log(1 + eps[i] ** 2 / (v[i] * (nu - 2)));
  return s;
}

/** Nelder–Mead minimiser (no derivatives). */
export function nelderMead(f: (x: number[]) => number, x0: number[], o: { step?: number; iters?: number; tol?: number } = {}): { x: number[]; fx: number } {
  const n = x0.length;
  const step = o.step ?? 0.5;
  let pts = [x0.slice(), ...x0.map((_, i) => x0.map((v, j) => (i === j ? v + step : v)))];
  let vals = pts.map(f);
  for (let it = 0; it < (o.iters ?? 600 * n); it++) {
    const idx = vals.map((_, i) => i).sort((a, b) => vals[a] - vals[b]);
    pts = idx.map((i) => pts[i]);
    vals = idx.map((i) => vals[i]);
    if (Math.abs(vals[n] - vals[0]) < (o.tol ?? 1e-9) * (1 + Math.abs(vals[0]))) break;
    const c = new Array(n).fill(0);
    for (let i = 0; i < n; i++) for (let j = 0; j < n; j++) c[j] += pts[i][j] / n;
    const at = (t: number) => c.map((v, j) => v + t * (pts[n][j] - v));
    const xr = at(-1);
    const fr = f(xr);
    if (fr < vals[0]) {
      const xe = at(-2);
      const fe = f(xe);
      [pts[n], vals[n]] = fe < fr ? [xe, fe] : [xr, fr];
    } else if (fr < vals[n - 1]) [pts[n], vals[n]] = [xr, fr];
    else {
      const xc = at(fr < vals[n] ? -0.5 : 0.5);
      const fc = f(xc);
      if (fc < Math.min(fr, vals[n])) [pts[n], vals[n]] = [xc, fc];
      else {
        for (let i = 1; i <= n; i++) pts[i] = pts[i].map((v, j) => pts[0][j] + 0.5 * (v - pts[0][j]));
        vals = pts.map(f);
      }
    }
  }
  const b = vals.indexOf(Math.min(...vals));
  return { x: pts[b], fx: vals[b] };
}

const sig = (x: number) => 1 / (1 + Math.exp(-x));
const logit = (p: number) => Math.log(p / (1 - p));

/** Unconstrained vector → valid parameters (stationary: α + γ/2 + β < 1, ρ < 1). */
function decode(kind: GarchKind, x: readonly number[], mu: number, scale: number): GarchParams {
  const pers = 0.999 * sig(x[1]);
  const shareA = sig(x[2]);
  const shareG = kind === 'garch' ? 0 : sig(x[3]);
  // persistence split between β and the shock terms (α + γ/2).
  const shock = pers * shareA;
  const gamma = kind === 'garch' ? 0 : 2 * shock * shareG;
  const alpha = shock - gamma / 2;
  const beta = pers - shock;
  const nu = 2.05 + Math.exp(x[kind === 'garch' ? 3 : 4]);
  if (kind === 'ctarch') return { kind, mu, omega: scale * Math.exp(x[0]), alpha, beta, gamma, rho: 0.9 + 0.0999 * sig(x[5]), phi: 0.2 * sig(x[6]), nu };
  return { kind, mu, omega: scale * Math.exp(x[0]), alpha, beta, gamma, rho: 0, phi: 0, nu };
}

/** Maximum-likelihood fit with Student-t errors. Needs ≥ 60 returns. */
export function fitGarch(returnsPct: readonly number[], kind: GarchKind = 'garch'): GarchFit {
  if (returnsPct.length < 60) throw new Error('GARCH needs at least 60 daily returns');
  const mu = mean(returnsPct);
  const eps = returnsPct.map((r) => r - mu);
  const v0 = variance(eps);
  const x0 = kind === 'garch' ? [Math.log(0.05), logit(0.95 / 0.999), logit(0.1 / 0.95), Math.log(6)] : [Math.log(0.05), logit(0.95 / 0.999), logit(0.1 / 0.95), logit(0.5), Math.log(6)];
  if (kind === 'ctarch') x0.push(logit(0.9), logit(0.1));
  // ω is scaled so that its starting value implies the sample variance.
  const scale = kind === 'ctarch' ? v0 / 0.05 : (v0 * 0.05) / 0.05;
  const nll = (x: number[]) => {
    const p = decode(kind, x, mu, scale);
    const { variance: v } = garchFilter(eps, p, v0);
    const ll = tLogLik(eps, v, p.nu);
    return Number.isFinite(ll) ? -ll : 1e12;
  };
  const r1 = nelderMead(nll, x0, { step: 0.6 });
  const r2 = nelderMead(nll, r1.x, { step: 0.15 });
  const params = decode(kind, r2.x, mu, scale);
  const f = garchFilter(eps, params, v0);
  return { params, logLik: -r2.fx, ...f, persistence: params.alpha + params.gamma / 2 + params.beta, n: eps.length };
}

/**
 * Expected daily variance path h = 1..days ahead (percent²), from the one-step forecast:
 * GARCH / TARCH: E σ²_{t+h} = V_L + P^{h−1}(σ²_{t+1} − V_L); CTARCH: the component m mean-reverts at ρ and σ² reverts to m at P.
 */
export function forecastPath(fit: GarchFit, days: number): number[] {
  const p = fit.params;
  const P = fit.persistence;
  const out: number[] = [];
  let v = fit.next;
  let m = fit.nextLongRun;
  for (let h = 0; h < Math.max(1, Math.round(days)); h++) {
    out.push(v);
    if (p.kind === 'ctarch') {
      const m1 = p.omega + p.rho * (m - p.omega);
      v = m1 + P * (v - m);
      m = m1;
    } else v = m + P * (v - m);
  }
  return out;
}

/** Annualised vol (fraction) expected over the next `days` trading days: √(mean variance × 252) / 100. */
export function forecastVol(fit: GarchFit, days: number, perYear = 252): number {
  const path = forecastPath(fit, days);
  return Math.sqrt((mean(path) * perYear) / 1e4);
}

/** Annualised conditional vol series (fraction). */
export function annualised(varPct: readonly number[], perYear = 252): number[] {
  return varPct.map((v) => Math.sqrt((v * perYear) / 1e4));
}

export type VolSignal = 'buy' | 'sell' | 'none';

/**
 * The paper's daily signal: long the delta-neutral portfolio when the GARCH forecast exceeds the implied vol, short it
 * when below. With `filter` > 0 (vol points as a fraction, e.g. 0.02) only trade when the gap exceeds it.
 */
export function volSignal(garchVol: number, impliedVol: number, filter = 0): VolSignal {
  const d = garchVol - impliedVol;
  if (Math.abs(d) <= filter) return filter > 0 ? 'none' : d >= 0 ? 'buy' : 'sell';
  return d > 0 ? 'buy' : 'sell';
}

/** Delta-hedged portfolio value Π = option − Δ·S (one option, Δ of the underlying held against it). */
export function hedgedValue(option: number, delta: number, S: number): number {
  return option - delta * S;
}

/** Equation (7): one-day return of the delta-neutral portfolio as a fraction of the underlying price. */
export function hedgedReturn(pi0: number, pi1: number, S0: number, side: 'long' | 'short'): number {
  return side === 'long' ? (pi1 - pi0) / S0 : (pi0 - pi1) / S0;
}
