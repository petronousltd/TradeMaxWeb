import { Side } from '../core/types';
import { ExchangeFeed } from './exchanges';

/**
 * Bitfinex, BitMEX, Phemex and WhiteBIT public feeds (no API key). Same normalisation as exchanges.ts:
 * `Trade.side` = AGGRESSOR (taker) side, `size` in base units (coins). Conventions (checked live 2026-10-30
 * unless noted; buy-aggressor prints should trade at the ask):
 *  - Bitfinex  trades `te` [ID, MTS, AMOUNT, PRICE]: AMOUNT > 0 = taker bought, < 0 = taker sold; |AMOUNT| in base.
 *              Book P0 [PRICE, COUNT, AMOUNT]: AMOUNT > 0 bid / < 0 ask, COUNT 0 = delete; CRC32 checksum ("cs").
 *  - BitMEX    trade `side` = taker side ("Buy"/"Sell"); `homeNotional` = base amount (XBTUSD: USD contracts / price).
 *              orderBookL2 partial/insert/update/delete keyed by id; sizes in contracts → base via the instrument.
 *              (Geo-blocked on the network this was built on: format from the documented API.)
 *  - Phemex    USDⓈ-M perps, unscaled `trades_p` [tsNs, "Buy"|"Sell", priceRp, qtyRq] (side = taker, qty in base) and
 *              `orderbook_p` snapshot + incremental with a sequence number.
 *  - WhiteBIT  `trades_update` {id, time (s), price, amount (base), type "buy"|"sell" = taker}; `depth_update`
 *              [full, {update_id, past_update_id, asks, bids}, market] with an update-id chain.
 */

const num = (x: unknown) => Number(x);
type Json = Record<string, unknown>;

/** Trade normalised by the pure parsers below (shared with tradeHistory.ts). */
export interface ParsedTrade {
  ts: number;
  price: number;
  size: number;
  side: Side;
}

// ───────────────────────────────────── Bitfinex ─────────────────────────────────────

/** Bitfinex trade row [ID, MTS, AMOUNT, PRICE] → aggressor-tagged trade (amount sign = taker side). */
export function parseBitfinexTrade(row: unknown[]): ParsedTrade & { id: number } {
  const amount = num(row[2]);
  return { id: num(row[0]), ts: num(row[1]), price: num(row[3]), size: Math.abs(amount), side: amount > 0 ? 'buy' : 'sell' };
}

/** CRC-32 (IEEE) of an ASCII string as a SIGNED 32-bit integer (Bitfinex's checksum form). */
export function crc32Signed(s: string): number {
  let c = ~0;
  for (let i = 0; i < s.length; i++) {
    c ^= s.charCodeAt(i) & 0xff;
    for (let k = 0; k < 8; k++) c = c & 1 ? (c >>> 1) ^ 0xedb88320 : c >>> 1;
  }
  return ~c | 0;
}

/**
 * Bitfinex book checksum over the top 25 levels: "bidPx:bidAmt:askPx:-askAmt:…" interleaved per level, CRC-32 signed.
 * `bids` / `asks` hold positive base amounts keyed by price (as in LocalBook).
 */
export function bitfinexChecksum(bids: Map<number, number>, asks: Map<number, number>): number {
  const b = [...bids.entries()].sort((x, y) => y[0] - x[0]).slice(0, 25);
  const a = [...asks.entries()].sort((x, y) => x[0] - y[0]).slice(0, 25);
  const parts: Array<number> = [];
  for (let i = 0; i < 25; i++) {
    if (b[i]) parts.push(b[i][0], b[i][1]);
    if (a[i]) parts.push(a[i][0], -a[i][1]);
  }
  return crc32Signed(parts.join(':'));
}

