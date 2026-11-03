import { BookLevel, Side } from '../core/types';
import { FeedBase, ReconnectingSocket } from './feed';

/**
 * Free public exchange feeds (no API key). Each adapter normalises to the platform's convention:
 * `Trade.side` = AGGRESSOR side and `size` in base units (coins), so footprints and delta are comparable
 * across venues. Aggressor semantics were checked live (buy-aggressor prints should trade at the ask):
 *  - OKX / Bitget / Kraken Futures / Deribit: documented as taker side.
 *  - Coinbase Advanced Trade `market_trades.side` is the MAKER side (verified: BUY prints at the bid) → inverted.
 *  - Hyperliquid `B`/`A` = taker buy/sell (verified, with noise from throttled book snapshots).
 */

/** Price-keyed local order book with throttled top-N snapshots. */
export class LocalBook {
  readonly bids = new Map<number, number>();
  readonly asks = new Map<number, number>();
  private last = 0;

  clear(): void {
    this.bids.clear();
    this.asks.clear();
  }

  set(side: 'bid' | 'ask', price: number, size: number): void {
    const m = side === 'bid' ? this.bids : this.asks;
    if (!(size > 0)) m.delete(price);
    else m.set(price, size);
  }

  /** Returns a snapshot at most every `everyMs` (exchange time). */
  snapshot(ts: number, levels = 400, everyMs = 100): { ts: number; bids: BookLevel[]; asks: BookLevel[] } | undefined {
    if (ts - this.last < everyMs) return undefined;
    this.last = ts;
    const bids = [...this.bids.entries()].sort((a, b) => b[0] - a[0]).slice(0, levels);
    const asks = [...this.asks.entries()].sort((a, b) => a[0] - b[0]).slice(0, levels);
    // Drop crossed levels left behind by missed deletes (keep the larger side).
    while (bids.length && asks.length && bids[0][0] >= asks[0][0]) {
      if (bids[0][1] < asks[0][1]) this.bids.delete(bids.shift()![0]);
      else this.asks.delete(asks.shift()![0]);
    }
    return { ts, bids, asks };
  }
}

export abstract class ExchangeFeed extends FeedBase {
  readonly hasDepth: boolean = true;
  protected readonly book = new LocalBook();
  private socket?: ReconnectingSocket;
  private ping?: ReturnType<typeof setInterval>;
  private running = false;
  /** Bumped on every start/stop so a prepare() from an earlier start cannot open a second socket. */
  private startGen = 0;
  /** Application-level keepalive period (only used when `keepAlive` is implemented). */
  protected keepAliveMs = 20_000;
  /** Silence watchdog: these venues push book updates / heartbeats continuously, so 90 s of nothing = dead socket. */
  protected idleMs: number | undefined = 90_000;

  protected abstract url(): string;
  protected abstract subscribe(ws: WebSocket): void;
  protected abstract handle(msg: unknown): void;
  /** Optional async setup (e.g. contract size lookup) before connecting. */
  protected async prepare(): Promise<void> {}
  protected keepAlive?(ws: WebSocket): void;

  start(): void {
    if (this.running) return;
    this.running = true;
    const gen = ++this.startGen;
    this.emitStatus('connecting');
    void this.prepare()
      .catch(() => undefined)
      .then(() => {
        // Stopped (or stopped and restarted) while prepare() was in flight — only the latest start may connect.
        if (!this.running || gen !== this.startGen) return;
        this.socket?.stop();
        this.socket = new ReconnectingSocket(() => this.url(), {
          onOpen: (ws) => {
            this.book.clear();
            this.subscribe(ws);
            clearInterval(this.ping);
            if (this.keepAlive) this.ping = setInterval(() => ws.readyState === WebSocket.OPEN && this.keepAlive!(ws), this.keepAliveMs);
          },
          onMessage: (m) => this.handle(m),
          onStatus: (s, d) => this.emitStatus(s, d),
          idleMs: this.idleMs,
        });
        this.socket.start();
      });
  }

  stop(): void {
    this.running = false;
    this.startGen++;
    clearInterval(this.ping);
    this.socket?.stop();
    this.socket = undefined;
    this.emitStatus('stopped');
  }

  /** Force a reconnect (venue maintenance notice etc.). */
  protected reconnect(): void {
    this.socket?.reconnect();
  }

