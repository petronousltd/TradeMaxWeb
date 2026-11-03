import { BookLevel, BookSnapshot, Trade } from '../core/types';
import { FeedBase, FeedStatus, MarketFeed } from './feed';

/**
 * Cross-exchange aggregation (Bookmap "Multibook" / Aggr.trade style).
 * All child feeds must quote the SAME base asset in (roughly) the same quote currency: USDT and USD
 * prices differ by the USDT basis (usually a few bps) and perps trade off spot; `alignBasis` shifts each venue onto
 * the first venue's price level (smoothed mid difference) so merged rows line up.
 * Sizes are already coins (every adapter normalises), so per-price sums are meaningful.
 */

/** A trade tagged with the venue it printed on. Still a `Trade`, so it flows into every core module. */
export interface VenueTrade extends Trade {
  venue: string;
}

/** One merged price row with each venue's contribution (for per-venue colouring). */
export interface MultiBookLevel {
  price: number;
  size: number;
  venues: Record<string, number>;
}

export interface MultiBook {
  ts: number;
  bids: MultiBookLevel[];
  asks: MultiBookLevel[];
}

export interface MergeOptions {
  /** Bucket prices to this tick before summing (venues have different tick sizes). 0 = exact price. */
  tick?: number;
  /** Levels per side kept. */
  levels?: number;
}

/**
 * Merges per-venue books: size(p) = Σ_venues size_v(p), with p bucketed to `tick` (bids floor, asks ceil,
 * so a level never moves to the other side of its own venue's touch). Bids sorted high→low, asks low→high.
 * The merged book can be crossed (venue A bid > venue B ask) — that is a real cross-venue arbitrage gap,
 * so it is kept rather than hidden.
 */
export function mergeBooks(books: Array<{ venue: string; book: BookSnapshot }>, opts: MergeOptions = {}): MultiBook {
  const { tick = 0, levels = 400 } = opts;
  const key = (p: number, side: 'bid' | 'ask') =>
    tick > 0 ? Number(((side === 'bid' ? Math.floor(p / tick + 1e-9) : Math.ceil(p / tick - 1e-9)) * tick).toFixed(10)) : p;
  const side = (pick: (b: BookSnapshot) => BookLevel[], s: 'bid' | 'ask') => {
    const rows = new Map<number, MultiBookLevel>();
    for (const { venue, book } of books)
      for (const [p, sz] of pick(book)) {
        if (!(sz > 0)) continue;
        const k = key(p, s);
        let r = rows.get(k);
        if (!r) rows.set(k, (r = { price: k, size: 0, venues: {} }));
        r.size += sz;
        r.venues[venue] = (r.venues[venue] ?? 0) + sz;
      }
    return [...rows.values()].sort((a, b) => (s === 'bid' ? b.price - a.price : a.price - b.price)).slice(0, levels);
  };
  const ts = books.reduce((m, b) => Math.max(m, b.book.ts), 0);
  return { ts, bids: side((b) => b.bids, 'bid'), asks: side((b) => b.asks, 'ask') };
}

/**
 * Combined status of child feeds: 'live' if any child is live (detail lists the others), else the
 * "most alive" state: connecting > reconnecting > closed > error > stopped/done. All done ⇒ 'done'.
 */
export function combineStatus(statuses: Array<{ venue: string; status: FeedStatus }>): { status: FeedStatus; detail: string } {
  const live = statuses.filter((s) => s.status === 'live').length;
  const others = statuses.filter((s) => s.status !== 'live').map((s) => `${s.venue} ${s.status}`);
  const detail = `${live}/${statuses.length} live${others.length ? ` · ${others.join(', ')}` : ''}`;
  const has = (st: FeedStatus) => statuses.some((s) => s.status === st);
  let status: FeedStatus;
  if (live > 0) status = 'live';
  else if (has('connecting')) status = 'connecting';
  else if (has('reconnecting')) status = 'reconnecting';
  else if (has('closed')) status = 'closed';
  else if (has('error')) status = 'error';
  else if (statuses.length && statuses.every((s) => s.status === 'done')) status = 'done';
  else status = 'stopped';
  return { status, detail };
}

export interface AggregateFeedOptions {
  name?: string;
  symbol?: string;
  /** Defaults to the first child's hint. */
  rowSizeHint?: number;
  /** Emit at most one merged book per this many ms (exchange time). */
  bookEveryMs?: number;
  /** A venue whose last book arrived longer ago than this is left out of the merge. */
  staleMs?: number;
  /** Local receive clock for throttling / staleness (default Date.now; inject for tests / replay). */
  now?: () => number;
  /** Price bucket for merging (e.g. 0.5 to align 0.1- and 0.5-tick venues). Default 0 = exact prices. */
  tick?: number;
  levels?: number;
  /**
   * Shift every other venue's prices by its smoothed mid-price difference to the first (reference) venue, so
   * spot and perpetual books / prints land on the same rows instead of two offset ladders. Off by default.
   */
  alignBasis?: boolean;
}

