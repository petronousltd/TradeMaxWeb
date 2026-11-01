import { WebSocketFeed } from './feed';

/** Silence watchdog: the 20 s `ping` is answered with a JSON pong, so 90 s of nothing = half-open socket. */
export const BYBIT_IDLE_MS = 90_000;

/**
 * Bybit v5 public linear (USDT perpetual) market data (free, no API key).
 *  - publicTrade.<SYM>   : `S` is the taker (aggressor) side
 *  - orderbook.50.<SYM>  : snapshot then deltas; size "0" deletes a level → we keep a local book
 * Docs: https://bybit-exchange.github.io/docs/v5/websocket/public/orderbook
 */
export class BybitLinearFeed extends WebSocketFeed {
  readonly name = 'Bybit Linear';
  readonly hasDepth = true;
  private readonly bids = new Map<number, number>();
  private readonly asks = new Map<number, number>();
  private ping?: ReturnType<typeof setInterval>;
  /** `u` of the last applied orderbook message (undefined = waiting for a snapshot). */
  private lastU?: number;
  /** Order-book resubscriptions after a broken update-id chain (diagnostics / tests). */
  resyncs = 0;
  /** u must step by exactly 1 (switched off if forward skips turn out to be routine). */
  private strictSeq = true;
  private skipTimes: number[] = [];

  constructor(
    readonly symbol = 'BTCUSDT',
    readonly rowSizeHint = 5,
  ) {
    super();
    this.socket.setIdleMs(BYBIT_IDLE_MS);
  }

  private get bookTopic(): string {
    return `orderbook.200.${this.symbol}`;
  }

  protected url(): string {
    return 'wss://stream.bybit.com/v5/public/linear';
  }

  protected onOpen(ws: WebSocket): void {
    this.lastU = undefined;
    ws.send(JSON.stringify({ op: 'subscribe', args: [`publicTrade.${this.symbol}`, this.bookTopic] }));
    clearInterval(this.ping);
    this.ping = setInterval(() => ws.readyState === WebSocket.OPEN && ws.send('{"op":"ping"}'), 20_000);
  }

  stop(): void {
    clearInterval(this.ping);
    super.stop();
  }

  protected onMessage(msg: unknown): void {
    const m = msg as { topic?: string; type?: string; ts?: number; data?: unknown };
    if (!m.topic) return;
    if (m.topic.startsWith('publicTrade.')) {
      for (const t of m.data as Array<{ T: number; S: string; v: string; p: string }>)
        this.emitTrade({ ts: t.T, price: Number(t.p), size: Number(t.v), side: t.S === 'Buy' ? 'buy' : 'sell' });
    } else if (m.topic.startsWith('orderbook.')) {
      const d = m.data as { b: string[][]; a: string[][]; u?: number };
      if (m.type === 'snapshot') {
        this.bids.clear();
        this.asks.clear();
        this.lastU = typeof d.u === 'number' ? d.u : 0;
      } else {
        if (this.lastU === undefined) return; // waiting for the (re)subscribe snapshot
        // Bybit documents `u` as the update-id sequence of the topic (a snapshot resets it, e.g. u = 1 after a
        // service restart): each delta should carry lastU + 1. A delta that does not move forward is always a
        // break; a forward skip is one too unless the venue has shown it does not number deltas contiguously
        // (several skips in a minute → only the backwards check stays on, so a wrong assumption cannot flap the book).
        if (typeof d.u === 'number') {
          if (d.u <= this.lastU) return this.resync(`update id went backwards (${this.lastU} → ${d.u})`);
          if (d.u !== this.lastU + 1 && this.strictSeq) return this.resync(`missed update(s) (${this.lastU} → ${d.u})`, true);
          this.lastU = d.u;
        }
      }
      apply(this.bids, d.b);
      apply(this.asks, d.a);
      this.emitBook({
        ts: m.ts ?? Date.now(),
        bids: [...this.bids.entries()].sort((x, y) => y[0] - x[0]).slice(0, 200),
        asks: [...this.asks.entries()].sort((x, y) => x[0] - y[0]).slice(0, 200),
      });
    }
  }

  /** Broken update chain: drop the stale book and resubscribe the depth topic for a fresh snapshot. */
  private resync(why: string, skip = false): void {
    this.resyncs++;
    if (skip) {
      const now = Date.now();
      this.skipTimes = [...this.skipTimes.filter((t) => now - t < 60_000), now];
      if (this.skipTimes.length >= 3) this.strictSeq = false;
    }
    this.lastU = undefined;
    this.bids.clear();
    this.asks.clear();
    this.emitStatus('live', `order book ${why} — requesting a fresh snapshot`);
    this.socket.send(JSON.stringify({ op: 'unsubscribe', args: [this.bookTopic] }));
    this.socket.send(JSON.stringify({ op: 'subscribe', args: [this.bookTopic] }));
  }
}

function apply(side: Map<number, number>, levels: string[][]): void {
  for (const [p, s] of levels) {
    const size = Number(s);
    if (size === 0) side.delete(Number(p));
    else side.set(Number(p), size);
  }
}
