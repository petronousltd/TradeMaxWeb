/**
 * Shared performance statistics for every signal-producing indicator (the on-chart performance panel,
 * src/ui/perfPanel.ts). Pure and DOM-free.
 *
 * A trade is closed when it is passed here: `r` = realised result in R (risk multiples) when the indicator
 * knows its stop, `win` = the indicator's own verdict when it only knows win / loss (no stop, e.g. a
 * signal scored N bars later). With both, `win` decides the win / loss count and `r` feeds the R figures.
 * A trade with neither (or r === 0 and no verdict) counts as break-even.
 */

export interface PerfTrade {
  dir: 1 | -1;
  /** Realised result in R. */
  r?: number;
  /** The indicator's verdict; defaults to r > 0 (win) / r < 0 (loss). */
  win?: boolean;
  /** Entry time (ms), only used for ordering by the caller. */
  t?: number;
}

export interface PerfSide {
  trades: number;
  wins: number;
  winRate: number;
}

export interface PerfStats {
  trades: number;
  wins: number;
  losses: number;
  breakeven: number;
  /** wins / (wins + losses) × 100; 0 with no decided trades. */
  winRate: number;
  /** True when at least one trade carries an R result (else the R figures are 0 and the panel hides them). */
  hasR: boolean;
  totalR: number;
  /** Expectancy: mean R per trade with an R result. */
  avgR: number;
  avgWinR: number;
  avgLossR: number;
  /** Gross won R ÷ gross lost R; Infinity with wins and no losses, 0 with no wins. */
  profitFactor: number;
  /** Largest peak-to-trough drop of the cumulative R curve (≥ 0). */
  maxDrawdownR: number;
  maxWinStreak: number;
  maxLossStreak: number;
  /** Current streak: +n wins or −n losses in a row (break-evens do not break or extend it). */
  streak: number;
  long: PerfSide;
  short: PerfSide;
}

const outcome = (t: PerfTrade): 1 | -1 | 0 => {
  if (t.win !== undefined) return t.win ? 1 : -1;
  const r = t.r;
  if (r === undefined || !Number.isFinite(r) || r === 0) return 0;
  return r > 0 ? 1 : -1;
};

export function perfStats(trades: readonly PerfTrade[]): PerfStats {
  let wins = 0, losses = 0, be = 0;
  let nR = 0, totalR = 0, grossW = 0, grossL = 0, nWR = 0, nLR = 0;
  let peak = 0, cum = 0, maxDD = 0;
  let streak = 0, maxW = 0, maxL = 0;
  const side = { long: { trades: 0, wins: 0, losses: 0 }, short: { trades: 0, wins: 0, losses: 0 } };
  for (const t of trades) {
    const o = outcome(t);
    const sd = t.dir === 1 ? side.long : side.short;
    sd.trades++;
    if (o === 1) {
      wins++;
      sd.wins++;
      streak = streak > 0 ? streak + 1 : 1;
      maxW = Math.max(maxW, streak);
    } else if (o === -1) {
      losses++;
      sd.losses++;
      streak = streak < 0 ? streak - 1 : -1;
      maxL = Math.max(maxL, -streak);
    } else be++;
    const r = t.r;
    if (r !== undefined && Number.isFinite(r)) {
      nR++;
      totalR += r;
      if (r > 0) {
        grossW += r;
        nWR++;
      } else if (r < 0) {
        grossL -= r;
        nLR++;
      }
      cum += r;
      peak = Math.max(peak, cum);
      maxDD = Math.max(maxDD, peak - cum);
    }
  }
  const rate = (w: number, l: number) => (w + l ? (w * 100) / (w + l) : 0);
  const sideOut = (s: { trades: number; wins: number; losses: number }): PerfSide => ({ trades: s.trades, wins: s.wins, winRate: rate(s.wins, s.losses) });
  return {
    trades: trades.length,
    wins,
    losses,
    breakeven: be,
    winRate: rate(wins, losses),
    hasR: nR > 0,
    totalR,
    avgR: nR ? totalR / nR : 0,
    avgWinR: nWR ? grossW / nWR : 0,
    avgLossR: nLR ? -grossL / nLR : 0,
    profitFactor: grossL > 0 ? grossW / grossL : grossW > 0 ? Infinity : 0,
    maxDrawdownR: maxDD,
    maxWinStreak: maxW,
    maxLossStreak: maxL,
    streak,
    long: sideOut(side.long),
    short: sideOut(side.short),
  };
}

/** "+1.25R" / "−0.50R". */
export const fmtR = (r: number): string => {
  const v = Number.isFinite(r) ? r : 0;
  return `${v >= 0 ? '+' : '−'}${Math.abs(v).toFixed(2)}R`;
};
/** "1.85", "∞" or "–" (no trades with R). */
export const fmtPF = (pf: number): string => (pf === Infinity ? '∞' : Number.isFinite(pf) && pf > 0 ? pf.toFixed(2) : '–');
