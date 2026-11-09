import { describe, expect, it } from 'vitest';
import { parseVestExchangeInfo, parseVestKlines, parseVestTickers, parseVestTrades, vestCandles, VestFeed, vestGroup, vestSymbol } from '../src/feeds/vest';
import { PriceGrid } from '../src/core/types';
import { autoRowSize, createFeed, normalizeSymbol } from '../src/feeds/registry';
import { fallbackSymbols } from '../src/feeds/symbols';
import { fetchHistoryBars, hasHistory } from '../src/feeds/history';
import { hasTradeHistory } from '../src/feeds/tradeHistory';

// Shapes recorded from api-gateway.hz.vestmarkets.com / ws.hz.vestmarkets.com on 2026-11-09.
const TRADES = [
  { id: 'prod:629:30362299:0', price: '4107.800000000', qty: '3.083800', quoteQty: '12667.63', side: 'buy', time: 1794220041467 },
  { id: 'prod:629:30362205:0', price: '4107.700000000', qty: '1.636600', quoteQty: '6722.66', side: 'sell', time: 1794220010868 },
  { id: 'bad', price: 'x', qty: '1', side: 'buy', time: 1794220010000 },
];

describe('Vest Markets parsers', () => {
  it('trades: oldest first, taker side, bad rows dropped', () => {
    const t = parseVestTrades(TRADES);
    expect(t.map((x) => [x.price, x.size, x.side])).toEqual([
      [4107.7, 1.6366, 'sell'],
      [4107.8, 3.0838, 'buy'],
    ]);
  });

  it('exchangeInfo: every market with its tick and group', () => {
    const m = parseVestExchangeInfo({
      symbols: [
        { symbol: 'GC-PERP', displayName: 'Gold Futures', base: 'GC', asset: 'stock', categories: ['commodity'], minTickSize: '0.1', tradingStatus: 'TRADING' },
        { symbol: 'AAPL-USD-PERP', displayName: 'Apple Inc', base: 'AAPL-USD', asset: 'stock', tickSizes: ['0.01', '0.1'], tradingStatus: 'TRADING' },
        { symbol: 'EUR-USD-PERP', displayName: 'EUR/USD', base: 'EUR-USD', asset: 'forex', minTickSize: '0.00001', tradingStatus: 'HALTED' },
      ],
    });
    expect(m.map((x) => [x.symbol, x.tick, vestGroup(x), x.trading])).toEqual([
      ['GC-PERP', 0.1, 'commodities', true],
      ['AAPL-USD-PERP', 0.01, 'stocks', true],
      ['EUR-USD-PERP', 0.00001, 'forex', false],
    ]);
    expect(m[1].base).toBe('AAPL');
  });

  it('groups like Vest tabs: indices, ETFs, commodities, stocks, forex, crypto', () => {
    const m = parseVestExchangeInfo({
      symbols: [
        { symbol: 'NDX-USD-PERP', displaySymbol: 'NQ-PERP', displayName: 'NASDAQ 100 E-mini Futures', asset: 'stock', categories: ['index'], minTickSize: '0.25' },
        { symbol: 'QQQ-USD-PERP', displaySymbol: 'QQQ-USD-PERP', asset: 'stock', categories: ['etf'], minTickSize: '0.01' },
        { symbol: 'SI-PERP', displaySymbol: 'SI-PERP', asset: 'stock', categories: ['commodity'], minTickSize: '0.001' },
        { symbol: 'MSTR-USD-PERP', asset: 'stock', categories: ['stock', 'dat'] },
        { symbol: 'BTC-PERP', asset: 'crypto' },
      ],
    });
    expect(m.map((x) => [x.display, vestGroup(x)])).toEqual([
      ['NQ', 'indices'],
      ['QQQ', 'etfs'],
      ['SI', 'commodities'],
      ['MSTR', 'stocks'],
      ['BTC', 'crypto'],
    ]);
  });

  it("Vest's short names resolve to the listed symbol", () => {
    expect(['nq', 'NQ-PERP', 'es', 'ym', 'RTY', 'gc', 'si', 'qqq', 'spy', 'eur', 'btc', 'NVDA', 'AAPL-USD-PERP', 'GC-PERP'].map(vestSymbol)).toEqual([
      'NDX-USD-PERP',
      'NDX-USD-PERP',
      'SPX-USD-PERP',
      'YM-USD-PERP',
      'RTY-USD-PERP',
      'GC-PERP',
      'SI-PERP',
      'QQQ-USD-PERP',
      'SPY-USD-PERP',
      'EUR-USD-PERP',
      'BTC-PERP',
      'NVDA-USD-PERP',
      'AAPL-USD-PERP',
      'GC-PERP',
    ]);
    expect(normalizeSymbol('vest', 'es')).toBe('SPX-USD-PERP');
  });

  it('tickers: volume and mark price by symbol', () => {
    const t = parseVestTickers({ tickers: [{ symbol: 'GC-PERP', markPrice: '4107.6', quoteVolume: '123.5' }] });
    expect(t.get('GC-PERP')).toEqual({ mark: 4107.6, quoteVolume: 123.5 });
  });

  it('candles from trades: OHLC, volume, taker-buy volume', () => {
    const m = 60_000;
    const c = vestCandles(
      [
        { ts: 5 * m + 10, price: 10, size: 1, side: 'buy' },
        { ts: 5 * m + 20, price: 12, size: 2, side: 'sell' },
        { ts: 5 * m + 30, price: 9, size: 1, side: 'buy' },
        { ts: 6 * m + 1, price: 11, size: 4, side: 'buy' },
      ],
      m,
    );
    expect(c).toEqual([
      { t: 5 * m, o: 10, h: 12, l: 9, c: 9, v: 4, buy: 2, trades: 3 },
      { t: 6 * m, o: 11, h: 11, l: 11, c: 11, v: 4, buy: 4, trades: 1 },
    ]);
  });
});

