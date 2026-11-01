import { Side } from '../core/types';

/**
 * Aggressor inference for venues that do not publish the taker side (Deriv ticks, Finnhub, Alpaca IEX).
 * These are standard approximations, NOT exchange-reported aggressor flags — footprints and delta built
 * from them are estimates.
 *
 * Tick rule (Lee–Ready fallback): price above the previous print ⇒ buy, below ⇒ sell, unchanged ⇒ same
 * side as the previous print (the "zero-tick" carries the last non-zero tick's direction). The very first
 * print has no reference and is classified 'buy'.
 */
export class TickRule {
  private last?: number;
  private side: Side = 'buy';

  classify(price: number): Side {
    if (this.last !== undefined) {
      if (price > this.last) this.side = 'buy';
      else if (price < this.last) this.side = 'sell';
    }
    this.last = price;
    return this.side;
  }

  reset(): void {
    this.last = undefined;
    this.side = 'buy';
  }
}

/**
 * Quote rule (Lee–Ready): print at/above the prevailing ask ⇒ buy, at/below the bid ⇒ sell; inside the
 * spread (or no valid quote) ⇒ tick rule. The tick rule is always updated so it stays in sync.
 */
export function quoteRule(price: number, bid: number | undefined, ask: number | undefined, tick: TickRule): Side {
  const bySide = tick.classify(price);
  const valid = bid !== undefined && ask !== undefined && bid > 0 && ask > 0 && ask >= bid;
  if (valid && price >= ask!) return 'buy';
  if (valid && price <= bid!) return 'sell';
  return bySide;
}
