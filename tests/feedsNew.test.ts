import { afterEach, describe, expect, it, vi } from 'vitest';
import recorded from './fixtures/feeds/recorded.json';
import { Trade, BookSnapshot } from '../src/core/types';
import { quoteRule, TickRule } from '../src/feeds/sideRules';
import { DerivFeed, derivRowSize, normalizeDerivSymbol, parseDerivError, parseDerivHistory, parseDerivTick } from '../src/feeds/deriv';
import { BitstampFeed, normalizeBitstampPair, parseBitstampTrade } from '../src/feeds/bitstamp';
import { FinnhubFeed, parseFinnhub } from '../src/feeds/finnhub';
import { ALPACA_RTH_KEY, AlpacaBook, AlpacaIexFeed, alpacaClass, alpacaSymbol, isUsRth, parseAlpaca, parseRfc3339Ms, QuoteSideClassifier } from '../src/feeds/alpaca';
import { alpacaBars } from '../src/feeds/history';
import { alpacaAssets, clearSymbolCache, fallbackSymbols, fetchSymbols, parseBitstamp, parseDerivActiveSymbols } from '../src/feeds/symbols';
import { aggressorStats, catalogEntry, checkFeed, FEED_CATALOG, probeHost } from '../src/feeds/health';
import { autoRowSize, createFeed, DEFAULT_SYMBOL, normalizeSymbol } from '../src/feeds/registry';
import { FeedStatus } from '../src/feeds/feed';

