import { createRequire } from 'node:module';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { BookSnapshot, Trade } from '../src/core/types';
import { BINANCE_IDLE_MS, BINANCE_KEEPALIVE_MS, BinanceFuturesFeed } from '../src/feeds/binance';
import { BYBIT_IDLE_MS, BybitLinearFeed } from '../src/feeds/bybit';
import { BitgetFeed, CoinbaseFeed, DeribitFeed, deribitInverse, HyperliquidFeed, krakenInverse, KrakenFuturesFeed, LocalBook, OkxFeed } from '../src/feeds/exchanges';
import { FeedBase, ReconnectingSocket } from '../src/feeds/feed';
import { WhitebitFeed } from '../src/feeds/moreCrypto';
import { OANDA_MAX_POLL_FAILURES, OandaFeed } from '../src/feeds/oanda';
import { autoRowSize, normalizeSymbol } from '../src/feeds/registry';
import type { BrokerRequest, BrokerResponse, BrokerTransport } from '../src/exec/brokers/types';

const require = createRequire(import.meta.url);
const cx = require('../electron/ccxtFeeds.cjs');

class FakeWS {
  static readonly CONNECTING = 0;
  static readonly OPEN = 1;
  static readonly CLOSING = 2;
  static readonly CLOSED = 3;
  static all: FakeWS[] = [];
  readyState = 0;
  sent: string[] = [];
  onopen?: () => void;
  onmessage?: (ev: { data: string }) => void;
  onerror?: () => void;
  onclose?: () => void;
  constructor(readonly url: string) {
    FakeWS.all.push(this);
  }
  send(d: string): void {
    this.sent.push(d);
  }
  close(): void {
    if (this.readyState === 3) return;
    this.readyState = 3;
    this.onclose?.();
  }
  open(): void {
    this.readyState = 1;
    this.onopen?.();
  }
  recv(m: unknown): void {
    this.onmessage?.({ data: typeof m === 'string' ? m : JSON.stringify(m) });
  }
  json(): Array<Record<string, unknown>> {
    return this.sent.filter((s) => s.startsWith('{')).map((s) => JSON.parse(s));
  }
}
const lastWs = () => FakeWS.all[FakeWS.all.length - 1];
const tick = () => new Promise((r) => setTimeout(r, 0));

interface Started {
  start(): void;
  stop(): void;
  onTrade(cb: (t: Trade) => void): void;
  onBook(cb: (b: BookSnapshot) => void): void;
  onStatus(cb: (s: string, d?: string) => void): void;
}
async function run<F extends Started>(feed: F) {
  FakeWS.all = [];
  vi.stubGlobal('WebSocket', FakeWS);
  vi.stubGlobal('fetch', () => Promise.reject(new Error('no network in tests'))); // e.g. OKX ctVal lookup
  const trades: Trade[] = [];
  const books: BookSnapshot[] = [];
  const statuses: string[] = [];
  feed.onTrade((t) => trades.push(t));
  feed.onBook((b) => books.push(b));
  feed.onStatus((s, d) => statuses.push(`${s} ${d ?? ''}`));
  feed.start();
  await tick();
  await tick();
  const ws = lastWs();
  ws.open();
  return { ws, trades, books, statuses, book: (feed as unknown as { book: LocalBook }).book };
}
const sorted = (m: Map<number, number>) => [...m.entries()].sort((a, b) => a[0] - b[0]);

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

