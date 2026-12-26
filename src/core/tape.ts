import { BookSnapshot, PriceGrid, Side, Trade } from './types';

/**
 * Order-flow "tape" tools, all pure and event-driven (no timers, no DOM):
 *  - TapeAggregator      time & sales with child fills re-assembled into parent prints
 *  - DepthSalesTracker   Jigsaw-style "Depth & Sales": per-row added / pulled / traded liquidity
 *  - LiquidityTracker    Bookmap-style cumulative added vs pulled per side + level persistence
 *  - AuctionVista        traded bid/ask volume per price row within consecutive time slices
 * Feed every Trade to `onTrade` and every BookSnapshot to `onBook` (where applicable), in time order.
 */

// ── Time & sales: parent-print reconstruction ─────────────────────────────────

export interface TapePrint {
  /** Timestamp of the first child fill. */
  ts: number;
  /** Timestamp of the last child fill. */
  end: number;
  side: Side;
  size: number;
  /** Volume-weighted average price of the fills. */
  vwap: number;
  low: number;
  high: number;
  /** Number of child fills merged. */
  fills: number;
  /** Distinct price rows touched (> 1 = swept the book). */
  levels: number;
  /** size ≥ largeK × rolling median print size (and ≥ largeMinSize). */
  large: boolean;
  /** size / rolling median at the time the print closed (1 when no history). */
  multiple: number;
}

export interface TapeOptions {
  /** Same-side contiguous fills whose ts is within this many ms of the parent's first fill merge. Default 30. */
  windowMs?: number;
  /** Ring-buffer capacity (completed prints). Default 2000. */
  capacity?: number;
  /** Rolling-median lookback (number of prints). Default 200. */
  medianLookback?: number;
  /** "Large" threshold multiple of the rolling median. Default 5. */
  largeK?: number;
  /** Absolute minimum size for a print to be flagged large. Default 0. */
  largeMinSize?: number;
  /** Price grid used to count distinct levels; defaults to exact price equality. */
  grid?: PriceGrid;
}

interface OpenPrint {
  ts: number;
  end: number;
  side: Side;
  size: number;
  pv: number;
  low: number;
  high: number;
  fills: number;
  rows: Set<number>;
}

/**
 * Re-assembles child fills into parent prints. A fill joins the open print when it is the same aggressor
 * side and `fill.ts − print.ts ≤ windowMs` (window anchored at the parent's first fill, so a steady stream
 * cannot chain forever); an opposite-side fill or a fill past the window closes it ("contiguous").
 * Completed prints go into a ring buffer, newest retrievable first.
 */
export class TapeAggregator {
  private readonly buf: Array<TapePrint | undefined>;
  private head = 0; // next write slot
  private n = 0;
  private cur?: OpenPrint;
  private readonly sizes: number[] = []; // rolling window for the median
  /** Size filter applied by `prints()` / `filtered()` (does not affect storage). */
  minSize = 0;
  /** Bumps on every change — cheap dirty check for renderers. */
  version = 0;

  constructor(private readonly opts: TapeOptions = {}) {
    this.buf = new Array(Math.max(1, opts.capacity ?? 2000));
  }

  get windowMs(): number {
    return this.opts.windowMs ?? 30;
  }

  /** Number of completed prints held (≤ capacity). */
  get count(): number {
    return this.n;
  }

  /** Feed a child fill; returns the parent print it completed, if any. */
  add(t: Trade): TapePrint | undefined {
    if (!(t.size > 0)) return undefined;
    const row = this.opts.grid ? this.opts.grid.row(t.price) : t.price;
    const c = this.cur;
    if (c && c.side === t.side && t.ts - c.ts <= this.windowMs && t.ts >= c.ts) {
      c.size += t.size;
      c.pv += t.price * t.size;
      c.low = Math.min(c.low, t.price);
      c.high = Math.max(c.high, t.price);
      c.fills++;
      c.end = Math.max(c.end, t.ts);
      c.rows.add(row);
      this.version++;
      return undefined;
    }
    const done = this.close();
    this.cur = { ts: t.ts, end: t.ts, side: t.side, size: t.size, pv: t.price * t.size, low: t.price, high: t.price, fills: 1, rows: new Set([row]) };
    this.version++;
    return done;
  }