export class BitfinexFeed extends ExchangeFeed {
  readonly name = 'Bitfinex';
  private chans = new Map<number, 'trades' | 'book'>();
  private ws?: WebSocket;
  private lastResync = 0;
  /** Book checksum mismatches seen (diagnostics / tests). */
  checksumErrors = 0;
  constructor(readonly symbol = 'tBTCUSD', readonly rowSizeHint = 5) {
    super();
  }
  protected url(): string {
    return 'wss://api-pub.bitfinex.com/ws/2';
  }
  protected subscribe(ws: WebSocket): void {
    this.ws = ws;
    this.chans.clear();
    ws.send(JSON.stringify({ event: 'conf', flags: 131072 })); // CHECKSUM
    ws.send(JSON.stringify({ event: 'subscribe', channel: 'trades', symbol: this.symbol }));
    this.subscribeBook(ws);
  }
  private subscribeBook(ws: WebSocket): void {
    ws.send(JSON.stringify({ event: 'subscribe', channel: 'book', symbol: this.symbol, prec: 'P0', freq: 'F0', len: '100' }));
  }
  protected keepAlive(ws: WebSocket): void {
    ws.send(JSON.stringify({ event: 'ping', cid: Date.now() % 1e9 }));
  }
  /** Re-requests the book after a checksum mismatch (at most every 10 s, then a full reconnect). */
  private resync(chanId: number): void {
    const now = Date.now();
    if (now - this.lastResync < 10_000 || !this.ws || this.ws.readyState !== WebSocket.OPEN) {
      this.emitStatus('reconnecting', 'book checksum mismatch');
      this.lastResync = now;
      this.reconnect();
      return;
    }
    this.lastResync = now;
    this.chans.delete(chanId);
    this.book.clear();
    this.ws.send(JSON.stringify({ event: 'unsubscribe', chanId }));
    this.subscribeBook(this.ws);
  }
  private level(row: unknown[]): void {
    const [price, count, amount] = [num(row[0]), num(row[1]), num(row[2])];
    if (count === 0) this.book.set(amount > 0 ? 'bid' : 'ask', price, 0);
    else this.book.set(amount > 0 ? 'bid' : 'ask', price, Math.abs(amount));
  }
  protected handle(msg: unknown): void {
    if (!Array.isArray(msg)) {
      const m = msg as Json;
      if (m.event === 'subscribed' && (m.channel === 'trades' || m.channel === 'book')) this.chans.set(num(m.chanId), m.channel);
      else if (m.event === 'info' && (m.code === 20051 || m.code === 20061)) this.reconnect(); // server restart / maintenance ended
      else if (m.event === 'error') this.emitStatus('error', `Bitfinex: ${String(m.msg ?? m.code)}`);
      return;
    }
    const kind = this.chans.get(num(msg[0]));
    const a = msg[1];
    if (!kind || a === 'hb') return;
    if (kind === 'trades') {
      // 'te' = executed (first report); 'tu' repeats it with the id; an array is the backlog snapshot.
      if (a === 'te' && Array.isArray(msg[2])) {
        const t = parseBitfinexTrade(msg[2]);
        this.trade(t.ts, t.price, t.size, t.side);
      }
      return;
    }
    if (a === 'cs') {
      if (bitfinexChecksum(this.book.bids, this.book.asks) !== num(msg[2])) {
        this.checksumErrors++;
        this.resync(num(msg[0]));
      }
      return;
    }
    if (!Array.isArray(a)) return;
    if (Array.isArray(a[0])) {
      this.book.clear();
      for (const row of a as unknown[][]) this.level(row);
    } else this.level(a);
    this.flushBook(Date.now());
  }
}

// ───────────────────────────────────── BitMEX ─────────────────────────────────────

/** Instrument fields needed to turn contracts into base units. */
export interface BitmexInstrument {
  isInverse?: boolean;
  isQuanto?: boolean;
  underlyingToPositionMultiplier?: number | null;
}

/**
 * Contracts → base units. Inverse (XBTUSD: 1 contract = 1 USD) → size / price; linear (XBTUSDT: utpm 1e6) →
 * size / utpm; quanto has no fixed base per contract → `ratio` (learned from trade homeNotional / size), else 1.
 */
export function bitmexToBase(size: number, price: number, inst: BitmexInstrument | undefined, symbol: string, ratio?: number): number {
  const inverse = inst ? !!inst.isInverse : /^XBT(USD|EUR)$|^XBT[A-Z]\d\d$/.test(symbol);
  if (inverse) return price > 0 ? size / price : 0;
  const utpm = Number(inst?.underlyingToPositionMultiplier);
  if (utpm > 0) return size / utpm;
  return size * (ratio ?? 1);
}

/** BitMEX trade row (WS `trade` table and REST /trade share the shape). `homeNotional` is the base amount. */
export function parseBitmexTrade(d: Json, inst: BitmexInstrument | undefined, symbol: string): ParsedTrade & { id: string; contracts: number } {
  const price = num(d.price);
  const contracts = num(d.size);
  const home = d.homeNotional === undefined || d.homeNotional === null ? undefined : Math.abs(num(d.homeNotional));
  return {
    id: String(d.trdMatchID ?? `${d.timestamp}|${price}|${contracts}`),
    ts: Date.parse(String(d.timestamp)),
    price,
    size: home !== undefined && Number.isFinite(home) ? home : bitmexToBase(contracts, price, inst, symbol),
    side: d.side === 'Buy' ? 'buy' : 'sell',
    contracts,
  };
}