// ── 1. OANDA poll loop survives a rejected transport call ──────────────────────
describe('OANDA pricing poll resilience', () => {
  class FlakyTransport implements BrokerTransport {
    pricingCalls = 0;
    constructor(private readonly pricing: (n: number) => Promise<BrokerResponse>) {}
    async request(_b: string, r: BrokerRequest): Promise<BrokerResponse> {
      if (/\/instruments$/.test(r.path)) return { status: 200, body: JSON.stringify({ instruments: [{ name: 'EUR_USD', pipLocation: -4 }] }) };
      if (/\/candles$/.test(r.path)) return { status: 200, body: JSON.stringify({ candles: [] }) };
      return this.pricing(++this.pricingCalls);
    }
    open(): never {
      throw new Error('no sockets');
    }
    async settings() {
      return { environment: 'practice', accountId: '101-1', hasToken: true };
    }
  }
  const price = (sec: number): BrokerResponse => ({
    status: 200,
    body: JSON.stringify({ prices: [{ instrument: 'EUR_USD', time: `${1793368800 + sec}.000000000`, bids: [{ price: '1.08', liquidity: 1 }], asks: [{ price: '1.0801', liquidity: 1 }], status: 'tradeable' }] }),
  });

  it('a rejected IPC request reports reconnecting, keeps polling and recovers to live', async () => {
    vi.useFakeTimers();
    const t = new FlakyTransport(async (n) => {
      if (n === 2 || n === 3) throw new Error('IPC channel closed');
      return price(n);
    });
    const feed = new OandaFeed('EUR_USD', 0.0001, t, { pollMs: 1000 });
    const statuses: string[] = [];
    const trades: Trade[] = [];
    feed.onStatus((s, d) => statuses.push(`${s} ${d ?? ''}`));
    feed.onTrade((x) => trades.push(x));
    feed.start();
    await vi.advanceTimersByTimeAsync(10_000);
    feed.stop();
    expect(t.pricingCalls).toBeGreaterThanOrEqual(5); // polling never stopped
    expect(statuses.some((s) => /^reconnecting OANDA pricing: request failed \(IPC channel closed\)/.test(s))).toBe(true);
    const lastFail = statuses.map((s) => s.startsWith('reconnecting')).lastIndexOf(true);
    expect(statuses.slice(lastFail + 1).some((s) => s.startsWith('live'))).toBe(true);
    expect(trades.length).toBeGreaterThanOrEqual(3);
  });

  it('persistent failures escalate to a full reconnect instead of a silent stall', async () => {
    vi.useFakeTimers();
    const t = new FlakyTransport(async () => {
      throw new Error('boom');
    });
    const feed = new OandaFeed('EUR_USD', 0.0001, t, { pollMs: 1000 });
    const statuses: string[] = [];
    feed.onStatus((s, d) => statuses.push(`${s} ${d ?? ''}`));
    feed.start();
    await vi.advanceTimersByTimeAsync(OANDA_MAX_POLL_FAILURES * 2000 + 1000);
    feed.stop();
    expect(statuses.some((s) => /^reconnecting OANDA pricing: request failed \(boom\) — retry in/.test(s))).toBe(true);
  });
});

// ── 2. Silence watchdog on Binance and Bybit ──────────────────────────────────
describe('Binance / Bybit silence watchdog', () => {
  it('Binance: both sockets reconnect after 90 s of silence; the keepalive asks for a JSON reply', async () => {
    vi.useFakeTimers();
    FakeWS.all = [];
    vi.stubGlobal('WebSocket', FakeWS);
    vi.stubGlobal('fetch', () => new Promise(() => {})); // depth snapshot never answers
    const feed = new BinanceFuturesFeed('BTCUSDT');
    feed.start();
    const [trade, depth] = FakeWS.all;
    trade.open();
    depth.open();
    await vi.advanceTimersByTimeAsync(BINANCE_KEEPALIVE_MS + 10);
    expect(trade.json()).toContainEqual({ method: 'LIST_SUBSCRIPTIONS', id: 1 });
    expect(depth.json()).toContainEqual({ method: 'LIST_SUBSCRIPTIONS', id: 1 });
    // A reply resets the trade socket's watchdog; the depth socket stays silent.
    for (let i = 0; i < 4; i++) {
      await vi.advanceTimersByTimeAsync(25_000);
      trade.recv({ result: null, id: 1 });
    }
    expect(depth.readyState).toBe(FakeWS.CLOSED);
    expect(trade.readyState).toBe(FakeWS.OPEN);
    expect(BINANCE_IDLE_MS).toBeGreaterThanOrEqual(60_000);
    feed.stop();
  });

  it('Bybit: 90 s of silence reconnects; pong replies keep a quiet stream alive', async () => {
    vi.useFakeTimers();
    FakeWS.all = [];
    vi.stubGlobal('WebSocket', FakeWS);
    const feed = new BybitLinearFeed('BTCUSDT');
    feed.start();
    const ws = lastWs();
    ws.open();
    for (let i = 0; i < 6; i++) {
      await vi.advanceTimersByTimeAsync(20_000);
      ws.recv({ success: true, ret_msg: 'pong', op: 'ping' });
    }
    expect(ws.readyState).toBe(FakeWS.OPEN);
    await vi.advanceTimersByTimeAsync(BYBIT_IDLE_MS + 6000);
    expect(ws.readyState).toBe(FakeWS.CLOSED);
    feed.stop();
  });
});

