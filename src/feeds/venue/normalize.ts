import { BookLevel, BookSnapshot, Side, Trade } from '../../core/types';
import { QuoteSideInference } from '../vendors/common';

/**
 * Normalisation layer of the multi-venue FX data model:
 *
 *   venue adapters (LMAX, Cboe FX, EBS, LSEG, historical files)  →  VenueEvent  →  VenueBook per venue  →  analytics
 *
 * Every event keeps its venue identity, the venue's own timestamp, our receive timestamp and the original message
 * type, so nothing is lost or blended on the way in. Books are kept per venue (`VenueBook`); combining them is only a
 * comparative view (`venueComparison`) and never presented as a consolidated FX order book.
 */

export type VenueId = 'lmax' | 'cboefx' | 'ebs' | 'lsegfx' | 'file';

/** Where a trade's aggressor side came from: the venue's own field, or inferred by TradeMax from the quotes. */
export type SideSource = 'venue' | 'inferred';

interface EventBase {
  venue: VenueId;
  instrument: string;
  /** Venue timestamp, epoch ms (NaN when the venue does not stamp this event). */
  tsVenue: number;
  /** When TradeMax received / replayed it, epoch ms. */
  tsRecv: number;
  /** Original event type, e.g. 'FIX:W', 'FIX:X/0', 'CSV:trade'. */
  source: string;
}

/** Full book image (replaces this venue's book). */
export interface SnapshotEvent extends EventBase {
  kind: 'snapshot';
  bids: BookLevel[];
  asks: BookLevel[];
  /** Displayed order count per level when the venue publishes it (LSEG). Same order as bids / asks. */
  bidOrders?: number[];
  askOrders?: number[];
  /** Prices only (e.g. an EBS tick quote): keep the levels with size 0 instead of dropping them. */
  sizeUnknown?: boolean;
}

/** One aggregated price level changed (Level 2). size 0 = the level is gone. */
export interface LevelEvent extends EventBase {
  kind: 'level';
  side: 'bid' | 'ask';
  price: number;
  size: number;
  orders?: number;
}

/** One individual book entry (Level 3): add / change / delete by the venue's order / entry id. */
export interface OrderEvent extends EventBase {
  kind: 'order';
  action: 'add' | 'change' | 'delete';
  id: string;
  /** Omitted on a change / delete that only names the entry id (the entry keeps its side). */
  side?: 'bid' | 'ask';
  /** NaN on a change that keeps the entry's price. */
  price: number;
  size: number;
}

/** One executed trade (print). */
export interface TradeEvent extends EventBase {
  kind: 'trade';
  price: number;
  size: number;
  /** Aggressor side as published by the venue, if it publishes one. */
  side?: Side;
  /** Venue trade id, when given (used to drop duplicates). */
  id?: string;
  /**
   * The venue's own bought / sold flag when its coding is not documented to us (Cboe FX ticker MDEntryType): the
   * stream learns which code is which by checking it against its own book (see SideCodeCalibrator).
   */
  sideCode?: string;
}

export type VenueEvent = SnapshotEvent | LevelEvent | OrderEvent | TradeEvent;

export interface NormalizedTrade extends Trade {
  venue: VenueId;
  sideSource: SideSource;
}

/** One venue's book: aggregated levels, plus the individual entries when the venue sends Level 3. */
export class VenueBook {
  readonly bids = new Map<number, number>();
  readonly asks = new Map<number, number>();
  readonly bidOrders = new Map<number, number>();
  readonly askOrders = new Map<number, number>();
  private readonly entries = new Map<string, { side: 'bid' | 'ask'; price: number; size: number }>();
  ts = 0;

  constructor(readonly venue: VenueId) {}

  get isOrderLevel(): boolean {
    return this.entries.size > 0;
  }

  private side(s: 'bid' | 'ask') {
    return s === 'bid' ? this.bids : this.asks;
  }

