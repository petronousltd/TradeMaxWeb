import { BookSnapshot, PriceGrid, Trade } from './types';

/**
 * Full-resolution (tick-by-tick) liquidity heatmap model.
 *
 * Every BookSnapshot is diffed against the previous one and only the rows whose resting size changed are
 * stored, as (ts, size) change points in a per-row log. Liquidity is therefore a piecewise-constant function
 * of time per row and `sizeAt(row, t)` is exact. `rasterize` integrates those step functions exactly over each
 * pixel column (time-weighted average, or max), so nothing is sampled or aliased.
 *
 * Memory is bounded by `maxChanges` (oldest-first eviction across all rows) and by a time horizon. When a row's
 * oldest change point is evicted it becomes that row's "base" value, so a level resting since before the
 * eviction keeps its size; the model is exact for every t >= `validFrom`.
 *
 * Timestamps are expected to be non-decreasing; an older snapshot/trade is clamped to the latest time seen.
 * Bids and asks that fall in the same price row are summed (like LiquidityHeatmap).
 */

export type HeatMode = 'avg' | 'max';

export interface HiResHeatmapOptions {
  /** Max stored book change points across all rows (oldest evicted first). Default 2_000_000. */
  maxChanges?: number;
  /** Change points / trades / BBO entries older than (latest ts − horizonMs) are evicted. Default 6 h. */
  horizonMs?: number;
  /** Max stored trades. Default 1_000_000. */
  maxTrades?: number;
  /** Max stored best-bid/ask changes. Default 1_000_000. */
  maxBbo?: number;
  /**
   * When true, a level that is outside the price span of the new snapshot (deeper than the feed's depth window)
   * keeps its last size instead of being treated as pulled. Default false: absent from the book ⇒ size 0.
   */
  retainOutsideDepth?: boolean;
}

type TA = Float64Array | Float32Array | Int32Array | Uint8Array;

/** Growable FIFO ring of parallel typed-array columns. The caller evicts (shift) before push once len === max. */
class Ring {
  cols: TA[];
  cap: number;
  head = 0;
  len = 0;

  constructor(
    private readonly make: Array<(n: number) => TA>,
    readonly max: number,
    initial = 1024,
  ) {
    this.cap = Math.max(1, Math.min(initial, max));
    this.cols = make.map((f) => f(this.cap));
  }

  /** Physical slot of logical index i (0 = oldest). */
  at(i: number): number {
    const p = this.head + i;
    return p >= this.cap ? p - this.cap : p;
  }

  /** Reserves the tail slot and returns its physical index. Requires len < max. */
  push(): number {
    if (this.len === this.cap) this.grow();
    const p = this.at(this.len);
    this.len++;
    return p;
  }

  /** Drops the oldest entry; returns its physical slot (still readable until the next push). */
  shift(): number {
    const p = this.head;
    this.head = p + 1 === this.cap ? 0 : p + 1;
    this.len--;
    return p;
  }

  clear(): void {
    this.head = 0;
    this.len = 0;
  }

  bytes(): number {
    let b = 0;
    for (const c of this.cols) b += c.byteLength;
    return b;
  }

  private grow(): void {
    const n = Math.min(this.max, this.cap * 2);
    if (n <= this.cap) throw new Error('Ring full');
    this.cols = this.cols.map((old, i) => {
      const a = this.make[i](n);
      const tail = this.cap - this.head;
      if (this.len <= tail) a.set(old.subarray(this.head, this.head + this.len) as never, 0);
      else {
        a.set(old.subarray(this.head, this.cap) as never, 0);
        a.set(old.subarray(0, this.len - tail) as never, tail);
      }
      return a;
    });
    this.cap = n;
    this.head = 0;
  }
}

/** Change log of one price row: ts[head..end) ascending, size[i] holds from ts[i] until ts[i+1]. */
class RowLog {
  ts: Float64Array;
  size: Float32Array;
  head = 0;
  end = 0;
  /** Last evicted point: value that holds from baseTs until ts[head]. NaN = none. */
  baseTs = NaN;
  baseSize = 0;

  constructor(cap = 8) {
    this.ts = new Float64Array(cap);
    this.size = new Float32Array(cap);
  }

  get length(): number {
    return this.end - this.head;
  }