  /** Sends a text frame on the current socket; false when not connected. */
  protected send(data: string): boolean {
    return this.socket?.send(data) ?? false;
  }

  /** Order-book resyncs after a broken sequence chain (diagnostics / tests). */
  resyncs = 0;

  /**
   * A missed / out-of-order depth message: the local book can no longer be trusted. Drops it, reports why and
   * asks the venue for a fresh snapshot (resubscribe), so stale levels never linger until the next reconnect.
   */
  protected resyncBook(why: string, resubscribe: () => void): void {
    this.resyncs++;
    this.book.clear();
    this.emitStatus('live', `order book ${why} — requesting a fresh snapshot`);
    resubscribe();
  }

  protected trade(ts: number, price: number, size: number, side: Side): void {
    if (Number.isFinite(price) && Number.isFinite(ts) && size > 0) this.emitTrade({ ts, price, size, side });
  }

  protected flushBook(ts: number): void {
    const s = this.book.snapshot(ts);
    if (s) this.emitBook(s);
  }
}

// ── OKX (perpetual swaps; sizes are contracts → × ctVal) ─────────────────────
/** Contract values of popular OKX USDT swaps — last-resort fallback when ctVal cannot be looked up. */
export const OKX_CTVAL: Record<string, number> = {
  BTC: 0.01, ETH: 0.1, SOL: 1, XRP: 100, DOGE: 1000, ADA: 100, BNB: 0.01, LTC: 1, LINK: 1, AVAX: 1, DOT: 1,
  TON: 1, SUI: 1, ARB: 10, OP: 1, PEPE: 10_000_000, SHIB: 1_000_000, TRX: 1000,
};

export class OkxFeed extends ExchangeFeed {
  readonly name = 'OKX Perpetual';
  private ctVal?: number;
  private ctTimer?: ReturnType<typeof setTimeout>;
  constructor(readonly symbol = 'BTC-USDT-SWAP', readonly rowSizeHint = 5) {
    super();
  }
  protected async prepare(): Promise<void> {
    // REST lookup (www.okx.com); bounded so a DNS stall cannot delay the socket. If it fails, the
    // contract value is read from the public WS `instruments` channel on the same socket instead.
    try {
      const r = await fetch(`https://www.okx.com/api/v5/public/instruments?instType=SWAP&instId=${this.symbol}`, { signal: AbortSignal.timeout(4000) });
      const j = (await r.json()) as { data?: Array<{ ctVal: string }> };
      const v = Number(j.data?.[0]?.ctVal);
      if (v > 0) this.ctVal = v;
    } catch {
      /* fall through to the WS lookup */
    }
  }
  protected url(): string {
    // Port 8443 sends notice 64010 "will be retired soon. Please migrate to port 443" (seen live 2026-10).
    return 'wss://ws.okx.com/ws/v5/public';
  }
  protected subscribe(ws: WebSocket): void {
    this.bookSeq = undefined;
    const data = () => ws.send(JSON.stringify({ op: 'subscribe', args: [{ channel: 'trades', instId: this.symbol }, { channel: 'books', instId: this.symbol }] }));
    if (this.ctVal !== undefined) return data();
    // Gate trades/books until sizes can be converted to coins.
    ws.send(JSON.stringify({ op: 'subscribe', args: [{ channel: 'instruments', instType: 'SWAP' }] }));
    clearTimeout(this.ctTimer);
    this.pendingData = () => {
      clearTimeout(this.ctTimer);
      this.pendingData = undefined;
      ws.send(JSON.stringify({ op: 'unsubscribe', args: [{ channel: 'instruments', instType: 'SWAP' }] }));
      data();
    };
    this.ctTimer = setTimeout(() => {
      if (this.ctVal === undefined) this.ctVal = OKX_CTVAL[this.symbol.split('-')[0]] ?? 1;
      this.pendingData?.();
    }, 5000);
  }
  private pendingData?: () => void;
  /** seqId of the last applied `books` message (undefined = waiting for a snapshot). */
  private bookSeq?: number;
  /** Contract value (coins per contract) once known; trade history uses the same conversion. */
  get contractValue(): number | undefined {
    return this.ctVal;
  }
  stop(): void {
    clearTimeout(this.ctTimer);
    super.stop();
  }
  protected keepAlive(ws: WebSocket): void {
    ws.send('ping');
  }
  protected handle(msg: unknown): void {
    const m = msg as { arg?: { channel: string }; action?: string; data?: Array<Record<string, unknown>> };
    if (!m.arg || !m.data) return;
    const ct = this.ctVal ?? 1;
    if (m.arg.channel === 'instruments') {
      const row = m.data.find((d) => d.instId === this.symbol);
      if (row && Number(row.ctVal) > 0) {
        this.ctVal = Number(row.ctVal);
        this.pendingData?.();
      }
    } else if (m.arg.channel === 'trades') {
      for (const t of m.data) this.trade(Number(t.ts), Number(t.px), Number(t.sz) * ct, t.side === 'buy' ? 'buy' : 'sell');
    } else if (m.arg.channel === 'books') {
      if (m.action === 'snapshot') this.book.clear();
      for (const d of m.data) {
        // OKX: every update's prevSeqId equals the previous message's seqId (snapshot prevSeqId = -1; a no-change
        // keepalive repeats seqId with prevSeqId = seqId; a sequence reset after maintenance keeps the chain).
        const seq = Number(d.seqId);
        const prev = Number(d.prevSeqId);
        if (d.seqId !== undefined && Number.isFinite(seq)) {
          if (m.action !== 'snapshot') {
            if (this.bookSeq === undefined) return; // waiting for the (re)subscribe snapshot
            if (d.prevSeqId !== undefined && prev !== this.bookSeq) {
              const why = `sequence gap (prevSeqId ${prev}, last seqId ${this.bookSeq})`;
              this.bookSeq = undefined;
              return this.resyncBook(why, () => {
                const arg = [{ channel: 'books', instId: this.symbol }];
                this.send(JSON.stringify({ op: 'unsubscribe', args: arg }));
                this.send(JSON.stringify({ op: 'subscribe', args: arg }));
              });
            }
          }
          this.bookSeq = seq;
        }
        for (const [p, s] of d.bids as string[][]) this.book.set('bid', Number(p), Number(s) * ct);
        for (const [p, s] of d.asks as string[][]) this.book.set('ask', Number(p), Number(s) * ct);
        this.flushBook(Number(d.ts));
      }
    }
  }
}