  /** Close the open print if its window has elapsed at `now` (call from a timer / render loop). */
  flushIfIdle(now: number): TapePrint | undefined {
    if (this.cur && now - this.cur.ts > this.windowMs) return this.flush();
    return undefined;
  }

  /** Force-close the open print. */
  flush(): TapePrint | undefined {
    const done = this.close();
    if (done) this.version++;
    return done;
  }

  /** The still-open parent print (not yet in the buffer), as it currently stands. */
  pending(): TapePrint | undefined {
    const c = this.cur;
    if (!c) return undefined;
    const med = this.median();
    const multiple = med > 0 ? c.size / med : 1;
    return this.toPrint(c, multiple);
  }

  /** Completed print by recency: 0 = newest. */
  at(i: number): TapePrint | undefined {
    if (i < 0 || i >= this.n) return undefined;
    const cap = this.buf.length;
    return this.buf[(this.head - 1 - i + cap * 2) % cap];
  }

  /** Completed prints newest first, filtered by `minSize` (or the given override). */
  prints(minSize = this.minSize, limit = Infinity): TapePrint[] {
    const out: TapePrint[] = [];
    for (let i = 0; i < this.n && out.length < limit; i++) {
      const p = this.at(i)!;
      if (p.size >= minSize) out.push(p);
    }
    return out;
  }

  /** Current rolling median of completed print sizes (0 when empty). */
  median(): number {
    const s = this.sizes;
    if (!s.length) return 0;
    const a = s.slice().sort((x, y) => x - y);
    const m = a.length >> 1;
    return a.length % 2 ? a[m] : (a[m - 1] + a[m]) / 2;
  }

  clear(): void {
    this.buf.fill(undefined);
    this.head = this.n = 0;
    this.cur = undefined;
    this.sizes.length = 0;
    this.version++;
  }

  private close(): TapePrint | undefined {
    const c = this.cur;
    if (!c) return undefined;
    this.cur = undefined;
    const { largeK = 5, largeMinSize = 0, medianLookback = 200 } = this.opts;
    const med = this.median();
    const multiple = med > 0 ? c.size / med : 1;
    const p = this.toPrint(c, multiple);
    p.large = med > 0 && multiple >= largeK && c.size >= largeMinSize;
    this.buf[this.head] = p;
    this.head = (this.head + 1) % this.buf.length;
    this.n = Math.min(this.n + 1, this.buf.length);
    this.sizes.push(c.size);
    if (this.sizes.length > medianLookback) this.sizes.shift();
    return p;
  }

  private toPrint(c: OpenPrint, multiple: number): TapePrint {
    return {
      ts: c.ts,
      end: c.end,
      side: c.side,
      size: c.size,
      vwap: c.pv / c.size,
      low: c.low,
      high: c.high,
      fills: c.fills,
      levels: c.rows.size,
      large: false,
      multiple,
    };
  }
}

// ── Book diffing (shared by DepthSales + Liquidity trackers) ──────────────────

export type BookSide = 'bid' | 'ask';
export type DepthEventKind = 'added' | 'pulled' | 'traded';

export interface DepthEvent {
  ts: number;
  row: number;
  price: number;
  side: BookSide;
  kind: DepthEventKind;
  size: number;
}

interface SideState {
  sizes: Map<number, number>;
  /** Deepest visible row (lowest bid / highest ask); rows beyond it are unknown. */
  edge: number;
}

function sideState(levels: Array<[number, number]>, grid: PriceGrid, side: BookSide): SideState | undefined {
  if (!levels.length) return undefined;
  const sizes = new Map<number, number>();
  let edge = side === 'bid' ? Infinity : -Infinity;
  for (const [p, s] of levels) {
    const r = grid.row(p);
    if (s > 0) sizes.set(r, (sizes.get(r) ?? 0) + s);
    edge = side === 'bid' ? Math.min(edge, r) : Math.max(edge, r);
  }
  return { sizes, edge };
}

