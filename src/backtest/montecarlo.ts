import { rng } from '../feeds/synthetic';
import { drawdown, StatTrade } from './stats';

export interface MonteCarloOptions {
  /** Simulated sequences. Default 1,000. */
  runs?: number;
  /** PRNG seed (mulberry32); same seed → same result. Default 1. */
  seed?: number;
  /**
   * 'shuffle': permute the trade order (Fisher–Yates). Final P&L is identical in every run; only the path,
   *            and so the drawdown, changes.
   * 'bootstrap': draw `count` trades with replacement, so final P&L varies too.
   */
  mode?: 'shuffle' | 'bootstrap';
  /** Default 10,000. */
  startingCapital?: number;
  /** Trades per bootstrap sequence. Default trades.length. */
  count?: number;
  /** A run is "ruined" when its max drawdown (currency) reaches this. Default 50% of startingCapital. */
  ruinDrawdown?: number;
}

export interface Percentiles {
  p5: number;
  p50: number;
  p95: number;
}

export interface MonteCarloResult {
  runs: number;
  mode: 'shuffle' | 'bootstrap';
  finalPnl: Percentiles;
  maxDrawdown: Percentiles;
  maxDrawdownPct: Percentiles;
  /** Share of runs whose max drawdown ≥ ruinDrawdown. */
  probabilityOfRuin: number;
  ruinDrawdown: number;
}

/** Linear-interpolated percentile (q in [0,1]) of an ascending-sorted array; 0 for empty input. */
export function percentile(sorted: ArrayLike<number>, q: number): number {
  const n = sorted.length;
  if (n === 0) return 0;
  const pos = (n - 1) * q;
  const lo = Math.floor(pos);
  const hi = Math.min(n - 1, lo + 1);
  return sorted[lo] + (sorted[hi] - sorted[lo]) * (pos - lo);
}

function pct3(a: Float64Array): Percentiles {
  a.sort();
  return { p5: percentile(a, 0.05), p50: percentile(a, 0.5), p95: percentile(a, 0.95) };
}

/**
 * Monte Carlo resampling of a closed-trade list to estimate the spread of outcomes the same edge
 * could have produced: percentiles of final P&L and max drawdown, and P(max DD ≥ ruinDrawdown).
 * Assumes trades are independent — serial correlation (streaky regimes) is destroyed by resampling.
 */
export function monteCarlo(trades: readonly StatTrade[], opts: MonteCarloOptions = {}): MonteCarloResult {
  const runs = Math.max(1, Math.floor(opts.runs ?? 1000));
  const mode = opts.mode ?? 'shuffle';
  const capital = opts.startingCapital ?? 10_000;
  const ruinDrawdown = opts.ruinDrawdown ?? capital * 0.5;
  const rand = rng(opts.seed ?? 1);
  const src = Float64Array.from(trades, (t) => t.pnl);
  const len = mode === 'bootstrap' ? Math.max(0, Math.floor(opts.count ?? src.length)) : src.length;
  const seq = new Float64Array(len);
  const finals = new Float64Array(runs);
  const dds = new Float64Array(runs);
  const ddPcts = new Float64Array(runs);
  let ruined = 0;

  for (let r = 0; r < runs; r++) {
    if (mode === 'shuffle') {
      seq.set(src);
      for (let i = len - 1; i > 0; i--) {
        const j = Math.floor(rand() * (i + 1));
        const tmp = seq[i];
        seq[i] = seq[j];
        seq[j] = tmp;
      }
    } else {
      for (let i = 0; i < len; i++) seq[i] = src.length > 0 ? src[Math.floor(rand() * src.length)] : 0;
    }
    let sum = 0;
    for (let i = 0; i < len; i++) sum += seq[i];
    const dd = drawdown(seq, capital);
    finals[r] = sum;
    dds[r] = dd.maxDrawdown;
    ddPcts[r] = dd.maxDrawdownPct;
    if (len > 0 && dd.maxDrawdown >= ruinDrawdown) ruined++;
  }

  return {
    runs,
    mode,
    finalPnl: pct3(finals),
    maxDrawdown: pct3(dds),
    maxDrawdownPct: pct3(ddPcts),
    probabilityOfRuin: ruined / runs,
    ruinDrawdown,
  };
}