  push(t: number, s: number): void {
    if (this.end === this.ts.length) {
      const live = this.end - this.head;
      if (this.head >= this.ts.length >> 1) {
        this.ts.copyWithin(0, this.head, this.end);
        this.size.copyWithin(0, this.head, this.end);
      } else {
        const n = this.ts.length * 2;
        const ts = new Float64Array(n);
        const size = new Float32Array(n);
        ts.set(this.ts.subarray(this.head, this.end));
        size.set(this.size.subarray(this.head, this.end));
        this.ts = ts;
        this.size = size;
      }
      this.head = 0;
      this.end = live;
    }
    this.ts[this.end] = t;
    this.size[this.end] = s;
    this.end++;
  }

  evictHead(): number {
    const t = this.ts[this.head];
    this.baseTs = t;
    this.baseSize = this.size[this.head];
    this.head++;
    if (this.head === this.end) this.head = this.end = 0;
    return t;
  }

  /** First index in [head, end) with ts > t (end if none). */
  upper(t: number): number {
    let lo = this.head;
    let hi = this.end;
    const ts = this.ts;
    while (lo < hi) {
      const m = (lo + hi) >>> 1;
      if (ts[m] <= t) lo = m + 1;
      else hi = m;
    }
    return lo;
  }

  /** Value in force just before index k, at a time t >= baseTs (0 if unknown). */
  before(k: number, t: number): number {
    if (k > this.head) return this.size[k - 1];
    return this.baseTs <= t ? this.baseSize : 0;
  }

  bytes(): number {
    return this.ts.byteLength + this.size.byteLength + 64;
  }
}

export class HiResHeatmap {
  readonly maxChanges: number;
  readonly horizonMs: number;
  readonly retainOutsideDepth: boolean;

  /** Latest book time (ms). Liquidity is known up to here; rasterize treats later time as empty. */
  lastTs = -Infinity;
  /** First book time ever recorded. */
  firstTs = NaN;
  /** Data is exact for t >= validFrom (max evicted change time; -Infinity if nothing evicted). */
  validFrom = -Infinity;
  /** Bumped by clear(); render caches key on it. */
  epoch = 0;

  private readonly rows = new Map<number, RowLog>();
  /** Insertion-ordered row ids of every stored change point (global FIFO for eviction). */
  private readonly changes: Ring;
  /** ts, price, size, side (1 = buy). */
  private readonly trades: Ring;
  /** ts, bid, ask (NaN = side empty). */
  private readonly bbo: Ring;
  private cur = new Map<number, number>();
  private next = new Map<number, number>();
  private lastTradeTs = -Infinity;
  private lastBid = NaN;
  private lastAsk = NaN;

  constructor(
    readonly grid: PriceGrid,
    opts: HiResHeatmapOptions = {},
  ) {
    this.maxChanges = Math.max(1, opts.maxChanges ?? 2_000_000);
    this.horizonMs = opts.horizonMs ?? 6 * 3600_000;
    this.retainOutsideDepth = opts.retainOutsideDepth ?? false;
    this.changes = new Ring([(n) => new Int32Array(n)], this.maxChanges, 4096);
    this.trades = new Ring(
      [(n) => new Float64Array(n), (n) => new Float64Array(n), (n) => new Float32Array(n), (n) => new Uint8Array(n)],
      Math.max(1, opts.maxTrades ?? 1_000_000),
      4096,
    );
    this.bbo = new Ring(
      [(n) => new Float64Array(n), (n) => new Float64Array(n), (n) => new Float64Array(n)],
      Math.max(1, opts.maxBbo ?? 1_000_000),
      4096,
    );
  }

  // ───────────────────────────── ingest ─────────────────────────────