/**
 * Diffs consecutive book snapshots per price row and attributes each change in resting size:
 *   consumed c = aggressive volume printed at the row since the previous snapshot
 *   expected   = max(0, prev − c)
 *   cur > expected  → added   (cur − expected)            e.g. stacking, refills
 *   cur < expected  → pulled  (expected − cur)            size vanished without trades explaining it
 * Only rows inside both snapshots' visible range are compared (a level scrolling out of a 10-deep
 * feed is not a pull). Rows inside the previous spread are treated as empty before. Traded events are
 * emitted by `onTrade` immediately, not here.
 */
export class BookDiffer {
  private prev?: { bid?: SideState; ask?: SideState };
  /** Volume traded per row since the last snapshot, by the book side it hit. */
  private consumed = { bid: new Map<number, number>(), ask: new Map<number, number>() };
  /** Latest book (raw). */
  book?: BookSnapshot;

  constructor(readonly grid: PriceGrid) {}

  /** Returns the 'traded' event for this trade (side = book side consumed). */
  onTrade(t: Trade): DepthEvent {
    const row = this.grid.row(t.price);
    const side = t.side === 'buy' ? 'ask' : 'bid';
    this.consumed[side].set(row, (this.consumed[side].get(row) ?? 0) + t.size);
    return { ts: t.ts, row, price: this.grid.price(row), side, kind: 'traded', size: t.size };
  }

  /** Returns the added/pulled events implied by this snapshot vs the previous one. */
  onBook(b: BookSnapshot): DepthEvent[] {
    this.book = b;
    const cur = { bid: sideState(b.bids, this.grid, 'bid'), ask: sideState(b.asks, this.grid, 'ask') };
    const out: DepthEvent[] = [];
    const prev = this.prev;
    if (prev) {
      for (const side of ['bid', 'ask'] as const) {
        const p = prev[side];
        const c = cur[side];
        if (!p || !c) continue;
        const inRange = side === 'bid' ? (r: number) => r >= Math.max(p.edge, c.edge) : (r: number) => r <= Math.min(p.edge, c.edge);
        const rows = new Set<number>();
        for (const r of p.sizes.keys()) if (inRange(r)) rows.add(r);
        for (const r of c.sizes.keys()) if (inRange(r)) rows.add(r);
        for (const r of rows) {
          const before = p.sizes.get(r) ?? 0;
          const after = c.sizes.get(r) ?? 0;
          // Consumption only explains a decrease on the side that was resting there.
          const used = before > 0 ? (this.consumed[side].get(r) ?? 0) : 0;
          const expected = Math.max(0, before - used);
          const d = after - expected;
          if (d > 1e-12) out.push({ ts: b.ts, row: r, price: this.grid.price(r), side, kind: 'added', size: d });
          else if (d < -1e-12) out.push({ ts: b.ts, row: r, price: this.grid.price(r), side, kind: 'pulled', size: -d });
        }
      }
    }
    if (cur.bid || cur.ask) this.prev = { bid: cur.bid ?? prev?.bid, ask: cur.ask ?? prev?.ask };
    this.consumed = { bid: new Map(), ask: new Map() };
    return out;
  }

  /** Per-side resting sizes of the latest snapshot. */
  sizes(): { bid: Map<number, number>; ask: Map<number, number> } {
    return { bid: this.prev?.bid?.sizes ?? new Map(), ask: this.prev?.ask?.sizes ?? new Map() };
  }

  midRow(): number | undefined {
    const b = this.book;
    if (!b || !b.bids[0] || !b.asks[0]) return undefined;
    return this.grid.row((b.bids[0][0] + b.asks[0][0]) / 2);
  }
}

// ── Depth & Sales ─────────────────────────────────────────────────────────────

