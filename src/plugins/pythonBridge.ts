import { BookSnapshot, FootprintBar, Trade } from '../core/types';
import { FeedStatus, ReconnectingSocket } from '../feeds/feed';
import { PluginHost } from './host';

/**
 * Python API client. TradeMax connects to a local Python process (bridges/python/trademax.py) at
 * ws://127.0.0.1:<port> and streams market events; the Python script answers with overlay/alert commands.
 *
 * TradeMax → Python:  {type:'hello'}, {type:'trade',ts,price,size,side},
 *                     {type:'bar',start,open,high,low,close,volume,delta,levels:[[price,bid,ask]…]},
 *                     {type:'book',ts,bids:[[p,s]…10],asks:[[p,s]…10]}
 * Python → TradeMax:  {type:'marker',ts,price,color?,label?}, {type:'line',price,color?,label?},
 *                     {type:'clear_lines'}, {type:'alert',text,level?}
 */
export class PythonBridgeClient {
  private readonly socket: ReconnectingSocket;
  private ws?: WebSocket;
  status: FeedStatus = 'stopped';
  /** Throttle for book messages (Python is slower than the UI). */
  private lastBook = 0;

  constructor(
    host: PluginHost,
    private readonly port = 8770,
    private readonly sendTrades = false,
    source = 'python',
  ) {
    const api = host.apiFor(source);
    this.socket = new ReconnectingSocket(() => `ws://127.0.0.1:${this.port}`, {
      onOpen: (ws) => {
        this.ws = ws;
        ws.send(JSON.stringify({ type: 'hello', client: 'TradeMax' }));
      },
      onMessage: (m) => {
        const c = m as { type?: string; ts?: number; price?: number; color?: string; label?: string; text?: string; level?: 'info' | 'signal' | 'warn' };
        if (c.type === 'marker' && c.ts !== undefined && c.price !== undefined) api.marker(c.ts, c.price, c.color, c.label);
        else if (c.type === 'line' && c.price !== undefined) api.line(c.price, c.color, c.label);
        else if (c.type === 'clear_lines') api.clearLines();
        else if (c.type === 'alert' && c.text) api.alert(c.text, c.level);
      },
      onStatus: (s) => (this.status = s),
    });
  }

  start(): void {
    this.socket.start();
  }

  stop(): void {
    this.socket.stop();
    this.ws = undefined;
    this.status = 'stopped';
  }

  onTrade(t: Trade): void {
    if (this.sendTrades) this.send({ type: 'trade', ts: t.ts, price: t.price, size: t.size, side: t.side });
  }

  onBar(b: FootprintBar, priceOf: (row: number) => number): void {
    const levels = [...b.levels.entries()].map(([row, l]) => [priceOf(row), l.bid, l.ask]);
    this.send({ type: 'bar', start: b.start, open: b.open, high: b.high, low: b.low, close: b.close, volume: b.volume, delta: b.delta, levels });
  }

  onBook(b: BookSnapshot): void {
    if (b.ts - this.lastBook < 1000) return;
    this.lastBook = b.ts;
    this.send({ type: 'book', ts: b.ts, bids: b.bids.slice(0, 10), asks: b.asks.slice(0, 10) });
  }

  private send(msg: unknown): void {
    if (this.ws?.readyState === WebSocket.OPEN) this.ws.send(JSON.stringify(msg));
  }
}