  onBook(b: BookSnapshot): void {
    const ts = b.ts < this.lastTs ? this.lastTs : b.ts;
    if (Number.isNaN(this.firstTs)) this.firstTs = ts;
    const grid = this.grid;
    const next = this.next;
    next.clear();
    let minRow = Infinity;
    let maxRow = -Infinity;
    for (const side of [b.bids, b.asks]) {
      for (const lv of side) {
        const size = lv[1];
        const row = grid.row(lv[0]);
        if (row < minRow) minRow = row;
        if (row > maxRow) maxRow = row;
        if (!(size > 0)) continue;
        next.set(row, (next.get(row) ?? 0) + size);
      }
    }
    const cur = this.cur;
    for (const [row, v] of next) if (cur.get(row) !== v) this.record(row, ts, v);
    for (const [row, v] of cur) {
      if (next.has(row)) continue;
      if (this.retainOutsideDepth && (row < minRow || row > maxRow)) next.set(row, v);
      else this.record(row, ts, 0);
    }
    this.cur = next;
    this.next = cur;
    this.lastTs = ts;

    const bid = b.bids.length ? b.bids[0][0] : NaN;
    const ask = b.asks.length ? b.asks[0][0] : NaN;
    if (!sameNum(bid, this.lastBid) || !sameNum(ask, this.lastAsk)) {
      this.lastBid = bid;
      this.lastAsk = ask;
      const r = this.bbo;
      if (r.len >= r.max) r.shift();
      const p = r.push();
      (r.cols[0] as Float64Array)[p] = ts;
      (r.cols[1] as Float64Array)[p] = bid;
      (r.cols[2] as Float64Array)[p] = ask;
    }
    this.evictHorizon();
  }

  onTrade(t: Trade): void {
    const ts = t.ts < this.lastTradeTs ? this.lastTradeTs : t.ts;
    this.lastTradeTs = ts;
    const r = this.trades;
    if (r.len >= r.max) r.shift();
    const p = r.push();
    (r.cols[0] as Float64Array)[p] = ts;
    (r.cols[1] as Float64Array)[p] = t.price;
    (r.cols[2] as Float32Array)[p] = t.size;
    (r.cols[3] as Uint8Array)[p] = t.side === 'buy' ? 1 : 0;
    this.evictHorizon();
  }

  clear(): void {
    this.rows.clear();
    this.changes.clear();
    this.trades.clear();
    this.bbo.clear();
    this.cur.clear();
    this.next.clear();
    this.lastTs = -Infinity;
    this.lastTradeTs = -Infinity;
    this.firstTs = NaN;
    this.validFrom = -Infinity;
    this.lastBid = this.lastAsk = NaN;
    this.epoch++;
  }

  private record(row: number, ts: number, size: number): void {
    let log = this.rows.get(row);
    if (log && log.end > log.head && log.ts[log.end - 1] === ts) {
      log.size[log.end - 1] = size; // several snapshots in the same ms: keep the last state
      return;
    }
    if (this.changes.len >= this.maxChanges) {
      this.evictOldest();
      log = this.rows.get(row);
    }
    if (!log) {
      log = new RowLog();
      this.rows.set(row, log);
    }
    log.push(ts, size);
    const p = this.changes.push();
    (this.changes.cols[0] as Int32Array)[p] = row;
  }

  private evictOldest(): void {
    const p = this.changes.shift();
    const row = (this.changes.cols[0] as Int32Array)[p];
    const log = this.rows.get(row);
    if (!log || log.length === 0) return;
    const t = log.evictHead();
    if (t > this.validFrom) this.validFrom = t;
    if (log.length === 0 && log.baseSize === 0) this.rows.delete(row);
  }

  private evictHorizon(): void {
    if (!Number.isFinite(this.horizonMs)) return;
    const now = Math.max(this.lastTs, this.lastTradeTs);
    const cutoff = now - this.horizonMs;
    const ch = this.changes;
    while (ch.len > 0) {
      const log = this.rows.get((ch.cols[0] as Int32Array)[ch.head]);
      if (log && log.length > 0 && log.ts[log.head] >= cutoff) break;
      this.evictOldest();
    }
    const tr = this.trades;
    while (tr.len > 0 && (tr.cols[0] as Float64Array)[tr.head] < cutoff) tr.shift();
    // Keep at least one BBO entry so the current quote survives.
    const bb = this.bbo;
    while (bb.len > 1 && (bb.cols[0] as Float64Array)[bb.at(1)] < cutoff) bb.shift();
  }

  // ───────────────────────────── queries ─────────────────────────────

  /** Exact resting size in `row` at time t (value at lastTs for t beyond it; 0 before data / validFrom). */
  sizeAt(row: number, t: number): number {
    const log = this.rows.get(row);
    if (!log) return 0;
    return log.before(log.upper(t), t);
  }

  /** Change log of a row (copies) — for debugging/tests. */
  rowChanges(row: number): Array<[number, number]> {
    const log = this.rows.get(row);
    const out: Array<[number, number]> = [];
    if (log) for (let i = log.head; i < log.end; i++) out.push([log.ts[i], log.size[i]]);
    return out;
  }