// ── 3. Order-book sequence continuity ─────────────────────────────────────────
describe('order-book sequence validation', () => {
  it('OKX: prevSeqId must equal the last seqId; a gap clears the book and resubscribes books', async () => {
    const f = new OkxFeed('BTC-USDT-SWAP');
    (f as unknown as { ctVal: number }).ctVal = 1;
    const { ws, book, statuses } = await run(f);
    const books = (action: string, seqId: number, prevSeqId: number, bids: string[][]) => ws.recv({ arg: { channel: 'books', instId: 'BTC-USDT-SWAP' }, action, data: [{ bids, asks: [], ts: '1', seqId, prevSeqId }] });
    books('snapshot', 10, -1, [['100', '1']]);
    books('update', 11, 10, [['99', '2']]);
    books('update', 11, 11, []); // keepalive: same seqId
    expect(sorted(book.bids)).toEqual([[99, 2], [100, 1]]);
    const before = ws.sent.length;
    books('update', 15, 13, [['98', '1']]);
    expect(f.resyncs).toBe(1);
    expect(book.bids.size).toBe(0);
    expect(ws.json().slice(-2).map((m) => m.op)).toEqual(['unsubscribe', 'subscribe']);
    expect(ws.sent.length).toBe(before + 2);
    expect(statuses.at(-1)).toMatch(/order book sequence gap .*fresh snapshot/);
    books('update', 16, 15, [['97', '1']]); // ignored until the snapshot
    expect(book.bids.size).toBe(0);
    books('snapshot', 20, -1, [['100', '3']]);
    books('update', 21, 20, [['101', '1']]);
    expect(sorted(book.bids)).toEqual([[100, 3], [101, 1]]);
    f.stop();
  });

  it('Coinbase: a sequence_num gap resubscribes level2 and ignores deltas until its snapshot', async () => {
    const f = new CoinbaseFeed('BTC-USD');
    const { ws, book } = await run(f);
    const l2 = (seq: number, type: string, updates: Array<[string, string, string]>) =>
      ws.recv({ channel: 'l2_data', timestamp: '2026-10-30T14:00:00Z', sequence_num: seq, events: [{ type, product_id: 'BTC-USD', updates: updates.map(([side, price_level, new_quantity]) => ({ side, price_level, new_quantity })) }] });
    l2(0, 'snapshot', [['bid', '100', '1']]);
    l2(1, 'update', [['bid', '99', '1']]);
    ws.recv({ channel: 'heartbeats', sequence_num: 2, events: [{ current_time: 'x' }] });
    l2(3, 'update', [['bid', '98', '1']]);
    expect(book.bids.size).toBe(3);
    l2(5, 'update', [['bid', '97', '1']]); // 4 was lost
    expect(f.resyncs).toBe(1);
    expect(book.bids.size).toBe(0);
    expect(ws.json().slice(-2)).toEqual([
      { type: 'unsubscribe', product_ids: ['BTC-USD'], channel: 'level2' },
      { type: 'subscribe', product_ids: ['BTC-USD'], channel: 'level2' },
    ]);
    l2(6, 'update', [['bid', '96', '1']]);
    expect(book.bids.size).toBe(0);
    l2(7, 'snapshot', [['bid', '100', '2']]);
    l2(8, 'update', [['bid', '101', '1']]);
    expect(sorted(book.bids)).toEqual([[100, 2], [101, 1]]);
    expect(f.resyncs).toBe(1);
    f.stop();
  });

  it('Kraken Futures: book seq must step by 1 after book_snapshot', async () => {
    const f = new KrakenFuturesFeed('PF_XBTUSD');
    const { ws, book } = await run(f);
    ws.recv({ feed: 'book_snapshot', product_id: 'PF_XBTUSD', timestamp: 1, seq: 100, bids: [{ price: 100, qty: 1 }], asks: [] });
    ws.recv({ feed: 'book', product_id: 'PF_XBTUSD', side: 'buy', seq: 101, price: 99, qty: 2, timestamp: 2 });
    expect(sorted(book.bids)).toEqual([[99, 2], [100, 1]]);
    ws.recv({ feed: 'book', product_id: 'PF_XBTUSD', side: 'buy', seq: 103, price: 98, qty: 2, timestamp: 3 });
    expect(f.resyncs).toBe(1);
    expect(book.bids.size).toBe(0);
    expect(ws.json().slice(-2)).toEqual([
      { event: 'unsubscribe', feed: 'book', product_ids: ['PF_XBTUSD'] },
      { event: 'subscribe', feed: 'book', product_ids: ['PF_XBTUSD'] },
    ]);
    ws.recv({ feed: 'book', product_id: 'PF_XBTUSD', side: 'buy', seq: 104, price: 97, qty: 2, timestamp: 4 });
    expect(book.bids.size).toBe(0);
    f.stop();
  });

  it('Deribit: prev_change_id must equal the last change_id', async () => {
    const f = new DeribitFeed('BTC_USDC-PERPETUAL');
    const { ws, book } = await run(f);
    const n = (data: Record<string, unknown>) => ws.recv({ method: 'subscription', params: { channel: 'book.BTC_USDC-PERPETUAL.100ms', data: { timestamp: 1, bids: [], asks: [], ...data } } });
    n({ type: 'snapshot', change_id: 5, bids: [['new', 100, 1]] });
    n({ type: 'change', change_id: 6, prev_change_id: 5, bids: [['new', 99, 1]] });
    expect(book.bids.size).toBe(2);
    n({ type: 'change', change_id: 9, prev_change_id: 8, bids: [['new', 98, 1]] });
    expect(f.resyncs).toBe(1);
    expect(book.bids.size).toBe(0);
    expect(ws.json().slice(-2).map((m) => [m.method, (m.params as { channels: string[] }).channels])).toEqual([
      ['public/unsubscribe', ['book.BTC_USDC-PERPETUAL.100ms']],
      ['public/subscribe', ['book.BTC_USDC-PERPETUAL.100ms']],
    ]);
    n({ type: 'change', change_id: 10, prev_change_id: 9, bids: [['new', 97, 1]] });
    expect(book.bids.size).toBe(0);
    n({ type: 'snapshot', change_id: 20, bids: [['new', 100, 2]] });
    n({ type: 'change', change_id: 21, prev_change_id: 20, bids: [['new', 101, 1]] });
    expect(sorted(book.bids)).toEqual([[100, 2], [101, 1]]);
    f.stop();
  });

  it('Bitget: pseq chains when present, otherwise seq must increase', async () => {
    const f = new BitgetFeed('BTCUSDT');
    const { ws, book } = await run(f);
    const b = (action: string, d: Record<string, unknown>) => ws.recv({ action, arg: { instType: 'USDT-FUTURES', channel: 'books', instId: 'BTCUSDT' }, data: [{ bids: [], asks: [], ts: '1', ...d }] });
    b('snapshot', { seq: 100, bids: [['100', '1']] });
    b('update', { seq: 105, bids: [['99', '1']] }); // gaps in seq are allowed (not documented as +1)
    expect(book.bids.size).toBe(2);
    b('update', { seq: 104, bids: [['98', '1']] }); // backwards
    expect(f.resyncs).toBe(1);
    expect(book.bids.size).toBe(0);
    expect(ws.json().slice(-2).map((m) => m.op)).toEqual(['unsubscribe', 'subscribe']);
    b('snapshot', { seq: 200, bids: [['100', '1']] });
    b('update', { seq: 210, pseq: 200, bids: [['99', '1']] });
    b('update', { seq: 220, pseq: 215, bids: [['98', '1']] }); // pseq does not chain
    expect(f.resyncs).toBe(2);
    f.stop();
  });

  it('Bybit: deltas must step u by 1 (backwards always resyncs; routine skips fall back to monotonic)', async () => {
    const f = new BybitLinearFeed('BTCUSDT');
    const { ws, books } = await run(f);
    const ob = (type: string, u: number, b: string[][]) => ws.recv({ topic: 'orderbook.200.BTCUSDT', type, ts: u, data: { s: 'BTCUSDT', b, a: [], u } });
    ob('snapshot', 1, [['100', '1']]);
    ob('delta', 2, [['99', '1']]);
    expect(books.at(-1)!.bids).toEqual([[100, 1], [99, 1]]);
    ob('delta', 4, [['98', '1']]);
    expect(f.resyncs).toBe(1);
    expect(ws.json().slice(-2)).toEqual([
      { op: 'unsubscribe', args: ['orderbook.200.BTCUSDT'] },
      { op: 'subscribe', args: ['orderbook.200.BTCUSDT'] },
    ]);
    const n = books.length;
    ob('delta', 5, [['97', '1']]); // ignored until a snapshot
    expect(books.length).toBe(n);
    ob('snapshot', 10, [['100', '2']]);
    ob('delta', 9, [['101', '1']]);
    expect(f.resyncs).toBe(2);
    // Three forward skips in a minute (2→4 above, then these two) → only the backwards check remains.
    for (const base of [20, 30]) {
      ob('snapshot', base, [['100', '1']]);
      ob('delta', base + 5, []);
    }
    expect(f.resyncs).toBe(4);
    ob('snapshot', 40, [['100', '1']]);
    ob('delta', 45, [['99', '1']]); // tolerated now
    expect(f.resyncs).toBe(4);
    ob('delta', 44, []); // backwards still resyncs
    expect(f.resyncs).toBe(5);
    ob('snapshot', 50, [['100', '1']]);
    ob('delta', 52, [['99', '1']]);
    expect(books.at(-1)!.bids).toEqual([[100, 1], [99, 1]]);
    f.stop();
  });
});

