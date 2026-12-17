import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import bfxChecksumFrames from './fixtures/feeds/bitfinexBookChecksum.json';
import { BookSnapshot, PriceGrid, Trade } from '../src/core/types';
import { LocalBook } from '../src/feeds/exchanges';
import {
  BitfinexFeed,
  bitfinexChecksum,
  BitmexFeed,
  bitmexToBase,
  crc32Signed,
  parseBitfinexTrade,
  parseBitmexTrade,
  parsePhemexTrade,
  parseWhitebitTrade,
  PhemexFeed,
  WhitebitFeed,
} from '../src/feeds/moreCrypto';
import { fetchHistoryBars, hasHistory, parseBitfinexCandles, parseBitmexBuckets, parsePhemexKlines, parseWhitebitCandles } from '../src/feeds/history';
import { fetchTradeHistory, hasTradeHistory, parseBitfinexTrades, parseBitmexTrades, parsePhemexTrades, parseWhitebitTrades, RpcClient, tradeTimeResolutionMs } from '../src/feeds/tradeHistory';
import { clearSymbolCache, fallbackSymbols, fetchSymbols, parseBitfinexTickers, parseBitmexInstruments, parsePhemexTickers, parseWhitebitTickers } from '../src/feeds/symbols';
import { autoRowSize, createFeed, DEFAULT_SYMBOL, normalizeSymbol } from '../src/feeds/registry';
import { catalogEntry } from '../src/feeds/health';
import { feedTradeQuality } from '../src/ui/dataQuality';
import { toBinanceSymbol } from '../src/positioning/crowd';
import { PUBLIC_REST_HOSTS } from '../src/feeds/publicRest';

// ── Fake WebSocket (frames pushed by the test) ──────────────────────────────
class FakeWS {
  static readonly CONNECTING = 0;
  static readonly OPEN = 1;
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
}
const lastWs = () => FakeWS.all[FakeWS.all.length - 1];
const tick = () => new Promise((r) => setTimeout(r, 0));

/** Starts an ExchangeFeed on a fake socket (prepare() resolves asynchronously). */
async function run<F extends { start(): void; onTrade(cb: (t: Trade) => void): void; onBook(cb: (b: BookSnapshot) => void): void }>(feed: F) {
  FakeWS.all = [];
  vi.stubGlobal('WebSocket', FakeWS);
  const trades: Trade[] = [];
  const books: BookSnapshot[] = [];
  feed.onTrade((t) => trades.push(t));
  feed.onBook((b) => books.push(b));
  feed.start();
  await tick();
  const ws = lastWs();
  ws.open();
  return { ws, trades, books, book: (feed as unknown as { book: LocalBook }).book };
}
const sorted = (m: Map<number, number>) => [...m.entries()].sort((a, b) => a[0] - b[0]);

afterEach(() => {
  vi.unstubAllGlobals();
  vi.useRealTimers();
  clearSymbolCache();
});

