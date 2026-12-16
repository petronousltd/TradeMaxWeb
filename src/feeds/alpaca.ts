import { BookLevel, Side } from '../core/types';
import { FeedBase, ReconnectingSocket } from './feed';
import { quoteRule, TickRule } from './sideRules';

/**
 * Alpaca Market Data — one feed for every Alpaca asset class, chosen by the symbol:
 *
 * US stocks / ETFs ("AAPL", "BRK.B") — v2 IEX stream, free with the USER'S OWN key + secret (alpaca.markets, paper account).
 *   URL: wss://stream.data.alpaca.markets/v2/iex   (credentials are sent only to this Alpaca endpoint)
 *   ← [{"T":"success","msg":"connected"}]                         (recorded live)
 *   → {"action":"auth","key":"…","secret":"…"}
 *   ← [{"T":"success","msg":"authenticated"}]  or  [{"T":"error","code":402,"msg":"auth failed"}] (recorded live)
 *   → {"action":"subscribe","trades":["AAPL"],"quotes":["AAPL"]}
 *   ← [{"T":"t","S":"AAPL","i":52983525029461,"x":"V","p":227.31,"s":100,"t":"2026-10-29T14:30:00.123456789Z","c":["@"],"z":"C"}]
 *   ← [{"T":"q","S":"AAPL","bx":"V","bp":227.30,"bs":2,"ax":"V","ap":227.33,"as":1,"t":"…","c":["R"],"z":"C"}]
 *   IEX is ~2–3% of US volume — a sample of the tape, not the consolidated tape. Aggressor = quote rule against the
 *   last IEX quote (≥ ask buy, ≤ bid sell, inside the spread → tick rule); an estimate. Depth = top of book only.
 *
 * Crypto ("BTC/USD", "ETH/USDT") — Alpaca's own crypto exchange, 24/7.
 *   With keys: wss://stream.data.alpaca.markets/v1beta3/crypto/us, same auth, subscribe trades + quotes + orderbooks.
 *     Trades carry the taker side ("tks":"B"/"S" — the exchange's flag, not an estimate); "o" frames are the full
 *     book ("r":true = snapshot) then changes (size 0 = level removed).
 *   Without keys: the market-data REST API is open for crypto — /v1beta3/crypto/us/latest/{trades,orderbooks},
 *     polled every 2 s (latest print + full book; prints between polls are not seen).
 *
 * Option contracts (OCC: "GLD270115C00340000") — REST polling of /v1beta1/options/snapshots every 3 s with the keys
 *   (the options stream is msgpack-only with a header browsers cannot send). OPRA when the plan includes it, else the
 *   free "indicative" feed. Side = quote rule.
 *
 * Market data CORS-open (checked Dec 2026): the app calls data.alpaca.markets directly.
 */
type Json = Record<string, unknown>;

export type AlpacaClass = 'stock' | 'crypto' | 'option';
const OCC_RE = /^[A-Z]{1,6}\d{6}[CP]\d{8}$/;
const CRYPTO_RE = /^([A-Z0-9]{2,12})\/(USD|USDT|USDC|BTC)$/;
/** Coins on Alpaca's crypto exchange (typed without a slash, e.g. BTCUSD, they are read as BASE/QUOTE). */
export const ALPACA_CRYPTO_BASES = ['BTC', 'ETH', 'SOL', 'DOGE', 'LTC', 'LINK', 'AVAX', 'UNI', 'AAVE', 'BCH', 'DOT', 'SHIB', 'XRP', 'PEPE', 'TRUMP', 'SUSHI', 'YFI', 'GRT', 'BAT', 'CRV', 'MKR', 'XTZ', 'USDT', 'USDC'];

/** 'BTC/USD' → crypto, OCC option symbol → option, anything else → stock / ETF. */
export function alpacaClass(symbol: string): AlpacaClass {
  const s = symbol.trim().toUpperCase();
  if (CRYPTO_RE.test(s)) return 'crypto';
  if (OCC_RE.test(s)) return 'option';
  return 'stock';
}