// ── Bitget (USDT-M futures) ───────────────────────────────────────────────────
export class BitgetFeed extends ExchangeFeed {
  readonly name = 'Bitget USDT-M';
  /** `seq` of the last applied `books` message (undefined = waiting for a snapshot). */
  private bookSeq?: number;
  constructor(readonly symbol = 'BTCUSDT', readonly rowSizeHint = 5) {
    super();
  }
  protected url(): string {
    return 'wss://ws.bitget.com/v2/ws/public';
  }
  protected subscribe(ws: WebSocket): void {
    this.bookSeq = undefined;
    const a = (channel: string) => ({ instType: 'USDT-FUTURES', channel, instId: this.symbol });
    ws.send(JSON.stringify({ op: 'subscribe', args: [a('trade'), a('books')] }));
  }
  protected keepAlive(ws: WebSocket): void {
    ws.send('ping');
  }
  protected handle(msg: unknown): void {
    const m = msg as { action?: string; arg?: { channel: string }; data?: Array<Record<string, unknown>> };
    if (!m.arg || !m.data) return;
    if (m.arg.channel === 'trade') {
      if (m.action === 'snapshot') return; // historical backlog, not live flow
      for (const t of m.data) this.trade(Number(t.ts), Number(t.price), Number(t.size), t.side === 'buy' ? 'buy' : 'sell');
    } else if (m.arg.channel === 'books') {
      if (m.action === 'snapshot') this.book.clear();
      for (const d of m.data) {
        // Bitget documents `seq` as increasing with every book change (not necessarily by 1); pushes that carry
        // `pseq` name the previous message's seq. Check: pseq must chain when present, else seq must increase.
        const seq = Number(d.seq);
        if (d.seq !== undefined && Number.isFinite(seq)) {
          if (m.action !== 'snapshot') {
            if (this.bookSeq === undefined) return; // waiting for the (re)subscribe snapshot
            const pseq = d.pseq === undefined ? NaN : Number(d.pseq);
            const broken = Number.isFinite(pseq) ? pseq !== this.bookSeq : seq <= this.bookSeq;
            if (broken) {
              const why = `sequence break (last seq ${this.bookSeq}, ${Number.isFinite(pseq) ? `pseq ${pseq}, ` : ''}seq ${seq})`;
              this.bookSeq = undefined;
              return this.resyncBook(why, () => {
                const arg = [{ instType: 'USDT-FUTURES', channel: 'books', instId: this.symbol }];
                this.send(JSON.stringify({ op: 'unsubscribe', args: arg }));
                this.send(JSON.stringify({ op: 'subscribe', args: arg }));
              });
            }
          }
          this.bookSeq = seq;
        }
        for (const [p, s] of d.bids as string[][]) this.book.set('bid', Number(p), Number(s));
        for (const [p, s] of d.asks as string[][]) this.book.set('ask', Number(p), Number(s));
        this.flushBook(Number(d.ts));
      }
    }
  }
}