/**
 * Wraps N child feeds of the same asset into one MarketFeed:
 *  - trades: forwarded unchanged (onTrade) and venue-tagged (onVenueTrade)
 *  - book: merged per-price sum of each venue's latest snapshot (see `mergeBooks`), throttled to
 *    `bookEveryMs` and excluding venues stale by more than `staleMs`; `multibook()` gives per-venue splits
 *  - status: `combineStatus` of the children.
 * Children are tagged by `venue` (defaults to the child's `name`). Throttle / staleness clock = local receive
 * time (`opts.now`), so one venue's skewed exchange clock cannot starve or stale-out the others; the merged
 * book keeps the triggering venue's exchange timestamp.
 */
export class AggregateFeed extends FeedBase {
  readonly name: string;
  readonly symbol: string;
  readonly rowSizeHint: number;
  readonly hasDepth: boolean;

  private readonly children: Array<{ venue: string; feed: MarketFeed }>;
  private readonly books = new Map<string, BookSnapshot>();
  /** Local receive time of each venue's latest book. */
  private readonly recvAt = new Map<string, number>();
  private readonly now: () => number;
  private readonly statuses = new Map<string, FeedStatus>();
  private readonly venueTradeCbs: Array<(t: VenueTrade) => void> = [];
  private lastEmit = -Infinity;
  private latest?: MultiBook;
  private readonly opts: Required<Pick<AggregateFeedOptions, 'bookEveryMs' | 'staleMs' | 'tick' | 'levels' | 'alignBasis'>>;
  /** Smoothed reference mid − venue mid, per venue (alignBasis). */
  private readonly basisBy = new Map<string, number>();
  private readonly mids = new Map<string, number>();

  constructor(children: Array<MarketFeed | { venue: string; feed: MarketFeed }>, opts: AggregateFeedOptions = {}) {
    super();
    if (!children.length) throw new Error('AggregateFeed needs at least one child feed');
    this.children = children.map((c) => ('feed' in c ? c : { venue: c.name, feed: c }));
    const venues = new Set(this.children.map((c) => c.venue));
    if (venues.size !== this.children.length) throw new Error('AggregateFeed venue names must be unique');
    this.name = opts.name ?? `Aggregate (${this.children.map((c) => c.venue).join(' + ')})`;
    this.symbol = opts.symbol ?? this.children[0].feed.symbol;
    this.rowSizeHint = opts.rowSizeHint ?? this.children[0].feed.rowSizeHint;
    this.hasDepth = this.children.some((c) => c.feed.hasDepth);
    this.now = opts.now ?? Date.now;
    this.opts = { bookEveryMs: opts.bookEveryMs ?? 250, staleMs: opts.staleMs ?? 5000, tick: opts.tick ?? 0, levels: opts.levels ?? 400, alignBasis: opts.alignBasis ?? false };

    for (const { venue, feed } of this.children) {
      this.statuses.set(venue, 'stopped');
      feed.onTrade((t) => this.ingestTrade(venue, t));
      feed.onBook((b) => this.ingestBook(venue, b));
      feed.onStatus((s, d) => {
        this.statuses.set(venue, s);
        const c = this.status();
        this.emitStatus(c.status, d && s !== 'live' ? `${c.detail} (${venue}: ${d})` : c.detail);
      });
    }
  }

  /** Same trades as onTrade, with `venue` set. */
  onVenueTrade(cb: (t: VenueTrade) => void): void {
    this.venueTradeCbs.push(cb);
  }

  venues(): string[] {
    return this.children.map((c) => c.venue);
  }

  /** Latest raw book per venue (including stale ones; check `ts`). */
  venueBooks(): Map<string, BookSnapshot> {
    return new Map(this.books);
  }

  /** Last merged book with per-venue contributions per row (undefined before the first emit). */
  multibook(): MultiBook | undefined {
    return this.latest;
  }

  status(): { status: FeedStatus; detail: string } {
    return combineStatus([...this.statuses].map(([venue, status]) => ({ venue, status })));
  }

  start(): void {
    this.lastEmit = -Infinity; // a restart must not stay throttled against the previous session's clock
    for (const c of this.children) c.feed.start();
  }

  stop(): void {
    for (const c of this.children) c.feed.stop();
  }

  /** Current price offset added to a venue's prices (0 for the reference venue or with alignBasis off). */
  basis(venue: string): number {
    return this.opts.alignBasis ? (this.basisBy.get(venue) ?? 0) : 0;
  }

  private trackBasis(venue: string, b: BookSnapshot): void {
    const bid = b.bids[0]?.[0];
    const ask = b.asks[0]?.[0];
    if (!(bid > 0) || !(ask > 0) || ask < bid) return;
    const mid = (bid + ask) / 2;
    this.mids.set(venue, mid);
    const ref = this.children[0].venue;
    const refMid = this.mids.get(ref);
    if (venue === ref || refMid === undefined) return;
    const raw = refMid - mid;
    // A gap above 2 % is a broken quote or a different instrument, not basis.
    if (Math.abs(raw) > refMid * 0.02) return;
    const prev = this.basisBy.get(venue);
    this.basisBy.set(venue, prev === undefined ? raw : prev + 0.05 * (raw - prev));
  }

