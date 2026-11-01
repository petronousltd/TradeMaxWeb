import { WebSocketFeed } from './feed';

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

  constructor(
    readonly symbol = 'BTCUSDT',
    readonly rowSizeHint = 5,
  ) {
    super();
  }

  protected url(): string {
    return 'wss://stream.bybit.com/v5/public/linear';
  }

  protected onOpen(ws: WebSocket): void {
    ws.send(JSON.stringify({ op: 'subscribe', args: [`publicTrade.${this.symbol}`, `orderbook.200.${this.symbol}`] }));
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
      const d = m.data as { b: string[][]; a: string[][] };
      if (m.type === 'snapshot') {
        this.bids.clear();
        this.asks.clear();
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
}

function apply(side: Map<number, number>, levels: string[][]): void {
  for (const [p, s] of levels) {
    const size = Number(s);
    if (size === 0) side.delete(Number(p));
    else side.set(Number(p), size);
  }
}