export interface DepthSalesRow {
  row: number;
  price: number;
  bidSize: number;
  askSize: number;
  /** Decayed totals (half-life weighted). */
  added: number;
  pulled: number;
  /** Aggressive sells that hit the bid at this row. */
  tradedBid: number;
  /** Aggressive buys that lifted the offer at this row. */
  tradedAsk: number;
  /** Most recent event at this row, if any. */
  last?: DepthEvent;
}

export interface DepthSalesOptions {
  /** Half-life for the decayed rolling totals, ms. Default 30 000. */
  halfLifeMs?: number;
  /** Recent-event ring size. Default 500. */
  eventCapacity?: number;
}

interface DecayCell {
  ts: number;
  added: number;
  pulled: number;
  tradedBid: number;
  tradedAsk: number;
  last?: DepthEvent;
}

/** Jigsaw "Depth & Sales": per-row stacking (added), cancelling (pulled) and consumption (traded). */
export class DepthSalesTracker {
  readonly differ: BookDiffer;
  private readonly cells = new Map<number, DecayCell>();
  private readonly events: DepthEvent[] = [];
  private now = 0;
  version = 0;

  constructor(
    readonly grid: PriceGrid,
    private readonly opts: DepthSalesOptions = {},
  ) {
    this.differ = new BookDiffer(grid);
  }

  get halfLifeMs(): number {
    return this.opts.halfLifeMs ?? 30_000;
  }

  onTrade(t: Trade): DepthEvent {
    const e = this.differ.onTrade(t);
    this.apply(e);
    return e;
  }

  onBook(b: BookSnapshot): DepthEvent[] {
    const evs = this.differ.onBook(b);
    for (const e of evs) this.apply(e);
    this.now = Math.max(this.now, b.ts);
    this.prune();
    this.version++;
    return evs;
  }

  /** Most recent events, newest first. */
  recentEvents(limit = 50): DepthEvent[] {
    const out: DepthEvent[] = [];
    for (let i = this.events.length - 1; i >= 0 && out.length < limit; i--) out.push(this.events[i]);
    return out;
  }

  /** Decayed totals for one row at time `now` (defaults to the latest event time). */
  cell(row: number, now = this.now): Omit<DecayCell, 'ts'> {
    const c = this.cells.get(row);
    if (!c) return { added: 0, pulled: 0, tradedBid: 0, tradedAsk: 0 };
    const k = this.decay(now - c.ts);
    return { added: c.added * k, pulled: c.pulled * k, tradedBid: c.tradedBid * k, tradedAsk: c.tradedAsk * k, last: c.last };
  }

  /** Ladder rows centred on the mid, high → low. Empty until a two-sided book arrives. */
  rows(rowsEachSide = 20, now = this.now): DepthSalesRow[] {
    const mid = this.differ.midRow();
    if (mid === undefined) return [];
    const { bid, ask } = this.differ.sizes();
    const out: DepthSalesRow[] = [];
    for (let row = mid + rowsEachSide; row >= mid - rowsEachSide; row--) {
      const c = this.cell(row, now);
      out.push({ row, price: this.grid.price(row), bidSize: bid.get(row) ?? 0, askSize: ask.get(row) ?? 0, ...c });
    }
    return out;
  }

  get book(): BookSnapshot | undefined {
    return this.differ.book;
  }

  private decay(dt: number): number {
    return dt <= 0 ? 1 : Math.pow(0.5, dt / this.halfLifeMs);
  }

  private apply(e: DepthEvent): void {
    this.now = Math.max(this.now, e.ts);
    let c = this.cells.get(e.row);
    if (!c) {
      c = { ts: e.ts, added: 0, pulled: 0, tradedBid: 0, tradedAsk: 0 };
      this.cells.set(e.row, c);
    } else if (e.ts > c.ts) {
      const k = this.decay(e.ts - c.ts);
      c.added *= k;
      c.pulled *= k;
      c.tradedBid *= k;
      c.tradedAsk *= k;
      c.ts = e.ts;
    }
    if (e.kind === 'added') c.added += e.size;
    else if (e.kind === 'pulled') c.pulled += e.size;
    else if (e.side === 'bid') c.tradedBid += e.size;
    else c.tradedAsk += e.size;
    c.last = e;
    this.events.push(e);
    const cap = this.opts.eventCapacity ?? 500;
    if (this.events.length > cap * 2) this.events.splice(0, this.events.length - cap);
    this.version++;
  }

