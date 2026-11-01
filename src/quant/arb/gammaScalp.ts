import { blackScholes } from '../../analysis/options';
import { gauss, rng, YEAR_MS } from './stats';

/**
 * Gamma-scalping / short-vol simulator (pure, offline).
 * Long variant: buy an ATM straddle at `iv`, delta-hedge with the underlying when the net delta leaves a band or
 * on a fixed interval. Short variant (VRP harvesting): sell the straddle, hedge the same way, optional stops.
 *
 * Per step i → i+1 the option P&L is attributed with the Taylor expansion at step i:
 *   gamma = ½ Γ ΔS²,  theta = Θ_day × days,  vega = vega_pt × Δσ(pts),  delta = (Δ_opt + hedge) ΔS
 *   residual = (option P&L + hedge P&L) − (gamma + theta + vega + delta)   (higher-order and discreteness)
 * so gamma + theta + vega + delta + residual − costs = total, exactly.
 */

export interface PathPoint {
  t: number;
  S: number;
  /** Implied vol at this point (fraction); defaults to the entry IV (no vega P&L). */
  iv?: number;
}

export type HedgeRule = { mode: 'threshold'; band: number } | { mode: 'interval'; every: number };

export interface GammaScalpConfig {
  side: 'long' | 'short';
  /** Option maturity at the first path point, years. */
  tenorYears: number;
  /** Entry implied vol (fraction). */
  iv: number;
  /** Number of straddles (1 = one call + one put on 1 coin). */
  qty: number;
  /** Strike; default the first path price (ATM spot). */
  strike?: number;
  hedge: HedgeRule;
  /** Hedge trading cost, bps of traded notional. */
  feeBps: number;
  /** Option entry/exit cost, bps of spot notional per straddle per side. Default 0. */
  optionFeeBps?: number;
  /** Stops (used mainly by the short variant): close when loss exceeds this × entry premium, or |S/S0 − 1| exceeds maxMove. */
  stop?: { lossMultiple?: number; maxMove?: number };
}

export interface ScalpStep {
  t: number;
  S: number;
  netDelta: number;
  hedge: number;
  cumTotal: number;
  cumGamma: number;
  cumTheta: number;
}

export interface GammaScalpResult {
  premium: number;
  total: number;
  gamma: number;
  theta: number;
  vega: number;
  delta: number;
  residual: number;
  costs: number;
  hedgeTrades: number;
  /** Realised vol of the path (close-to-close, annualised by actual step length). */
  realisedVol: number;
  stoppedAt?: number;
  stopReason?: string;
  steps: ScalpStep[];
}

function straddle(S: number, K: number, T: number, sigma: number) {
  const c = blackScholes({ type: 'call', S, K, T, sigma });
  const p = blackScholes({ type: 'put', S, K, T, sigma });
  return { price: c.price + p.price, delta: c.delta + p.delta, gamma: c.gamma + p.gamma, vega: c.vega + p.vega, theta: c.theta + p.theta };
}