// ── Coinbase Advanced Trade (spot; US-accessible) ─────────────────────────────
export class CoinbaseFeed extends ExchangeFeed {
  readonly name = 'Coinbase Spot';
  /** sequence_num of the last message on this connection (shared by every channel). */
  private lastSeq?: number;
  /** level2 was resubscribed after a gap: deltas are ignored until its snapshot arrives. */
  private awaitingSnapshot = false;
  constructor(readonly symbol = 'BTC-USD', readonly rowSizeHint = 5) {
    super();
  }
  protected url(): string {
    return 'wss://advanced-trade-ws.coinbase.com';
  }
  protected subscribe(ws: WebSocket): void {
    this.lastSeq = undefined;
    this.awaitingSnapshot = false;
    for (const channel of ['market_trades', 'level2', 'heartbeats'])
      ws.send(JSON.stringify({ type: 'subscribe', product_ids: [this.symbol], channel }));
  }
  protected handle(msg: unknown): void {
    const m = msg as { channel?: string; timestamp?: string; sequence_num?: number; events?: Array<Record<string, unknown>> };
    // Advanced Trade: sequence_num increases by exactly 1 per message on a connection, across all channels. A gap
    // means a dropped message (possibly a level2 delta), so the book is rebuilt from a fresh snapshot.
    if (typeof m.sequence_num === 'number') {
      const prev = this.lastSeq;
      this.lastSeq = m.sequence_num;
      if (prev !== undefined && m.sequence_num !== prev + 1 && !this.awaitingSnapshot) {
        this.awaitingSnapshot = true;
        this.resyncBook(`sequence gap (${prev} → ${m.sequence_num})`, () => {
          for (const type of ['unsubscribe', 'subscribe']) this.send(JSON.stringify({ type, product_ids: [this.symbol], channel: 'level2' }));
        });
      }
    }
    if (!m.events) return;
    if (m.channel === 'market_trades') {
      for (const ev of m.events) {
        if (ev.type !== 'update') continue; // skip the historical snapshot
        for (const t of ev.trades as Array<Record<string, string>>)
          // `side` is the maker side → aggressor is the opposite.
          this.trade(Date.parse(t.time), Number(t.price), Number(t.size), t.side === 'BUY' ? 'sell' : 'buy');
      }
    } else if (m.channel === 'l2_data') {
      for (const ev of m.events) {
        if (ev.type === 'snapshot') {
          this.book.clear();
          this.awaitingSnapshot = false;
        } else if (this.awaitingSnapshot) continue;
        for (const u of ev.updates as Array<Record<string, string>>)
          this.book.set(u.side === 'bid' ? 'bid' : 'ask', Number(u.price_level), Number(u.new_quantity));
      }
      this.flushBook(Date.parse(m.timestamp ?? '') || Date.now());
    }
  }
}

// ── Kraken Futures ────────────────────────────────────────────────────────────
/**
 * Kraken Futures inverse contracts (PI_ perpetuals, FI_ fixed maturities) are 1 USD each: `qty` is USD, not coins.
 * Linear PF_ / FF_ contracts already quote qty in the base currency.
 */
export function krakenInverse(symbol: string): boolean {
  return /^(PI|FI)_/i.test(symbol);
}

/** Kraken Futures trade types that are executed trades (assignment / termination are position transfers, not prints). */
const KRAKEN_TRADE_TYPES = new Set(['fill', 'liquidation', 'block']);