  apply(e: SnapshotEvent | LevelEvent | OrderEvent): void {
    this.ts = Number.isFinite(e.tsVenue) ? e.tsVenue : e.tsRecv;
    if (e.kind === 'snapshot') {
      this.bids.clear();
      this.asks.clear();
      this.bidOrders.clear();
      this.askOrders.clear();
      this.entries.clear();
      e.bids.forEach(([p, s], i) => {
        if (s > 0 || e.sizeUnknown) this.bids.set(p, s);
        if (e.bidOrders?.[i] !== undefined) this.bidOrders.set(p, e.bidOrders[i]);
      });
      e.asks.forEach(([p, s], i) => {
        if (s > 0 || e.sizeUnknown) this.asks.set(p, s);
        if (e.askOrders?.[i] !== undefined) this.askOrders.set(p, e.askOrders[i]);
      });
    } else if (e.kind === 'level') {
      const m = this.side(e.side);
      if (e.size > 0) m.set(e.price, e.size);
      else m.delete(e.price);
      const om = e.side === 'bid' ? this.bidOrders : this.askOrders;
      if (e.orders !== undefined && e.size > 0) om.set(e.price, e.orders);
      else if (e.size <= 0) om.delete(e.price);
    } else {
      const old = this.entries.get(e.id);
      if (old) this.adjust(old.side, old.price, -old.size, -1);
      if (e.action === 'delete') {
        this.entries.delete(e.id);
        return;
      }
      // A change without a price / side keeps the entry's existing ones.
      const side = e.side ?? old?.side;
      const price = Number.isFinite(e.price) ? e.price : old?.price;
      if (!side || price === undefined) return;
      this.entries.set(e.id, { side, price, size: e.size });
      this.adjust(side, price, e.size, 1);
    }
  }

  private adjust(side: 'bid' | 'ask', price: number, dSize: number, dOrders: number): void {
    const m = this.side(side);
    const om = side === 'bid' ? this.bidOrders : this.askOrders;
    const s = (m.get(price) ?? 0) + dSize;
    const n = (om.get(price) ?? 0) + dOrders;
    if (s > 1e-12 && n > 0) {
      m.set(price, s);
      om.set(price, n);
    } else {
      m.delete(price);
      om.delete(price);
    }
  }

  bestBid(): number | undefined {
    let b: number | undefined;
    for (const p of this.bids.keys()) if (b === undefined || p > b) b = p;
    return b;
  }
  bestAsk(): number | undefined {
    let a: number | undefined;
    for (const p of this.asks.keys()) if (a === undefined || p < a) a = p;
    return a;
  }

  snapshot(depth = 20): BookSnapshot {
    const bids = [...this.bids].sort((x, y) => y[0] - x[0]).slice(0, depth) as BookLevel[];
    const asks = [...this.asks].sort((x, y) => x[0] - y[0]).slice(0, depth) as BookLevel[];
    return { ts: this.ts, bids, asks };
  }
}

/**
 * Turns one venue's events into analytics inputs: the book image (per venue) and trades with an aggressor side.
 * When the venue publishes no side, the side is inferred from that same venue's book (quote rule, tick rule inside
 * the spread) and the trade is marked `sideSource: 'inferred'` so the data badge can say so.
 */
export class VenueStream {
  readonly book: VenueBook;
  private readonly infer = new QuoteSideInference();
  private readonly seenIds = new Set<string>();
  readonly codes = new SideCodeCalibrator();
  /** Counts for the data-quality badge. */
  readonly stats = { trades: 0, venueSide: 0, inferredSide: 0, bookEvents: 0, crossed: 0 };

  constructor(readonly venue: VenueId) {
    this.book = new VenueBook(venue);
  }