  /** Visible for tests / replay: inject a child trade. */
  ingestTrade(venue: string, t: Trade): void {
    const off = this.basis(venue);
    const vt: VenueTrade = { ...t, price: off ? t.price + off : t.price, venue };
    this.emitTrade(vt);
    for (const cb of this.venueTradeCbs) cb(vt);
  }

  /** Visible for tests / replay: inject a child book. */
  ingestBook(venue: string, b: BookSnapshot): void {
    if (this.opts.alignBasis) {
      this.trackBasis(venue, b);
      const off = this.basis(venue);
      if (off) b = { ...b, bids: b.bids.map(([p, q]) => [p + off, q]), asks: b.asks.map(([p, q]) => [p + off, q]) };
    }
    const now = this.now();
    this.books.set(venue, b);
    this.recvAt.set(venue, now);
    if (now - this.lastEmit < this.opts.bookEveryMs) return;
    this.lastEmit = now;
    const fresh = [...this.books]
      .filter(([v]) => now - (this.recvAt.get(v) ?? -Infinity) <= this.opts.staleMs)
      .map(([v, book]) => ({ venue: v, book }));
    const merged = mergeBooks(fresh, { tick: this.opts.tick, levels: this.opts.levels });
    merged.ts = b.ts;
    this.latest = merged;
    this.emitBook({ ts: b.ts, bids: merged.bids.map((l) => [l.price, l.size]), asks: merged.asks.map((l) => [l.price, l.size]) });
  }
}

export interface VenueFlow {
  venue: string;
  buy: number;
  sell: number;
  /** buy − sell (aggressor volume, coins). */
  delta: number;
  volume: number;
  /** venue volume / all-venue volume over the same span (0..1). */
  share: number;
}

/**
 * Cross-exchange CVD breakdown. Per venue: cumulative delta since start (or reset) and rolling-window
 * buy/sell/delta/volume-share. Trades are kept as per-venue 1-second buckets, pruned beyond the longest
 * window, so memory is O(venues × maxWindow/1s). "Now" = newest trade timestamp seen (replay-safe).
 */
export class VenueDeltaTracker {
  private readonly cum = new Map<string, { buy: number; sell: number }>();
  private readonly buckets = new Map<string, Array<{ sec: number; buy: number; sell: number }>>();
  private now = 0;
  private readonly maxWindow: number;

  constructor(readonly windowsMs: number[] = [60_000, 300_000, 900_000]) {
    this.maxWindow = Math.max(...windowsMs, 1000);
  }

  add(t: VenueTrade): void {
    const c = this.cum.get(t.venue) ?? { buy: 0, sell: 0 };
    c[t.side] += t.size;
    this.cum.set(t.venue, c);

    let arr = this.buckets.get(t.venue);
    if (!arr) this.buckets.set(t.venue, (arr = []));
    const sec = Math.floor(t.ts / 1000);
    let last = arr[arr.length - 1];
    // Out-of-order prints (sec < newest bucket) are booked into the newest bucket.
    if (!last || sec > last.sec) arr.push((last = { sec, buy: 0, sell: 0 }));
    last[t.side] += t.size;
    this.now = Math.max(this.now, t.ts);
    const cutoff = Math.floor((this.now - this.maxWindow) / 1000);
    for (const a of this.buckets.values()) while (a.length && a[0].sec <= cutoff) a.shift();
  }

  /** Cumulative per-venue flow since start/reset, share of all-venue volume. */
  cumulative(): VenueFlow[] {
    return flows([...this.cum].map(([venue, c]) => ({ venue, ...c })));
  }

  /** Per-venue flow over the last `ms` (buckets whose second starts after now − ms). */
  window(ms: number): VenueFlow[] {
    const from = Math.floor((this.now - ms) / 1000);
    return flows(
      [...this.buckets].map(([venue, a]) => {
        let buy = 0;
        let sell = 0;
        for (const b of a) {
          if (b.sec <= from) continue;
          buy += b.buy;
          sell += b.sell;
        }
        return { venue, buy, sell };
      }),
    );
  }

  /** Aggregate CVD across all venues since start. */
  totalDelta(): number {
    let d = 0;
    for (const c of this.cum.values()) d += c.buy - c.sell;
    return d;
  }

  reset(): void {
    this.cum.clear();
    this.buckets.clear();
    this.now = 0;
  }
}

function flows(rows: Array<{ venue: string; buy: number; sell: number }>): VenueFlow[] {
  const total = rows.reduce((s, r) => s + r.buy + r.sell, 0);
  return rows.map((r) => {
    const volume = r.buy + r.sell;
    return { venue: r.venue, buy: r.buy, sell: r.sell, delta: r.buy - r.sell, volume, share: total > 0 ? volume / total : 0 };
  });
}
