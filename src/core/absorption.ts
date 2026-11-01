import { BookSnapshot, FootprintBar, PriceGrid, Trade } from './types';

/**
 * Absorption = aggressive orders hit passive liquidity hard but price fails to move (effort without result).
 *  - "sell absorption" (bullish): heavy market selling at the low, buyers' limit orders soak it up.
 *  - "buy absorption"  (bearish): heavy market buying at the high, sellers' limit orders soak it up.
 *
 * Two detectors:
 *  1. FootprintAbsorption — trades only (works on any trade feed, historical or live).
 *  2. BookAbsorptionDetector — trades + depth: sees the passive order being hit and refilled (iceberg-like).
 */

export interface AbsorptionSignal {
  kind: 'sell-absorption' | 'buy-absorption';
  /** Bullish for sell absorption, bearish for buy absorption. */
  bias: 'bullish' | 'bearish';
  ts: number;
  /** Price row of the absorbed zone (lowest row for sell absorption, highest for buy). */
  row: number;
  /** Aggressive volume absorbed. */
  volume: number;
  /** 0..1 heuristic confidence. */
  score: number;
  source: 'footprint' | 'book';
}

export interface FootprintAbsorptionOptions {
  /** Rows at the bar extreme that count as "the wick". */
  extremeRows?: number;
  /** Extreme-zone aggressive volume as a share of the bar's same-side aggressive volume. */
  minShare?: number;
  /** Extreme-zone |delta| / volume (it must be clearly one-sided). */
  minZoneImbalance?: number;
  /** Where the bar must close in its range (0 = low, 1 = high) to count as "no result". */
  closeLocation?: number;
  /** Ignore bars below this volume. */
  minBarVolume?: number;
}

/**
 * Footprint absorption, evaluated on a closed bar. For sell absorption:
 *   zone       = lowest `extremeRows` rows of the bar
 *   zoneBid    = Σ bid volume in zone,   zoneDelta = Σ(ask − bid) in zone
 *   share      = zoneBid / Σ bid volume of the bar                       ≥ minShare
 *   one-sided  = −zoneDelta / zoneVolume                                 ≥ minZoneImbalance
 *   no result  = (close − low) / (high − low)                            ≥ closeLocation
 *   score      = mean of norm(ratio / threshold) for the three tests, norm(1×)=0.5, norm(≥2×)=1
 */
export function footprintAbsorption(
  bar: FootprintBar,
  grid: PriceGrid,
  opts: FootprintAbsorptionOptions = {},
): AbsorptionSignal | undefined {
  const { extremeRows = 3, minShare = 0.35, minZoneImbalance = 0.25, closeLocation = 0.5, minBarVolume = 0 } = opts;
  if (bar.volume <= minBarVolume || bar.high === bar.low) return undefined;

  const lowRow = grid.row(bar.low);
  const highRow = grid.row(bar.high);
  const loc = (bar.close - bar.low) / (bar.high - bar.low);

  let totalBid = 0;
  let totalAsk = 0;
  for (const l of bar.levels.values()) {
    totalBid += l.bid;
    totalAsk += l.ask;
  }

  const zone = (from: number, to: number) => {
    let bid = 0;
    let ask = 0;
    for (let r = from; r <= to; r++) {
      const l = bar.levels.get(r);
      if (l) {
        bid += l.bid;
        ask += l.ask;
      }
    }
    return { bid, ask };
  };

  // Sell absorption at the low.
  {
    const z = zone(lowRow, lowRow + extremeRows - 1);
    const vol = z.bid + z.ask;
    const share = totalBid > 0 ? z.bid / totalBid : 0;
    const oneSided = vol > 0 ? (z.bid - z.ask) / vol : 0;
    if (share >= minShare && oneSided >= minZoneImbalance && loc >= closeLocation) {
      const score = avg(share / minShare, oneSided / minZoneImbalance, loc / closeLocation);
      return { kind: 'sell-absorption', bias: 'bullish', ts: bar.start, row: lowRow, volume: z.bid, score, source: 'footprint' };
    }
  }

  // Buy absorption at the high.
  {
    const z = zone(highRow - extremeRows + 1, highRow);
    const vol = z.bid + z.ask;
    const share = totalAsk > 0 ? z.ask / totalAsk : 0;
    const oneSided = vol > 0 ? (z.ask - z.bid) / vol : 0;
    if (share >= minShare && oneSided >= minZoneImbalance && 1 - loc >= closeLocation) {
      const score = avg(share / minShare, oneSided / minZoneImbalance, (1 - loc) / closeLocation);
      return { kind: 'buy-absorption', bias: 'bearish', ts: bar.start, row: highRow, volume: z.ask, score, source: 'footprint' };
    }
  }
  return undefined;
}