export class KrakenFuturesFeed extends ExchangeFeed {
  readonly name = 'Kraken Futures';
  /** `seq` of the last applied book message (undefined = waiting for book_snapshot). */
  private bookSeq?: number;
  constructor(readonly symbol = 'PF_XBTUSD', readonly rowSizeHint = 5) {
    super();
  }
  private get inverse(): boolean {
    return krakenInverse(this.symbol);
  }
  protected url(): string {
    return 'wss://futures.kraken.com/ws/v1';
  }
  protected subscribe(ws: WebSocket): void {
    this.bookSeq = undefined;
    for (const feed of ['trade', 'book']) ws.send(JSON.stringify({ event: 'subscribe', feed, product_ids: [this.symbol] }));
    ws.send(JSON.stringify({ event: 'subscribe', feed: 'heartbeat' }));
  }
  protected handle(msg: unknown): void {
    const m = msg as Record<string, unknown>;
    const coins = (qty: number, price: number) => (this.inverse ? qty / price : qty);
    switch (m.feed) {
      case 'trade':
        // Liquidations and block trades are real executions (the executions history returns them too).
        if (m.type === undefined || KRAKEN_TRADE_TYPES.has(m.type as string))
          this.trade(m.time as number, m.price as number, coins(m.qty as number, m.price as number), m.side === 'buy' ? 'buy' : 'sell');
        break;
      case 'book_snapshot':
        this.book.clear();
        this.bookSeq = typeof m.seq === 'number' ? m.seq : undefined;
        for (const l of m.bids as Array<{ price: number; qty: number }>) this.book.set('bid', l.price, coins(l.qty, l.price));
        for (const l of m.asks as Array<{ price: number; qty: number }>) this.book.set('ask', l.price, coins(l.qty, l.price));
        this.flushBook(m.timestamp as number);
        break;
      case 'book':
        // Book deltas carry the subscription's seq, one higher than the previous book message.
        if (typeof m.seq === 'number') {
          if (this.bookSeq === undefined) return; // waiting for book_snapshot
          if (m.seq !== this.bookSeq + 1) {
            const why = `sequence gap (${this.bookSeq} → ${m.seq})`;
            this.bookSeq = undefined;
            return this.resyncBook(why, () => {
              for (const event of ['unsubscribe', 'subscribe']) this.send(JSON.stringify({ event, feed: 'book', product_ids: [this.symbol] }));
            });
          }
          this.bookSeq = m.seq;
        }
        this.book.set(m.side === 'buy' ? 'bid' : 'ask', m.price as number, coins(m.qty as number, m.price as number));
        this.flushBook(m.timestamp as number);
        break;
    }
  }
}

// ── Deribit (BTC/ETH-PERPETUAL amounts are USD → converted to coins) ──────────
/**
 * BTC/ETH inverse futures (the perpetual and the dated contracts such as BTC-27DEC26) quote `amount` in USD;
 * size in coins = amount / price. USDC-margined linear ones (BTC_USDC-PERPETUAL) and options are in coins.
 */
export function deribitInverse(symbol: string): boolean {
  return /^(BTC|ETH)-(PERPETUAL|\d{1,2}[A-Z]{3}\d{2})$/.test(symbol);
}

