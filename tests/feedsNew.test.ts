import { afterEach, describe, expect, it, vi } from 'vitest';
import recorded from './fixtures/feeds/recorded.json';
import { Trade, BookSnapshot } from '../src/core/types';
import { quoteRule, TickRule } from '../src/feeds/sideRules';
import { DerivFeed, derivRowSize, normalizeDerivSymbol, parseDerivError, parseDerivHistory, parseDerivTick } from '../src/feeds/deriv';
import { BitstampFeed, normalizeBitstampPair, parseBitstampTrade } from '../src/feeds/bitstamp';
import { FinnhubFeed, parseFinnhub } from '../src/feeds/finnhub';
import { AlpacaIexFeed, parseAlpaca, parseRfc3339Ms, QuoteSideClassifier } from '../src/feeds/alpaca';
import { clearSymbolCache, fallbackSymbols, fetchSymbols, parseBitstamp, parseDerivActiveSymbols } from '../src/feeds/symbols';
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