// ─────────────────────────────── Bitfinex ───────────────────────────────
describe('Bitfinex feed', () => {
  it('amount sign is the taker side; size is |amount| in base', () => {
    expect(parseBitfinexTrade([2002521308, 1793359004086, -0.0002, 77586])).toEqual({ id: 2002521308, ts: 1793359004086, price: 77586, size: 0.0002, side: 'sell' });
    expect(parseBitfinexTrade([2002521306, 1793359000887, 0.00184157, 77608]).side).toBe('buy');
  });

  it('subscribes with checksums, skips the trade backlog and the tu repeat, emits te', async () => {
    const f = new BitfinexFeed('tBTCUSD');
    const { ws, trades } = await run(f);
    const sent = ws.sent.map((s) => JSON.parse(s));
    expect(sent[0]).toEqual({ event: 'conf', flags: 131072 });
    expect(sent.some((m) => m.channel === 'trades' && m.symbol === 'tBTCUSD')).toBe(true);
    expect(sent.some((m) => m.channel === 'book' && m.prec === 'P0' && m.len === '100')).toBe(true);
    ws.recv({ event: 'subscribed', channel: 'trades', chanId: 41, symbol: 'tBTCUSD' });
    ws.recv([41, [[1, 1793359129434, -0.0003, 77660]]]); // backlog snapshot
    ws.recv([41, 'hb']);
    ws.recv([41, 'te', [2, 1793359130000, 0.5, 77661]]);
    ws.recv([41, 'tu', [2, 1793359130000, 0.5, 77661]]);
    ws.recv([41, 'te', [3, 1793359130001, -0.25, 77659]]);
    expect(trades).toEqual([
      { ts: 1793359130000, price: 77661, size: 0.5, side: 'buy' },
      { ts: 1793359130001, price: 77659, size: 0.25, side: 'sell' },
    ]);
    f.stop();
  });

  it('book: snapshot, updates, count-0 deletes; recorded live frames match the CRC32 checksum', async () => {
    const f = new BitfinexFeed('tBTCUSD');
    const { ws, book, books } = await run(f);
    const frames = bfxChecksumFrames as unknown[];
    const chan = (frames[0] as { chanId: number }).chanId;
    for (const fr of frames) ws.recv(fr);
    expect(f.checksumErrors).toBe(0);
    expect(books.length).toBeGreaterThan(0);
    expect(book.bids.size).toBeGreaterThan(0);
    expect(book.asks.size).toBeGreaterThan(0);
    // Delete the best bid: next checksum differs → book is re-requested.
    const best = Math.max(...book.bids.keys());
    ws.recv([chan, [best, 0, 1]]);
    expect(book.bids.has(best)).toBe(false);
    const before = ws.sent.length;
    ws.recv([chan, 'cs', (frames[frames.length - 1] as unknown[])[2]]);
    expect(f.checksumErrors).toBe(1);
    const resent = ws.sent.slice(before).map((s) => JSON.parse(s));
    expect(resent).toContainEqual({ event: 'unsubscribe', chanId: chan });
    expect(resent.some((m) => m.event === 'subscribe' && m.channel === 'book')).toBe(true);
    f.stop();
  });

  it('crc32Signed / checksum string format', () => {
    expect(crc32Signed('123456789')).toBe(0xcbf43926 | 0);
    const bids = new Map([[100, 1.5], [99, 2]]);
    const asks = new Map([[101, 0.5]]);
    expect(bitfinexChecksum(bids, asks)).toBe(crc32Signed('100:1.5:101:-0.5:99:2'));
  });
});

// ─────────────────────────────── BitMEX ───────────────────────────────
describe('BitMEX feed', () => {
  it('XBTUSD is inverse: USD contracts / price; homeNotional wins when present', () => {
    expect(bitmexToBase(77600, 77600, { isInverse: true }, 'XBTUSD')).toBe(1);
    expect(bitmexToBase(77600, 77600, undefined, 'XBTUSD')).toBe(1); // symbol heuristic before the instrument arrives
    expect(bitmexToBase(2_000_000, 77600, { isInverse: false, underlyingToPositionMultiplier: 1_000_000 }, 'XBTUSDT')).toBe(2);
    const row = { timestamp: '2026-10-30T11:00:00.123Z', symbol: 'XBTUSD', side: 'Sell', size: 1000, price: 80000, homeNotional: 0.0125, trdMatchID: 'abc' };
    expect(parseBitmexTrade(row, undefined, 'XBTUSD')).toMatchObject({ id: 'abc', ts: Date.parse(row.timestamp), price: 80000, size: 0.0125, side: 'sell', contracts: 1000 });
    expect(parseBitmexTrade({ ...row, homeNotional: undefined, side: 'Buy' }, { isInverse: true }, 'XBTUSD')).toMatchObject({ size: 0.0125, side: 'buy' });
  });

  it('subscribes via the URL, skips the trade partial, converts the L2 book (id map for price-less updates)', async () => {
    const f = new BitmexFeed('XBTUSD');
    const { ws, trades, book } = await run(f);
    expect(ws.url).toBe('wss://ws.bitmex.com/realtime?subscribe=instrument:XBTUSD,trade:XBTUSD,orderBookL2:XBTUSD');
    ws.recv({ table: 'instrument', action: 'partial', data: [{ symbol: 'XBTUSD', isInverse: true, isQuanto: false, underlyingToPositionMultiplier: null }] });
    ws.recv({ table: 'trade', action: 'partial', data: [{ timestamp: '2026-10-30T10:59:00.000Z', side: 'Buy', size: 100, price: 80000, homeNotional: 0.00125 }] });
    ws.recv({ table: 'trade', action: 'insert', data: [{ timestamp: '2026-10-30T11:00:00.000Z', symbol: 'XBTUSD', side: 'Buy', size: 8000, price: 80000, homeNotional: 0.1, trdMatchID: 'x1' }] });
    expect(trades).toEqual([{ ts: Date.parse('2026-10-30T11:00:00.000Z'), price: 80000, size: 0.1, side: 'buy' }]);
    // Deltas before the partial are ignored.
    ws.recv({ table: 'orderBookL2', action: 'insert', data: [{ symbol: 'XBTUSD', id: 9, side: 'Buy', size: 1, price: 1 }] });
    expect(book.bids.size).toBe(0);
    ws.recv({
      table: 'orderBookL2',
      action: 'partial',
      data: [
        { symbol: 'XBTUSD', id: 1, side: 'Sell', size: 40000, price: 80000.5, timestamp: '2026-10-30T11:00:00.000Z' },
        { symbol: 'XBTUSD', id: 2, side: 'Buy', size: 80000, price: 80000, timestamp: '2026-10-30T11:00:00.000Z' },
      ],
    });
    expect(book.bids.get(80000)).toBe(1);
    ws.recv({ table: 'orderBookL2', action: 'update', data: [{ symbol: 'XBTUSD', id: 2, side: 'Buy', size: 160000 }] });
    expect(book.bids.get(80000)).toBe(2);
    ws.recv({ table: 'orderBookL2', action: 'delete', data: [{ symbol: 'XBTUSD', id: 1, side: 'Sell' }] });
    expect(book.asks.size).toBe(0);
    f.stop();
  });
});