  /** Drop rows whose totals decayed to noise (≈ 10 half-lives). */
  private prune(): void {
    const horizon = this.halfLifeMs * 10;
    for (const [r, c] of this.cells) if (this.now - c.ts > horizon) this.cells.delete(r);
  }
}

// ── Liquidity tracker ─────────────────────────────────────────────────────────

export interface LiquidityWindow {
  windowMs: number;
  bidAdded: number;
  bidPulled: number;
  askAdded: number;
  askPulled: number;
  /** Aggressive volume consumed from each side. */
  bidTraded: number;
  askTraded: number;
  /** added − pulled. */
  bidNet: number;
  askNet: number;
  /** bidNet − askNet: > 0 = liquidity building under price relative to above it. */
  net: number;
}

export interface PersistenceRow {
  row: number;
  price: number;
  side: BookSide;
  size: number;
  /** Time the level has been continuously resting (size > 0 and in view), ms. */
  restingMs: number;
  since: number;
}

export interface LiquidityOptions {
  /** Rolling windows reported by `windows()`. Default [10 s, 60 s, 5 min]. */
  windowsMs?: number[];
  /** Aggregation bucket, ms. Window sums are exact at bucket resolution. Default 1000. */
  bucketMs?: number;
}

interface Bucket {
  start: number;
  bidAdded: number;
  bidPulled: number;
  askAdded: number;
  askPulled: number;
  bidTraded: number;
  askTraded: number;
}

/**
 * Bookmap-style liquidity accounting: cumulative added vs pulled resting size per side over rolling
 * windows, plus per-level persistence (how long each visible level has been resting).
 * Either call onTrade/onBook (it runs its own BookDiffer) or feed it events from a DepthSalesTracker
 * via `ingest` + `onBook(b, false)` to avoid double diffing.
 */
export class LiquidityTracker {
  readonly differ: BookDiffer;
  private readonly buckets: Bucket[] = []; // ascending by start
  private readonly since = { bid: new Map<number, number>(), ask: new Map<number, number>() };
  private now = 0;
  version = 0;

  constructor(
    readonly grid: PriceGrid,
    private readonly opts: LiquidityOptions = {},
  ) {
    this.differ = new BookDiffer(grid);
  }

  get windowsMs(): number[] {
    return this.opts.windowsMs ?? [10_000, 60_000, 300_000];
  }

  private get bucketMs(): number {
    return this.opts.bucketMs ?? 1000;
  }

  onTrade(t: Trade): void {
    this.ingest([this.differ.onTrade(t)]);
  }

  /**
   * Update persistence from the snapshot and (when `diff` is true, default) account the added/pulled
   * events the snapshot implies. Pass `diff=false` when events come from `ingest`.
   */
  onBook(b: BookSnapshot, diff = true): DepthEvent[] {
    let evs: DepthEvent[] = [];
    if (diff) {
      evs = this.differ.onBook(b);
      this.ingest(evs);
    } else this.differ.book = b;
    this.now = Math.max(this.now, b.ts);
    for (const side of ['bid', 'ask'] as const) {
      const levels = side === 'bid' ? b.bids : b.asks;
      if (!levels.length) continue;
      const seen = new Set<number>();
      const map = this.since[side];
      for (const [p, s] of levels) {
        if (!(s > 0)) continue;
        const r = this.grid.row(p);
        seen.add(r);
        if (!map.has(r)) map.set(r, b.ts);
      }
      for (const r of [...map.keys()]) if (!seen.has(r)) map.delete(r);
    }
    this.prune();
    this.version++;
    return evs;
  }

