/** Aggressor side of a trade: "buy" lifted the offer, "sell" hit the bid. */
export type Side = 'buy' | 'sell';

/** One executed trade (time & sales print). */
export interface Trade {
  /** Exchange timestamp, ms since epoch. */
  ts: number;
  price: number;
  size: number;
  side: Side;
}

/** [price, size] */
export type BookLevel = [number, number];

/** Top-of-book depth snapshot. Bids sorted high→low, asks low→high. */
export interface BookSnapshot {
  ts: number;
  bids: BookLevel[];
  asks: BookLevel[];
}

/** Volume traded at one price row inside a bar, split by aggressor. */
export interface LevelVolume {
  /** Aggressive sells (hit the bid). */
  bid: number;
  /** Aggressive buys (lifted the offer). */
  ask: number;
}

export interface FootprintBar {
  /** Bar open time, ms. */
  start: number;
  open: number;
  high: number;
  low: number;
  close: number;
  volume: number;
  /** ask − bid volume. */
  delta: number;
  /** Highest / lowest running delta seen inside the bar. */
  maxDelta: number;
  minDelta: number;
  trades: number;
  /** Row index (price / rowSize) → volume. */
  levels: Map<number, LevelVolume>;
  /** Built from a venue OHLCV candle (history backfill): per-price split and delta are estimates. */
  approx?: boolean;
  /**
   * Levels and delta are exact (e.g. ATAS footprint clusters) but maxDelta/minDelta were not provided by the
   * source and are estimated from the final delta.
   */
  deltaRangeEstimated?: boolean;
}

/** Converts between prices and integer row indexes so floating-point prices never key a Map. */
export class PriceGrid {
  /** 10^decimals of the row size (≤ 10): price() rounds with arithmetic instead of a toFixed string per call. */
  private readonly scale: number;
  constructor(readonly rowSize: number) {
    if (!(rowSize > 0)) throw new Error('rowSize must be > 0');
    let d = 0;
    while (d < 10 && Math.abs(rowSize * 10 ** d - Math.round(rowSize * 10 ** d)) > 1e-9 * 10 ** d) d++;
    this.scale = 10 ** d;
  }

  row(price: number): number {
    // Tiny relative nudge so exact half-rows round the same way despite binary noise
    // (1.025 / 0.05 = 20.4999… would round down while 1.125 / 0.05 = 22.5 rounds up).
    const q = price / this.rowSize;
    return Math.round(q + Math.abs(q) * 1e-12);
  }

  price(row: number): number {
    // Round to the row size's decimals to kill binary noise like 0.1 + 0.2 (same result as toFixed, no string).
    const s = this.scale;
    return Math.round(row * this.rowSize * s) / s;
  }
}