export class BitmexFeed extends ExchangeFeed {
  readonly name = 'BitMEX';
  private inst?: BitmexInstrument;
  private ratio?: number;
  private ids = new Map<string, { price: number; side: 'bid' | 'ask' }>();
  private bookReady = false;
  constructor(readonly symbol = 'XBTUSD', readonly rowSizeHint = 5) {
    super();
  }
  protected url(): string {
    const s = this.symbol;
    return `wss://ws.bitmex.com/realtime?subscribe=instrument:${s},trade:${s},orderBookL2:${s}`;
  }
  protected subscribe(): void {
    this.ids.clear();
    this.bookReady = false;
  }
  protected keepAlive(ws: WebSocket): void {
    ws.send('ping'); // answered with a plain "pong" (keeps the silence watchdog fed)
  }
  private base(size: number, price: number): number {
    return bitmexToBase(size, price, this.inst, this.symbol, this.ratio);
  }
  protected handle(msg: unknown): void {
    const m = msg as { table?: string; action?: string; data?: Json[]; error?: string; info?: string };
    if (m.error) {
      this.emitStatus('error', `BitMEX: ${m.error}`);
      return;
    }
    if (!m.table || !Array.isArray(m.data)) return;
    if (m.table === 'instrument') {
      const d = m.data.find((x) => x.symbol === this.symbol);
      if (d && (m.action === 'partial' || 'isInverse' in d || 'underlyingToPositionMultiplier' in d))
        this.inst = { ...this.inst, ...(d as BitmexInstrument) };
    } else if (m.table === 'trade') {
      if (m.action !== 'insert') return; // 'partial' = backlog of recent prints
      for (const d of m.data) {
        const t = parseBitmexTrade(d, this.inst, this.symbol);
        if (t.contracts > 0 && t.size > 0 && !this.inst?.isInverse && !(Number(this.inst?.underlyingToPositionMultiplier) > 0)) this.ratio = t.size / t.contracts;
        this.trade(t.ts, t.price, t.size, t.side);
      }
    } else if (m.table === 'orderBookL2') {
      if (m.action === 'partial') {
        this.book.clear();
        this.ids.clear();
        this.bookReady = true;
      } else if (!this.bookReady) return;
      let ts = 0;
      for (const d of m.data) {
        const key = String(d.id);
        const known = this.ids.get(key);
        const side: 'bid' | 'ask' = d.side ? (d.side === 'Buy' ? 'bid' : 'ask') : known?.side ?? 'bid';
        const price = d.price !== undefined ? num(d.price) : known?.price;
        if (price === undefined) continue;
        if (m.action === 'delete') {
          this.book.set(side, price, 0);
          this.ids.delete(key);
        } else {
          this.ids.set(key, { price, side });
          if (d.size !== undefined) this.book.set(side, price, this.base(num(d.size), price));
        }
        ts = Math.max(ts, Date.parse(String(d.timestamp ?? '')) || 0);
      }
      this.flushBook(ts || Date.now());
    }
  }
}

// ───────────────────────────────────── Phemex ─────────────────────────────────────

/** Phemex `trades_p` row [timestampNs, "Buy"|"Sell", priceRp, qtyRq] (side = taker, qty in base). */
export function parsePhemexTrade(row: unknown[]): ParsedTrade {
  return { ts: Math.floor(num(row[0]) / 1e6), price: num(row[2]), size: num(row[3]), side: row[1] === 'Buy' ? 'buy' : 'sell' };
}

export class PhemexFeed extends ExchangeFeed {
  readonly name = 'Phemex USDT-M';
  private seq = -1;
  constructor(readonly symbol = 'BTCUSDT', readonly rowSizeHint = 5) {
    super();
  }
  protected url(): string {
    return 'wss://ws.phemex.com';
  }
  protected subscribe(ws: WebSocket): void {
    this.seq = -1;
    ws.send(JSON.stringify({ id: 1, method: 'trade_p.subscribe', params: [this.symbol] }));
    ws.send(JSON.stringify({ id: 2, method: 'orderbook_p.subscribe', params: [this.symbol, true] }));
  }
  protected keepAlive(ws: WebSocket): void {
    ws.send(JSON.stringify({ id: 0, method: 'server.ping', params: [] })); // server drops clients silent for 30 s
  }
  protected handle(msg: unknown): void {
    const m = msg as Json;
    const err = m.error as { message?: string } | null | undefined;
    if (err) {
      this.emitStatus('error', `Phemex: ${err.message ?? 'request failed'}`);
      return;
    }
    if (m.symbol !== undefined && m.symbol !== this.symbol) return;
    if (Array.isArray(m.trades_p)) {
      if (m.type === 'snapshot') return; // backlog of recent prints
      // Newest first within a push → emit oldest first.
      for (const row of [...(m.trades_p as unknown[][])].reverse()) {
        const t = parsePhemexTrade(row);
        this.trade(t.ts, t.price, t.size, t.side);
      }
    } else if (m.orderbook_p) {
      const ob = m.orderbook_p as { asks?: string[][]; bids?: string[][] };
      const seq = num(m.sequence);
      if (m.type === 'snapshot') {
        this.book.clear();
      } else if (this.seq < 0 || seq <= this.seq) return; // no snapshot yet / stale or duplicate push
      this.seq = seq;
      for (const [p, q] of ob.bids ?? []) this.book.set('bid', num(p), num(q));
      for (const [p, q] of ob.asks ?? []) this.book.set('ask', num(p), num(q));
      this.flushBook(Math.floor(num(m.timestamp) / 1e6) || Date.now());
    }
  }
}

