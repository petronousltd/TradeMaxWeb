import { BookLevel, BookSnapshot, Trade } from '../core/types';
import { FeedBase, MarketFeed } from '../feeds/feed';

/**
 * Market recorder + depth-aware replay (Sierra Chart depth history / Bookmap replay style).
 *
 * Format: NDJSON, one event per line, numbers only (compact, streamable, gzip-friendly):
 *   {"t":"H","v":1,"symbol":"BTCUSDT","rowSizeHint":1,"startedAt":1700000000000}   optional header
 *   {"t":"T","ts":1700000000000,"p":64000.5,"s":0.25,"d":1}                       trade, d = 1 buy / −1 sell aggressor
 *   {"t":"B","ts":1700000000000,"b":[[64000,3.1],…],"a":[[64001,2.4],…]}          book snapshot (bids high→low, asks low→high)
 */

export interface RecordingHeader {
  t: 'H';
  v: 1;
  symbol?: string;
  rowSizeHint?: number;
  startedAt?: number;
}
export interface TradeLine {
  t: 'T';
  ts: number;
  p: number;
  s: number;
  d: 1 | -1;
}
export interface BookLine {
  t: 'B';
  ts: number;
  b: BookLevel[];
  a: BookLevel[];
}
export type RecordingLine = RecordingHeader | TradeLine | BookLine;

/** A parsed recording: trades and books each sorted by ts. */
export interface Recording {
  header?: RecordingHeader;
  trades: Trade[];
  books: BookSnapshot[];
}

export interface RecorderOptions {
  /** Keep at most one book snapshot per this many ms (default 250). 0 = every snapshot. */
  bookIntervalMs?: number;
  /** Levels kept per side (default 50). */
  bookDepth?: number;
  symbol?: string;
  rowSizeHint?: number;
}

/**
 * Captures trades (every print) and book snapshots (throttled to `bookIntervalMs`, truncated to `bookDepth`
 * per side) as NDJSON lines in memory. Call `attach(feed)` or feed `onTrade`/`onBook` yourself.
 */
export class MarketRecorder {
  private readonly lines: string[] = [];
  private lastBookTs = -Infinity;
  private recording = true;
  private startedAt?: number;
  trades = 0;
  books = 0;
  /** Approximate uncompressed size in bytes (UTF-16 length ≈ bytes for this ASCII format). */
  bytes = 0;

  constructor(private readonly opts: RecorderOptions = {}) {}

  /** Subscribe to a feed. Feeds have no unsubscribe, so use `pause()` to stop recording. */
  attach(feed: MarketFeed): void {
    feed.onTrade((t) => this.onTrade(t));
    feed.onBook((b) => this.onBook(b));
  }

  pause(): void {
    this.recording = false;
  }
  resume(): void {
    this.recording = true;
  }
  get isRecording(): boolean {
    return this.recording;
  }

  onTrade(t: Trade): void {
    if (!this.recording) return;
    this.startedAt ??= t.ts;
    const line: TradeLine = { t: 'T', ts: t.ts, p: t.price, s: t.size, d: t.side === 'buy' ? 1 : -1 };
    this.push(line);
    this.trades++;
  }

  /** Records the snapshot only if ≥ bookIntervalMs has passed since the last recorded one. */
  onBook(b: BookSnapshot): void {
    if (!this.recording) return;
    const interval = this.opts.bookIntervalMs ?? 250;
    if (b.ts - this.lastBookTs < interval) return;
    this.lastBookTs = b.ts;
    this.startedAt ??= b.ts;
    const depth = this.opts.bookDepth ?? 50;
    const line: BookLine = {
      t: 'B',
      ts: b.ts,
      b: b.bids.slice(0, depth).map(([p, s]) => [p, s]),
      a: b.asks.slice(0, depth).map(([p, s]) => [p, s]),
    };
    this.push(line);
    this.books++;
  }

  clear(): void {
    this.lines.length = 0;
    this.lastBookTs = -Infinity;
    this.startedAt = undefined;
    this.trades = this.books = this.bytes = 0;
  }

  /** Full NDJSON text including the header line. */
  toNdjson(): string {
    const header: RecordingHeader = {
      t: 'H',
      v: 1,
      symbol: this.opts.symbol,
      rowSizeHint: this.opts.rowSizeHint,
      startedAt: this.startedAt,
    };
    return [JSON.stringify(header), ...this.lines].join('\n') + '\n';
  }

  /** Gzip-compressed Blob when CompressionStream exists, plain NDJSON otherwise (check `blob.type`). */
  async toBlob(): Promise<Blob> {
    const text = this.toNdjson();
    if (typeof CompressionStream !== 'undefined') {
      try {
        const stream = new Blob([text]).stream().pipeThrough(new CompressionStream('gzip'));
        const buf = await new Response(stream).arrayBuffer();
        return new Blob([buf], { type: 'application/gzip' });
      } catch {
        /* fall through to plain */
      }
    }
    return new Blob([text], { type: 'application/x-ndjson' });
  }

  /** e.g. "BTCUSDT-2026-10-29T14-03-00.ndjson.gz" — pass the blob from toBlob(). */
  suggestedFileName(blob: Blob): string {
    const iso = new Date(this.startedAt ?? Date.now()).toISOString().slice(0, 19).replace(/:/g, '-');
    return `${this.opts.symbol ?? 'recording'}-${iso}.ndjson${blob.type === 'application/gzip' ? '.gz' : ''}`;
  }

  private push(line: TradeLine | BookLine): void {
    const s = JSON.stringify(line);
    this.lines.push(s);
    this.bytes += s.length + 1;
  }
}

