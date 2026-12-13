import { MarketFeed } from '../feeds/feed';

interface DesktopRecorder {
  open(symbol: string, header: unknown): Promise<string>;
  append(lines: string[]): void;
  close(): Promise<void>;
  list(): Promise<{ root: string; current?: string; files: RecordingFile[] }>;
  read(id: string): Promise<Uint8Array>;
  remove(id: string): Promise<void>;
  reveal(): Promise<void>;
}

export interface RecordingFile {
  id: string;
  symbol: string;
  file: string;
  bytes: number;
  modified: number;
}

/**
 * Continuous recording to disk (desktop app): every trade and a throttled depth snapshot of the main feed are
 * streamed to Documents\TradeMax\recordings\<SYMBOL>\<date_time>.ndjson.gz (same line format as MarketRecorder,
 * so files replay through parseRecording/RecordingFeed and feed the backtester). Lines are batched once a second.
 */
export class DiskRecorder {
  private readonly api = (window as unknown as { trademaxDesktop?: { recorder?: DesktopRecorder } }).trademaxDesktop?.recorder;
  private buf: string[] = [];
  private lastBook = -Infinity;
  private generation = 0;
  private readonly timer?: ReturnType<typeof setInterval>;
  enabled = false;
  trades = 0;
  books = 0;
  file?: string;

  constructor(
    private readonly bookIntervalMs = 250,
    private readonly bookDepth = 50,
  ) {
    if (this.api) this.timer = setInterval(() => this.flush(), 1000);
  }

  get available(): boolean {
    return !!this.api;
  }

  async attach(feed: MarketFeed, rowSizeHint: number): Promise<void> {
    const gen = ++this.generation;
    this.flush();
    await this.api?.close();
    this.file = undefined;
    if (!this.api || !this.enabled) return;
    this.trades = this.books = 0;
    this.lastBook = -Infinity; // a new feed may start at an earlier timestamp
    this.file = await this.api.open(feed.symbol, { t: 'H', v: 1, symbol: feed.symbol, rowSizeHint, startedAt: Date.now() });
    feed.onTrade((t) => {
      if (gen !== this.generation) return;
      this.buf.push(JSON.stringify({ t: 'T', ts: t.ts, p: t.price, s: t.size, d: t.side === 'buy' ? 1 : -1 }));
      this.trades++;
    });
    feed.onBook((b) => {
      if (gen !== this.generation || b.ts - this.lastBook < this.bookIntervalMs) return;
      this.lastBook = b.ts;
      this.buf.push(JSON.stringify({ t: 'B', ts: b.ts, b: b.bids.slice(0, this.bookDepth), a: b.asks.slice(0, this.bookDepth) }));
      this.books++;
    });
  }

  async stop(): Promise<void> {
    this.generation++;
    this.flush();
    await this.api?.close();
    this.file = undefined;
  }

  /** Stops recording and the flush timer. */
  async dispose(): Promise<void> {
    if (this.timer !== undefined) clearInterval(this.timer);
    await this.stop();
  }

  list() {
    return this.api ? this.api.list() : Promise.resolve({ root: '', files: [] as RecordingFile[] });
  }

  read(id: string): Promise<Uint8Array> {
    if (!this.api) throw new Error('desktop app only');
    return this.api.read(id);
  }

  remove(id: string): Promise<void> {
    return this.api ? this.api.remove(id) : Promise.resolve();
  }

  reveal(): void {
    void this.api?.reveal();
  }

  private flush(): void {
    if (!this.buf.length || !this.api) return;
    this.api.append(this.buf);
    this.buf = [];
  }
}