// ───────────────────────────────────── WhiteBIT ─────────────────────────────────────

/** WhiteBIT trade {id, time (s, fractional), price, amount (base), type "buy"|"sell" (taker)}. */
export function parseWhitebitTrade(d: Json): ParsedTrade & { id: number } {
  return { id: num(d.id), ts: Math.round(num(d.time) * 1000), price: num(d.price), size: num(d.amount), side: d.type === 'buy' ? 'buy' : 'sell' };
}

export class WhitebitFeed extends ExchangeFeed {
  readonly name = 'WhiteBIT';
  private lastUpdate = -1;
  private tradesPrimed = false;
  /** Local time of the trades subscription: prints in the first push older than this are backlog. */
  private subscribedAt = 0;
  private ws?: WebSocket;
  /** Depth resubscriptions after a broken update-id chain (diagnostics / tests). */
  resyncs = 0;
  constructor(readonly symbol = 'BTC_PERP', readonly rowSizeHint = 5) {
    super();
  }
  protected url(): string {
    return 'wss://api.whitebit.com/ws';
  }
  protected subscribe(ws: WebSocket): void {
    this.ws = ws;
    this.lastUpdate = -1;
    this.tradesPrimed = false;
    this.subscribedAt = Date.now();
    ws.send(JSON.stringify({ id: 1, method: 'trades_subscribe', params: [this.symbol] }));
    this.subscribeDepth(ws);
  }
  private subscribeDepth(ws: WebSocket): void {
    ws.send(JSON.stringify({ id: 2, method: 'depth_subscribe', params: [this.symbol, 100, '0', true] }));
  }
  protected keepAlive(ws: WebSocket): void {
    ws.send(JSON.stringify({ id: 0, method: 'ping', params: [] })); // idle connections are closed after ~60 s
  }
  protected handle(msg: unknown): void {
    const m = msg as { method?: string; params?: unknown[]; error?: { message?: string } | null };
    if (m.error) {
      this.emitStatus('error', `WhiteBIT: ${m.error.message ?? 'request failed'}`);
      return;
    }
    const p = m.params;
    if (!Array.isArray(p)) return;
    if (m.method === 'trades_update') {
      if (p[0] !== this.symbol || !Array.isArray(p[1])) return;
      // The first push after subscribing is normally the backlog of recent prints (newest first): only its prints
      // from before the subscription are dropped, so a first push that is already live flow is kept.
      const primed = this.tradesPrimed;
      this.tradesPrimed = true;
      for (const d of [...(p[1] as Json[])].reverse()) {
        const t = parseWhitebitTrade(d);
        if (!primed && t.ts < this.subscribedAt) continue;
        this.trade(t.ts, t.price, t.size, t.side);
      }
    } else if (m.method === 'depth_update') {
      if (p[2] !== undefined && p[2] !== this.symbol) return;
      const full = p[0] === true;
      const d = p[1] as { timestamp?: number; update_id?: number; past_update_id?: number; asks?: string[][]; bids?: string[][] };
      if (full) {
        this.book.clear();
        this.lastUpdate = d.update_id ?? 0;
      } else if (this.lastUpdate < 0) return; // waiting for the full snapshot
      else if (d.past_update_id !== undefined && d.past_update_id !== this.lastUpdate) {
        // Missed an update: drop the book and ask for a fresh snapshot.
        this.resyncs++;
        this.lastUpdate = -1;
        this.book.clear();
        if (this.ws && this.ws.readyState === WebSocket.OPEN) {
          this.ws.send(JSON.stringify({ id: 3, method: 'depth_unsubscribe', params: [] }));
          this.subscribeDepth(this.ws);
        }
        return;
      }
      if (d.update_id !== undefined) this.lastUpdate = d.update_id;
      for (const [px, q] of d.bids ?? []) this.book.set('bid', num(px), num(q));
      for (const [px, q] of d.asks ?? []) this.book.set('ask', num(px), num(q));
      this.flushBook(Math.round(num(d.timestamp) * 1000) || Date.now());
    }
  }
}