// ── 4. Handler / subscriber isolation ─────────────────────────────────────────
describe('message handler isolation', () => {
  it('a throwing subscriber does not starve the others or drop the rest of the frame', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    const f = new BybitLinearFeed('BTCUSDT');
    let calls = 0;
    f.onTrade(() => {
      calls++;
      throw new Error('bad subscriber');
    });
    const { ws, trades } = await run(f);
    ws.recv({ topic: 'publicTrade.BTCUSDT', data: [{ T: 1, S: 'Buy', v: '1', p: '100' }, { T: 2, S: 'Sell', v: '2', p: '101' }] });
    expect(calls).toBe(2);
    expect(trades.map((t) => t.price)).toEqual([100, 101]);
    expect(console.error).toHaveBeenCalledTimes(1);
    f.stop();
  });

  it('a frame the handler cannot parse is dropped; later frames still arrive', () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    FakeWS.all = [];
    vi.stubGlobal('WebSocket', FakeWS);
    const got: unknown[] = [];
    const s = new ReconnectingSocket(() => 'wss://x', {
      onMessage: (m) => {
        if ((m as { bad?: boolean }).bad) throw new Error('malformed');
        got.push(m);
      },
      onStatus: () => {},
    });
    s.start();
    const ws = lastWs();
    ws.open();
    ws.recv({ bad: true });
    ws.recv({ bad: true });
    ws.recv({ ok: 1 });
    expect(got).toEqual([{ ok: 1 }]);
    expect(console.error).toHaveBeenCalledTimes(1);
    expect(ws.readyState).toBe(FakeWS.OPEN);
    s.stop();
  });

  it('FeedBase isolates status and book subscribers too', () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    class F extends FeedBase {
      readonly name = 'f';
      readonly symbol = 'X';
      readonly rowSizeHint = 1;
      readonly hasDepth = true;
      start(): void {
        this.emitStatus('live');
        this.emitBook({ ts: 1, bids: [], asks: [] });
      }
      stop(): void {}
    }
    const f = new F();
    const seen: string[] = [];
    f.onStatus(() => {
      throw new Error('x');
    });
    f.onStatus((s) => seen.push(s));
    f.onBook(() => {
      throw new Error('y');
    });
    f.onBook(() => seen.push('book'));
    expect(() => f.start()).not.toThrow();
    expect(seen).toEqual(['live', 'book']);
  });
});