/** Alpaca's spelling: 'btcusd' / 'BTC-USD' / 'btc/usd' → 'BTC/USD' (known coins, or any pair written with - or /); 'O:GLD…' → OCC. */
export function alpacaSymbol(raw: string): string {
  const s = raw.trim().toUpperCase().replace(/^O:/, '').replace(/\s+/g, '');
  const m = /^([A-Z0-9]{2,12})([-/]?)(USD|USDT|USDC|BTC)$/.exec(s);
  if (m && (m[2] !== '' || ALPACA_CRYPTO_BASES.includes(m[1])) && !OCC_RE.test(s)) return `${m[1]}/${m[3]}`;
  return s;
}

/** RFC-3339 with up to nanosecond fraction → epoch ms. */
export function parseRfc3339Ms(s: string): number {
  const m = /^(.*T\d\d:\d\d:\d\d)(?:\.(\d+))?(Z|[+-]\d\d:\d\d)$/.exec(s);
  if (!m) return Date.parse(s);
  const frac = (m[2] ?? '').padEnd(3, '0').slice(0, 3);
  return Date.parse(`${m[1]}.${frac}${m[3]}`);
}

export type AlpacaEvent =
  | { kind: 'trade'; symbol: string; ts: number; price: number; size: number; taker?: Side }
  | { kind: 'quote'; symbol: string; ts: number; bid: number; bidSize: number; ask: number; askSize: number }
  | { kind: 'book'; symbol: string; ts: number; bids: BookLevel[]; asks: BookLevel[]; reset: boolean }
  | { kind: 'control'; msg: string }
  | { kind: 'subscription' }
  | { kind: 'error'; code: number; msg: string };

const levels = (x: unknown): BookLevel[] => (Array.isArray(x) ? (x as Json[]).map((l) => [Number(l.p), Number(l.s)] as BookLevel).filter(([p, s]) => Number.isFinite(p) && Number.isFinite(s)) : []);
const takerOf = (v: unknown): Side | undefined => (v === 'B' ? 'buy' : v === 'S' ? 'sell' : undefined);

