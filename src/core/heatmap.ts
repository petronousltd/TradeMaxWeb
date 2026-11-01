import { BookSnapshot, PriceGrid } from './types';

export interface HeatmapColumn {
  ts: number;
  /** row → resting size (bids and asks combined; side is implied by the mid). */
  liquidity: Map<number, number>;
  bestBid?: number;
  bestAsk?: number;
}

/**
 * Liquidity heatmap: a time × price matrix of resting order size, sampled from book snapshots.
 * Stored as a bounded ring of columns so memory is O(maxColumns × depth).
 * `scale` is a running high-water mark (decayed) used to normalise colour intensity.
 */
export class LiquidityHeatmap {
  readonly columns: HeatmapColumn[] = [];
  scale = 1;
  private lastTs = -Infinity;

  constructor(
    private readonly grid: PriceGrid,
    /** Minimum time between stored columns. */
    readonly sampleMs = 500,
    readonly maxColumns = 2400,
  ) {}

  onBook(b: BookSnapshot): void {
    if (b.ts - this.lastTs < this.sampleMs) return;
    this.lastTs = b.ts;

    const liquidity = new Map<number, number>();
    let maxSize = 0;
    for (const side of [b.bids, b.asks]) {
      for (const [price, size] of side) {
        const row = this.grid.row(price);
        const v = (liquidity.get(row) ?? 0) + size;
        liquidity.set(row, v);
        if (v > maxSize) maxSize = v;
      }
    }
    // Decay slowly so one huge order doesn't wash out the map forever.
    this.scale = Math.max(maxSize, this.scale * 0.995, 1e-9);

    this.columns.push({ ts: b.ts, liquidity, bestBid: b.bids[0]?.[0], bestAsk: b.asks[0]?.[0] });
    if (this.columns.length > this.maxColumns) this.columns.shift();
  }

  /** 0..1 intensity, gamma-compressed so mid-sized orders stay visible. */
  intensity(size: number): number {
    return Math.min(1, Math.pow(size / this.scale, 0.5));
  }
}
