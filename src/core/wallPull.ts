import { BookSnapshot, PriceGrid, Trade } from './types';

/**
 * Spoof / wall-pull detection: a large resting order (a "wall", many times the typical level size) that is
 * cancelled — not filled — after resting a while. When it disappears just as price comes near it, it was most
 * likely there to be seen, not to trade (spoofing). Pulled bids = fake support (bearish), pulled asks = fake
 * resistance (bullish). Trades at the wall's price that explain the drop count as a fill, not a pull.
 * Works on any feed with depth; only the visible book is known, so a wall that leaves the visible range is
 * dropped silently.
 */
export interface WallPullOptions {
  /** Levels per side used for the typical (median) level size. */
  depthLevels?: number;
  /** A wall is at least this multiple of the median level size. */
  wallMultiple?: number;
  /** A wall must rest at least this long before a pull counts. */
  minAgeMs?: number;
  /** Pulled once the size falls to this share of its peak (or less). */
  pullFraction?: number;
  /** The drop is a fill when trades at the wall's row cover at least this share of it. */
  tradeExplain?: number;
  /** Spoof = pulled within this many rows of the best price, after price moved closer. */
  nearRows?: number;
  /** New walls must sit at least this many rows behind the best price (the touch is just the queue). */
  minRows?: number;
}

export interface WallPullEvent {
  ts: number;
  side: 'bid' | 'ask';
  price: number;
  row: number;
  /** Largest resting size seen. */
  peak: number;
  /** Size cancelled (peak − size left − traded at the row). */
  removed: number;
  ageMs: number;
  /** Rows from the best price when it was pulled / when it first appeared. */
  distanceRows: number;
  firstDistanceRows: number;
  /** 'spoof' = pulled as price approached; 'pull' = cancelled while price was still away. */
  kind: 'spoof' | 'pull';
  bias: 'bullish' | 'bearish';
}

interface Wall {
  side: 'bid' | 'ask';
  row: number;
  since: number;
  peak: number;
  firstDist: number;
  traded: number;
}

const DEFAULTS: Required<WallPullOptions> = { depthLevels: 20, wallMultiple: 5, minAgeMs: 3000, pullFraction: 0.3, tradeExplain: 0.5, nearRows: 3, minRows: 1 };

export class WallPullDetector {
  private readonly o: Required<WallPullOptions>;
  private readonly walls = new Map<string, Wall>();

  constructor(
    private readonly grid: PriceGrid,
    opts: WallPullOptions = {},
  ) {
    this.o = { ...DEFAULTS, ...opts };
  }

  /** Walls currently tracked (for display / tests). */
  get active(): ReadonlyArray<Readonly<Wall>> {
    return [...this.walls.values()];
  }

  onTrade(t: Trade): void {
    const row = this.grid.row(t.price);
    // A sell hits bids, a buy lifts asks.
    const w = this.walls.get(`${t.side === 'sell' ? 'bid' : 'ask'}:${row}`);
    if (w) w.traded += t.size;
  }

  onBook(b: BookSnapshot): WallPullEvent[] {
    const out: WallPullEvent[] = [];
    if (!b.bids[0] || !b.asks[0]) return out;
    for (const side of ['bid', 'ask'] as const) {
      const levels = side === 'bid' ? b.bids : b.asks;
      const best = this.grid.row(levels[0][0]);
      const worst = this.grid.row(levels[levels.length - 1][0]);
      const sizes = new Map<number, number>();
      for (const [p, s] of levels) {
        const r = this.grid.row(p);
        sizes.set(r, (sizes.get(r) ?? 0) + s);
      }
      const dist = (row: number) => (side === 'bid' ? best - row : row - best);

      for (const [key, w] of this.walls) {
        if (w.side !== side) continue;
        const d = dist(w.row);
        const visible = side === 'bid' ? w.row >= worst : w.row <= worst;
        // Traded through (price is past it) or out of the visible book: nothing to conclude.
        if (d < 0 || !visible) {
          this.walls.delete(key);
          continue;
        }
        const size = sizes.get(w.row) ?? 0;
        if (size > w.peak) w.peak = size;
        if (size > w.peak * this.o.pullFraction) continue;
        this.walls.delete(key);
        const dropped = w.peak - size;
        const age = b.ts - w.since;
        if (w.traded >= dropped * this.o.tradeExplain || age < this.o.minAgeMs) continue;
        const spoof = d <= this.o.nearRows && d < w.firstDist;
        out.push({
          ts: b.ts,
          side,
          price: this.grid.price(w.row),
          row: w.row,
          peak: w.peak,
          removed: Math.max(0, dropped - w.traded),
          ageMs: age,
          distanceRows: d,
          firstDistanceRows: w.firstDist,
          kind: spoof ? 'spoof' : 'pull',
          bias: side === 'bid' ? 'bearish' : 'bullish',
        });
      }

      const typical = [...sizes.entries()]
        .filter(([r]) => dist(r) >= 0)
        .sort((a, c) => dist(a[0]) - dist(c[0]))
        .slice(0, this.o.depthLevels)
        .map(([, s]) => s)
        .sort((a, c) => a - c);
      if (typical.length < 5) continue;
      const median = typical[Math.floor(typical.length / 2)];
      for (const [row, size] of sizes) {
        const d = dist(row);
        if (d < this.o.minRows || size < median * this.o.wallMultiple || this.walls.has(`${side}:${row}`)) continue;
        this.walls.set(`${side}:${row}`, { side, row, since: b.ts, peak: size, firstDist: d, traded: 0 });
      }
    }
    return out;
  }

  reset(): void {
    this.walls.clear();
  }
}