  /** Returns the trade for a trade event (undefined for book events or a duplicate trade id). */
  push(e: VenueEvent): NormalizedTrade | undefined {
    if (e.kind !== 'trade') {
      this.book.apply(e);
      this.stats.bookEvents++;
      const b = this.book.bestBid();
      const a = this.book.bestAsk();
      if (b !== undefined && a !== undefined && b >= a) this.stats.crossed++;
      this.infer.quote(b, a);
      return undefined;
    }
    if (!(e.price > 0) || !(e.size > 0)) return undefined;
    if (e.id) {
      if (this.seenIds.has(e.id)) return undefined;
      this.seenIds.add(e.id);
      if (this.seenIds.size > 50_000) this.seenIds.clear();
    }
    this.stats.trades++;
    let side = e.side;
    let sideSource: SideSource = 'venue';
    if (!side && e.sideCode !== undefined) {
      const quoted = this.infer.bid !== undefined && this.infer.ask !== undefined && (e.price >= this.infer.ask || e.price <= this.infer.bid);
      side = this.codes.side(e.sideCode, quoted ? this.infer.side(e.price) : undefined);
    }
    if (side) this.stats.venueSide++;
    else {
      side = this.infer.side(e.price);
      sideSource = 'inferred';
      this.stats.inferredSide++;
    }
    return { ts: Number.isFinite(e.tsVenue) ? e.tsVenue : e.tsRecv, price: e.price, size: e.size, side, venue: this.venue, sideSource };
  }

  /** Share of trades whose side came from the venue (1 = all real, 0 = all inferred, NaN = no trades yet). */
  venueSideShare(): number {
    return this.stats.trades ? this.stats.venueSide / this.stats.trades : NaN;
  }
}

/**
 * Learns what a venue's undocumented bought / sold codes mean. Each code is checked against trades whose side is
 * unambiguous from that venue's own book (printed at / beyond the ask = buyer aggressed, at / beyond the bid =
 * seller). Once exactly two codes each agree ≥ 90 % with opposite sides over ≥ 30 such trades, the venue's code is
 * used for every trade (including those inside the spread, where the quote rule cannot tell). Until then (or if the
 * codes do not behave like an aggressor flag) it returns undefined and the trade stays "inferred".
 */
export class SideCodeCalibrator {
  private readonly n = new Map<string, { buy: number; sell: number }>();
  map?: Record<string, Side>;

  side(code: string, unambiguous: Side | undefined): Side | undefined {
    if (unambiguous) {
      const c = this.n.get(code) ?? { buy: 0, sell: 0 };
      c[unambiguous]++;
      this.n.set(code, c);
      if (!this.map) this.map = this.solve();
    }
    return this.map?.[code];
  }

  private solve(): Record<string, Side> | undefined {
    const codes = [...this.n].filter(([, c]) => c.buy + c.sell >= 30);
    if (codes.length !== 2) return undefined;
    const out: Record<string, Side> = {};
    for (const [code, c] of codes) {
      const tot = c.buy + c.sell;
      if (c.buy / tot >= 0.9) out[code] = 'buy';
      else if (c.sell / tot >= 0.9) out[code] = 'sell';
      else return undefined;
    }
    const sides = Object.values(out);
    return sides[0] !== sides[1] ? out : undefined;
  }
}

export interface VenueRow {
  venue: VenueId;
  bid?: number;
  ask?: number;
  bidSize?: number;
  askSize?: number;
  spread?: number;
  /** Total displayed size within `bandPips` of the venue's own mid, each side. */
  bidDepth: number;
  askDepth: number;
  ts: number;
}

/** Comparative liquidity view across venues (each venue's book kept separate; this is a side-by-side table). */
export function venueComparison(books: VenueBook[], band: number): VenueRow[] {
  return books.map((b) => {
    const bid = b.bestBid();
    const ask = b.bestAsk();
    const mid = bid !== undefined && ask !== undefined ? (bid + ask) / 2 : bid ?? ask;
    let bidDepth = 0;
    let askDepth = 0;
    if (mid !== undefined) {
      for (const [p, s] of b.bids) if (p >= mid - band) bidDepth += s;
      for (const [p, s] of b.asks) if (p <= mid + band) askDepth += s;
    }
    return {
      venue: b.venue,
      bid,
      ask,
      bidSize: bid !== undefined ? b.bids.get(bid) : undefined,
      askSize: ask !== undefined ? b.asks.get(ask) : undefined,
      spread: bid !== undefined && ask !== undefined ? ask - bid : undefined,
      bidDepth,
      askDepth,
      ts: b.ts,
    };
  });
}
