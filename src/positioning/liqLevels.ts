import { PriceGrid } from '../core/types';

/**
 * ESTIMATED liquidation levels (Coinglass / Hyblock-style "liquidation heatmap"). THIS IS A MODEL, NOT
 * OBSERVED DATA — exchanges do not publish where positions get liquidated. Every output row is an estimate.
 *
 * Assumptions (all of them crude; label the UI accordingly):
 *  1. Positive OI change in a bar = new positions opened AT that bar's price (`entry`, default close).
 *  2. Every new contract has a long AND a short. We attribute the notional to the *leveraged/speculative*
 *     side by taker flow: longShare = takerBuy / (takerBuy + takerSell); without taker data, by price
 *     direction (up bar ⇒ `directionShare` long, down bar ⇒ 1 − directionShare, flat ⇒ 0.5). The rest is shorts.
 *  3. Leverage is distributed over fixed tiers with fixed weights (default 5/10/25/50/100× at
 *     10/25/30/20/15%), isolated margin, one maintenance-margin rate (default 0.5%):
 *        long liq  ≈ entry × (1 − 1/lev + mmr)      short liq ≈ entry × (1 + 1/lev − mmr)
 *  4. Negative OI change closes positions pro rata across all live levels (we cannot know which ones).
 *  5. A level is removed once price trades through it (bar low ≤ long level, bar high ≥ short level) —
 *     those positions are assumed liquidated (returned as `swept`). Optional half-life decay ages old levels.
 * Ignored: cross margin, adding to positions, funding, partial liquidations, exchange-specific tiers.
 */

export interface LiqBar {
  ts: number;
  /** Bar close (also the default entry price). */
  price: number;
  open?: number;
  high?: number;
  low?: number;
  /** Change in open interest over the bar, in COINS (positive = positions opened). */
  oiChange: number;
  takerBuy?: number;
  takerSell?: number;
}

export interface LeverageTier {
  leverage: number;
  /** Relative weight (normalised internally). */
  weight: number;
}

export interface LiqModelOptions {
  /** Price row size for the output grid. */
  rowSize: number;
  tiers?: LeverageTier[];
  /** Maintenance-margin rate as a fraction (0.005 = 0.5%). */
  mmr?: number;
  /** Long share on an up bar when no taker data is given. */
  directionShare?: number;
  /** Half-life of level notional in ms (0 = no decay). */
  halfLifeMs?: number;
  /** Drop rows below this notional (USD) to keep the map small. */
  minNotional?: number;
}

export interface LiqLevelRow {
  price: number;
  /** Estimated long notional (USD) liquidated if price falls to this row. */
  longUsd: number;
  /** Estimated short notional (USD) liquidated if price rises to this row. */
  shortUsd: number;
  total: number;
  /** Always true — render with an "estimate" label. */
  estimate: true;
}

export interface SweptLevel {
  ts: number;
  price: number;
  side: 'long' | 'short';
  usd: number;
}

export const DEFAULT_LEVERAGE_TIERS: LeverageTier[] = [
  { leverage: 5, weight: 0.1 },
  { leverage: 10, weight: 0.25 },
  { leverage: 25, weight: 0.3 },
  { leverage: 50, weight: 0.2 },
  { leverage: 100, weight: 0.15 },
];

/** liq ≈ entry × (1 − 1/lev + mmr) for longs, entry × (1 + 1/lev − mmr) for shorts. */
export function liquidationPrice(entry: number, leverage: number, side: 'long' | 'short', mmr = 0.005): number {
  return side === 'long' ? entry * (1 - 1 / leverage + mmr) : entry * (1 + 1 / leverage - mmr);
}

/** Long share of new OI: taker buy/(buy+sell) if given, else price direction (see assumption 2). */
export function longShare(bar: LiqBar, prevPrice: number | undefined, directionShare = 0.6): number {
  const b = bar.takerBuy ?? 0;
  const s = bar.takerSell ?? 0;
  if (b + s > 0) return b / (b + s);
  const ref = bar.open ?? prevPrice;
  if (ref === undefined || bar.price === ref) return 0.5;
  return bar.price > ref ? directionShare : 1 - directionShare;
}