  /** Account externally produced events (e.g. from DepthSalesTracker.onBook / onTrade). */
  ingest(events: DepthEvent[]): void {
    for (const e of events) {
      const start = Math.floor(e.ts / this.bucketMs) * this.bucketMs;
      let b = this.buckets[this.buckets.length - 1];
      if (!b || b.start !== start) {
        // Out-of-order events land in their own bucket if present, else are dropped into the latest.
        const found = this.buckets.find((x) => x.start === start);
        if (found) b = found;
        else if (!b || start > b.start) {
          b = { start, bidAdded: 0, bidPulled: 0, askAdded: 0, askPulled: 0, bidTraded: 0, askTraded: 0 };
          this.buckets.push(b);
        }
      }
      const key = (e.side + e.kind[0].toUpperCase() + e.kind.slice(1)) as keyof Omit<Bucket, 'start'>;
      b[key] += e.size;
      this.now = Math.max(this.now, e.ts);
    }
    if (events.length) this.version++;
  }

  /**
   * Sums over each rolling window ending at `now`: buckets whose start is ≥ now − windowMs (so with
   * bucketMs = 1000 a 10 s window spans 10–11 s of data).
   */
  windows(now = this.now): LiquidityWindow[] {
    return this.windowsMs.map((w) => this.window(w, now));
  }

  window(windowMs: number, now = this.now): LiquidityWindow {
    const s = { bidAdded: 0, bidPulled: 0, askAdded: 0, askPulled: 0, bidTraded: 0, askTraded: 0 };
    const from = now - windowMs;
    for (let i = this.buckets.length - 1; i >= 0; i--) {
      const b = this.buckets[i];
      if (b.start < from) break;
      if (b.start > now) continue;
      s.bidAdded += b.bidAdded;
      s.bidPulled += b.bidPulled;
      s.askAdded += b.askAdded;
      s.askPulled += b.askPulled;
      s.bidTraded += b.bidTraded;
      s.askTraded += b.askTraded;
    }
    const bidNet = s.bidAdded - s.bidPulled;
    const askNet = s.askAdded - s.askPulled;
    return { windowMs, ...s, bidNet, askNet, net: bidNet - askNet };
  }

  /** Visible levels around the mid with their resting age, high → low. */
  persistence(rowsEachSide = 20, now = this.now): PersistenceRow[] {
    const mid = this.differ.midRow();
    if (mid === undefined) return [];
    const b = this.differ.book!;
    const size = { bid: new Map<number, number>(), ask: new Map<number, number>() };
    for (const [p, s] of b.bids) size.bid.set(this.grid.row(p), (size.bid.get(this.grid.row(p)) ?? 0) + s);
    for (const [p, s] of b.asks) size.ask.set(this.grid.row(p), (size.ask.get(this.grid.row(p)) ?? 0) + s);
    const out: PersistenceRow[] = [];
    for (let row = mid + rowsEachSide; row >= mid - rowsEachSide; row--) {
      for (const side of ['ask', 'bid'] as const) {
        const since = this.since[side].get(row);
        const sz = size[side].get(row) ?? 0;
        if (since === undefined || sz <= 0) continue;
        out.push({ row, price: this.grid.price(row), side, size: sz, restingMs: Math.max(0, now - since), since });
      }
    }
    return out;
  }

  private prune(): void {
    const keep = Math.max(...this.windowsMs) + this.bucketMs;
    let i = 0;
    while (i < this.buckets.length && this.buckets[i].start < this.now - keep) i++;
    if (i) this.buckets.splice(0, i);
  }
}

// ── Auction Vista ─────────────────────────────────────────────────────────────

export interface VistaLevel {
  row: number;
  price: number;
  /** Aggressive sells (hit the bid). */
  bid: number;
  /** Aggressive buys (lifted the offer). */
  ask: number;
}

export interface VistaSlice {
  start: number;
  end: number;
  /** undefined when nothing traded in the slice. */
  open?: number;
  high?: number;
  low?: number;
  close?: number;
  buy: number;
  sell: number;
  /** Rows with volume, high → low. */
  levels: VistaLevel[];
}

