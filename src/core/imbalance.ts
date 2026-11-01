import { FootprintBar } from './types';

export interface Imbalance {
  row: number;
  side: 'buy' | 'sell';
  /** Aggressive volume / opposing diagonal volume (Infinity when the opposite side is empty). */
  ratio: number;
  volume: number;
}

export interface StackedImbalance {
  side: 'buy' | 'sell';
  from: number;
  to: number;
  count: number;
}

export interface ImbalanceOptions {
  /** 4 = 400%. */
  ratio?: number;
  /** Ignore cells where the aggressive side traded less than this. */
  minVolume?: number;
  /** Consecutive rows needed for a stacked imbalance. */
  stack?: number;
}

/**
 * Diagonal bid/ask imbalance (the footprint convention):
 *   buy imbalance at row r  ⇔ ask[r]  ≥ ratio × bid[r − 1]
 *   sell imbalance at row r ⇔ bid[r]  ≥ ratio × ask[r + 1]
 * Buyers lifting the offer at r are compared with sellers hitting the bid one row lower,
 * because that is the price pair that was quoted at the same moment.
 */
export function findImbalances(bar: FootprintBar, opts: ImbalanceOptions = {}): Imbalance[] {
  const { ratio = 4, minVolume = 1 } = opts;
  const out: Imbalance[] = [];
  for (const [row, lvl] of bar.levels) {
    if (lvl.ask >= minVolume) {
      const below = bar.levels.get(row - 1)?.bid ?? 0;
      const r = below > 0 ? lvl.ask / below : Infinity;
      if (r >= ratio) out.push({ row, side: 'buy', ratio: r, volume: lvl.ask });
    }
    if (lvl.bid >= minVolume) {
      const above = bar.levels.get(row + 1)?.ask ?? 0;
      const r = above > 0 ? lvl.bid / above : Infinity;
      if (r >= ratio) out.push({ row, side: 'sell', ratio: r, volume: lvl.bid });
    }
  }
  return out.sort((a, b) => a.row - b.row);
}

/** Runs of ≥ `stack` consecutive rows with an imbalance on the same side. */
export function stackedImbalances(imbs: Imbalance[], stack = 3): StackedImbalance[] {
  const out: StackedImbalance[] = [];
  for (const side of ['buy', 'sell'] as const) {
    const rows = imbs.filter((i) => i.side === side).map((i) => i.row);
    let runStart = 0;
    for (let i = 1; i <= rows.length; i++) {
      if (i === rows.length || rows[i] !== rows[i - 1] + 1) {
        const count = i - runStart;
        if (count >= stack) out.push({ side, from: rows[runStart], to: rows[i - 1], count });
        runStart = i;
      }
    }
  }
  return out.sort((a, b) => a.from - b.from);
}