// ── 5. Symbol normalisation / fallback row size ───────────────────────────────
describe('symbol normalisation', () => {
  it('Hyperliquid k-prefixed assets keep the lowercase k', () => {
    expect(normalizeSymbol('hyperliquid', 'kPEPE')).toBe('kPEPE');
    expect(normalizeSymbol('hyperliquid', 'kpepe')).toBe('kPEPE');
    expect(normalizeSymbol('hyperliquid', 'KSHIB')).toBe('kSHIB');
    expect(normalizeSymbol('hyperliquid', 'kBONK')).toBe('kBONK');
    expect(normalizeSymbol('hyperliquid', 'kas')).toBe('KAS');
    expect(normalizeSymbol('hyperliquid', 'btc')).toBe('BTC');
    expect(normalizeSymbol('hyperliquid', 'xyz:cl')).toBe('xyz:CL');
  });

  it('Bitfinex strips a leading t only when it is the prefix', () => {
    expect(normalizeSymbol('bitfinex', 'trxusd')).toBe('tTRXUSD');
    expect(normalizeSymbol('bitfinex', 'tonusd')).toBe('tTONUSD');
    expect(normalizeSymbol('bitfinex', 'tbtcusd')).toBe('tBTCUSD');
    expect(normalizeSymbol('bitfinex', 'tBTCUSD')).toBe('tBTCUSD');
    expect(normalizeSymbol('bitfinex', 'btcusd')).toBe('tBTCUSD');
    expect(normalizeSymbol('bitfinex', 'tbtcf0:ustf0')).toBe('tBTCF0:USTF0');
    expect(normalizeSymbol('bitfinex', 'tBTCF0:USTF0')).toBe('tBTCF0:USTF0');
  });

  it('fallback row: BTC/ETH defaults only when they are the base', () => {
    expect(autoRowSize('bitstamp', 'ethbtc')).toBe(0.00001);
    expect(autoRowSize('bitstamp', 'btcusd')).toBe(5);
    expect(autoRowSize('bitstamp', 'ethusd')).toBe(0.5);
    expect(autoRowSize('hyperliquid', 'BTC')).toBe(5);
    expect(autoRowSize('hyperliquid', 'ETH')).toBe(0.5);
    expect(autoRowSize('kraken', 'PF_XBTUSD')).toBe(5);
    expect(autoRowSize('bitfinex', 'tETHBTC')).toBe(0.00001);
    expect(autoRowSize('bitfinex', 'tBTCF0:USTF0')).toBe(5);
    expect(autoRowSize('bitstamp', 'solusd')).toBe(0.01);
  });
});