// ─────────────────────────────── Phemex ───────────────────────────────
describe('Phemex feed', () => {
  it('trades_p: side = taker, qty in base, ns → ms', () => {
    expect(parsePhemexTrade([1793359007572397153, 'Buy', '77545', '0.034'])).toEqual({ ts: 1793359007572, price: 77545, size: 0.034, side: 'buy' });
    expect(parsePhemexTrade([1793358995580059421, 'Sell', '77564.7', '0.006']).side).toBe('sell');
  });

  it('skips the trade snapshot, emits incremental oldest first; book snapshot + sequenced increments', async () => {
    const f = new PhemexFeed('BTCUSDT');
    const { ws, trades, book } = await run(f);
    const sent = ws.sent.map((s) => JSON.parse(s));
    expect(sent).toContainEqual({ id: 1, method: 'trade_p.subscribe', params: ['BTCUSDT'] });
    expect(sent).toContainEqual({ id: 2, method: 'orderbook_p.subscribe', params: ['BTCUSDT', true] });
    ws.recv({ error: null, id: 1, result: { status: 'success' } });
    ws.recv({ sequence: 1, symbol: 'BTCUSDT', type: 'snapshot', trades_p: [[1793359163551756570, 'Buy', '77617.1', '0.028']] });
    ws.recv({ sequence: 2, symbol: 'BTCUSDT', type: 'incremental', trades_p: [[1793359170000000000, 'Sell', '77610', '0.5'], [1793359169000000000, 'Buy', '77611', '0.25']] });
    expect(trades).toEqual([
      { ts: 1793359169000, price: 77611, size: 0.25, side: 'buy' },
      { ts: 1793359170000, price: 77610, size: 0.5, side: 'sell' },
    ]);
    ws.recv({ depth: 0, orderbook_p: { asks: [['77617.1', '1.489']], bids: [] }, sequence: 50, symbol: 'BTCUSDT', timestamp: 1793359164345759310, type: 'incremental' }); // before snapshot
    expect(book.asks.size).toBe(0);
    ws.recv({ depth: 0, orderbook_p: { asks: [['77617.1', '1.489'], ['77617.2', '0.003']], bids: [['77610', '2']] }, sequence: 100, symbol: 'BTCUSDT', timestamp: 1793359164345759310, type: 'snapshot' });
    ws.recv({ depth: 0, orderbook_p: { asks: [['77617.2', '0']], bids: [['77609', '1']] }, sequence: 101, symbol: 'BTCUSDT', timestamp: 1793359164445759310, type: 'incremental' });
    ws.recv({ depth: 0, orderbook_p: { asks: [['77617.2', '9']], bids: [] }, sequence: 101, symbol: 'BTCUSDT', timestamp: 1793359164545759310, type: 'incremental' }); // duplicate seq
    expect(sorted(book.asks)).toEqual([[77617.1, 1.489]]);
    expect(sorted(book.bids)).toEqual([[77609, 1], [77610, 2]]);
    f.stop();
  });
});