  get changeCount(): number {
    return this.changes.len;
  }

  get rowCount(): number {
    return this.rows.size;
  }

  get tradeCount(): number {
    return this.trades.len;
  }

  get bboCount(): number {
    return this.bbo.len;
  }

  /** Start of exactly-known history. */
  get validStart(): number {
    return Math.max(this.firstTs, this.validFrom);
  }

  /** Approximate heap bytes held by typed arrays and row records. */
  memoryBytes(): number {
    let b = this.changes.bytes() + this.trades.bytes() + this.bbo.bytes();
    for (const log of this.rows.values()) b += log.bytes() + 48;
    return b;
  }

  /**
   * Rasterises rows [rowLo, rowHi] over [t0, t1) into widthPx columns.
   * Layout: out[(rowHi − row) × widthPx + px] (top row first, like an image).
   * Each cell is the exact time-weighted average (or max) of the resting size over the column's span,
   * restricted to the known interval [validStart, lastTs]; cells with no known time are 0.
   */
  rasterize(t0: number, t1: number, rowLo: number, rowHi: number, widthPx: number, mode: HeatMode = 'avg'): Float32Array {
    const w = Math.max(0, Math.floor(widthPx));
    const rows = Math.max(0, rowHi - rowLo + 1);
    const out = new Float32Array(w * rows);
    if (w > 0 && rows > 0) this.rasterizeInto(out, w, 0, t0, (t1 - t0) / w, w, rowLo, rowHi, mode);
    return out;
  }

  /**
   * Low-level rasteriser for incremental renderers: writes nCols columns, column c spanning
   * [t0 + c·dt, t0 + (c+1)·dt), to out[(rowHi − row) × stride + col0 + c]. Every target cell is written.
   */
  rasterizeInto(
    out: Float32Array,
    stride: number,
    col0: number,
    t0: number,
    dt: number,
    nCols: number,
    rowLo: number,
    rowHi: number,
    mode: HeatMode = 'avg',
  ): void {
    const isMax = mode === 'max';
    const tStart = this.validStart;
    const tEnd = this.lastTs;
    const known = Number.isFinite(tEnd) && tEnd >= tStart && dt > 0;
    for (let row = rowHi, j = 0; row >= rowLo; row--, j++) {
      const o = j * stride + col0;
      const log = known ? this.rows.get(row) : undefined;
      if (!log) {
        out.fill(0, o, o + nCols);
        continue;
      }
      const ts = log.ts;
      const sz = log.size;
      const end = log.end;
      const T = t0 > tStart ? t0 : tStart;
      let k = log.upper(T);
      let v = log.before(k, T);
      for (let c = 0; c < nCols; c++) {
        const cs = t0 + c * dt;
        if (cs >= tEnd) {
          out.fill(0, o + c, o + nCols);
          break;
        }
        const ce = cs + dt;
        if (ce <= tStart) {
          out[o + c] = 0;
          continue;
        }
        const s = cs > tStart ? cs : tStart;
        const e = ce < tEnd ? ce : tEnd;
        while (k < end && ts[k] <= s) v = sz[k++];
        if (k >= end || ts[k] >= e) {
          out[o + c] = v; // no change inside the column
          continue;
        }
        let acc = 0;
        let cur = s;
        let mx = v;
        while (k < end && ts[k] < e) {
          const tk = ts[k];
          acc += v * (tk - cur);
          cur = tk;
          v = sz[k++];
          if (v > mx) mx = v;
        }
        acc += v * (e - cur);
        out[o + c] = isMax ? mx : acc / (e - s);
      }
    }
  }

  /**
   * Best bid / ask per pixel column: the quote in force at the column's end (clamped to lastTs).
   * NaN where unknown (before the first quote, side empty, or after lastTs).
   */
  bestBidAsk(t0: number, t1: number, widthPx: number): { bid: Float64Array; ask: Float64Array } {
    const w = Math.max(0, Math.floor(widthPx));
    const bid = new Float64Array(w);
    const ask = new Float64Array(w);
    if (w > 0) this.bboInto(bid, ask, t0, (t1 - t0) / w, w);
    return { bid, ask };
  }

