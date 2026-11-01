import { Side } from '../core/types';
import { ExchangeFeed } from './exchanges';

/**
 * Bitstamp spot — official public WebSocket v2, no key: wss://ws.bitstamp.net
 *  → {"event":"bts:subscribe","data":{"channel":"live_trades_btcusd"}}
 *  ← {"event":"trade","channel":"live_trades_btcusd","data":{"amount":0.002,"price":80312.6,"type":1,
 *       "microtimestamp":"1793305785327000","buy_order_id":…,"sell_order_id":…}}
 *     `type` 0 = buy, 1 = sell — the AGGRESSOR (taker) side (checked live: the taker is the newer order id).
 *  ← {"event":"data","channel":"order_book_btcusd","data":{"microtimestamp":"…","bids":[["80312.19","1.49"],…],"asks":[…]}}
 *     order_book_<pair> pushes the full top-100 book on every change, so no snapshot/diff sync is needed.
 *  ← {"event":"bts:request_reconnect"} → reconnect (maintenance).
 * Sizes are in base currency. Docs: https://www.bitstamp.net/websocket/v2/
 */
export class BitstampFeed extends ExchangeFeed {
  readonly name = 'Bitstamp Spot';
  readonly symbol: string;
  constructor(symbol = 'btcusd', readonly rowSizeHint = 5) {
    super();
    this.symbol = normalizeBitstampPair(symbol);
  }
  protected url(): string {
    return 'wss://ws.bitstamp.net';
  }
  protected subscribe(ws: WebSocket): void {
    for (const ch of [`live_trades_${this.symbol}`, `order_book_${this.symbol}`])
      ws.send(JSON.stringify({ event: 'bts:subscribe', data: { channel: ch } }));
  }
  protected keepAlive(ws: WebSocket): void {
    ws.send('{"event":"bts:heartbeat"}');
  }
  protected handle(msg: unknown): void {
    const m = msg as { event?: string; channel?: string; data?: Record<string, unknown> };
    if (m.event === 'bts:request_reconnect') return this.reconnect();
    if (m.event === 'bts:error') return this.emitStatus('error', `Bitstamp: ${String(m.data?.message ?? 'error')}`);
    const t = parseBitstampTrade(msg);
    if (t) return this.trade(t.ts, t.price, t.size, t.side);
    if (m.event === 'data' && m.channel?.startsWith('order_book_') && m.data) {
      const d = m.data as { microtimestamp?: string; timestamp?: string; bids?: string[][]; asks?: string[][] };
      this.book.clear();
      for (const [p, s] of d.bids ?? []) this.book.set('bid', Number(p), Number(s));
      for (const [p, s] of d.asks ?? []) this.book.set('ask', Number(p), Number(s));
      this.flushBook(bitstampTs(d));
    }
  }
}

/** "BTC/USD", "btc-usd", "BTCUSD" → "btcusd" (Bitstamp url_symbol). */
export function normalizeBitstampPair(raw: string): string {
  return raw.trim().toLowerCase().replace(/[^a-z0-9]/g, '') || 'btcusd';
}

function bitstampTs(d: { microtimestamp?: string; timestamp?: string }): number {
  if (d.microtimestamp) return Math.floor(Number(d.microtimestamp) / 1000);
  return Number(d.timestamp) * 1000;
}

/** live_trades frame → normalised trade, or undefined for any other frame. */
export function parseBitstampTrade(msg: unknown): { ts: number; price: number; size: number; side: Side } | undefined {
  const m = msg as { event?: string; channel?: string; data?: Record<string, unknown> };
  if (m?.event !== 'trade' || !m.channel?.startsWith('live_trades_') || !m.data) return undefined;
  const d = m.data;
  return {
    ts: bitstampTs(d as { microtimestamp?: string; timestamp?: string }),
    price: Number(d.price_str ?? d.price),
    size: Number(d.amount_str ?? d.amount),
    side: Number(d.type) === 1 ? 'sell' : 'buy',
  };
}