// ─────────────────────────────── WhiteBIT ───────────────────────────────
describe('WhiteBIT feed', () => {
  it('type = taker side, amount in base, fractional seconds → ms', () => {
    expect(parseWhitebitTrade({ id: 24501917087, time: 1793359168.5740499, price: '77566.7', amount: '0.033', type: 'sell' })).toEqual({
      id: 24501917087,
      ts: 1793359168574,
      price: 77566.7,
      size: 0.033,
      side: 'sell',
    });
  });

  it('drops the backlog push, emits live prints oldest first; depth chain and resync on a gap', async () => {
    const f = new WhitebitFeed('BTC_PERP');
    const { ws, trades, book } = await run(f);
    const sent = ws.sent.map((s) => JSON.parse(s));
    expect(sent).toContainEqual({ id: 1, method: 'trades_subscribe', params: ['BTC_PERP'] });
    expect(sent).toContainEqual({ id: 2, method: 'depth_subscribe', params: ['BTC_PERP', 100, '0', true] });
    ws.recv({ method: 'trades_update', params: ['BTC_PERP', [{ id: 1, time: 1793358964.46, price: '77567', amount: '9.013', type: 'sell' }]] });
    ws.recv({ method: 'trades_update', params: ['BTC_PERP', [{ id: 3, time: 1793359200.5, price: '77600', amount: '0.2', type: 'sell' }, { id: 2, time: 1793359200.25, price: '77601', amount: '0.1', type: 'buy' }]] });
    expect(trades).toEqual([
      { ts: 1793359200250, price: 77601, size: 0.1, side: 'buy' },
      { ts: 1793359200500, price: 77600, size: 0.2, side: 'sell' },
    ]);
    ws.recv({ method: 'depth_update', params: [true, { timestamp: 1793359183.39, update_id: 10, asks: [['77580.1', '0.014']], bids: [['77580', '0.5']] }, 'BTC_PERP'] });
    ws.recv({ method: 'depth_update', params: [false, { timestamp: 1793359183.69, update_id: 11, past_update_id: 10, asks: [['77580.1', '0']], bids: [['77579', '1']] }, 'BTC_PERP'] });
    expect(book.asks.size).toBe(0);
    expect(sorted(book.bids)).toEqual([[77579, 1], [77580, 0.5]]);
    const before = ws.sent.length;
    ws.recv({ method: 'depth_update', params: [false, { timestamp: 1793359184, update_id: 15, past_update_id: 13, bids: [['1', '1']] }, 'BTC_PERP'] });
    expect(f.resyncs).toBe(1);
    expect(book.bids.size).toBe(0);
    expect(ws.sent.slice(before).map((s) => JSON.parse(s).method)).toEqual(['depth_unsubscribe', 'depth_subscribe']);
    ws.recv({ method: 'depth_update', params: [false, { update_id: 16, past_update_id: 15, bids: [['2', '1']] }, 'BTC_PERP'] }); // still waiting for the snapshot
    expect(book.bids.size).toBe(0);
    f.stop();
  });
});

