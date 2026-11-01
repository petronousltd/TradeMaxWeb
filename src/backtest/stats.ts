/**
 * Performance statistics over a list of closed trades. Pure functions, no DOM.
 * Win = pnl > 0, loss = pnl < 0, pnl === 0 is a scratch (counted in `count`, neither win nor loss).
 */

/** Minimal trade shape the statistics need (BacktestTrade satisfies it). */
export interface StatTrade {
  /** Net R multiple. */
  r: number;
  /** Net currency P&L. */
  pnl: number;
  exitTs?: number;
}

export interface EquityPoint {
  ts: number;
  equity: number;
}

export interface BacktestStats {
  count: number;
  wins: number;
  losses: number;
  /** wins / count (0 when there are no trades). */
  winRate: number;
  grossProfit: number;
  /** Sum of losing pnl, as a positive number. */
  grossLoss: number;
  /**
   * grossProfit / grossLoss. No losing trades → Infinity if anything was won, 0 if not (incl. zero trades).
   * Infinity is deliberate (an all-win sample has an unbounded PF); format it as "∞" in UI code.
   */
  profitFactor: number;
  netPnl: number;
  /** Mean net R per trade. */
  expectancyR: number;
  /** Mean currency P&L per trade. */
  expectancy: number;
  /** Mean R of winners (0 if none). */
  avgWinR: number;
  /** Mean R of losers, negative (0 if none). */
  avgLossR: number;
  /** Largest peak-to-trough fall of the closed-trade equity curve, currency (≥ 0). */
  maxDrawdown: number;
  /** Largest (peak − trough) / peak; 0 when startingCapital ≤ 0 makes it undefined. */
  maxDrawdownPct: number;
  longestLosingStreak: number;
  longestWinningStreak: number;
  /** Per-trade Sharpe on R: mean(R) / sample stdev(R). 0 for < 2 trades or zero variance. Not annualised. */
  sharpe: number;
  /**
   * Per-trade Sortino on R: mean(R) / sqrt(Σ min(R,0)² / n). No negative R → Infinity if mean > 0, else 0.
   */
  sortino: number;
  startingCapital: number;
  endingEquity: number;
}

export interface StatsOptions {
  /** Default 10,000. Only affects maxDrawdownPct and endingEquity. */
  startingCapital?: number;
}

/** Equity after each trade, starting with `startingCapital` at `startTs`. Points are timed at exitTs when present. */
export function equityCurve(trades: readonly StatTrade[], startingCapital = 10_000, startTs = 0): EquityPoint[] {
  const pts: EquityPoint[] = [{ ts: startTs, equity: startingCapital }];
  let eq = startingCapital;
  trades.forEach((t, i) => {
    eq += t.pnl;
    pts.push({ ts: t.exitTs ?? i + 1, equity: eq });
  });
  return pts;
}

/**
 * Max drawdown of a P&L sequence applied to `start`: running peak P, dd = P − equity, pct = dd / P.
 * Exported for Monte Carlo, which calls it per simulated sequence.
 */
export function drawdown(pnls: ArrayLike<number>, start: number): { maxDrawdown: number; maxDrawdownPct: number } {
  let eq = start;
  let peak = start;
  let dd = 0;
  let pct = 0;
  for (let i = 0; i < pnls.length; i++) {
    eq += pnls[i];
    if (eq > peak) peak = eq;
    const d = peak - eq;
    if (d > dd) dd = d;
    if (peak > 0 && d / peak > pct) pct = d / peak;
  }
  return { maxDrawdown: dd, maxDrawdownPct: pct };
}

/** Compute every statistic in one pass plus a variance pass. Zero trades → all zeros (no NaN). */
export function computeStats(trades: readonly StatTrade[], opts: StatsOptions = {}): BacktestStats {
  const startingCapital = opts.startingCapital ?? 10_000;
  const n = trades.length;
  let wins = 0, losses = 0, gp = 0, gl = 0, sumR = 0, sumWinR = 0, sumLossR = 0, net = 0;
  let lStreak = 0, wStreak = 0, maxL = 0, maxW = 0, downSq = 0;
  for (const t of trades) {
    net += t.pnl;
    sumR += t.r;
    if (t.r < 0) downSq += t.r * t.r;
    if (t.pnl > 0) {
      wins++;
      gp += t.pnl;
      sumWinR += t.r;
      wStreak++;
      lStreak = 0;
    } else if (t.pnl < 0) {
      losses++;
      gl -= t.pnl;
      sumLossR += t.r;
      lStreak++;
      wStreak = 0;
    } else {
      wStreak = lStreak = 0;
    }
    if (lStreak > maxL) maxL = lStreak;
    if (wStreak > maxW) maxW = wStreak;
  }
  const meanR = n > 0 ? sumR / n : 0;
  let varSum = 0;
  for (const t of trades) varSum += (t.r - meanR) ** 2;
  const sd = n > 1 ? Math.sqrt(varSum / (n - 1)) : 0;
  const downDev = n > 0 ? Math.sqrt(downSq / n) : 0;
  const dd = drawdown(
    trades.map((t) => t.pnl),
    startingCapital,
  );

  return {
    count: n,
    wins,
    losses,
    winRate: n > 0 ? wins / n : 0,
    grossProfit: gp,
    grossLoss: gl,
    profitFactor: gl > 0 ? gp / gl : gp > 0 ? Infinity : 0,
    netPnl: net,
    expectancyR: meanR,
    expectancy: n > 0 ? net / n : 0,
    avgWinR: wins > 0 ? sumWinR / wins : 0,
    avgLossR: losses > 0 ? sumLossR / losses : 0,
    maxDrawdown: dd.maxDrawdown,
    maxDrawdownPct: dd.maxDrawdownPct,
    longestLosingStreak: maxL,
    longestWinningStreak: maxW,
    sharpe: sd > 0 ? meanR / sd : 0,
    sortino: downDev > 0 ? meanR / downDev : meanR > 0 ? Infinity : 0,
    startingCapital,
    endingEquity: startingCapital + net,
  };
}