export class DeribitFeed extends ExchangeFeed {
  readonly name = 'Deribit Perpetual';
  /** change_id of the last applied book notification (undefined = waiting for a snapshot). */
  private changeId?: number;
  constructor(readonly symbol = 'BTC-PERPETUAL', readonly rowSizeHint = 5) {
    super();
  }
  private get inverse(): boolean {
    return deribitInverse(this.symbol);
  }
  protected url(): string {
    return 'wss://www.deribit.com/ws/api/v2';
  }
  protected subscribe(ws: WebSocket): void {
    this.changeId = undefined;
    ws.send(
      JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'public/subscribe', params: { channels: [`trades.${this.symbol}.100ms`, `book.${this.symbol}.100ms`] } }),
    );
  }
  protected keepAlive(ws: WebSocket): void {
    ws.send(JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'public/test' }));
  }
  protected handle(msg: unknown): void {
    const p = (msg as { params?: { channel: string; data: unknown } }).params;
    if (!p) return;
    const coins = (amount: number, price: number) => (this.inverse ? amount / price : amount);
    if (p.channel.startsWith('trades.')) {
      for (const t of p.data as Array<{ timestamp: number; price: number; amount: number; direction: string }>)
        this.trade(t.timestamp, t.price, coins(t.amount, t.price), t.direction === 'buy' ? 'buy' : 'sell');
    } else if (p.channel.startsWith('book.')) {
      const d = p.data as { type: string; timestamp: number; change_id?: number; prev_change_id?: number; bids: Array<[string, number, number]>; asks: Array<[string, number, number]> };
      if (d.type === 'snapshot') this.book.clear();
      else {
        if (this.changeId === undefined) return; // waiting for the (re)subscribe snapshot
        // Deribit: every change's prev_change_id equals the change_id of the notification before it.
        if (typeof d.prev_change_id === 'number' && d.prev_change_id !== this.changeId) {
          const why = `sequence gap (prev_change_id ${d.prev_change_id}, last change_id ${this.changeId})`;
          this.changeId = undefined;
          return this.resyncBook(why, () => {
            const channels = [`book.${this.symbol}.100ms`];
            this.send(JSON.stringify({ jsonrpc: '2.0', id: 3, method: 'public/unsubscribe', params: { channels } }));
            this.send(JSON.stringify({ jsonrpc: '2.0', id: 4, method: 'public/subscribe', params: { channels } }));
          });
        }
      }
      if (typeof d.change_id === 'number') this.changeId = d.change_id;
      for (const [action, price, amount] of d.bids) this.book.set('bid', price, action === 'delete' ? 0 : coins(amount, price));
      for (const [action, price, amount] of d.asks) this.book.set('ask', price, action === 'delete' ? 0 : coins(amount, price));
      this.flushBook(d.timestamp);
    }
  }
}

/** Trade ids remembered for Hyperliquid's replay dedupe (a resubscribe replays far fewer than this). */
const HL_DEDUPE_MAX = 2000;

// ── Hyperliquid (on-chain perps; l2Book is a full top-20 snapshot each push) ──
export class HyperliquidFeed extends ExchangeFeed {
  readonly name: string = 'Hyperliquid';
  /** Recently emitted trade ids: a (re)subscribe replays recent prints, which must not be counted twice. */
  private readonly seen = new Set<string>();
  constructor(readonly symbol = 'BTC', readonly rowSizeHint = 5) {
    super();
  }
  protected url(): string {
    return 'wss://api.hyperliquid.xyz/ws';
  }
  protected subscribe(ws: WebSocket): void {
    ws.send(JSON.stringify({ method: 'subscribe', subscription: { type: 'trades', coin: this.symbol } }));
    ws.send(JSON.stringify({ method: 'subscribe', subscription: { type: 'l2Book', coin: this.symbol } }));
  }
  protected keepAlive(ws: WebSocket): void {
    ws.send(JSON.stringify({ method: 'ping' }));
  }
  protected handle(msg: unknown): void {
    const m = msg as { channel?: string; data?: unknown };
    if (m.channel === 'trades') {
      for (const t of m.data as Array<{ px: string; sz: string; side: string; time: number; tid?: number | string }>) {
        const key = t.tid !== undefined ? `#${t.tid}` : `${t.time}:${t.px}:${t.sz}:${t.side}`;
        if (this.seen.has(key)) continue;
        this.seen.add(key);
        // Bounded: a Set iterates in insertion order, so the oldest ids are evicted first.
        if (this.seen.size > HL_DEDUPE_MAX) this.seen.delete(this.seen.values().next().value as string);
        this.trade(t.time, Number(t.px), Number(t.sz), t.side === 'B' ? 'buy' : 'sell');
      }
    } else if (m.channel === 'l2Book') {
      const d = m.data as { time: number; levels: Array<Array<{ px: string; sz: string }>> };
      this.book.clear();
      for (const l of d.levels[0]) this.book.set('bid', Number(l.px), Number(l.sz));
      for (const l of d.levels[1]) this.book.set('ask', Number(l.px), Number(l.sz));
      this.flushBook(d.time);
    }
  }
}

/**
 * Oil & gas perpetuals on Hyperliquid's HIP-3 "xyz" market (WTI, Brent, Henry Hub and TTF gas, heating oil,
 * XLE, Chevron). Same public trades + l2Book streams as crypto, with real taker side; prices track the
 * underlying futures/spot via the market's oracle, so they are a free proxy, not the CME/ICE contract itself.
 */
export class EnergyFeed extends HyperliquidFeed {
  readonly name: string = 'Oil & Gas (Hyperliquid)';
}