/** One Alpaca frame (always a JSON array) → typed events. */
export function parseAlpaca(frame: unknown): AlpacaEvent[] {
  if (!Array.isArray(frame)) return [];
  const out: AlpacaEvent[] = [];
  for (const m of frame as Json[]) {
    switch (m.T) {
      case 't': {
        const taker = takerOf(m.tks);
        out.push({ kind: 'trade', symbol: String(m.S), ts: parseRfc3339Ms(String(m.t)), price: Number(m.p), size: Number(m.s), ...(taker ? { taker } : {}) });
        break;
      }
      case 'q':
        out.push({ kind: 'quote', symbol: String(m.S), ts: parseRfc3339Ms(String(m.t)), bid: Number(m.bp), bidSize: Number(m.bs), ask: Number(m.ap), askSize: Number(m.as) });
        break;
      case 'o':
        out.push({ kind: 'book', symbol: String(m.S), ts: parseRfc3339Ms(String(m.t)), bids: levels(m.b), asks: levels(m.a), reset: m.r === true });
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

/** Full order book from snapshot + change frames (size 0 removes a level). */
export class AlpacaBook {
  private readonly bids = new Map<number, number>();
  private readonly asks = new Map<number, number>();
  apply(bids: BookLevel[], asks: BookLevel[], reset: boolean): void {
    if (reset) {
      this.bids.clear();
      this.asks.clear();
    }
    for (const [p, s] of bids) s > 0 ? this.bids.set(p, s) : this.bids.delete(p);
    for (const [p, s] of asks) s > 0 ? this.asks.set(p, s) : this.asks.delete(p);
  }
  top(n = 50): { bids: BookLevel[]; asks: BookLevel[] } {
    const bids = [...this.bids].sort((a, b) => b[0] - a[0]).slice(0, n);
    const asks = [...this.asks].sort((a, b) => a[0] - b[0]).slice(0, n);
    return { bids, asks };
  }
}

// ── Regular trading hours (US stocks) ──────────────────────────────────────
export const ALPACA_RTH_KEY = 'trademax.alpaca.rthOnly';
/** "Regular hours only" for Alpaca stocks / ETFs (saved on this computer). */
export function alpacaRthOnly(): boolean {
  try {
    return localStorage.getItem(ALPACA_RTH_KEY) === '1';
  } catch {
    return false;
  }
}
export function setAlpacaRthOnly(on: boolean): void {
  try {
    localStorage.setItem(ALPACA_RTH_KEY, on ? '1' : '0');
  } catch {
    /* storage off: the toggle lasts for this session only */
  }
}
let nyFmt: Intl.DateTimeFormat | undefined;
/** True Monday–Friday 09:30 ≤ New York time < 16:00 (DST-aware; exchange holidays have no prints anyway). */
export function isUsRth(ms: number): boolean {
  nyFmt ??= new Intl.DateTimeFormat('en-US', { timeZone: 'America/New_York', weekday: 'short', hour: '2-digit', minute: '2-digit', hourCycle: 'h23' });
  let wd = '';
  let h = 0;
  let m = 0;
  for (const p of nyFmt.formatToParts(ms)) {
    if (p.type === 'weekday') wd = p.value;
    else if (p.type === 'hour') h = Number(p.value);
    else if (p.type === 'minute') m = Number(p.value);
  }
  if (wd === 'Sat' || wd === 'Sun') return false;
  const mins = h * 60 + m;
  return mins >= 9 * 60 + 30 && mins < 16 * 60;
}

const DATA = 'https://data.alpaca.markets';
const STOCK_WS = 'wss://stream.data.alpaca.markets/v2/iex';
const CRYPTO_WS = 'wss://stream.data.alpaca.markets/v1beta3/crypto/us';

export class AlpacaIexFeed extends FeedBase {
  readonly name: string;
  readonly hasDepth = true; // stocks / options: top of book; crypto: full book
  readonly symbol: string;
  readonly assetClass: AlpacaClass;
  /** Stocks only: drop pre-market / after-hours prints (and bars, in history.ts). */
  readonly rthOnly: boolean;
  private readonly socket?: ReconnectingSocket;
  private readonly sides = new QuoteSideClassifier();
  private readonly book = new AlpacaBook();
  private ws?: WebSocket;
  private pollTimer?: ReturnType<typeof setTimeout>;
  private polling = false;
  private lastPrint = '';
  private optFeed: 'opra' | 'indicative' = 'opra';
  private livePolled = false;

  constructor(
    symbol = 'AAPL',
    private readonly key = '',
    private readonly secret = '',
    readonly rowSizeHint = 0.01,
    url?: string,
    private readonly fetchFn: typeof fetch = (u, i) => fetch(u, i),
  ) {
    super();
    this.symbol = alpacaSymbol(symbol);
    this.assetClass = alpacaClass(this.symbol);
    this.rthOnly = this.assetClass === 'stock' && alpacaRthOnly();
    this.name = this.assetClass === 'crypto' ? 'Alpaca crypto' : this.assetClass === 'option' ? 'Alpaca options' : 'Alpaca IEX (free key)';
    const hasKeys = !!this.key.trim() && !!this.secret.trim();
    if (this.assetClass === 'stock' || (this.assetClass === 'crypto' && hasKeys)) {
      const wsUrl = url ?? (this.assetClass === 'crypto' ? CRYPTO_WS : STOCK_WS);
      this.socket = new ReconnectingSocket(() => wsUrl, {
        onOpen: (ws) => (this.ws = ws),
        onMessage: (m) => this.onMessage(m),
        onStatus: (s, d) => this.emitStatus(s === 'live' ? 'connecting' : s, s === 'live' ? 'connected, authenticating' : d),
      });
    }
  }

  private get hasKeys(): boolean {
    return !!this.key.trim() && !!this.secret.trim();
  }

  start(): void {
    if (this.socket) {
      if (!this.hasKeys) return this.emitStatus('error', 'enter your free Alpaca API key and secret first');
      this.socket.start();
      return;
    }
    if (this.assetClass === 'option' && !this.hasKeys) return this.emitStatus('error', 'option contracts need your free Alpaca API key and secret');
    this.polling = true;
    this.emitStatus('connecting', this.assetClass === 'crypto' ? 'Alpaca crypto REST (no key)' : 'Alpaca options snapshots');
    void this.loop();
  }

  stop(): void {
    this.socket?.stop();
    this.polling = false;
    if (this.pollTimer) clearTimeout(this.pollTimer);
    this.pollTimer = undefined;
    this.emitStatus('stopped');
  }

  private async loop(): Promise<void> {
    if (!this.polling) return;
    await this.pollOnce();
    if (this.polling) this.pollTimer = setTimeout(() => void this.loop(), this.assetClass === 'crypto' ? 2000 : 3000);
  }

  private send(o: unknown): void {
    if (this.ws?.readyState === WebSocket.OPEN) this.ws.send(JSON.stringify(o));
  }

  private async getJson(url: string): Promise<Json> {
    const headers: Record<string, string> = this.hasKeys ? { 'APCA-API-KEY-ID': this.key.trim(), 'APCA-API-SECRET-KEY': this.secret.trim() } : {};
    const r = await this.fetchFn(url, { headers });
    if (!r.ok) {
      const e = new Error(`HTTP ${r.status}`) as Error & { status?: number };
      e.status = r.status;
      throw e;
    }
    return (await r.json()) as Json;
  }

  /** One REST poll (crypto without keys, option contracts). Public for tests. */
  async pollOnce(): Promise<void> {
    const sym = encodeURIComponent(this.symbol);
    try {
      let trade: Json | undefined;
      let quote: Json | undefined;
      if (this.assetClass === 'crypto') {
        const [t, b] = await Promise.all([this.getJson(`${DATA}/v1beta3/crypto/us/latest/trades?symbols=${sym}`), this.getJson(`${DATA}/v1beta3/crypto/us/latest/orderbooks?symbols=${sym}`)]);
        trade = (t.trades as Json | undefined)?.[this.symbol] as Json | undefined;
        const ob = (b.orderbooks as Json | undefined)?.[this.symbol] as Json | undefined;
        if (ob) {
          this.book.apply(levels(ob.b), levels(ob.a), true);
          const top = this.book.top();
          if (top.bids[0] && top.asks[0]) this.sides.quote(top.bids[0][0], top.asks[0][0]);
          this.emitBook({ ts: ob.t ? parseRfc3339Ms(String(ob.t)) : Date.now(), ...top });
        }
      } else {
        let j: Json;
        try {
          j = await this.getJson(`${DATA}/v1beta1/options/snapshots?symbols=${sym}&feed=${this.optFeed}`);
        } catch (e) {
          if ((e as { status?: number }).status !== 403 || this.optFeed !== 'opra') throw e;
          this.optFeed = 'indicative'; // no OPRA subscription: the free indicative feed
          j = await this.getJson(`${DATA}/v1beta1/options/snapshots?symbols=${sym}&feed=indicative`);
        }
        const snap = (j.snapshots as Json | undefined)?.[this.symbol] as Json | undefined;
        if (!snap) throw new Error(`no Alpaca option contract ${this.symbol} (expired or not listed)`);
        trade = snap.latestTrade as Json | undefined;
        quote = snap.latestQuote as Json | undefined;
        const bp = Number(quote?.bp);
        const ap = Number(quote?.ap);
        if (bp > 0 && ap > 0) {
          this.sides.quote(bp, ap);
          this.emitBook({ ts: quote?.t ? parseRfc3339Ms(String(quote.t)) : Date.now(), bids: [[bp, Number(quote?.bs) || 0]], asks: [[ap, Number(quote?.as) || 0]] });
        }
      }
      if (trade && Number(trade.p) > 0 && Number(trade.s) > 0) {
        const id = `${trade.i ?? ''}|${trade.t}`;
        if (this.lastPrint && id !== this.lastPrint) {
          const price = Number(trade.p);
          this.emitTrade({ ts: parseRfc3339Ms(String(trade.t)), price, size: Number(trade.s), side: takerOf(trade.tks) ?? this.sides.classify(price) });
        }
        this.lastPrint = id; // the first poll only sets the mark: its print is already in the history bars
      }
      if (!this.livePolled) {
        this.livePolled = true;
        this.emitStatus(
          'live',
          this.assetClass === 'crypto'
            ? 'crypto REST every 2 s (no key): latest print + full book · add your free key for every trade'
            : `option snapshots every 3 s · ${this.optFeed === 'opra' ? 'OPRA' : 'indicative (free, not the OPRA NBBO)'} · quote-rule side (estimate)`,
        );
      }
    } catch (e) {
      const status = (e as { status?: number }).status;
      if (status === 401 || status === 403 || /no Alpaca option contract/.test(String((e as Error).message))) {
        this.polling = false;
        this.emitStatus('error', status === 401 ? 'Alpaca 401: key rejected' : status === 403 ? 'Alpaca 403: not included in your data plan' : (e as Error).message);
      } else this.emitStatus('reconnecting', `Alpaca: ${(e as Error).message}`);
      this.livePolled = false;
    }
  }

  private onMessage(frame: unknown): void {
    const crypto = this.assetClass === 'crypto';
    for (const e of parseAlpaca(frame)) {
      switch (e.kind) {
        case 'control':
          if (e.msg === 'connected') this.send({ action: 'auth', key: this.key.trim(), secret: this.secret.trim() });
          else if (e.msg === 'authenticated')
            this.send(crypto ? { action: 'subscribe', trades: [this.symbol], quotes: [this.symbol], orderbooks: [this.symbol] } : { action: 'subscribe', trades: [this.symbol], quotes: [this.symbol] });
          break;
        case 'subscription':
          this.emitStatus('live', crypto ? 'Alpaca crypto: every trade (exchange taker side) + full order book' : `IEX trades + top-of-book quotes · quote-rule side (estimate)${this.rthOnly ? ' · regular hours only' : ''}`);
          break;
        case 'error':
          // 401/402 auth, 406 connection limit (free plan allows one), 409 insufficient subscription:
          // retrying cannot fix these — stop and tell the user.
          if ([401, 402, 404, 406, 409].includes(e.code)) this.socket?.stop();
          this.emitStatus('error', `Alpaca ${e.code}: ${e.msg}`);
          break;
        case 'quote':
          if (e.symbol !== this.symbol || !(e.bid > 0) || !(e.ask > 0)) break;
          this.sides.quote(e.bid, e.ask);
          if (!crypto) this.emitBook({ ts: e.ts, bids: [[e.bid, e.bidSize]], asks: [[e.ask, e.askSize]] }); // crypto: the full book below
          break;
        case 'book':
          if (e.symbol !== this.symbol) break;
          this.book.apply(e.bids, e.asks, e.reset);
          this.emitBook({ ts: e.ts, ...this.book.top() });
          break;
        case 'trade':
          if (e.symbol !== this.symbol || !(e.size > 0) || !Number.isFinite(e.price)) break;
          if (this.rthOnly && !isUsRth(e.ts)) break;
          this.emitTrade({ ts: e.ts, price: e.price, size: e.size, side: e.taker ?? this.sides.classify(e.price) });
          break;
      }
    }
  }
}