/**
 * Parses a recording from NDJSON text, raw bytes, or a Blob/File. Gzip input (magic 1F 8B) is inflated with
 * DecompressionStream. Malformed lines are skipped. Output arrays are sorted by ts.
 */
export async function parseRecording(input: string | ArrayBuffer | Uint8Array | Blob): Promise<Recording> {
  let text: string;
  if (typeof input === 'string') text = input;
  else {
    let bytes: Uint8Array;
    if (input instanceof Uint8Array) bytes = input;
    else if (input instanceof ArrayBuffer) bytes = new Uint8Array(input);
    else bytes = new Uint8Array(await input.arrayBuffer());
    if (bytes.length >= 2 && bytes[0] === 0x1f && bytes[1] === 0x8b) {
      if (typeof DecompressionStream === 'undefined') throw new Error('gzip recording but DecompressionStream is unavailable');
      const stream = new Blob([new Uint8Array(bytes)]).stream().pipeThrough(new DecompressionStream('gzip'));
      text = await new Response(stream).text();
    } else text = new TextDecoder().decode(bytes);
  }
  return parseNdjson(text);
}

/** Synchronous NDJSON parse (no gzip). */
export function parseNdjson(text: string): Recording {
  const out: Recording = { trades: [], books: [] };
  for (const raw of text.split('\n')) {
    const l = raw.trim();
    if (!l) continue;
    let o: Partial<RecordingLine> & Record<string, unknown>;
    try {
      o = JSON.parse(l);
    } catch {
      continue;
    }
    if (o.t === 'T') {
      const { ts, p, s, d } = o as TradeLine;
      if (Number.isFinite(ts) && Number.isFinite(p) && Number.isFinite(s) && (d === 1 || d === -1))
        out.trades.push({ ts, price: p, size: s, side: d === 1 ? 'buy' : 'sell' });
    } else if (o.t === 'B') {
      const { ts, b, a } = o as BookLine;
      if (Number.isFinite(ts) && Array.isArray(b) && Array.isArray(a)) out.books.push({ ts, bids: b, asks: a });
    } else if (o.t === 'H') out.header = o as RecordingHeader;
  }
  out.trades.sort((x, y) => x.ts - y.ts);
  out.books.sort((x, y) => x.ts - y.ts);
  return out;
}

export interface RecordingFeedOptions {
  symbol?: string;
  rowSizeHint?: number;
  /** Simulated ms per real ms; Infinity = as fast as possible in chunks (default 1). */
  speed?: number;
  /** Events per timer tick when speed = Infinity (default 20 000). */
  chunk?: number;
  /** Timer period in real ms (default 30). */
  tickMs?: number;
}

/**
 * Replays a Recording through the MarketFeed interface — trades AND depth, merged by ts (a book snapshot is
 * emitted before a trade with the same ts), so heatmap / DOM / book absorption work in replay.
 */
export class RecordingFeed extends FeedBase {
  readonly name: string;
  readonly symbol: string;
  readonly rowSizeHint: number;
  readonly hasDepth: boolean;
  private timer?: ReturnType<typeof setInterval>;
  private ti = 0;
  private bi = 0;
  private clock = 0;

  constructor(
    private readonly rec: Recording,
    private readonly opts: RecordingFeedOptions = {},
  ) {
    super();
    this.symbol = opts.symbol ?? rec.header?.symbol ?? 'RECORDING';
    this.rowSizeHint = opts.rowSizeHint ?? rec.header?.rowSizeHint ?? 1;
    this.hasDepth = rec.books.length > 0;
    this.name = `Recording replay (${rec.trades.length.toLocaleString()} trades, ${rec.books.length.toLocaleString()} books)`;
  }

  /** Events emitted / total, 0..1. */
  get progress(): number {
    const total = this.rec.trades.length + this.rec.books.length;
    return total === 0 ? 1 : (this.ti + this.bi) / total;
  }

  get done(): boolean {
    return this.ti >= this.rec.trades.length && this.bi >= this.rec.books.length;
  }

  start(): void {
    if (this.done) return this.emitStatus('error', 'recording is empty');
    this.emitStatus('live', 'replaying');
    const speed = this.opts.speed ?? 1;
    const tickMs = this.opts.tickMs ?? 30;
    this.clock = this.nextTs();
    clearInterval(this.timer); // start() twice must not leave an orphan interval (double speed)
    this.timer = setInterval(() => {
      if (speed === Infinity) this.step(this.opts.chunk ?? 20_000);
      else {
        this.clock += tickMs * speed;
        this.emitUntil(this.clock);
      }
      if (this.done) {
        clearInterval(this.timer);
        this.emitStatus('done', 'replay finished');
      }
    }, tickMs);
  }

  stop(): void {
    clearInterval(this.timer);
    this.emitStatus('stopped');
  }

  /** Emits the next `n` events synchronously (also usable for tests / backtests without timers). */
  step(n: number): void {
    for (let k = 0; k < n && !this.done; k++) this.emitNext();
  }

  /** Emits all events with ts ≤ `ts`. */
  emitUntil(ts: number): void {
    while (!this.done && this.nextTs() <= ts) this.emitNext();
  }

  private nextTs(): number {
    const t = this.rec.trades[this.ti]?.ts ?? Infinity;
    const b = this.rec.books[this.bi]?.ts ?? Infinity;
    return Math.min(t, b);
  }

  private emitNext(): void {
    const t = this.rec.trades[this.ti];
    const b = this.rec.books[this.bi];
    if (b && (!t || b.ts <= t.ts)) {
      this.bi++;
      this.emitBook(b);
    } else if (t) {
      this.ti++;
      this.emitTrade(t);
    }
  }
}
