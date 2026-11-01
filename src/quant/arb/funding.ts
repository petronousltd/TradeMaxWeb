import { autocorr1, HOURS_PER_YEAR, mean, stdev } from './stats';

/**
 * Funding-rate arbitrage maths (pure).
 *
 * A perpetual's funding rate r is paid every `intervalHours` by longs to shorts (r > 0) or shorts to longs (r < 0).
 * Annualised (simple, not compounded): APR = r × (8760 / intervalHours).
 * Cross-venue trade: long the perp on the low-funding venue, short it on the high-funding venue; the position is
 * delta-neutral and collects (APR_high − APR_low) while both rates persist.
 * Spot-perp carry: long spot, short the perp, collecting the perp's funding (when positive) with no second funding leg.
 */

export interface FundingQuote {
  venue: string;
  /** Normalised coin, e.g. "BTC". */
  coin: string;
  /** Venue instrument id. */
  instrument: string;
  /** Rate per funding interval as a fraction (0.0001 = 1 bp). */
  rate: number;
  intervalHours: number;
  /** Taker fee for this venue's perp, bps per side. */
  takerBps: number;
  mark?: number;
  nextFundingTime?: number;
  /** True when the rate is a venue's predicted/next rate rather than the current one. */
  predicted?: boolean;
  /** Free-text provenance note shown in the UI. */
  note?: string;
}

/** Simple annualisation of a per-interval funding rate (fraction per year). */
export function annualiseFunding(rate: number, intervalHours: number): number {
  return intervalHours > 0 ? rate * (HOURS_PER_YEAR / intervalHours) : NaN;
}

/** Funding per hour as a fraction (common unit for comparing 1 h / 4 h / 8 h venues). */
export function hourlyFunding(q: Pick<FundingQuote, 'rate' | 'intervalHours'>): number {
  return q.intervalHours > 0 ? q.rate / q.intervalHours : NaN;
}

export interface BreakEvenInput {
  /** Funding edge collected per hour as a fraction of notional (e.g. hourly differential). */
  edgePerHour: number;
  /** Total round-trip cost as bps of notional (entry + exit on every leg, plus any slippage allowance). */
  roundTripBps: number;
}

/**
 * Hours of holding needed for collected funding to pay the round-trip costs: costs ÷ edge per hour.
 * Infinity when the edge is zero or negative (the trade never breaks even at current rates).
 */
export function breakEvenHours(i: BreakEvenInput): number {
  const cost = i.roundTripBps / 1e4;
  return i.edgePerHour > 0 ? cost / i.edgePerHour : Infinity;
}

/** Round-trip cost of a two-leg trade: (enter + exit) on both legs, bps of notional. */
export function twoLegRoundTripBps(feeA: number, feeB: number, slippageBps = 0): number {
  return 2 * (feeA + feeB) + 4 * slippageBps;
}

export interface FundingSpread {
  coin: string;
  /** Long this venue (lower funding). */
  long: FundingQuote;
  /** Short this venue (higher funding). */
  short: FundingQuote;
  /** Annualised differential, fraction per year (short APR − long APR, ≥ 0). */
  aprDiff: number;
  /** Differential per hour, fraction. */
  hourlyDiff: number;
  /** Round-trip fees, bps. */
  roundTripBps: number;
  breakEvenHours: number;
  /** Net APR if the position were held for `holdHours` and closed (fees amortised). */
  netAprAtHold: number;
}

/**
 * Every cross-venue pair per coin, ranked by annualised differential. Long the low-funding venue, short the high.
 * `holdHours` amortises round-trip fees into a net APR (default 7 days).
 */
