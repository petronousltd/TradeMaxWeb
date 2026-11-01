import { FeedBase, FeedStatus, ReconnectingSocket } from './feed';
import { TickRule } from './sideRules';

/**
 * Finnhub real-time trades — free tier with the USER'S OWN API key (finnhub.io/register).
 *   URL: wss://ws.finnhub.io?token=<KEY>   (the key goes only to Finnhub's own endpoint, as Finnhub requires)
 *   → {"type":"subscribe","symbol":"AAPL"}  — US stocks "AAPL", forex "OANDA:EUR_USD", crypto "BINANCE:BTCUSDT"
 *   ← {"type":"trade","data":[{"s":"AAPL","p":227.31,"v":100,"t":1730212345123,"c":["1","12"]}]}
 *   ← {"type":"ping"}   ← {"type":"error","msg":"…"}
 *   An invalid key is rejected at the handshake (HTTP 401 {"error":"Invalid API key."}, recorded live).
 * No aggressor and no depth: side = tick rule (approximation). Size = `v`; prints with v = 0 (forex quotes,
 * some crypto) count as 1 (tick volume). Footprint/delta here are estimates, not exchange-reported flow.
 */
type Json = Record<string, unknown>;

export interface FinnhubTrade {
  symbol: string;
  ts: number;
  price: number;
  size: number;
}

/** trade frame → trades oldest→newest (optionally only for `symbol`). */
export function parseFinnhub(msg: unknown, symbol?: string): FinnhubTrade[] {
  const m = msg as Json;
  if (m?.type !== 'trade' || !Array.isArray(m.data)) return [];
  const out: FinnhubTrade[] = [];
  for (const d of m.data as Json[]) {
    const s = String(d.s);
    if (symbol && s !== symbol) continue;
    const price = Number(d.p);
    const ts = Number(d.t);
    const v = Number(d.v);
    if (!Number.isFinite(price) || !Number.isFinite(ts)) continue;
    out.push({ symbol: s, ts, price, size: v > 0 ? v : 1 });
  }
  return out.sort((a, b) => a.ts - b.ts);
}

export class FinnhubFeed extends FeedBase {
  readonly name = 'Finnhub (free key)';
  readonly hasDepth = false;
  readonly symbol: string;
  private readonly socket: ReconnectingSocket;
  private readonly rule = new TickRule();
  private failures = 0;

  constructor(
    symbol = 'AAPL',
    private readonly apiKey = '',
    readonly rowSizeHint = 0.01,
  ) {
    super();
    this.symbol = symbol.trim().toUpperCase();
    this.socket = new ReconnectingSocket(() => `wss://ws.finnhub.io?token=${encodeURIComponent(this.apiKey.trim())}`, {
      onOpen: (ws) => {
        this.failures = 0;
        ws.send(JSON.stringify({ type: 'subscribe', symbol: this.symbol }));
      },
      onMessage: (m) => this.onMessage(m),
      onStatus: (s, d) => this.onSocketStatus(s, d),
    });
  }

  start(): void {
    if (!this.apiKey.trim()) return this.emitStatus('error', 'enter your free Finnhub API key (finnhub.io) first');
    this.socket.start();
  }

  stop(): void {
    this.socket.stop();
    this.emitStatus('stopped');
  }

  private onSocketStatus(s: FeedStatus, d?: string): void {
    // A bad key fails the handshake every time; stop retrying instead of hammering the endpoint.
    if (s === 'reconnecting' && ++this.failures >= 8) { // ≈4 failed handshakes (2 statuses each)
      this.socket.stop();
      return this.emitStatus('error', 'cannot connect to Finnhub — check the API key, plan limits or network');
    }
    this.emitStatus(s, d);
  }

  private onMessage(msg: unknown): void {
    const m = msg as Json;
    if (m.type === 'error') return this.emitStatus('error', `Finnhub: ${String(m.msg ?? 'error')}`);
    for (const t of parseFinnhub(msg, this.symbol))
      this.emitTrade({ ts: t.ts, price: t.price, size: t.size, side: this.rule.classify(t.price) });
  }
}