// ── Fake WebSocket so adapters can be driven with recorded frames ───────────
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
function useFakeWs(): void {
  FakeWS.all = [];
  vi.stubGlobal('WebSocket', FakeWS);
}
function collect(feed: { onTrade(cb: (t: Trade) => void): void; onBook(cb: (b: BookSnapshot) => void): void; onStatus(cb: (s: FeedStatus, d?: string) => void): void }) {
  const out = { trades: [] as Trade[], books: [] as BookSnapshot[], statuses: [] as Array<[FeedStatus, string | undefined]> };
  feed.onTrade((t) => out.trades.push(t));
  feed.onBook((b) => out.books.push(b));
  feed.onStatus((s, d) => out.statuses.push([s, d]));
  return out;
}
afterEach(() => {
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

// ── Side inference ──────────────────────────────────────────────────────────
describe('tick rule / quote rule', () => {
  it('tick rule: uptick buy, downtick sell, zero tick keeps last side', () => {
    const r = new TickRule();
    expect([10, 11, 11, 10.5, 10.5, 10.5, 12].map((p) => r.classify(p))).toEqual(['buy', 'buy', 'buy', 'sell', 'sell', 'sell', 'buy']);
    r.reset();
    expect(r.classify(5)).toBe('buy');
  });
  it('quote rule: at/above ask buy, at/below bid sell, inside → tick rule', () => {
    const t = new TickRule();
    expect(quoteRule(100.05, 100, 100.05, t)).toBe('buy');
    expect(quoteRule(100, 100, 100.05, t)).toBe('sell');
    expect(quoteRule(100.1, 100, 100.05, t)).toBe('buy'); // through the ask
    expect(quoteRule(100.02, 100, 100.05, t)).toBe('sell'); // inside: downtick from 100.1
    expect(quoteRule(100.03, 100, 100.05, t)).toBe('buy'); // inside: uptick
    expect(quoteRule(100.03, undefined, undefined, t)).toBe('buy'); // no quote: zero tick keeps buy
    expect(quoteRule(99, 101, 100, t)).toBe('sell'); // crossed/invalid quote → tick rule (downtick)
  });
  it('QuoteSideClassifier uses the last quote', () => {
    const c = new QuoteSideClassifier();
    expect(c.classify(10)).toBe('buy');
    c.quote(9.99, 10.01);
    expect(c.classify(9.99)).toBe('sell');
    expect(c.classify(10.01)).toBe('buy');
  });
});

// ── Deriv ───────────────────────────────────────────────────────────────────
describe('Deriv', () => {
  const d = recorded.deriv;
  it('parses recorded tick, history, error frames', () => {
    expect(parseDerivTick(d.ticks[0])).toEqual({ ts: 1793305832000, price: 566.93, symbol: 'R_100', bid: 566.83, ask: 567.03 });
    expect(parseDerivTick(d.history)).toBeUndefined();
    expect(parseDerivTick(d.ping)).toBeUndefined();
    const h = parseDerivHistory(d.history);
    expect(h).toHaveLength(5);
    expect(h[0]).toEqual({ ts: 1793305824000, price: 567.26 });
    expect(h.every((x, i) => i === 0 || x.ts > h[i - 1].ts)).toBe(true);
    expect(parseDerivHistory(d.ticks[0])).toEqual([]);
    expect(parseDerivError({ echo_req: { ticks: 'NOPE' }, error: { code: 'InvalidSymbol', message: 'Invalid symbol.' }, msg_type: 'ticks' })).toBe('InvalidSymbol: Invalid symbol.');
    expect(parseDerivError(d.ticks[0])).toBeUndefined();
  });
  it('normalises case-sensitive symbols', () => {
    expect(normalizeDerivSymbol('FRXEURUSD')).toBe('frxEURUSD');
    expect(normalizeDerivSymbol('crybtcusd')).toBe('cryBTCUSD');
    expect(normalizeDerivSymbol('STPRNG2')).toBe('stpRNG2');
    expect(normalizeDerivSymbol('r_100')).toBe('R_100');
    expect(normalizeDerivSymbol('1hz100v')).toBe('1HZ100V');
  });
  it('parses active_symbols (public-gateway field names) incl. pip and activity', () => {
    const s = parseDerivActiveSymbols(d.active_symbols as Record<string, unknown>);
    expect(s.map((x) => x.symbol)).toContain('frxEURUSD');
    const eur = s.find((x) => x.symbol === 'frxEURUSD')!;
    expect(eur).toMatchObject({ base: 'EURUSD', quote: 'USD', market: 'forex', pip: 0.00001 });
    expect(s.find((x) => x.symbol === 'R_100')).toMatchObject({ market: 'synthetic_index', pip: 0.01 });
    expect(s.find((x) => x.symbol === '1HZ100V')!.name).toBe('Volatility 100 (1s) Index');
    expect(s.every((x) => (x.activity ?? 0) > 0)).toBe(true);
    // legacy v3 field names
    expect(parseDerivActiveSymbols({ active_symbols: [{ symbol: 'R_50', display_name: 'Volatility 50 Index', pip: 0.0001, market: 'synthetic_index' }] })[0]).toMatchObject({ symbol: 'R_50', name: 'Volatility 50 Index' });
    expect(parseDerivActiveSymbols({ active_symbols: [{ underlying_symbol: 'X', is_trading_suspended: 1 }] })).toEqual([]);
  });
  it('row size from pip', () => {
    expect(derivRowSize('frxEURUSD', 0.00001)).toBe(0.0001);
    expect(derivRowSize('R_100', 0.01)).toBe(0.1);
    expect(derivRowSize('frxUSDJPY')).toBe(0.01);
  });
  it('feed: backfill + live in one subscription, tick volume, tick-rule side, dedupe, ping', () => {
    vi.useFakeTimers();
    useFakeWs();
    const f = new DerivFeed('r_100');
    const out = collect(f);
    f.start();
    const ws = lastWs();
    expect(ws.url).toBe('wss://api.derivws.com/trading/v1/options/ws/public');
    ws.open();
    expect(JSON.parse(ws.sent[0])).toMatchObject({ ticks_history: 'R_100', style: 'ticks', count: 1000, end: 'latest', subscribe: 1 });
    ws.recv(d.history); // 567.26, 567.12, 566.91, 566.88, 566.93
    ws.recv(d.ticks[0]); // epoch 1793305832 = last history time → duplicate, dropped
    ws.recv({ msg_type: 'tick', tick: { epoch: 1793305834, quote: 566.59, symbol: 'R_100' } });
    expect(out.trades.map((t) => t.price)).toEqual([567.26, 567.12, 566.91, 566.88, 566.93, 566.59]);
    expect(out.trades.map((t) => t.side)).toEqual(['buy', 'sell', 'sell', 'sell', 'buy', 'sell']);
    expect(out.trades.every((t) => t.size === 1)).toBe(true);
    expect(out.books).toHaveLength(0);
    expect(f.hasDepth).toBe(false);
    vi.advanceTimersByTime(30_000);
    expect(ws.sent).toContain('{"ping":1}');
    // Market closed: not an error — history without a subscription, then a fresh subscription later.
    const sentBefore = ws.sent.length;
    ws.recv({ msg_type: 'ticks', error: { code: 'MarketIsClosed', message: 'This market is presently closed.' } });
    expect(out.statuses.at(-1)).toEqual(['closed', 'Market closed · showing the last session']);
    const histOnly = JSON.parse(ws.sent[sentBefore]);
    expect(histOnly).toMatchObject({ ticks_history: 'R_100', style: 'ticks', end: 'latest' });
    expect(histOnly.subscribe).toBeUndefined();
    for (let k = 0; k < 20; k++) {
      vi.advanceTimersByTime(30_000);
      ws.recv({ msg_type: 'ping', ping: 'pong' }); // the gateway answers pings, so the idle watchdog stays quiet
    }
    expect(ws.sent.slice(sentBefore + 1).filter((m) => m !== '{"ping":1}').map((m) => JSON.parse(m)).some((m) => m.subscribe === 1)).toBe(true);
    // Real errors are still errors.
    ws.recv({ msg_type: 'ticks', error: { code: 'InvalidSymbol', message: 'Invalid symbol.' } });
    expect(out.statuses.at(-1)).toEqual(['error', 'InvalidSymbol: Invalid symbol.']);
    f.stop();
  });
  it('legacy endpoint with configurable app_id', () => {
    useFakeWs();
    const f = new DerivFeed('R_100', 0.1, { appId: 1089 });
    f.start();
    expect(lastWs().url).toBe('wss://ws.derivws.com/websockets/v3?app_id=1089');
    f.stop();
  });
});

// ── Bitstamp ────────────────────────────────────────────────────────────────
describe('Bitstamp', () => {
  const b = recorded.bitstamp;
  it('parses recorded trades: type 0 buy / 1 sell aggressor, µs timestamps', () => {
    const t = b.trades.map((m) => parseBitstampTrade(m)!);
    expect(t[0]).toEqual({ ts: 1793305785327, price: 80312.6, size: 0.002, side: 'sell' });
    expect(t[3]).toEqual({ ts: 1793305789425, price: 80311.84, size: 0.03177042, side: 'buy' });
    expect(parseBitstampTrade(b.subscribed)).toBeUndefined();
    expect(parseBitstampTrade(b.order_book)).toBeUndefined();
  });
  it('pair normalisation', () => {
    expect(normalizeBitstampPair('BTC/USD')).toBe('btcusd');
    expect(normalizeBitstampPair('ETH-EUR')).toBe('etheur');
  });
  it('parses trading-pairs-info + ticker; drops disabled pairs', () => {
    const s = parseBitstamp(b.pairs, b.ticker);
    expect(s.map((x) => x.symbol)).not.toContain('zzzusd');
    expect(s.find((x) => x.symbol === 'btcusd')).toMatchObject({ base: 'BTC', quote: 'USD', last: 80350.8 });
    expect(s.find((x) => x.symbol === 'btcusd')!.quoteVolume).toBeCloseTo(80350.8 * 1276.09749473, 0);
    expect(parseBitstamp(b.pairs).find((x) => x.symbol === 'ethusd')!.last).toBeUndefined();
  });
  it('feed: subscribes, emits trades and full top-100 book, heartbeat, request_reconnect', async () => {
    vi.useFakeTimers();
    useFakeWs();
    const f = new BitstampFeed('BTC/USD', 5);
    const out = collect(f);
    f.start();
    await vi.runOnlyPendingTimersAsync(); // prepare() microtask
    const ws = lastWs();
    expect(ws.url).toBe('wss://ws.bitstamp.net');
    ws.open();
    expect(ws.sent.map((s) => JSON.parse(s).data.channel)).toEqual(['live_trades_btcusd', 'order_book_btcusd']);
    ws.recv(b.subscribed);
    ws.recv(b.order_book);
    for (const m of b.trades) ws.recv(m);
    expect(out.trades.map((t) => t.side)).toEqual(['sell', 'sell', 'sell', 'buy']);
    expect(out.books).toHaveLength(1);
    expect(out.books[0].bids[0]).toEqual([80312.19, 1.49793893]);
    expect(out.books[0].ts).toBe(1793305784868);
    expect(out.books[0].bids[0][0]).toBeLessThan(out.books[0].asks[0][0]);
    vi.advanceTimersByTime(20_000);
    expect(ws.sent).toContain('{"event":"bts:heartbeat"}');
    ws.recv({ event: 'bts:request_reconnect', channel: '', data: '' });
    expect(out.statuses.some(([s]) => s === 'reconnecting')).toBe(true);
    f.stop();
  });
});

// ── Finnhub ─────────────────────────────────────────────────────────────────
describe('Finnhub', () => {
  // Documented sample shape (finnhub.io/docs/api/websocket-trades); keyed data cannot be recorded here.
  const sample = { type: 'trade', data: [{ p: 227.31, s: 'AAPL', t: 1730212345200, v: 100 }, { p: 227.3, s: 'AAPL', t: 1730212345123, v: 0 }, { p: 1.1, s: 'OANDA:EUR_USD', t: 1, v: 0 }] };
  it('parses, filters symbol, sorts, v=0 → tick volume 1', () => {
    expect(parseFinnhub(sample, 'AAPL')).toEqual([
      { symbol: 'AAPL', ts: 1730212345123, price: 227.3, size: 1 },
      { symbol: 'AAPL', ts: 1730212345200, price: 227.31, size: 100 },
    ]);
    expect(parseFinnhub({ type: 'ping' })).toEqual([]);
  });
  it('feed: no key → error without connecting; with key → subscribe + tick-rule sides', () => {
    useFakeWs();
    const none = new FinnhubFeed('AAPL', '');
    const o1 = collect(none);
    none.start();
    expect(FakeWS.all).toHaveLength(0);
    expect(o1.statuses[0][0]).toBe('error');

    const f = new FinnhubFeed('aapl', 'k-123');
    const out = collect(f);
    f.start();
    const ws = lastWs();
    expect(ws.url).toBe('wss://ws.finnhub.io?token=k-123');
    ws.open();
    expect(JSON.parse(ws.sent[0])).toEqual({ type: 'subscribe', symbol: 'AAPL' });
    ws.recv(sample);
    ws.recv({ type: 'trade', data: [{ p: 227.2, s: 'AAPL', t: 1730212346000, v: 5 }] });
    expect(out.trades.map((t) => [t.price, t.size, t.side])).toEqual([
      [227.3, 1, 'buy'],
      [227.31, 100, 'buy'],
      [227.2, 5, 'sell'],
    ]);
    f.stop();
  });
  it('stops retrying after repeated handshake failures (bad key)', () => {
    vi.useFakeTimers();
    useFakeWs();
    const f = new FinnhubFeed('AAPL', 'bad');
    const out = collect(f);
    f.start();
    for (let i = 0; i < 6; i++) {
      lastWs().onerror?.();
      lastWs().close();
      vi.advanceTimersByTime(60_000);
    }
    expect(out.statuses.at(-1)?.[0]).toBe('error');
    expect(FakeWS.all.length).toBeLessThanOrEqual(5);
  });
});

// ── Alpaca ──────────────────────────────────────────────────────────────────
describe('Alpaca IEX', () => {
  // Trade/quote bodies: documented shapes (docs.alpaca.markets/docs/real-time-stock-pricing-data).
  const q = { T: 'q', S: 'AAPL', bx: 'V', bp: 227.3, bs: 2, ax: 'V', ap: 227.33, as: 1, t: '2026-10-29T14:30:00.100000000Z', c: ['R'], z: 'C' };
  const tr = (p: number, t: string) => ({ T: 't', S: 'AAPL', i: 1, x: 'V', p, s: 100, t, c: ['@'], z: 'C' });
  it('parses recorded control frames and documented data frames', () => {
    expect(parseAlpaca([recorded.alpaca.connected][0])).toEqual([{ kind: 'control', msg: 'connected' }]);
    expect(parseAlpaca(recorded.alpaca.authFailed)).toEqual([{ kind: 'error', code: 402, msg: 'auth failed' }]);
    expect(parseAlpaca([q])[0]).toEqual({ kind: 'quote', symbol: 'AAPL', ts: Date.UTC(2026, 9, 29, 14, 30, 0, 100), bid: 227.3, bidSize: 2, ask: 227.33, askSize: 1 });
    expect(parseAlpaca({ not: 'array' })).toEqual([]);
  });
  it('RFC3339 with nanoseconds → ms', () => {
    expect(parseRfc3339Ms('2021-02-22T15:51:44.208123456Z')).toBe(Date.UTC(2021, 1, 22, 15, 51, 44, 208));
    expect(parseRfc3339Ms('2021-02-22T15:51:44Z')).toBe(Date.UTC(2021, 1, 22, 15, 51, 44));
  });
  it('feed: connected → auth → subscribe; quote rule sides; top-of-book', () => {
    useFakeWs();
    const f = new AlpacaIexFeed('aapl', 'KEY', 'SECRET');
    const out = collect(f);
    f.start();
    const ws = lastWs();
    expect(ws.url).toBe('wss://stream.data.alpaca.markets/v2/iex');
    ws.open();
    ws.recv(recorded.alpaca.connected);
    expect(JSON.parse(ws.sent[0])).toEqual({ action: 'auth', key: 'KEY', secret: 'SECRET' });
    ws.recv([{ T: 'success', msg: 'authenticated' }]);
    expect(JSON.parse(ws.sent[1])).toEqual({ action: 'subscribe', trades: ['AAPL'], quotes: ['AAPL'] });
    ws.recv([{ T: 'subscription', trades: ['AAPL'], quotes: ['AAPL'] }]);
    expect(out.statuses.at(-1)?.[0]).toBe('live');
    ws.recv([q, tr(227.33, '2026-10-29T14:30:00.2Z'), tr(227.3, '2026-10-29T14:30:00.3Z'), tr(227.31, '2026-10-29T14:30:00.4Z')]);
    expect(out.trades.map((t) => t.side)).toEqual(['buy', 'sell', 'buy']); // ask, bid, inside+uptick
    expect(out.books[0]).toEqual({ ts: Date.UTC(2026, 9, 29, 14, 30, 0, 100), bids: [[227.3, 2]], asks: [[227.33, 1]] });
    f.stop();
  });
  it('auth failure stops the socket instead of retrying', () => {
    useFakeWs();
    const f = new AlpacaIexFeed('SPY', 'x', 'y');
    const out = collect(f);
    f.start();
    const ws = lastWs();
    ws.open();
    ws.recv(recorded.alpaca.connected);
    ws.recv(recorded.alpaca.authFailed);
    expect(out.statuses.at(-1)).toEqual(['error', 'Alpaca 402: auth failed']);
    expect(FakeWS.all).toHaveLength(1);
  });
  it('missing credentials → error, no connection', () => {
    useFakeWs();
    const f = new AlpacaIexFeed('SPY', 'x', '');
    const out = collect(f);
    f.start();
    expect(FakeWS.all).toHaveLength(0);
    expect(out.statuses[0][0]).toBe('error');
  });
});

// ── Alpaca crypto + option contracts ────────────────────────────────────────
describe('Alpaca crypto and options', () => {
  type FakeRes = { status?: number; json: unknown };
  const fakeFetch = (route: (url: string) => FakeRes) => {
    const calls: Array<{ url: string; headers: Record<string, string> }> = [];
    const f = (async (url: string, init?: RequestInit) => {
      calls.push({ url, headers: (init?.headers ?? {}) as Record<string, string> });
      const r = route(url);
      const status = r.status ?? 200;
      return { ok: status < 300, status, json: async () => r.json } as Response;
    }) as typeof fetch;
    return { f, calls };
  };

  it('symbols: BTCUSD / btc-usd → BTC/USD, OCC kept, stocks untouched; asset class by shape', () => {
    expect(alpacaSymbol('btcusd')).toBe('BTC/USD');
    expect(alpacaSymbol('eth-usdt')).toBe('ETH/USDT');
    expect(alpacaSymbol('sol/usd')).toBe('SOL/USD');
    expect(alpacaSymbol('O:GLD270115C00340000')).toBe('GLD270115C00340000');
    expect(alpacaSymbol('brk.b')).toBe('BRK.B');
    expect(alpacaSymbol('MSUSD')).toBe('MSUSD'); // not a known coin, no separator → left as a ticker
    expect(alpacaClass('BTC/USD')).toBe('crypto');
    expect(alpacaClass('GLD270115C00340000')).toBe('option');
    expect(alpacaClass('GLD')).toBe('stock');
    expect(normalizeSymbol('alpaca', 'ethusd')).toBe('ETH/USD');
    expect(autoRowSize('alpaca', 'ETH/USD')).toBe(0.5);
    expect(autoRowSize('alpaca', 'GLD270115C00340000')).toBe(0.01);
  });

  it('order book: snapshot then changes, size 0 removes a level, sorted best first', () => {
    const b = new AlpacaBook();
    b.apply([[100, 1], [99, 2]], [[101, 1], [102, 3]], true);
    b.apply([[100, 0], [99.5, 4]], [[101, 2]], false);
    expect(b.top()).toEqual({ bids: [[99.5, 4], [99, 2]], asks: [[101, 2], [102, 3]] });
    b.apply([[50, 1]], [[60, 1]], true);
    expect(b.top()).toEqual({ bids: [[50, 1]], asks: [[60, 1]] });
  });

  it('crypto stream with keys: crypto URL, orderbooks subscribed, exchange taker side, full book (quotes do not overwrite it)', () => {
    useFakeWs();
    const f = new AlpacaIexFeed('btcusd', 'KEY', 'SECRET');
    expect(f.symbol).toBe('BTC/USD');
    const out = collect(f);
    f.start();
    const ws = lastWs();
    expect(ws.url).toBe('wss://stream.data.alpaca.markets/v1beta3/crypto/us');
    ws.open();
    ws.recv(recorded.alpaca.connected);
    ws.recv([{ T: 'success', msg: 'authenticated' }]);
    expect(JSON.parse(ws.sent[1])).toEqual({ action: 'subscribe', trades: ['BTC/USD'], quotes: ['BTC/USD'], orderbooks: ['BTC/USD'] });
    ws.recv([{ T: 'subscription' }]);
    expect(out.statuses.at(-1)?.[0]).toBe('live');
    const t = '2026-12-16T10:00:00.5Z';
    ws.recv([
      { T: 'o', S: 'BTC/USD', t, b: [{ p: 100, s: 1 }, { p: 99, s: 2 }], a: [{ p: 101, s: 1 }], r: true },
      { T: 'q', S: 'BTC/USD', t, bp: 100, bs: 1, ap: 101, as: 1 },
      { T: 'o', S: 'BTC/USD', t, b: [{ p: 99, s: 0 }], a: [] },
      { T: 't', S: 'BTC/USD', t, p: 100, s: 0.5, i: 1, tks: 'S' },
      { T: 't', S: 'BTC/USD', t, p: 100, s: 0.2, i: 2, tks: 'B' },
    ]);
    expect(out.books).toHaveLength(2);
    expect(out.books[1]).toEqual({ ts: Date.parse(t), bids: [[100, 1]], asks: [[101, 1]] });
    expect(out.trades.map((x) => x.side)).toEqual(['sell', 'buy']); // taker flag wins over the quote rule (100 = bid)
    f.stop();
  });

  it('crypto without keys: REST polling, no socket; first print only marks, later prints are emitted with taker side', async () => {
    useFakeWs();
    let n = 0;
    const { f, calls } = fakeFetch((u) =>
      /latest\/trades/.test(u)
        ? { json: { trades: { 'BTC/USD': { i: ++n, p: 100 + n, s: 0.1, t: `2026-12-16T10:00:0${n}Z`, tks: 'B' } } } }
        : { json: { orderbooks: { 'BTC/USD': { t: '2026-12-16T10:00:00Z', b: [{ p: 100, s: 1 }], a: [{ p: 102, s: 2 }] } } } },
    );
    const feed = new AlpacaIexFeed('BTC/USD', '', '', 5, undefined, f);
    const out = collect(feed);
    await feed.pollOnce();
    await feed.pollOnce();
    expect(FakeWS.all).toHaveLength(0);
    expect(calls.every((c) => c.url.startsWith('https://data.alpaca.markets/v1beta3/crypto/us/latest/') && !c.headers['APCA-API-KEY-ID'])).toBe(true);
    expect(out.books[0]).toEqual({ ts: Date.UTC(2026, 11, 16, 10), bids: [[100, 1]], asks: [[102, 2]] });
    expect(out.trades).toEqual([{ ts: Date.UTC(2026, 11, 16, 10, 0, 2), price: 102, size: 0.1, side: 'buy' }]);
    expect(out.statuses.some(([s]) => s === 'live')).toBe(true);
  });

  it('option contract: keys required; OPRA 403 → indicative; quote book; quote-rule side on a new print', async () => {
    const none = new AlpacaIexFeed('GLD270115C00340000', '', '');
    const o0 = collect(none);
    none.start();
    expect(o0.statuses[0][0]).toBe('error');
    let price = 5.1;
    const { f, calls } = fakeFetch((u) =>
      /feed=opra/.test(u)
        ? { status: 403, json: {} }
        : { json: { snapshots: { GLD270115C00340000: { latestTrade: { p: price, s: 2, t: `2026-12-16T15:0${Math.round(price * 10) % 10}:00Z` }, latestQuote: { bp: 5, bs: 10, ap: 5.2, as: 12, t: '2026-12-16T15:00:00Z' } } } } },
    );
    const feed = new AlpacaIexFeed('GLD270115C00340000', 'KEY', 'SECRET', 0.01, undefined, f);
    const out = collect(feed);
    await feed.pollOnce();
    price = 5.2;
    await feed.pollOnce();
    expect(calls[0].url).toMatch(/\/v1beta1\/options\/snapshots\?symbols=GLD270115C00340000&feed=opra/);
    expect(calls.slice(1).every((c) => /feed=indicative/.test(c.url))).toBe(true);
    expect(calls.every((c) => c.headers['APCA-API-KEY-ID'] === 'KEY')).toBe(true);
    expect(out.books[0].bids).toEqual([[5, 10]]);
    expect(out.trades).toHaveLength(1);
    expect(out.trades[0]).toMatchObject({ price: 5.2, size: 2, side: 'buy' }); // at the ask
    expect(out.statuses.find(([s]) => s === 'live')?.[1]).toMatch(/indicative/);
  });

  it('option contract that does not exist → error, polling stops', async () => {
    const { f } = fakeFetch(() => ({ json: { snapshots: {} } }));
    const feed = new AlpacaIexFeed('GLD200117C00100000', 'K', 'S', 0.01, undefined, f);
    const out = collect(feed);
    await feed.pollOnce();
    expect(out.statuses.at(-1)?.[0]).toBe('error');
  });

  it('history: crypto bars need no key, option bars need keys; both read bars[symbol]', async () => {
    const NOW = Date.UTC(2026, 11, 16, 12);
    const bars = { bars: { 'BTC/USD': [{ t: '2026-12-16T11:59:00Z', o: 2, h: 3, l: 1, c: 2.5, v: 9 }, { t: '2026-12-16T11:58:00Z', o: 1, h: 2, l: 1, c: 2, v: 4 }] } };
    const { f, calls } = fakeFetch(() => ({ json: bars }));
    const out = await alpacaBars('btcusd', 60_000, 2, '', '', new AbortController().signal, f, NOW);
    expect(calls[0].url).toMatch(/^https:\/\/data\.alpaca\.markets\/v1beta3\/crypto\/us\/bars\?symbols=BTC%2FUSD&timeframe=1Min/);
    expect(out.map((b) => b.c)).toEqual([2, 2.5]); // oldest → newest
    await expect(alpacaBars('GLD270115C00340000', 60_000, 2, '', '', new AbortController().signal, f, NOW)).rejects.toThrow(/option history/);
    const o = fakeFetch(() => ({ json: { bars: { GLD270115C00340000: [{ t: '2026-12-15T20:00:00Z', o: 5, h: 5.5, l: 4.9, c: 5.2, v: 30 }] } } }));
    const ob = await alpacaBars('GLD270115C00340000', 60_000, 2, 'K', 'S', new AbortController().signal, o.f, NOW);
    expect(o.calls[0].url).toMatch(/\/v1beta1\/options\/bars\?symbols=GLD270115C00340000&/);
    expect(ob[0].c).toBe(5.2);
  });

  it('regular hours: 09:30–16:00 New York on weekdays, across daylight-saving changes', () => {
    expect(isUsRth(Date.UTC(2026, 11, 16, 14, 30))).toBe(true); // Wed 09:30 EST
    expect(isUsRth(Date.UTC(2026, 11, 16, 14, 29))).toBe(false); // 09:29
    expect(isUsRth(Date.UTC(2026, 11, 16, 20, 59))).toBe(true); // 15:59
    expect(isUsRth(Date.UTC(2026, 11, 16, 21, 0))).toBe(false); // 16:00 close
    expect(isUsRth(Date.UTC(2026, 6, 15, 13, 30))).toBe(true); // Wed 09:30 EDT (summer)
    expect(isUsRth(Date.UTC(2026, 6, 15, 20, 0))).toBe(false); // 16:00 EDT
    expect(isUsRth(Date.UTC(2026, 11, 19, 15, 0))).toBe(false); // Saturday
  });

  it('regular hours only: the stock stream drops pre-market prints; crypto ignores the setting', () => {
    useFakeWs();
    const mem = new Map<string, string>();
    vi.stubGlobal('localStorage', { getItem: (k: string) => mem.get(k) ?? null, setItem: (k: string, v: string) => mem.set(k, v), removeItem: (k: string) => mem.delete(k) });
    localStorage.setItem(ALPACA_RTH_KEY, '1');
    try {
      const f = new AlpacaIexFeed('GLD', 'K', 'S');
      expect(f.rthOnly).toBe(true);
      expect(new AlpacaIexFeed('BTC/USD', 'K', 'S').rthOnly).toBe(false);
      const out = collect(f);
      f.start();
      const ws = lastWs();
      ws.open();
      ws.recv([
        { T: 't', S: 'GLD', p: 340, s: 10, t: '2026-12-16T13:00:00Z' }, // 08:00 ET — pre-market
        { T: 't', S: 'GLD', p: 341, s: 10, t: '2026-12-16T15:00:00Z' }, // 10:00 ET
      ]);
      expect(out.trades.map((t) => t.price)).toEqual([341]);
      f.stop();
    } finally {
      localStorage.removeItem(ALPACA_RTH_KEY);
    }
    expect(new AlpacaIexFeed('GLD', 'K', 'S').rthOnly).toBe(false);
  });

  it('asset list: curated without keys; with live keys falls back from paper, adds crypto, drops OTC, popular first', async () => {
    const noKeys = await alpacaAssets(fakeFetch(() => ({ json: [] })).f, '', '');
    expect(noKeys.map((s) => s.symbol)).toEqual(expect.arrayContaining(['SPY', 'SLV', 'PLTR', 'BTC/USD', 'ETH/USD']));
    const { f, calls } = fakeFetch((u) =>
      u.startsWith('https://paper-api')
        ? { status: 401, json: {} }
        : /asset_class=crypto/.test(u)
          ? { json: [{ symbol: 'BTC/USD', name: 'Bitcoin', tradable: true }, { symbol: 'XYZ/USD', name: 'XYZ', tradable: true }] }
          : { json: [{ symbol: 'ZZZ', name: 'Zed Inc', exchange: 'NASDAQ', tradable: true }, { symbol: 'PINK', name: 'Pink Co', exchange: 'OTC', tradable: true }, { symbol: 'SPY', name: 'SPDR S&P 500 ETF Trust', exchange: 'ARCA', tradable: true }] },
    );
    const list = await alpacaAssets(f, 'K', 'S');
    const syms = list.map((s) => s.symbol);
    expect(calls.some((c) => c.url.startsWith('https://api.alpaca.markets/v2/assets'))).toBe(true);
    expect(syms[0]).toBe('SPY');
    expect(list[0].name).toBe('SPDR S&P 500 ETF Trust');
    expect(syms).toContain('ZZZ');
    expect(syms).toContain('XYZ/USD');
    expect(syms).not.toContain('PINK');
    expect(syms.filter((s) => s === 'BTC/USD')).toHaveLength(1);
    expect(syms.indexOf('ZZZ')).toBeGreaterThan(syms.indexOf('XYZ/USD'));
  });
});

// ── Symbols / registry / health ─────────────────────────────────────────────
describe('symbol lists, registry and health', () => {
  it('fetchSymbols: bitstamp via REST, finnhub/alpaca static, deriv fallback when blocked', async () => {
    clearSymbolCache();
    const fetchFn = async (url: string) =>
      new Response(JSON.stringify(url.includes('trading-pairs-info') ? recorded.bitstamp.pairs : recorded.bitstamp.ticker), { status: 200 });
    const bs = await fetchSymbols('bitstamp', { fetch: fetchFn });
    expect(bs.fallback).toBe(false);
    expect(bs.symbols[0].symbol).toBe('btcusd'); // highest USD volume first
    expect((await fetchSymbols('finnhub')).symbols.map((s) => s.symbol)).toContain('OANDA:EUR_USD');
    expect((await fetchSymbols('alpaca')).symbols.map((s) => s.symbol)).toContain('SPY');
    useFakeWs();
    const p = fetchSymbols('deriv');
    lastWs().onerror?.();
    const dl = await p;
    expect(dl.fallback).toBe(true);
    expect(dl.symbols.map((s) => s.symbol)).toEqual(expect.arrayContaining(['R_100', 'frxEURUSD', 'BOOM1000']));
    expect(fallbackSymbols('bitstamp')[0].symbol).toBe('btcusd');
    clearSymbolCache();
  });
  it('registry: normalisation, auto row size and a factory for every checkable kind', () => {
    expect(normalizeSymbol('deriv', 'frxeurusd')).toBe('frxEURUSD');
    expect(normalizeSymbol('bitstamp', 'BTCUSD')).toBe('btcusd');
    expect(normalizeSymbol('okx', 'btc-usdt-swap')).toBe('BTC-USDT-SWAP');
    expect(autoRowSize('alpaca', 'AAPL')).toBe(0.01);
    expect(autoRowSize('finnhub', 'OANDA:EUR_USD')).toBe(0.0001);
    expect(autoRowSize('finnhub', 'OANDA:USD_JPY')).toBe(0.01);
    for (const e of FEED_CATALOG.filter((x) => x.checkable)) {
      const f = createFeed(e.kind, DEFAULT_SYMBOL[e.kind] ?? '');
      expect(f, e.kind).toBeDefined();
      expect(f!.hasDepth, e.kind).toBe(e.depth);
    }
    expect(catalogEntry('finnhub')!.needsKey).toBe('finnhub');
  });
  it('aggressorStats matches trades to the preceding book by exchange time', () => {
    const tops = [
      { ts: 100, bid: 10, ask: 11 },
      { ts: 200, bid: 12, ask: 13 },
    ];
    const t = (ts: number, price: number, side: 'buy' | 'sell'): Trade => ({ ts, price, size: 1, side });
    expect(aggressorStats([t(150, 11, 'buy'), t(250, 12, 'sell'), t(260, 12, 'buy'), t(50, 1, 'buy')], tops)).toEqual({
      buysChecked: 2,
      buyAtAsk: 1,
      buyAtBid: 1,
      sellsChecked: 1,
      sellAtBid: 1,
      sellAtAsk: 0,
    });
  });
  it('probeHost reports DNS failures with the error code', async () => {
    vi.stubGlobal('fetch', async () => {
      throw Object.assign(new TypeError('fetch failed'), { cause: { code: 'ENOTFOUND', message: 'getaddrinfo ENOTFOUND fapi.binance.com' } });
    });
    expect(await probeHost('wss://fstream.binance.com/market/stream')).toMatchObject({ host: 'fstream.binance.com', ok: false, code: 'ENOTFOUND' });
    vi.stubGlobal('fetch', async () => new Response('', { status: 404 }));
    expect(await probeHost('ws.bitstamp.net')).toMatchObject({ host: 'ws.bitstamp.net', ok: true });
  });
  it('checkFeed: NEEDS KEY and DNS-BLOCKED classification', async () => {
    useFakeWs();
    const h = await checkFeed(new FinnhubFeed('AAPL', ''), 10);
    expect(h.verdict).toBe('NEEDS KEY');
    vi.stubGlobal('fetch', async () => {
      throw Object.assign(new TypeError('fetch failed'), { cause: { code: 'ENOTFOUND' } });
    });
    const d = await checkFeed(new DerivFeed('R_100'), 10, { hosts: ['api.derivws.com'] });
    expect(d.verdict).toBe('DNS-BLOCKED');
  });
});