/** Incremental estimated liquidation map. Feed bars in time order with `addBar`; read `rows()`. */
export class LiqLevelModel {
  private readonly grid: PriceGrid;
  private readonly tiers: LeverageTier[];
  private readonly levels = new Map<number, { long: number; short: number }>();
  private prevPrice?: number;
  private lastTs?: number;

  constructor(private readonly opts: LiqModelOptions) {
    this.grid = new PriceGrid(opts.rowSize);
    const tiers = opts.tiers ?? DEFAULT_LEVERAGE_TIERS;
    const w = tiers.reduce((s, t) => s + t.weight, 0);
    if (!(w > 0) || tiers.some((t) => !(t.leverage > 1))) throw new Error('tiers need weight > 0 and leverage > 1');
    this.tiers = tiers.map((t) => ({ leverage: t.leverage, weight: t.weight / w }));
  }

  /**
   * Applies one bar: decay → sweep levels the bar traded through → close OI pro rata (if OI fell) →
   * open new levels from the OI increase. Returns the levels swept by this bar (estimated liquidations).
   */
  addBar(bar: LiqBar): SweptLevel[] {
    const { mmr = 0.005, directionShare = 0.6, halfLifeMs = 0, minNotional = 0 } = this.opts;
    if (halfLifeMs > 0 && this.lastTs !== undefined && bar.ts > this.lastTs) {
      const f = 0.5 ** ((bar.ts - this.lastTs) / halfLifeMs);
      for (const l of this.levels.values()) {
        l.long *= f;
        l.short *= f;
      }
    }
    this.lastTs = bar.ts;

    const lo = bar.low ?? Math.min(bar.price, bar.open ?? bar.price);
    const hi = bar.high ?? Math.max(bar.price, bar.open ?? bar.price);
    const swept: SweptLevel[] = [];
    for (const [row, l] of this.levels) {
      const p = this.grid.price(row);
      if (l.long > 0 && lo <= p) {
        swept.push({ ts: bar.ts, price: p, side: 'long', usd: l.long });
        l.long = 0;
      }
      if (l.short > 0 && hi >= p) {
        swept.push({ ts: bar.ts, price: p, side: 'short', usd: l.short });
        l.short = 0;
      }
    }

    if (bar.oiChange < 0) {
      // Positions closed: shrink every level by the same fraction of modelled OI (in USD at current price).
      const closedUsd = -bar.oiChange * bar.price;
      const total = this.totalUsd();
      const keep = total > 0 ? Math.max(0, 1 - closedUsd / total) : 0;
      for (const l of this.levels.values()) {
        l.long *= keep;
        l.short *= keep;
      }
    } else if (bar.oiChange > 0) {
      const usd = bar.oiChange * bar.price;
      const ls = longShare(bar, this.prevPrice, directionShare);
      for (const t of this.tiers) {
        this.add(liquidationPrice(bar.price, t.leverage, 'long', mmr), 'long', usd * ls * t.weight);
        this.add(liquidationPrice(bar.price, t.leverage, 'short', mmr), 'short', usd * (1 - ls) * t.weight);
      }
    }

    for (const [row, l] of this.levels) if (l.long + l.short <= minNotional) this.levels.delete(row);
    this.prevPrice = bar.price;
    return swept;
  }

  /** Rows sorted by price (low → high), each flagged `estimate: true`. */
  rows(): LiqLevelRow[] {
    return [...this.levels]
      .map(([row, l]) => ({ price: this.grid.price(row), longUsd: l.long, shortUsd: l.short, total: l.long + l.short, estimate: true as const }))
      .sort((a, b) => a.price - b.price);
  }

  totalUsd(): number {
    let s = 0;
    for (const l of this.levels.values()) s += l.long + l.short;
    return s;
  }

  reset(): void {
    this.levels.clear();
    this.prevPrice = this.lastTs = undefined;
  }

  private add(price: number, side: 'long' | 'short', usd: number): void {
    if (!(usd > 0)) return;
    const row = this.grid.row(price);
    let l = this.levels.get(row);
    if (!l) this.levels.set(row, (l = { long: 0, short: 0 }));
    l[side] += usd;
  }
}
