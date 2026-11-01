/**
 * Latest order-book snapshot from the active feed, for indicators that need resting liquidity (the OHLCV series has
 * none). app.ts stores every snapshot here; readers treat a snapshot older than `maxAgeMs` as missing.
 */
import { BookSnapshot } from '../core/types';

let latest: BookSnapshot | undefined;
let at = 0;

export function setLatestBook(b: BookSnapshot): void {
  latest = b;
  at = Date.now();
}

export function getLatestBook(maxAgeMs = 15_000): BookSnapshot | undefined {
  return latest && Date.now() - at <= maxAgeMs ? latest : undefined;
}

/**
 * Resting liquidity inside the range split at `price`: ask size between price and `hi` (above) vs bid size between
 * `lo` and price (below), as percentages. Undefined when the book has nothing inside the range.
 */
export function bookLiquiditySplit(b: BookSnapshot, price: number, lo: number, hi: number): { above: number; below: number } | undefined {
  let above = 0;
  let below = 0;
  for (const [p, s] of b.asks) if (p >= price && p <= hi) above += s;
  for (const [p, s] of b.bids) if (p <= price && p >= lo) below += s;
  const tot = above + below;
  return tot > 0 ? { above: (above / tot) * 100, below: (below / tot) * 100 } : undefined;
}