// ─────────────────────────────── Candles ───────────────────────────────
describe('candle parsers', () => {
  it('Bitfinex [MTS, O, C, H, L, V]', () => {
    expect(parseBitfinexCandles([[1793358900000, 77719, 77608, 77719, 77576, 0.30303695]])).toEqual([{ t: 1793358900000, o: 77719, c: 77608, h: 77719, l: 77576, v: 0.30303695 }]);
  });
  it('BitMEX bucket timestamp is the close → open time; homeNotional volume', () => {
    const [k] = parseBitmexBuckets([{ timestamp: '2026-10-30T11:05:00.000Z', open: 1, high: 3, low: 0.5, close: 2, volume: 1000, homeNotional: 0.5, trades: 7 }], 300_000, 'XBTUSD');
    expect(k).toEqual({ t: Date.parse('2026-10-30T11:00:00.000Z'), o: 1, h: 3, l: 0.5, c: 2, v: 0.5, trades: 7 });
    expect(parseBitmexBuckets([{ timestamp: '2026-10-30T11:05:00.000Z', open: 80000, high: 80000, low: 80000, close: 80000, volume: 160000 }], 300_000, 'XBTUSD')[0].v).toBe(2);
  });
  it('Phemex [ts, interval, lastClose, O, H, L, C, vol, turnover]', () => {
    expect(parsePhemexKlines([[1793358600, 300, '77721.3', '77752', '77752', '77634.5', '77666.4', '3.864', '300137.4662', 'BTCUSDT']])).toEqual([
      { t: 1793358600000, o: 77752, h: 77752, l: 77634.5, c: 77666.4, v: 3.864 },
    ]);
  });
  it('WhiteBIT [t, O, C, H, L, vol(base), deal]', () => {
    expect(parseWhitebitCandles([[1793059200, '80145.64', '80205.11', '80205.11', '80133.05', '0.691884', '55477.14', 'BTC_USDT']])).toEqual([
      { t: 1793059200000, o: 80145.64, c: 80205.11, h: 80205.11, l: 80133.05, v: 0.691884 },
    ]);
  });
  it('every venue has a history source; Bitfinex history goes through REST with a socket fallback', async () => {
    for (const k of ['bitfinex', 'bitmex', 'phemex', 'whitebit']) expect(hasHistory(createFeed(k, '')!)).toBe(true);
    const now = Date.now();
    const rows = Array.from({ length: 5 }, (_, i) => [Math.floor(now / 300_000) * 300_000 - i * 300_000, 100, 101, 102, 99, 1]);
    const urls: string[] = [];
    vi.stubGlobal('fetch', async (u: string) => {
      urls.push(u);
      return new Response(JSON.stringify(rows), { status: 200, headers: { 'content-type': 'application/json' } });
    });
    const bars = await fetchHistoryBars(createFeed('bitfinex', 'tBTCUSD')!, 300_000, new PriceGrid(1), 5);
    expect(urls[0]).toContain('/v2/candles/trade%3A5m%3AtBTCUSD/hist?limit=5&sort=-1');
    expect(bars.map((b) => b.open)).toEqual([100, 100, 100, 100, 100]);
    expect(bars[0].start).toBeLessThan(bars[4].start);
  });
});