// ── 6. Inverse contracts in coins ─────────────────────────────────────────────
describe('inverse contract sizes', () => {
  it('CCXT: inverse markets divide contracts × contractSize (USD) by the price', () => {
    const inv = { contract: true, inverse: true, contractSize: 100 };
    expect(cx.isInverse(inv)).toBe(true);
    expect(cx.isInverse({ contract: true, inverse: false, contractSize: 0.001 })).toBe(false);
    expect(cx.wireTrade({ timestamp: 5, price: 50_000, amount: 10, side: 'buy' }, 100, true)).toEqual([5, 50_000, 0.02, 1]);
    expect(cx.wireBook({ timestamp: 9, bids: [[50_000, 5]], asks: [[50_010, 5]] }, 100, true)).toEqual({ ts: 9, bids: [[50_000, 0.01]], asks: [[50_010, 500 / 50_010]] });
    expect(cx.aggregateOhlcv([[0, 50_000, 50_000, 50_000, 50_000, 1000]], 60_000, 100, true)[0].v).toBeCloseTo(2);
    // Linear stays as before.
    expect(cx.wireTrade({ timestamp: 5, price: 50_000, amount: 10, side: 'sell' }, 0.001)).toEqual([5, 50_000, 0.01, -1]);
  });

  it('Deribit: dated BTC/ETH futures are inverse too; USDC linear and options are not', () => {
    expect(deribitInverse('BTC-PERPETUAL')).toBe(true);
    expect(deribitInverse('BTC-27DEC26')).toBe(true);
    expect(deribitInverse('ETH-3JAN27')).toBe(true);
    expect(deribitInverse('BTC_USDC-PERPETUAL')).toBe(false);
    expect(deribitInverse('BTC-27DEC26-100000-C')).toBe(false);
  });

  it('Deribit dated future: trade and book amounts are converted to coins', async () => {
    const f = new DeribitFeed('BTC-27DEC26');
    const { ws, trades, book } = await run(f);
    ws.recv({ params: { channel: 'trades.BTC-27DEC26.100ms', data: [{ timestamp: 1, price: 50_000, amount: 1000, direction: 'buy' }] } });
    ws.recv({ params: { channel: 'book.BTC-27DEC26.100ms', data: { type: 'snapshot', change_id: 1, timestamp: 1, bids: [['new', 50_000, 5000]], asks: [] } } });
    expect(trades[0].size).toBeCloseTo(0.02);
    expect(book.bids.get(50_000)).toBeCloseTo(0.1);
    f.stop();
  });

  it('Kraken Futures PI_/FI_ inverse contracts are converted to coins; PF_ stays', async () => {
    expect(krakenInverse('PI_XBTUSD')).toBe(true);
    expect(krakenInverse('FI_XBTUSD_261225')).toBe(true);
    expect(krakenInverse('PF_XBTUSD')).toBe(false);
    const f = new KrakenFuturesFeed('PI_XBTUSD');
    const { ws, trades, book } = await run(f);
    ws.recv({ feed: 'trade', product_id: 'PI_XBTUSD', type: 'fill', side: 'buy', price: 50_000, qty: 5000, time: 1 });
    ws.recv({ feed: 'book_snapshot', product_id: 'PI_XBTUSD', timestamp: 1, seq: 1, bids: [{ price: 50_000, qty: 10_000 }], asks: [] });
    expect(trades[0].size).toBeCloseTo(0.1);
    expect(book.bids.get(50_000)).toBeCloseTo(0.2);
    f.stop();
  });
});

