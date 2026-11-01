import { bps } from './stats';

/**
 * Cross-exchange price gaps and triangular consistency (pure).
 * A buy-here/sell-there opportunity crosses the books: buy at venue A's ask, sell at venue B's bid.
 *   gross edge (bps) = (bid_B − ask_A) / mid × 1e4
 *   net edge   (bps) = gross − taker_A − taker_B
 * A positive net edge is still not free money: inventory must already sit on both venues (or be moved, with
 * withdrawal fees and minutes-to-hours of transfer risk), quotes are stale by the polling latency, and perp vs
 * spot venues differ by funding/basis.
 */

export interface VenueQuote {
  venue: string;
  /** Instrument type and quote currency, e.g. "perp·USDT", "spot·USD" — so spot/perp and USD/USDT gaps aren't mistaken for pure arbitrage. */
  kind: string;
  instrument: string;
  bid: number;
  ask: number;
  takerBps: number;
  /** Quote timestamp (ms) for staleness. */
  ts: number;
}

export interface CrossEdge {
  buy: VenueQuote;
  sell: VenueQuote;
  grossBps: number;
  netBps: number;
  /** Max quote age of the two legs at evaluation time, ms. */
  ageMs: number;
  /** True when both legs are the same instrument kind and quote currency. */
  sameKind: boolean;
}

export const midOf = (q: Pick<VenueQuote, 'bid' | 'ask'>): number => (q.bid + q.ask) / 2;

/** Fee-adjusted edge for buying on `buy` and selling on `sell`. */
export function crossEdge(buy: VenueQuote, sell: VenueQuote, now = Math.max(buy.ts, sell.ts)): CrossEdge {
  const mid = (midOf(buy) + midOf(sell)) / 2;
  const grossBps = bps((sell.bid - buy.ask) / mid);
  return {
    buy,
    sell,
    grossBps,
    netBps: grossBps - buy.takerBps - sell.takerBps,
    ageMs: now - Math.min(buy.ts, sell.ts),
    sameKind: buy.kind === sell.kind,
  };
}

/** All ordered venue pairs, best net edge first. Invalid (crossed/zero) quotes are skipped. */
export function crossEdges(quotes: readonly VenueQuote[], now?: number): CrossEdge[] {
  const ok = quotes.filter((q) => q.bid > 0 && q.ask > 0 && q.ask >= q.bid);
  const out: CrossEdge[] = [];
  for (const a of ok) for (const b of ok) if (a !== b && a.venue !== b.venue) out.push(crossEdge(a, b, now));
  return out.sort((x, y) => y.netBps - x.netBps);
}

/** Mid-price gap of each venue vs the median mid, bps (a quick "who is off-market" view). */
export function gapsVsMedian(quotes: readonly VenueQuote[]): Array<{ quote: VenueQuote; gapBps: number }> {
  const mids = quotes.map(midOf).filter((m) => m > 0).sort((a, b) => a - b);
  if (!mids.length) return [];
  const med = mids.length % 2 ? mids[(mids.length - 1) / 2] : (mids[mids.length / 2 - 1] + mids[mids.length / 2]) / 2;
  return quotes.map((q) => ({ quote: q, gapBps: bps(midOf(q) / med - 1) }));
}

export interface BookTop {
  bid: number;
  ask: number;
}

export interface TriangleResult {
  /** USDT → BTC → ETH → USDT: ending USDT per 1 USDT. */
  viaBase: number;
  /** USDT → ETH → BTC → USDT. */
  viaCross: number;
  viaBaseBps: number;
  viaCrossBps: number;
  /** Implied ETH/BTC from the two USDT books (mid) vs the quoted cross mid, bps. */
  impliedCrossGapBps: number;
  best: 'viaBase' | 'viaCross';
  bestBps: number;
}

/**
 * Triangular check on three spot books: A/Q (e.g. BTC-USDT), B/Q (ETH-USDT) and B/A (ETH-BTC).
 * Each conversion crosses the spread and pays `feeBps` (taker). A loop is profitable only when the final
 * amount exceeds 1 (shown as bps over 1).
 */
export function triangular(aq: BookTop, bq: BookTop, ba: BookTop, feeBps: number): TriangleResult {
  const k = 1 - feeBps / 1e4;
  // Q → A (buy A at ask) → B (buy B with A at B/A ask) → Q (sell B at B/Q bid)
  const viaBase = (1 / aq.ask) * k * (1 / ba.ask) * k * bq.bid * k;
  // Q → B (buy B at ask) → A (sell B for A at B/A bid) → Q (sell A at A/Q bid)
  const viaCross = (1 / bq.ask) * k * ba.bid * k * aq.bid * k;
  const implied = (bq.bid + bq.ask) / (aq.bid + aq.ask);
  const crossMid = (ba.bid + ba.ask) / 2;
  const viaBaseBps = bps(viaBase - 1);
  const viaCrossBps = bps(viaCross - 1);
  const best = viaBaseBps >= viaCrossBps ? 'viaBase' : 'viaCross';
  return { viaBase, viaCross, viaBaseBps, viaCrossBps, impliedCrossGapBps: bps(crossMid / implied - 1), best, bestBps: Math.max(viaBaseBps, viaCrossBps) };
}
