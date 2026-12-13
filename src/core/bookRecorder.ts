import type { BookLevel, BookSnapshot } from './types';

/**
 * Order-book recorder for the liquidity heatmap history.
 *
 * Exchanges only stream the book as it is now, so the heatmap would start empty on every connect. The recorder
 * samples the live book (one sample per `sampleMs`), stores only the levels that changed since the previous sample
 * (plus a full keyframe at the start of each chunk) and hands closed chunks to a store (IndexedDB in the app).
 * On the next connect the chunks are replayed into a fresh HiResHeatmap, so the heatmap reaches back as far as
 * the app has been recording (up to `keepMs`).
 *
 * Encoding of one chunk (Float64Array): repeated [ts, n, price₁, signedSize₁, …, priceₙ, signedSizeₙ].
 * signedSize > 0 = ask, < 0 = bid, 0 = level removed. The first sample of a chunk is a keyframe (full book).
 * A gap of more than `gapMs` between samples (app closed, feed down) is replayed as an empty book, so the
 * heatmap never paints liquidity for time that was not recorded.
 */

export interface BookRecStore {
  put(key: string, t0: number, t1: number, data: Float64Array): Promise<void>;
  /** Chunks of `key` with t1 >= since, oldest first. */
  load(key: string, since: number): Promise<Float64Array[]>;
  prune(before: number): Promise<void>;
  clear(): Promise<void>;
}

export interface BookRecOptions {
  sampleMs?: number;
  chunkMs?: number;
  keepMs?: number;
  /** Levels kept per side (nearest the touch). */
  maxLevels?: number;
}

export const BOOKREC_DEFAULTS = { sampleMs: 1000, chunkMs: 30_000, keepMs: 6 * 3600_000, maxLevels: 100, gapMs: 5000, minChange: 0.02 };

/** Minimum (recording-time) interval between two prunes of the store. */
export const BOOKREC_PRUNE_EVERY_MS = 3600_000;

export class BookRecorder {
  readonly sampleMs: number;
  readonly chunkMs: number;
  readonly keepMs: number;
  readonly maxLevels: number;
  private state = new Map<number, number>();
  private buf: number[] = [];
  private chunkT0 = NaN;
  private lastSample = -Infinity;
  private lastTs = NaN;
  private lastPruneAt = -Infinity;

  constructor(
    private readonly store: BookRecStore,
    readonly key: string,
    opts: BookRecOptions = {},
  ) {
    this.sampleMs = opts.sampleMs ?? BOOKREC_DEFAULTS.sampleMs;
    this.chunkMs = opts.chunkMs ?? BOOKREC_DEFAULTS.chunkMs;
    this.keepMs = opts.keepMs ?? BOOKREC_DEFAULTS.keepMs;
    this.maxLevels = opts.maxLevels ?? BOOKREC_DEFAULTS.maxLevels;
  }

  onBook(b: BookSnapshot): void {
    const ts = b.ts;
    if (!Number.isFinite(ts) || ts - this.lastSample < this.sampleMs) return;
    this.lastSample = ts;
    if (Number.isFinite(this.chunkT0) && ts - this.chunkT0 >= this.chunkMs) this.flush();
    const next = new Map<number, number>();
    const take = (lv: readonly BookLevel[], sign: number) => {
      const n = Math.min(lv.length, this.maxLevels);
      for (let i = 0; i < n; i++) {
        const [p, s] = lv[i];
        if (s > 0 && Number.isFinite(p)) next.set(p, sign * s);
      }
    };
    take(b.bids, -1);
    take(b.asks, 1);
    const key = !Number.isFinite(this.chunkT0);
    if (key) this.chunkT0 = ts;
    const out: number[] = [];
    if (key) for (const [p, v] of next) out.push(p, v);
    else {
      // A size that moved by less than minChange (relative) keeps its stored value: saves space, error < 2 %.
      for (const [p, v] of next) {
        const old = this.state.get(p);
        if (old === undefined || Math.sign(old) !== Math.sign(v) || Math.abs(v - old) > BOOKREC_DEFAULTS.minChange * Math.abs(old)) out.push(p, v);
        else next.set(p, old);
      }
      for (const p of this.state.keys()) if (!next.has(p)) out.push(p, 0);
    }
    this.state = next;
    this.buf.push(ts, out.length / 2, ...out);
    this.lastTs = ts;
  }

  /** Encoded samples not yet handed to the store (the open chunk). */
  pending(): Float64Array | undefined {
    return this.buf.length ? Float64Array.from(this.buf) : undefined;
  }

  /** Closes the open chunk and stores it (fire and forget). */
  flush(): void {
    if (!this.buf.length || !Number.isFinite(this.chunkT0)) return;
    const data = Float64Array.from(this.buf);
    const t0 = this.chunkT0;
    const t1 = this.lastTs;
    this.buf = [];
    this.chunkT0 = NaN;
    void this.store.put(this.key, t0, t1, data).catch(() => undefined);
    // Prune on the first flush and then hourly, so a connection left open for days still drops old chunks.
    if (t1 - this.lastPruneAt >= BOOKREC_PRUNE_EVERY_MS) {
      this.lastPruneAt = t1;
      void this.store.prune(t1 - this.keepMs).catch(() => undefined);
    }
  }

  load(now = Date.now()): Promise<Float64Array[]> {
    return this.store.load(this.key, now - this.keepMs);
  }
}

/** Decodes chunks (oldest first) into snapshots and feeds them to `model` (any book consumer). Returns the samples replayed. */
export function replayBookChunks(model: { onBook(b: BookSnapshot): void }, chunks: readonly Float64Array[], gapMs = BOOKREC_DEFAULTS.gapMs): number {
  const state = new Map<number, number>();
  let prevTs = NaN;
  let n = 0;
  const emit = (ts: number) => {
    const bids: BookLevel[] = [];
    const asks: BookLevel[] = [];
    for (const [p, v] of state) {
      if (v > 0) asks.push([p, v]);
      else if (v < 0) bids.push([p, -v]);
    }
    bids.sort((a, b) => b[0] - a[0]);
    asks.sort((a, b) => a[0] - b[0]);
    model.onBook({ ts, bids, asks });
  };
  for (const c of chunks) {
    let i = 0;
    let first = true;
    while (i + 1 < c.length) {
      const ts = c[i];
      const k = c[i + 1];
      i += 2;
      if (i + 2 * k > c.length || !Number.isFinite(ts)) break;
      if (Number.isFinite(prevTs) && ts < prevTs) {
        i += 2 * k; // overlapping chunk: skip what is already replayed
        first = false;
        continue;
      }
      if (Number.isFinite(prevTs) && ts - prevTs > gapMs) model.onBook({ ts: prevTs + Math.min(gapMs, 1000), bids: [], asks: [] });
      if (first) state.clear();
      first = false;
      for (let j = 0; j < k; j++) {
        const p = c[i + 2 * j];
        const v = c[i + 2 * j + 1];
        if (v === 0) state.delete(p);
        else state.set(p, v);
      }
      i += 2 * k;
      emit(ts);
      prevTs = ts;
      n++;
    }
  }
  return n;
}