// ── 7. Kraken Futures liquidation prints ──────────────────────────────────────
describe('Kraken Futures trade types', () => {
  it('keeps fill, liquidation and block prints; drops assignment / termination', async () => {
    const f = new KrakenFuturesFeed('PF_XBTUSD');
    const { ws, trades } = await run(f);
    for (const [type, price] of [['fill', 1], ['liquidation', 2], ['block', 3], ['assignment', 4], ['termination', 5]] as const)
      ws.recv({ feed: 'trade', product_id: 'PF_XBTUSD', type, side: 'sell', price, qty: 1, time: price });
    expect(trades.map((t) => t.price)).toEqual([1, 2, 3]);
    f.stop();
  });
});

// ── 8. Replay dedupe (Hyperliquid) / WhiteBIT first push ──────────────────────
describe('trade replay handling', () => {
  it('Hyperliquid: prints replayed on resubscribe are not emitted twice', async () => {
    const f = new HyperliquidFeed('BTC');
    const { ws, trades } = await run(f);
    const push = (w: FakeWS, tids: number[]) => w.recv({ channel: 'trades', data: tids.map((tid) => ({ coin: 'BTC', side: 'B', px: String(100 + tid), sz: '1', time: tid, tid })) });
    push(ws, [1, 2, 3]);
    ws.close(); // reconnect
    await new Promise((r) => setTimeout(r, 800));
    const ws2 = lastWs();
    expect(ws2).not.toBe(ws);
    ws2.open();
    push(ws2, [2, 3, 4]); // replay of 2,3 + one new
    expect(trades.map((t) => t.ts)).toEqual([1, 2, 3, 4]);
    f.stop();
  });

  it('WhiteBIT: a first push of prints after the subscription is kept, backlog prints are dropped', async () => {
    const now = Date.now() / 1000;
    const f = new WhitebitFeed('BTC_PERP');
    const { ws, trades } = await run(f);
    ws.recv({ method: 'trades_update', params: ['BTC_PERP', [{ id: 3, time: now + 2, price: '3', amount: '1', type: 'buy' }, { id: 2, time: now - 60, price: '2', amount: '1', type: 'buy' }, { id: 1, time: now - 120, price: '1', amount: '1', type: 'sell' }]] });
    expect(trades.map((t) => t.price)).toEqual([3]);
    ws.recv({ method: 'trades_update', params: ['BTC_PERP', [{ id: 4, time: now + 3, price: '4', amount: '1', type: 'buy' }]] });
    expect(trades.map((t) => t.price)).toEqual([3, 4]);
    f.stop();
  });
});
