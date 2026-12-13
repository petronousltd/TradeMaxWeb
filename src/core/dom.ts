import { BookSnapshot, PriceGrid, Trade } from './types';

export interface DomRow {
  row: number;
  price: number;
  bidSize: number;
  askSize: number;
  /** Session aggressive volume at this price. */
  tradedBid: number;
  tradedAsk: number;
  /** Aggressive volume in the last `recentMs`. */
  recentBuy: number;
  recentSell: number;
  /** Net change in resting size since the previous snapshot (+ stacked, − pulled), decayed. */
  liquidityChange: number;
}

/**
 * Depth-of-market state for a price ladder: resting size per row, session and recent traded volume,
 * and stacking/pulling (how resting size changes between snapshots without trades explaining it).
 */
export class DomState {
  book?: BookSnapshot;
  private readonly traded = new Map<number, { bid: number; ask: number }>();
  private readonly recent: Trade[] = [];
  private readonly change = new Map<number, number>();
  private prevSizes = new Map<number, number>();

  constructor(
    private readonly grid: PriceGrid,
    readonly recentMs = 10_000,
  ) {}

  onTrade(t: Trade): void {
    const row = this.grid.row(t.price);
    let v = this.traded.get(row);
    if (!v) {
      v = { bid: 0, ask: 0 };
      this.traded.set(row, v);
    }
    if (t.side === 'buy') v.ask += t.size;
    else v.bid += t.size;
    this.recent.push(t);
    this.trimRecent(t.ts);
  }

  onBook(b: BookSnapshot): void {
    this.book = b;
    const sizes = new Map<number, number>();
    for (const [p, s] of b.bids) sizes.set(this.grid.row(p), (sizes.get(this.grid.row(p)) ?? 0) + s);
    for (const [p, s] of b.asks) sizes.set(this.grid.row(p), (sizes.get(this.grid.row(p)) ?? 0) + s);

    // Drop fully decayed rows so the map does not grow with every price ever visited.
    for (const [row, c] of this.change) {
      const d = c * 0.9;
      if (Math.abs(d) < 1e-9) this.change.delete(row);
      else this.change.set(row, d);
    }
    for (const [row, s] of sizes) {
      const prev = this.prevSizes.get(row);
      if (prev !== undefined) this.change.set(row, (this.change.get(row) ?? 0) + (s - prev));
    }
    this.prevSizes = sizes;
    this.trimRecent(b.ts);
  }

  /** Ladder rows centred on the mid price. */
  ladder(rowsEachSide = 20): DomRow[] {
    const b = this.book;
    if (!b || !b.bids[0] || !b.asks[0]) return [];
    const mid = this.grid.row((b.bids[0][0] + b.asks[0][0]) / 2);

    const bidSize = new Map<number, number>();
    const askSize = new Map<number, number>();
    for (const [p, s] of b.bids) bidSize.set(this.grid.row(p), (bidSize.get(this.grid.row(p)) ?? 0) + s);
    for (const [p, s] of b.asks) askSize.set(this.grid.row(p), (askSize.get(this.grid.row(p)) ?? 0) + s);

    const recentBuy = new Map<number, number>();
    const recentSell = new Map<number, number>();
    for (const t of this.recent) {
      const m = t.side === 'buy' ? recentBuy : recentSell;
      const r = this.grid.row(t.price);
      m.set(r, (m.get(r) ?? 0) + t.size);
    }

    const out: DomRow[] = [];
    for (let row = mid + rowsEachSide; row >= mid - rowsEachSide; row--) {
      const tr = this.traded.get(row);
      out.push({
        row,
        price: this.grid.price(row),
        bidSize: bidSize.get(row) ?? 0,
        askSize: askSize.get(row) ?? 0,
        tradedBid: tr?.bid ?? 0,
        tradedAsk: tr?.ask ?? 0,
        recentBuy: recentBuy.get(row) ?? 0,
        recentSell: recentSell.get(row) ?? 0,
        liquidityChange: this.change.get(row) ?? 0,
      });
    }
    return out;
  }

  /** Bid/ask size imbalance of the top `levels` levels: (bid − ask) / (bid + ask), −1..1. */
  bookImbalance(levels = 10): number {
    const b = this.book;
    if (!b) return 0;
    const bid = b.bids.slice(0, levels).reduce((s, l) => s + l[1], 0);
    const ask = b.asks.slice(0, levels).reduce((s, l) => s + l[1], 0);
    return bid + ask > 0 ? (bid - ask) / (bid + ask) : 0;
  }

  resetSession(): void {
    this.traded.clear();
  }

  private trimRecent(now: number): void {
    while (this.recent.length && now - this.recent[0].ts > this.recentMs) this.recent.shift();
  }
}