export interface VistaSnapshot {
  /** Oldest → newest, contiguous (empty slices included); the last one is the live slice. */
  slices: VistaSlice[];
  lastPrice?: number;
  /** Largest single-side level volume across slices (for bar scaling). */
  maxLevel: number;
  /** Price range covered by the slices. */
  high?: number;
  low?: number;
}

export interface AuctionVistaOptions {
  /** Slice length, ms. Default 5000. */
  sliceMs?: number;
  /** Number of slices kept/displayed. Default 24. */
  slices?: number;
}

interface SliceAcc {
  idx: number;
  open: number;
  high: number;
  low: number;
  close: number;
  buy: number;
  sell: number;
  levels: Map<number, { bid: number; ask: number }>;
}

/** Jigsaw Auction Vista model: a time × price grid of traded bid/ask volume per slice. */
export class AuctionVista {
  private readonly acc = new Map<number, SliceAcc>();
  private lastIdx = -Infinity;
  lastPrice?: number;
  lastTs = 0;
  version = 0;

  constructor(
    readonly grid: PriceGrid,
    private readonly opts: AuctionVistaOptions = {},
  ) {}

  get sliceMs(): number {
    return this.opts.sliceMs ?? 5000;
  }

  get sliceCount(): number {
    return Math.max(1, this.opts.slices ?? 24);
  }

  onTrade(t: Trade): void {
    const idx = Math.floor(t.ts / this.sliceMs);
    if (idx <= this.lastIdx - this.sliceCount) return; // older than retention
    let s = this.acc.get(idx);
    if (!s) {
      s = { idx, open: t.price, high: t.price, low: t.price, close: t.price, buy: 0, sell: 0, levels: new Map() };
      this.acc.set(idx, s);
    }
    s.high = Math.max(s.high, t.price);
    s.low = Math.min(s.low, t.price);
    s.close = t.price;
    const row = this.grid.row(t.price);
    let l = s.levels.get(row);
    if (!l) {
      l = { bid: 0, ask: 0 };
      s.levels.set(row, l);
    }
    if (t.side === 'buy') {
      l.ask += t.size;
      s.buy += t.size;
    } else {
      l.bid += t.size;
      s.sell += t.size;
    }
    if (t.ts >= this.lastTs) {
      this.lastTs = t.ts;
      this.lastPrice = t.price;
    }
    if (idx > this.lastIdx) {
      this.lastIdx = idx;
      for (const k of this.acc.keys()) if (k <= idx - this.sliceCount) this.acc.delete(k);
    }
    this.version++;
  }

  /** The last `slices` slices ending with the one containing `now` (default: last trade time). */
  snapshot(now = this.lastTs): VistaSnapshot {
    const endIdx = Math.max(Math.floor(now / this.sliceMs), this.lastIdx === -Infinity ? Math.floor(now / this.sliceMs) : this.lastIdx);
    const slices: VistaSlice[] = [];
    let maxLevel = 0;
    let high: number | undefined;
    let low: number | undefined;
    for (let idx = endIdx - this.sliceCount + 1; idx <= endIdx; idx++) {
      const a = this.acc.get(idx);
      const start = idx * this.sliceMs;
      if (!a) {
        slices.push({ start, end: start + this.sliceMs, buy: 0, sell: 0, levels: [] });
        continue;
      }
      const levels: VistaLevel[] = [...a.levels]
        .map(([row, v]) => ({ row, price: this.grid.price(row), bid: v.bid, ask: v.ask }))
        .sort((x, y) => y.row - x.row);
      for (const l of levels) maxLevel = Math.max(maxLevel, l.bid, l.ask);
      high = high === undefined ? a.high : Math.max(high, a.high);
      low = low === undefined ? a.low : Math.min(low, a.low);
      slices.push({ start, end: start + this.sliceMs, open: a.open, high: a.high, low: a.low, close: a.close, buy: a.buy, sell: a.sell, levels });
    }
    return { slices, lastPrice: this.lastPrice, maxLevel, high, low };
  }

  clear(): void {
    this.acc.clear();
    this.lastIdx = -Infinity;
    this.lastPrice = undefined;
    this.lastTs = 0;
    this.version++;
  }
}