describe('Vest candle history (the chart API)', () => {
  // GET /v2/klines?symbol=GC-PERP&interval=5m — newest first, [openTime, o, h, l, c, volume, closeTime, 0, 0].
  const BODY = {
    data: [
      [1794223800000, 4114.1, 4116.5, 4114.1, 4115.8, 223.8653, 1794224099999, 0, 0],
      [1794223500000, 4111.2, 4115.8, 4110.6, 4114.1, 482.4259, 1794223799999, 0, 0],
      [1794223200000, 'x', 4117.1, 4110.6, 4111.2, 1, 0, 0, 0],
    ],
  };

  it('parses candles oldest first and drops bad rows', () => {
    expect(parseVestKlines(BODY)).toEqual([
      { t: 1794223500000, o: 4111.2, h: 4115.8, l: 4110.6, c: 4114.1, v: 482.4259 },
      { t: 1794223800000, o: 4114.1, h: 4116.5, l: 4114.1, c: 4115.8, v: 223.8653 },
    ]);
  });

  it('history bars come from the chart API at the chart timeframe', async () => {
    const urls: string[] = [];
    const real = globalThis.fetch;
    globalThis.fetch = (async (u: RequestInfo | URL) => {
      urls.push(String(u));
      return new Response(JSON.stringify(BODY), { status: 200 });
    }) as typeof fetch;
    try {
      const bars = await fetchHistoryBars(new VestFeed('GC-PERP', 0.1), 300_000, new PriceGrid(0.1), 400);
      expect(urls).toEqual(['https://api-gateway.hz.vestmarkets.com/v2/klines?symbol=GC-PERP&interval=5m']);
      expect(bars.map((b) => [b.start, b.close])).toEqual([
        [1794223500000, 4114.1],
        [1794223800000, 4115.8],
      ]);
    } finally {
      globalThis.fetch = real;
    }
  });
});

describe('Vest feed', () => {
  it('is created for every market symbol, with history and trade backfill', () => {
    expect(normalizeSymbol('vest', 'gc-perp')).toBe('GC-PERP');
    expect(normalizeSymbol('vest', '')).toBe('GC-PERP');
    const f = createFeed('vest', 'nvda-usd-perp');
    expect(f).toBeInstanceOf(VestFeed);
    expect(f!.symbol).toBe('NVDA-USD-PERP');
    expect(f!.hasDepth).toBe(true);
    expect(hasHistory(f!)).toBe(true);
    expect(hasTradeHistory(f!)).toBe(true);
    expect(autoRowSize('vest', 'GC-PERP')).toBe(0.1);
    expect(autoRowSize('vest', 'EUR-USD-PERP')).toBe(0.00001);
    expect(autoRowSize('vest', 'BTC-PERP')).toBe(5);
    expect(autoRowSize('vest', 'NVDA-USD-PERP')).toBe(0.01);
    expect(fallbackSymbols('vest').map((s) => s.symbol)).toContain('GC-PERP');
  });

  it('live messages → trades (deduped) and book snapshots', () => {
    const f = new VestFeed('GC-PERP', 0.1);
    const trades: Array<[number, string]> = [];
    const books: number[] = [];
    f.onTrade((t) => trades.push([t.price, t.side]));
    f.onBook((b) => books.push(b.bids[0]?.[0] ?? NaN));
    const handle = (m: unknown) => (f as unknown as { handle(m: unknown): void }).handle(m);
    const batch = { channel: 'GC-PERP@trades_batch', data: [{ id: 'a', price: '4107.1', qty: '4.6', side: 'sell', time: 1794220089072 }], tsMs: 1794220089072 };
    handle(batch);
    handle(batch); // repeated after a resubscribe: not counted twice
    handle({ channel: 'GC-PERP@depth', data: { bids: [['4107.1', '13.2'], ['4106.9', '26.4']], asks: [['4107.3', '10']] }, tsMs: 1794220090000 });
    expect(trades).toEqual([[4107.1, 'sell']]);
    expect(books).toEqual([4107.1]);
  });

  it('a rejected subscription reports an error', () => {
    const f = new VestFeed('NOPE-PERP', 0.1);
    const st: string[] = [];
    f.onStatus((s, d) => st.push(`${s}:${d ?? ''}`));
    (f as unknown as { handle(m: unknown): void }).handle({ result: null, subscription_outcomes: [{ requested: 'NOPE-PERP@depth', status: 'rejected', reason: 'unknown symbol' }], id: 1 });
    expect(st[0]).toMatch(/^error:Vest: NOPE-PERP@depth unknown symbol/);
  });
});