  bboInto(bid: Float64Array, ask: Float64Array, t0: number, dt: number, n: number): void {
    const r = this.bbo;
    const ts = r.cols[0] as Float64Array;
    const bs = r.cols[1] as Float64Array;
    const as = r.cols[2] as Float64Array;
    const tEnd = this.lastTs;
    // First logical index with ts > t0.
    let lo = 0;
    let hi = r.len;
    while (lo < hi) {
      const m = (lo + hi) >>> 1;
      if (ts[r.at(m)] <= t0) lo = m + 1;
      else hi = m;
    }
    let i = lo;
    let cb = NaN;
    let ca = NaN;
    if (i > 0) {
      const p = r.at(i - 1);
      cb = bs[p];
      ca = as[p];
    }
    for (let c = 0; c < n; c++) {
      const cs = t0 + c * dt;
      if (!(cs < tEnd)) {
        bid.fill(NaN, c, n);
        ask.fill(NaN, c, n);
        return;
      }
      const ce = cs + dt;
      const e = ce < tEnd ? ce : tEnd;
      while (i < r.len) {
        const p = r.at(i);
        if (ts[p] > e) break;
        cb = bs[p];
        ca = as[p];
        i++;
      }
      bid[c] = cb;
      ask[c] = ca;
    }
  }

  /** Calls fn for every stored trade with t0 <= ts <= t1, oldest first. Returns the count. */
  forEachTrade(t0: number, t1: number, fn: (ts: number, price: number, size: number, isBuy: boolean) => void): number {
    const r = this.trades;
    const ts = r.cols[0] as Float64Array;
    const pr = r.cols[1] as Float64Array;
    const sz = r.cols[2] as Float32Array;
    const sd = r.cols[3] as Uint8Array;
    let lo = 0;
    let hi = r.len;
    while (lo < hi) {
      const m = (lo + hi) >>> 1;
      if (ts[r.at(m)] < t0) lo = m + 1;
      else hi = m;
    }
    let n = 0;
    for (let i = lo; i < r.len; i++) {
      const p = r.at(i);
      if (ts[p] > t1) break;
      fn(ts[p], pr[p], sz[p], sd[p] === 1);
      n++;
    }
    return n;
  }
}

function sameNum(a: number, b: number): boolean {
  return a === b || (a !== a && b !== b);
}

// ───────────────────────────── normaliser ─────────────────────────────

/** Nearest-rank p-quantile (0..1) of values[0..n), via in-place quickselect (reorders the prefix). */
export function percentile(values: Float32Array | Float64Array, n: number, p: number): number {
  if (n <= 0) return 0;
  const k = Math.min(n - 1, Math.max(0, Math.ceil(p * n) - 1));
  let lo = 0;
  let hi = n - 1;
  while (hi > lo) {
    // median-of-three pivot
    const mid = (lo + hi) >>> 1;
    const a = values[lo];
    const b = values[mid];
    const c = values[hi];
    const pivot = a < b ? (b < c ? b : a < c ? c : a) : a < c ? a : b < c ? c : b;
    let i = lo;
    let j = hi;
    while (i <= j) {
      while (values[i] < pivot) i++;
      while (values[j] > pivot) j--;
      if (i <= j) {
        const t = values[i];
        values[i] = values[j];
        values[j] = t;
        i++;
        j--;
      }
    }
    if (k <= j) hi = j;
    else if (k >= i) lo = i;
    else return values[k];
  }
  return values[k];
}

let scratch = new Float32Array(0);

/**
 * Robust colour scale: the p-quantile (default 98th percentile) of the NON-ZERO cells of a raster, so a few
 * giant walls saturate instead of washing everything else out. Uses at most `maxSamples` evenly strided cells.
 */
export function robustScale(data: ArrayLike<number>, opts: { percentile?: number; maxSamples?: number } = {}): number {
  const p = opts.percentile ?? 0.98;
  const maxSamples = opts.maxSamples ?? 200_000;
  const stride = Math.max(1, Math.floor(data.length / maxSamples));
  const cap = Math.ceil(data.length / stride);
  if (scratch.length < cap) scratch = new Float32Array(cap);
  let n = 0;
  for (let i = 0; i < data.length; i += stride) {
    const v = data[i];
    if (v > 0) scratch[n++] = v;
  }
  return percentile(scratch, n, p);
}

/** 0..1 colour intensity: (v / scale)^gamma, clamped. */
export function intensity(v: number, scale: number, gamma = 0.6): number {
  if (!(v > 0) || !(scale > 0)) return 0;
  const x = v / scale;
  return x >= 1 ? 1 : Math.pow(x, gamma);
}