/** Maps "multiple of threshold" to confidence: 1× → 0.5, 2× or more → 1. */
function norm(x: number): number {
  return Math.max(0, Math.min(1, 0.5 + 0.5 * (x - 1)));
}

function avg(...xs: number[]): number {
  return xs.reduce((s, x) => s + norm(x), 0) / xs.length;
}

export interface BookAbsorptionOptions {
  /** Aggressive volume that must trade into the level. */
  minVolume?: number;
  /** Traded volume ≥ refillRatio × displayed size when the episode started (hidden/refilled liquidity). */
  refillRatio?: number;
  /** Level must hold at least this long while being hit. */
  minHoldMs?: number;
}

interface Episode {
  price: number;
  startTs: number;
  initialDisplayed: number;
  traded: number;
  fired: boolean;
}

/**
 * Book absorption: tracks the best bid (and best ask). While the best bid stays at price P,
 * all aggressive sells printing at P are summed. If that volume exceeds both `minVolume` and
 * `refillRatio` × the size that was displayed at P, and P holds for `minHoldMs`, someone is
 * absorbing — usually an iceberg or a refilling passive buyer.
 * The episode resets when the best bid moves (P traded through or pulled).
 */
export class BookAbsorptionDetector {
  private bid?: Episode;
  private ask?: Episode;
  private book?: BookSnapshot;

  constructor(
    private readonly grid: PriceGrid,
    private readonly opts: BookAbsorptionOptions = {},
  ) {}

  onBook(b: BookSnapshot): void {
    this.book = b;
    const bestBid = b.bids[0];
    const bestAsk = b.asks[0];
    if (bestBid && (!this.bid || this.bid.price !== bestBid[0]))
      this.bid = { price: bestBid[0], startTs: b.ts, initialDisplayed: bestBid[1], traded: 0, fired: false };
    if (bestAsk && (!this.ask || this.ask.price !== bestAsk[0]))
      this.ask = { price: bestAsk[0], startTs: b.ts, initialDisplayed: bestAsk[1], traded: 0, fired: false };
  }

  /** Returns a signal the first time an episode qualifies. */
  onTrade(t: Trade): AbsorptionSignal | undefined {
    if (!this.book) return undefined;
    const { minVolume = 50, refillRatio = 2, minHoldMs = 3000 } = this.opts;
    const ep = t.side === 'sell' ? this.bid : this.ask;
    if (!ep || ep.price !== t.price) return undefined;

    ep.traded += t.size;
    const held = t.ts - ep.startTs;
    const refilled = ep.initialDisplayed > 0 ? ep.traded / ep.initialDisplayed : Infinity;
    if (!ep.fired && ep.traded >= minVolume && refilled >= refillRatio && held >= minHoldMs) {
      ep.fired = true;
      const score = avg(ep.traded / minVolume, refilled / refillRatio);
      const sell = t.side === 'sell';
      return {
        kind: sell ? 'sell-absorption' : 'buy-absorption',
        bias: sell ? 'bullish' : 'bearish',
        ts: t.ts,
        row: this.grid.row(ep.price),
        volume: ep.traded,
        score,
        source: 'book',
      };
    }
    return undefined;
  }
}
