import { BookSnapshot, Trade } from '../core/types';
import { MarketFeed } from './feed';

interface DesktopDtc {
  dtcPublish(kind: 'symbol' | 'trades' | 'book', data: unknown): void;
  dtcStatus(): Promise<number>;
}

/**
 * Forwards the main chart's feed to the desktop app's DTC server (electron/dtcServer.cjs).
 * Trades are batched every 50 ms (never dropped, so volume stays exact); the book is coalesced to the
 * latest snapshot every 100 ms and trimmed to 200 levels per side. No-op in the browser build.
 */
export class DtcPublisher {
  private readonly api = (window as unknown as { trademaxDesktop?: Partial<DesktopDtc> }).trademaxDesktop;
  private trades: Trade[] = [];
  private book?: BookSnapshot;
  private generation = 0;

  constructor() {
    if (!this.api?.dtcPublish) return;
    setInterval(() => this.flushTrades(), 50);
    setInterval(() => this.flushBook(), 100);
  }

  get available(): boolean {
    return !!this.api?.dtcPublish;
  }

  /** Number of connected DTC clients (0 in the browser). */
  async clients(): Promise<number> {
    return this.api?.dtcStatus ? this.api.dtcStatus() : 0;
  }

  attach(feed: MarketFeed, tickSize: number): void {
    if (!this.api?.dtcPublish) return;
    const gen = ++this.generation;
    this.trades = [];
    this.book = undefined;
    this.api.dtcPublish('symbol', { symbol: feed.symbol, tickSize, description: feed.name });
    // Feeds have no unsubscribe: stale feeds are ignored via the generation counter.
    feed.onTrade((t) => {
      if (gen === this.generation) this.trades.push(t);
    });
    feed.onBook((b) => {
      if (gen === this.generation) this.book = b;
    });
  }

  private flushTrades(): void {
    if (!this.trades.length) return;
    this.api!.dtcPublish!('trades', this.trades);
    this.trades = [];
  }

  private flushBook(): void {
    const b = this.book;
    if (!b) return;
    this.book = undefined;
    this.api!.dtcPublish!('book', { ts: b.ts, bids: b.bids.slice(0, 200), asks: b.asks.slice(0, 200) });
  }
}