export function simulateGammaScalp(path: readonly PathPoint[], cfg: GammaScalpConfig): GammaScalpResult {
  const empty: GammaScalpResult = { premium: 0, total: 0, gamma: 0, theta: 0, vega: 0, delta: 0, residual: 0, costs: 0, hedgeTrades: 0, realisedVol: NaN, steps: [] };
  if (path.length < 2) return empty;
  const sgn = cfg.side === 'long' ? 1 : -1;
  const n = cfg.qty * sgn;
  const S0 = path[0].S;
  const K = cfg.strike ?? S0;
  const t0 = path[0].t;
  const tau = (t: number) => Math.max(0, cfg.tenorYears - (t - t0) / YEAR_MS);
  const ivAt = (i: number) => path[i].iv ?? cfg.iv;
  const optFee = ((cfg.optionFeeBps ?? 0) / 1e4) * S0 * cfg.qty;

  let g = straddle(S0, K, tau(t0), ivAt(0));
  const premium = g.price;
  let hedge = -n * g.delta;
  let costs = optFee + Math.abs(hedge) * S0 * (cfg.feeBps / 1e4);
  let hedgeTrades = hedge !== 0 ? 1 : 0;
  let gamma = 0;
  let theta = 0;
  let vega = 0;
  let delta = 0;
  let residual = 0;
  let pnl = 0;
  let stoppedAt: number | undefined;
  let stopReason: string | undefined;
  const steps: ScalpStep[] = [{ t: t0, S: S0, netDelta: n * g.delta + hedge, hedge, cumTotal: -costs, cumGamma: 0, cumTheta: 0 }];
  let sumR2 = 0;

  for (let i = 0; i < path.length - 1; i++) {
    const a = path[i];
    const b = path[i + 1];
    const dS = b.S - a.S;
    const days = (b.t - a.t) / 86_400_000;
    const next = straddle(b.S, K, tau(b.t), ivAt(i + 1));
    const optPnl = n * (next.price - g.price);
    const hedgePnl = hedge * dS;
    const gm = n * 0.5 * g.gamma * dS * dS;
    const th = n * g.theta * days;
    const vg = n * g.vega * (ivAt(i + 1) - ivAt(i)) * 100;
    const dl = (n * g.delta + hedge) * dS;
    gamma += gm;
    theta += th;
    vega += vg;
    delta += dl;
    residual += optPnl + hedgePnl - (gm + th + vg + dl);
    pnl += optPnl + hedgePnl;
    if (a.S > 0 && b.S > 0) sumR2 += Math.log(b.S / a.S) ** 2;
    g = next;

    const last = i + 1 === path.length - 1;
    const loss = -(pnl - costs);
    const stop = cfg.stop;
    if (!last && stop && ((stop.lossMultiple !== undefined && loss > stop.lossMultiple * premium * cfg.qty) || (stop.maxMove !== undefined && Math.abs(b.S / S0 - 1) > stop.maxMove))) {
      stoppedAt = b.t;
      stopReason = loss > (stop.lossMultiple ?? Infinity) * premium * cfg.qty ? 'loss stop' : 'move stop';
      steps.push({ t: b.t, S: b.S, netDelta: n * g.delta + hedge, hedge, cumTotal: pnl - costs, cumGamma: gamma, cumTheta: theta });
      break;
    }
    if (!last) {
      const net = n * g.delta + hedge;
      const due = cfg.hedge.mode === 'threshold' ? Math.abs(net) > cfg.hedge.band : (i + 1) % Math.max(1, Math.round(cfg.hedge.every)) === 0;
      if (due && net !== 0) {
        hedge -= net;
        costs += Math.abs(net) * b.S * (cfg.feeBps / 1e4);
        hedgeTrades++;
      }
    }
    steps.push({ t: b.t, S: b.S, netDelta: n * g.delta + hedge, hedge, cumTotal: pnl - costs, cumGamma: gamma, cumTheta: theta });
  }
  // Closing the options (and the hedge, at the final price) costs the option fee again.
  const end = steps[steps.length - 1];
  costs += optFee + Math.abs(end.hedge) * end.S * (cfg.feeBps / 1e4);
  end.cumTotal = pnl - costs;
  const years = (end.t - t0) / YEAR_MS;
  const realisedVol = years > 0 ? Math.sqrt(sumR2 / years) : NaN;
  return { premium, total: pnl - costs, gamma, theta, vega, delta, residual, costs, hedgeTrades, realisedVol, stoppedAt, stopReason, steps };
}

/** Geometric Brownian motion path (seeded) for offline simulations. */
export function gbmPath(o: { S0: number; vol: number; years: number; steps: number; seed?: number; drift?: number; t0?: number; ivPath?: (i: number) => number }): PathPoint[] {
  const u = rng(o.seed ?? 1);
  const dt = o.years / o.steps;
  const mu = o.drift ?? 0;
  const t0 = o.t0 ?? 0;
  const out: PathPoint[] = [{ t: t0, S: o.S0, iv: o.ivPath?.(0) }];
  let S = o.S0;
  for (let i = 1; i <= o.steps; i++) {
    S *= Math.exp((mu - 0.5 * o.vol * o.vol) * dt + o.vol * Math.sqrt(dt) * gauss(u));
    out.push({ t: t0 + i * dt * YEAR_MS, S, iv: o.ivPath?.(i) });
  }
  return out;
}
