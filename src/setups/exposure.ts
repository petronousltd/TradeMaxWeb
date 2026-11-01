/**
 * Exposure groups for the portfolio risk cap: markets that tend to move together share a key, so several setups
 * cannot stack risk on the same move. A forex pair counts against both of its currencies (EUR/USD and GBP/USD
 * both carry USD); crypto counts as one group (it follows BTC); each Deriv synthetic is its own random process.
 */
import { categoryOf } from './quantStudy';

/** Correlation keys of a market (feed kind + symbol). */
export function exposureKeys(venue: string, symbol: string): string[] {
  const s = symbol.toUpperCase();
  const cat = categoryOf(venue, symbol);
  if (cat === 'forex') {
    const m = /([A-Z]{3})[/_]?([A-Z]{3})$/.exec(s.replace(/^FRX/, '').replace(/^OANDA:/, ''));
    return m ? [`fx:${m[1]}`, `fx:${m[2]}`] : [`fx:${s}`];
  }
  if (cat === 'crypto') return ['crypto'];
  if (cat === 'gold') return ['gold'];
  if (cat === 'stocks' || cat === 'indices') return ['equities'];
  if (cat === 'synthetic') return [`syn:${s}`];
  if (cat === 'commodities') return [`cmd:${s.replace(/^XYZ:/, '').replace(/^FRX/, '')}`];
  return [`mkt:${venue}:${s}`];
}

/**
 * Reason a new live setup would break the cap, or undefined. `open` = the markets of setups already working live
 * (triggered or filled, not shadow); `maxOpen` caps the total, `maxPerExposure` each correlation key (0 = off).
 */
export function capReason(
  market: { venue: string; symbol: string },
  open: ReadonlyArray<{ venue: string; symbol: string }>,
  maxOpen: number,
  maxPerExposure: number,
): string | undefined {
  if (maxOpen > 0 && open.length >= maxOpen) return `risk cap: ${open.length} setups already open (max ${maxOpen})`;
  if (maxPerExposure <= 0) return undefined;
  const count = new Map<string, number>();
  for (const o of open) for (const k of exposureKeys(o.venue, o.symbol)) count.set(k, (count.get(k) ?? 0) + 1);
  for (const k of exposureKeys(market.venue, market.symbol)) {
    const n = count.get(k) ?? 0;
    if (n >= maxPerExposure) return `risk cap: ${n} open setups already on ${k.replace(/^(fx|syn|cmd|mkt):/, '')} (max ${maxPerExposure})`;
  }
  return undefined;
}