// ─────────────────────────────── Trade history ───────────────────────────────
describe('trade history', () => {
  it('parsers use the live feeds’ units and sides', () => {
    expect(parseBitfinexTrades([[5, 1000, -0.5, 100], [4, 999, 0.25, 101]])).toEqual([
      { ts: 1000, price: 100, size: 0.5, side: 'sell', id: '5', seq: 5 },
      { ts: 999, price: 101, size: 0.25, side: 'buy', id: '4', seq: 4 },
    ]);
    const bm = parseBitmexTrades([{ timestamp: '2026-10-30T11:00:00.000Z', side: 'Buy', size: 8000, price: 80000, trdMatchID: 'a' }], 'XBTUSD', 1000);
    expect(bm[0]).toMatchObject({ size: 0.1, side: 'buy', id: 'a', seq: -1000 });
    const ph = parsePhemexTrades([[2000000000, 'Sell', '10', '1'], [1000000000, 'Buy', '11', '2']]);
    expect(ph.map((t) => [t.ts, t.side, t.size])).toEqual([[2000, 'sell', 1], [1000, 'buy', 2]]);
    expect(ph[0].seq).toBeGreaterThan(ph[1].seq);
    expect(parseWhitebitTrades([{ id: 7, time: 1.5, price: '3', amount: '4', type: 'buy' }])).toEqual([{ ts: 1500, price: 3, size: 4, side: 'buy', id: '7', seq: 7 }]);
    for (const k of ['bitfinex', 'phemex', 'whitebit']) {
      expect(hasTradeHistory(createFeed(k, '')!)).toBe(true);
      expect(tradeTimeResolutionMs(createFeed(k, '')!)).toBe(1);
    }
  });

  it('Bitfinex pages backwards by `end` and dedupes the inclusive boundary', async () => {
    const now = 1_800_000_000_000;
    const since = now - 3_600_000;
    const all = Array.from({ length: 25_000 }, (_, i) => [i + 1, since + Math.floor(i * 140), i % 2 ? 0.1 : -0.1, 100 + (i % 5)]);
    const urls: string[] = [];
    const fetchFake = (async (u: string) => {
      urls.push(u);
      const q = new URL(u).searchParams;
      const end = Number(q.get('end'));
      const page = all.filter((r) => r[1] <= end && r[1] >= Number(q.get('start'))).sort((a, b) => b[0] - a[0]).slice(0, Number(q.get('limit')));
      return new Response(JSON.stringify(page), { status: 200 });
    }) as unknown as typeof fetch;
    const t = await fetchTradeHistory(createFeed('bitfinex', 'tBTCUSD')!, since, now, { fetch: fetchFake, deadlineMs: 20_000 });
    expect(urls.length).toBe(3);
    expect(t.length).toBe(25_000);
    expect(t[0].ts).toBe(since);
    expect(t.every((x, i) => i === 0 || x.ts >= t[i - 1].ts)).toBe(true);
  }, 20_000);

  it('BitMEX pages by offset inside [startTime, endTime]', async () => {
    const now = Date.parse('2026-10-30T12:00:00.000Z');
    const rows = Array.from({ length: 1500 }, (_, i) => ({ timestamp: new Date(now - i * 1000).toISOString(), side: i % 3 ? 'Buy' : 'Sell', size: 100, price: 80000, homeNotional: 0.00125, trdMatchID: `m${i}` }));
    const urls: string[] = [];
    const fetchFake = (async (u: string) => {
      urls.push(u);
      const start = Number(new URL(u).searchParams.get('start'));
      return new Response(JSON.stringify(rows.slice(start, start + 1000)), { status: 200 });
    }) as unknown as typeof fetch;
    const t = await fetchTradeHistory(createFeed('bitmex', 'XBTUSD')!, now - 3_600_000, now, { fetch: fetchFake, deadlineMs: 20_000 });
    expect(urls[0]).toContain('/api/v1/trade?symbol=XBTUSD&count=1000&reverse=true&startTime=');
    expect(urls.map((u) => new URL(u).searchParams.get('start'))).toEqual(['0', '1000', '2000']);
    expect(t.length).toBe(1500);
    expect(t[t.length - 1]).toEqual({ ts: now, price: 80000, size: 0.00125, side: 'sell' });
  }, 20_000);

  it('WhiteBIT trades_request over the socket RPC; Phemex from the trade_p snapshot', async () => {
    const calls: Array<Record<string, unknown>> = [];
    const rpc = (url: string): RpcClient => ({
      call: async (payload) => {
        calls.push({ url, ...payload });
        return { id: 1, result: [{ id: 2, time: 100.25, price: '10', amount: '1', type: 'sell' }, { id: 1, time: 100, price: '11', amount: '2', type: 'buy' }] };
      },
      close: () => undefined,
    });
    const wb = await fetchTradeHistory(createFeed('whitebit', 'BTC_USDT')!, 0, 200_000, { rpc });
    expect(calls[0]).toMatchObject({ url: 'wss://api.whitebit.com/ws', method: 'trades_request', params: ['BTC_USDT', 1000, 0] });
    expect(wb).toEqual([
      { ts: 100000, price: 11, size: 2, side: 'buy' },
      { ts: 100250, price: 10, size: 1, side: 'sell' },
    ]);

    FakeWS.all = [];
    vi.stubGlobal('WebSocket', FakeWS);
    const p = fetchTradeHistory(createFeed('phemex', 'BTCUSDT')!, 0, 10_000, {});
    await tick();
    const ws = lastWs();
    ws.open();
    expect(JSON.parse(ws.sent[0])).toMatchObject({ method: 'trade_p.subscribe', params: ['BTCUSDT'] });
    ws.recv({ error: null, id: 9, result: { status: 'success' } });
    ws.recv({ symbol: 'BTCUSDT', type: 'snapshot', trades_p: [[2_000_000_000, 'Sell', '10', '1'], [2_000_000_000, 'Sell', '10', '1'], [1_000_000_000, 'Buy', '11', '2']] });
    const ph = await p;
    expect(ph).toEqual([
      { ts: 1000, price: 11, size: 2, side: 'buy' },
      { ts: 2000, price: 10, size: 1, side: 'sell' },
      { ts: 2000, price: 10, size: 1, side: 'sell' }, // two prints in the same ns are both kept
    ]);
  });
});