export function fundingSpreads(quotes: readonly FundingQuote[], opts: { holdHours?: number; slippageBps?: number } = {}): FundingSpread[] {
  const hold = opts.holdHours ?? 24 * 7;
  const byCoin = new Map<string, FundingQuote[]>();
  for (const q of quotes) {
    if (!Number.isFinite(q.rate) || !(q.intervalHours > 0)) continue;
    let a = byCoin.get(q.coin);
    if (!a) byCoin.set(q.coin, (a = []));
    a.push(q);
  }
  const out: FundingSpread[] = [];
  for (const [coin, qs] of byCoin) {
    for (let i = 0; i < qs.length; i++)
      for (let j = i + 1; j < qs.length; j++) {
        const [lo, hi] = hourlyFunding(qs[i]) <= hourlyFunding(qs[j]) ? [qs[i], qs[j]] : [qs[j], qs[i]];
        if (lo.venue === hi.venue) continue;
        const hourlyDiff = hourlyFunding(hi) - hourlyFunding(lo);
        const rt = twoLegRoundTripBps(lo.takerBps, hi.takerBps, opts.slippageBps ?? 0);
        out.push({
          coin,
          long: lo,
          short: hi,
          hourlyDiff,
          aprDiff: hourlyDiff * HOURS_PER_YEAR,
          roundTripBps: rt,
          breakEvenHours: breakEvenHours({ edgePerHour: hourlyDiff, roundTripBps: rt }),
          netAprAtHold: ((hourlyDiff * hold - rt / 1e4) / hold) * HOURS_PER_YEAR,
        });
      }
  }
  return out.sort((a, b) => b.aprDiff - a.aprDiff);
}

export interface SpotPerpCarry {
  coin: string;
  perp: FundingQuote;
  spotVenue: string;
  spotPrice: number;
  /** (perp mark − spot) / spot, fraction: entry basis captured or paid. */
  basis: number;
  /** Funding APR collected by the short perp leg (negative = the carry pays). */
  fundingApr: number;
  roundTripBps: number;
  breakEvenHours: number;
  netAprAtHold: number;
}

/**
 * Long spot + short perp. Collects the perp funding; the entry basis (perp above spot) is an extra gain if it
 * converges to zero at exit, so it is added to the edge, spread over the holding period.
 */
export function spotPerpCarry(
  perp: FundingQuote,
  spot: { venue: string; price: number; takerBps: number },
  opts: { holdHours?: number; slippageBps?: number } = {},
): SpotPerpCarry {
  const hold = opts.holdHours ?? 24 * 7;
  const basis = perp.mark && spot.price > 0 ? (perp.mark - spot.price) / spot.price : 0;
  const hourly = hourlyFunding(perp);
  const rt = twoLegRoundTripBps(perp.takerBps, spot.takerBps, opts.slippageBps ?? 0);
  return {
    coin: perp.coin,
    perp,
    spotVenue: spot.venue,
    spotPrice: spot.price,
    basis,
    fundingApr: hourly * HOURS_PER_YEAR,
    roundTripBps: rt,
    breakEvenHours: breakEvenHours({ edgePerHour: hourly, roundTripBps: rt }),
    netAprAtHold: ((hourly * hold + basis - rt / 1e4) / hold) * HOURS_PER_YEAR,
  };
}

export interface FundingPoint {
  ts: number;
  /** Rate per interval, fraction. */
  rate: number;
}

export interface FundingStability {
  n: number;
  /** Mean APR over the history. */
  meanApr: number;
  /** Std-dev of the APR. */
  stdApr: number;
  /** Share of observations with the same sign as the latest one (0..1). */
  sameSignShare: number;
  /** Lag-1 autocorrelation of the rate (persistence; near 1 = sticky). */
  ac1: number;
  /** Longest run of consecutive same-sign prints ending at the latest print. */
  currentStreak: number;
  /** Mean ÷ std of the APR (higher = steadier carry). */
  sharpeLike: number;
}

/** Stability / persistence statistics of a funding history (any order; sorted internally). */
export function fundingStability(hist: readonly FundingPoint[], intervalHours: number): FundingStability {
  const h = [...hist].sort((a, b) => a.ts - b.ts);
  const aprs = h.map((p) => annualiseFunding(p.rate, intervalHours));
  const n = h.length;
  if (!n) return { n: 0, meanApr: NaN, stdApr: NaN, sameSignShare: NaN, ac1: NaN, currentStreak: 0, sharpeLike: NaN };
  const lastSign = Math.sign(h[n - 1].rate);
  let same = 0;
  for (const p of h) if (Math.sign(p.rate) === lastSign) same++;
  let streak = 0;
  for (let i = n - 1; i >= 0 && Math.sign(h[i].rate) === lastSign; i--) streak++;
  const m = mean(aprs);
  const s = stdev(aprs);
  return { n, meanApr: m, stdApr: s, sameSignShare: same / n, ac1: autocorr1(h.map((p) => p.rate)), currentStreak: streak, sharpeLike: s > 0 ? m / s : NaN };
}
