import { Side } from '../core/types';
import { FeedBase, ReconnectingSocket } from './feed';
import { quoteRule, TickRule } from './sideRules';

/**
 * Alpaca Market Data v2 — IEX feed, free with the USER'S OWN key + secret (alpaca.markets, paper account).
 *   URL: wss://stream.data.alpaca.markets/v2/iex   (credentials are sent only to this Alpaca endpoint)
 *   ← [{"T":"success","msg":"connected"}]                         (recorded live)
 *   → {"action":"auth","key":"…","secret":"…"}
 *   ← [{"T":"success","msg":"authenticated"}]  or  [{"T":"error","code":402,"msg":"auth failed"}] (recorded live)
 *   → {"action":"subscribe","trades":["AAPL"],"quotes":["AAPL"]}
 *   ← [{"T":"t","S":"AAPL","i":52983525029461,"x":"V","p":227.31,"s":100,"t":"2026-10-29T14:30:00.123456789Z","c":["@"],"z":"C"}]
 *   ← [{"T":"q","S":"AAPL","bx":"V","bp":227.30,"bs":2,"ax":"V","ap":227.33,"as":1,"t":"…","c":["R"],"z":"C"}]
 * IEX is ~2–3% of US volume — a sample of the tape, not the consolidated tape.
 * Aggressor = quote rule against the last IEX quote (≥ ask buy, ≤ bid sell, inside the spread → tick rule);
 * an estimate, not an exchange flag. Depth = top of book only (one level per side from the quote).
 */
type Json = Record<string, unknown>;

/** RFC-3339 with up to nanosecond fraction → epoch ms. */
export function parseRfc3339Ms(s: string): number {
  const m = /^(.*T\d\d:\d\d:\d\d)(?:\.(\d+))?(Z|[+-]\d\d:\d\d)$/.exec(s);
  if (!m) return Date.parse(s);
  const frac = (m[2] ?? '').padEnd(3, '0').slice(0, 3);
  return Date.parse(`${m[1]}.${frac}${m[3]}`);
}

export type AlpacaEvent =
  | { kind: 'trade'; symbol: string; ts: number; price: number; size: number }
  | { kind: 'quote'; symbol: string; ts: number; bid: number; bidSize: number; ask: number; askSize: number }
  | { kind: 'control'; msg: string }
  | { kind: 'subscription' }
  | { kind: 'error'; code: number; msg: string };

/** One Alpaca frame (always a JSON array) → typed events. */
export function parseAlpaca(frame: unknown): AlpacaEvent[] {
  if (!Array.isArray(frame)) return [];
  const out: AlpacaEvent[] = [];
  for (const m of frame as Json[]) {
    switch (m.T) {
      case 't':
        out.push({ kind: 'trade', symbol: String(m.S), ts: parseRfc3339Ms(String(m.t)), price: Number(m.p), size: Number(m.s) });
        break;
      case 'q':
        out.push({ kind: 'quote', symbol: String(m.S), ts: parseRfc3339Ms(String(m.t)), bid: Number(m.bp), bidSize: Number(m.bs), ask: Number(m.ap), askSize: Number(m.as) });
        break;
      case 'success':
        out.push({ kind: 'control', msg: String(m.msg) });
        break;
      case 'subscription':
        out.push({ kind: 'subscription' });
        break;
      case 'error':
        out.push({ kind: 'error', code: Number(m.code), msg: String(m.msg) });
        break;
    }
  }
  return out;
}

/** Stateful aggressor classifier: last quote + tick rule fallback. */
export class QuoteSideClassifier {
  bid?: number;
  ask?: number;
  private readonly tick = new TickRule();
  quote(bid: number, ask: number): void {
    this.bid = bid;
    this.ask = ask;
  }
  classify(price: number): Side {
    return quoteRule(price, this.bid, this.ask, this.tick);
  }
}

export class AlpacaIexFeed extends FeedBase {
  readonly name = 'Alpaca IEX (free key)';
  readonly hasDepth = true; // top of book only
  readonly symbol: string;
  private readonly socket: ReconnectingSocket;
  private readonly sides = new QuoteSideClassifier();
  private ws?: WebSocket;

  constructor(
    symbol = 'AAPL',
    private readonly key = '',
    private readonly secret = '',
    readonly rowSizeHint = 0.01,
    private readonly url = 'wss://stream.data.alpaca.markets/v2/iex',
  ) {
    super();
    this.symbol = symbol.trim().toUpperCase();
    this.socket = new ReconnectingSocket(() => this.url, {
      onOpen: (ws) => (this.ws = ws),
      onMessage: (m) => this.onMessage(m),
      onStatus: (s, d) => this.emitStatus(s === 'live' ? 'connecting' : s, s === 'live' ? 'connected, authenticating' : d),
    });
  }

  start(): void {
    if (!this.key.trim() || !this.secret.trim()) return this.emitStatus('error', 'enter your free Alpaca API key and secret first');
    this.socket.start();
  }

  stop(): void {
    this.socket.stop();
    this.emitStatus('stopped');
  }

  private send(o: unknown): void {
    if (this.ws?.readyState === WebSocket.OPEN) this.ws.send(JSON.stringify(o));
  }

  private onMessage(frame: unknown): void {
    for (const e of parseAlpaca(frame)) {
      switch (e.kind) {
        case 'control':
          if (e.msg === 'connected') this.send({ action: 'auth', key: this.key.trim(), secret: this.secret.trim() });
          else if (e.msg === 'authenticated') this.send({ action: 'subscribe', trades: [this.symbol], quotes: [this.symbol] });
          break;
        case 'subscription':
          this.emitStatus('live', 'IEX trades + top-of-book quotes · quote-rule side (estimate)');
          break;
        case 'error':
          // 401/402 auth, 406 connection limit (free plan allows one), 409 insufficient subscription:
          // retrying cannot fix these — stop and tell the user.
          if ([401, 402, 404, 406, 409].includes(e.code)) this.socket.stop();
          this.emitStatus('error', `Alpaca ${e.code}: ${e.msg}`);
          break;
        case 'quote':
          if (e.symbol !== this.symbol || !(e.bid > 0) || !(e.ask > 0)) break;
          this.sides.quote(e.bid, e.ask);
          this.emitBook({ ts: e.ts, bids: [[e.bid, e.bidSize]], asks: [[e.ask, e.askSize]] });
          break;
        case 'trade':
          if (e.symbol !== this.symbol || !(e.size > 0) || !Number.isFinite(e.price)) break;
          this.emitTrade({ ts: e.ts, price: e.price, size: e.size, side: this.sides.classify(e.price) });
          break;
      }
    }
  }
}