// ─────────────────────────────── Symbols & wiring ───────────────────────────────
describe('symbol lists and wiring', () => {
  it('parses each venue’s tickers', () => {
    const bfx = parseBitfinexTickers([
      ['tBTCUSD', 77586, 3.5, 77601, 2.2, -2645, -0.03, 77602, 1124.15, 81999, 76518],
      ['tBTCF0:USTF0', 77600, 1, 77601, 1, 0, 0, 77600, 100, 0, 0],
      ['tDOGE:USD', 0.2, 1, 0.2, 1, 0, 0, 0.2, 1000, 0, 0],
      ['tETHBTC', 0.03, 1, 0.03, 1, 0, 0, 0.03, 10, 0, 0],
      ['fUSD', 0.0001, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15],
      ['tTESTBTC:TESTUSD', 1, 1, 1, 1, 0, 0, 1, 1, 0, 0],
    ]);
    expect(bfx.map((s) => [s.symbol, s.base, s.quote, s.market])).toEqual([
      ['tBTCUSD', 'BTC', 'USD', 'spot'],
      ['tBTCF0:USTF0', 'BTC', 'USDT', 'perp'],
      ['tDOGE:USD', 'DOGE', 'USD', 'spot'],
      ['tETHBTC', 'ETH', 'BTC', 'spot'],
    ]);
    expect(bfx[0].quoteVolume).toBeCloseTo(77602 * 1124.15);
    expect(bfx[3].quoteVolume).toBeUndefined();

    const bm = parseBitmexInstruments([
      { symbol: 'XBTUSD', rootSymbol: 'XBT', quoteCurrency: 'USD', state: 'Open', typ: 'FFWCSX', lastPrice: 80000, foreignNotional24h: 5e8 },
      { symbol: 'XBTZ26', rootSymbol: 'XBT', quoteCurrency: 'USD', state: 'Open', typ: 'FFCCSX', lastPrice: 81000, foreignNotional24h: 1e6 },
      { symbol: '.BXBT', rootSymbol: 'XBT', state: 'Unlisted', typ: 'MRCXXX' },
    ]);
    expect(bm.map((s) => [s.symbol, s.base, s.market])).toEqual([['XBTUSD', 'BTC', 'perp'], ['XBTZ26', 'BTC', 'futures']]);

    const ph = parsePhemexTickers({ result: [{ symbol: 'BTCUSDT', lastRp: '77600', turnoverRv: '1000' }, { symbol: 'PATHUSDT', lastRp: '13.7', turnoverRv: '10' }] });
    expect(ph.map((s) => [s.symbol, s.base, s.quote, s.last, s.quoteVolume])).toEqual([['BTCUSDT', 'BTC', 'USDT', 77600, 1000], ['PATHUSDT', 'PATH', 'USDT', 13.7, 10]]);

    const wb = parseWhitebitTickers({
      BTC_PERP: { last_price: '77600', quote_volume: '3771469', base_volume: '48', isFrozen: false },
      ETH_BTC: { last_price: '0.03', quote_volume: '5', base_volume: '160', isFrozen: false },
      OLD_USDT: { last_price: '1', quote_volume: '1', base_volume: '1', isFrozen: true },
    });
    expect(wb.map((s) => [s.symbol, s.base, s.quote, s.market, s.quoteVolume])).toEqual([['BTC_PERP', 'BTC', 'USDT', 'perp', 3771469], ['ETH_BTC', 'ETH', 'BTC', 'spot', undefined]]);
  });

  it('fetchSymbols uses the venue endpoints and falls back when blocked', async () => {
    const seen: string[] = [];
    const fetchFake = async (u: string) => {
      seen.push(u);
      if (u.includes('bitmex')) return new Response('blocked', { status: 403 });
      if (u.includes('phemex')) return new Response(JSON.stringify({ result: [{ symbol: 'ETHUSDT', lastRp: '2200', turnoverRv: '5' }, { symbol: 'BTCUSDT', lastRp: '77600', turnoverRv: '50' }] }));
      return new Response('{}');
    };
    const ph = await fetchSymbols('phemex', { fetch: fetchFake });
    expect(ph.fallback).toBe(false);
    expect(ph.symbols[0].symbol).toBe('BTCUSDT');
    const bm = await fetchSymbols('bitmex', { fetch: fetchFake });
    expect(bm.fallback).toBe(true);
    expect(bm.symbols[0].symbol).toBe('XBTUSD');
    expect(seen).toEqual(['https://api.phemex.com/md/v3/ticker/24hr/all', 'https://www.bitmex.com/api/v1/instrument/active']);
    expect(fallbackSymbols('bitfinex').map((s) => s.symbol)).toEqual(expect.arrayContaining(['tBTCUSD', 'tDOGE:USD', 'tBTCF0:USTF0']));
    expect(fallbackSymbols('whitebit')[0].symbol).toBe('BTC_PERP');
    expect(fallbackSymbols('phemex')[0].symbol).toBe('BTCUSDT');
  });

  it('registry, catalog, data quality, UI options, positioning symbol', () => {
    expect(DEFAULT_SYMBOL).toMatchObject({ bitfinex: 'tBTCUSD', bitmex: 'XBTUSD', phemex: 'BTCUSDT', whitebit: 'BTC_PERP' });
    expect(normalizeSymbol('bitfinex', 'tbtcf0:ustf0')).toBe('tBTCF0:USTF0');
    expect(normalizeSymbol('bitfinex', 'BTCUSD')).toBe('tBTCUSD');
    expect(normalizeSymbol('whitebit', 'eth_perp')).toBe('ETH_PERP');
    expect(normalizeSymbol('bitmex', 'xbtusd')).toBe('XBTUSD');
    expect(createFeed('bitfinex', '')).toBeInstanceOf(BitfinexFeed);
    expect(createFeed('bitmex', '')).toBeInstanceOf(BitmexFeed);
    expect(createFeed('phemex', 'ethusdt')).toMatchObject({ symbol: 'ETHUSDT', feedKind: 'phemex' });
    expect(createFeed('whitebit', '')).toBeInstanceOf(WhitebitFeed);
    expect(autoRowSize('bitmex', 'XBTUSD')).toBe(5);
    for (const k of ['bitfinex', 'phemex', 'whitebit']) {
      expect(catalogEntry(k)).toMatchObject({ group: 'crypto', depth: true, checkable: true });
      expect(feedTradeQuality(k)).toBe('real');
    }
    expect(catalogEntry('bitmex')).toBeUndefined(); // BitMEX refuses this location (CloudFront 403), so it is not offered
    const html = readFileSync(join(__dirname, '..', 'index.html'), 'utf8');
    const crypto = /<optgroup label="Free live crypto">([\s\S]*?)<\/optgroup>/.exec(html)![1];
    expect(crypto).not.toContain('value="bitmex"');
    for (const k of ['bitfinex', 'phemex', 'whitebit']) expect(crypto).toContain(`<option value="${k}">`);
    expect(toBinanceSymbol('tBTCUSD')).toBe('BTCUSDT');
    expect(toBinanceSymbol('tBTCF0:USTF0')).toBe('BTCUSDT');
    expect(toBinanceSymbol('tDOGE:USD')).toBe('DOGEUSDT');
    expect(toBinanceSymbol('XBTUSD')).toBe('BTCUSDT');
    expect(toBinanceSymbol('BTC_PERP')).toBe('BTCUSDT');
    expect(toBinanceSymbol('ETH_USDT')).toBe('ETHUSDT');
    expect(Object.keys(PUBLIC_REST_HOSTS).sort()).toEqual(['api-gateway.hz.vestmarkets.com', 'api-pub.bitfinex.com', 'api.huobi.pro', 'api.phemex.com', 'futures.kraken.com', 'query1.finance.yahoo.com', 'weltradecharts.com', 'whitebit.com', 'www.bitmex.com', 'www.cftc.gov', 'www.clanker.world']);
    const electron = readFileSync(join(__dirname, '..', 'electron', 'publicRest.cjs'), 'utf8');
    const vite = readFileSync(join(__dirname, '..', 'vite.config.ts'), 'utf8');
    for (const h of Object.keys(PUBLIC_REST_HOSTS)) {
      expect(electron).toContain(`'${h}'`);
      expect(vite).toContain(`'${h}'`);
    }
  });
});

describe('Bitget trade history', () => {
  it('parses fills-history rows (taker side, ms timestamps) and is offered for the Bitget feed', async () => {
    const { parseBitgetTrades } = await import('../src/feeds/tradeHistory');
    const rows = [
      { tradeId: '1500139566066843648', price: '76481.9', size: '0.0023', side: 'Buy', ts: '1793387064472', symbol: 'BTCUSDT' },
      { tradeId: '1500139565274120194', price: '76481.8', size: '0.0004', side: 'Sell', ts: '1793387064283', symbol: 'BTCUSDT' },
      { tradeId: '', price: '1', size: '1', side: 'Buy', ts: '1' },
    ];
    expect(parseBitgetTrades(rows)).toEqual([
      { id: '1500139566066843648', seq: 3, ts: 1793387064472, price: 76481.9, size: 0.0023, side: 'buy' },
      { id: '1500139565274120194', seq: 2, ts: 1793387064283, price: 76481.8, size: 0.0004, side: 'sell' },
    ]);
    expect(hasTradeHistory(createFeed('bitget', 'BTCUSDT')!)).toBe(true);
  });
});
