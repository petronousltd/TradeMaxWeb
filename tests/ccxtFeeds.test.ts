import { createRequire } from 'node:module';
import { describe, expect, it } from 'vitest';
import { CCXT_VENUES, CcxtFeed, ccxtFxRow, ccxtQuoteScale, isCcxtKind } from '../src/feeds/ccxtFeed';
import { autoRowSize, createFeed, DEFAULT_SYMBOL, normalizeSymbol } from '../src/feeds/registry';
import { fallbackSymbols } from '../src/feeds/symbols';

const require = createRequire(import.meta.url);
const cx = require('../electron/ccxtFeeds.cjs');

const markets = {
  'BTC/USDT': { id: 'BTCUSDT', symbol: 'BTC/USDT', base: 'BTC', quote: 'USDT', spot: true, active: true },
  'BTC/USDT:USDT': { id: 'BTC_USDT', symbol: 'BTC/USDT:USDT', base: 'BTC', quote: 'USDT', settle: 'USDT', swap: true, contract: true, contractSize: 0.0001, active: true },
  'ETH/KRW': { id: 'KRW-ETH', symbol: 'ETH/KRW', base: 'ETH', quote: 'KRW', spot: true, active: true },
};

describe('CCXT venues (main process)', () => {
  it('every renderer venue exists in the main-process whitelist', () => {
    for (const v of CCXT_VENUES) expect(Object.keys(cx.VENUES)).toContain(v.id);
    expect(CCXT_VENUES.map((v) => v.id).sort()).toEqual(Object.keys(cx.VENUES).sort());
  });

  it('resolves unified, case-folded, exchange-id and compact symbols (perp first)', () => {
    expect(cx.resolveSymbol(markets, 'BTC/USDT')).toBe('BTC/USDT');
    expect(cx.resolveSymbol(markets, 'btc/usdt:usdt')).toBe('BTC/USDT:USDT');
    expect(cx.resolveSymbol(markets, 'KRW-ETH')).toBe('ETH/KRW');
    // The exchange's own id wins (spot BTCUSDT here); otherwise BASE+QUOTE prefers the perpetual.
    expect(cx.resolveSymbol(markets, 'BTCUSDT')).toBe('BTC/USDT');
    expect(cx.resolveSymbol(markets, 'BTC_USDT')).toBe('BTC/USDT:USDT');
    expect(cx.resolveSymbol(markets, 'btc-usdt')).toBe('BTC/USDT:USDT');
    expect(cx.resolveSymbol(markets, 'DOGEUSDT')).toBeUndefined();
  });

  it('converts contracts to base units and keeps the taker side', () => {
    const cs = cx.contractSize(markets['BTC/USDT:USDT']);
    expect(cs).toBe(0.0001);
    expect(cx.contractSize(markets['BTC/USDT'])).toBe(1);
    expect(cx.wireTrade({ timestamp: 5, price: 77000, amount: 78, side: 'sell' }, cs)).toEqual([5, 77000, 78 * 0.0001, -1]);
    expect(cx.wireTrade({ timestamp: 5, price: 77000, amount: 1, side: undefined }, 1)).toBeUndefined();
    expect(cx.wireBook({ timestamp: 9, bids: [[1, 10]], asks: [[2, 20]] }, 0.5)).toEqual({ ts: 9, bids: [[1, 5]], asks: [[2, 10]] });
  });

  it('FX archive merge keeps every candle once, newer source winning', () => {
    const older = [[1, 1, 1, 1, 1, 1], [2, 2, 2, 2, 2, 2]];
    const newer = [[2, 9, 9, 9, 9, 9], [3, 3, 3, 3, 3, 3]];
    expect(cx.mergeRows(older, newer)).toEqual([[1, 1, 1, 1, 1, 1], [2, 9, 9, 9, 9, 9], [3, 3, 3, 3, 3, 3]]);
  });

  it('aggregates finer candles into the requested timeframe', () => {
    const m = 60_000;
    const rows = [
      [0, 10, 12, 9, 11, 1],
      [m, 11, 15, 10, 14, 2],
      [2 * m, 14, 14, 8, 9, 3],
      [3 * m, 9, 10, 9, 10, 4],
    ];
    expect(cx.aggregateOhlcv(rows, 3 * m, 2)).toEqual([
      { t: 0, o: 10, h: 15, l: 8, c: 9, v: 12 },
      { t: 3 * m, o: 9, h: 10, l: 9, c: 10, v: 8 },
    ]);
  });
});

describe('CCXT venues (renderer)', () => {
  it('registers feed kinds, defaults and row sizes', () => {
    expect(isCcxtKind('cx-gate')).toBe(true);
    expect(isCcxtKind('gate')).toBe(false);
    expect(DEFAULT_SYMBOL['cx-upbit']).toBe('BTC/KRW');
    expect(normalizeSymbol('cx-gate', ' btc/usdt:usdt ')).toBe('BTC/USDT:USDT');
    const f = createFeed('cx-mexc', '');
    expect(f).toBeInstanceOf(CcxtFeed);
    expect(f?.symbol).toBe('BTC/USDT:USDT');
    expect(f?.feedKind).toBe('cx-mexc');
    expect(ccxtQuoteScale('BTC/KRW')).toBe(1400);
    expect(autoRowSize('cx-bithumb', 'BTC/KRW')).toBe(5 * 1400);
    expect(fallbackSymbols('cx-coincheck')[0]).toMatchObject({ symbol: 'BTC/JPY', quote: 'JPY' });
  });

  it('Kraken FX: forex pairs use pip rows and start on EUR/USD', () => {
    expect(DEFAULT_SYMBOL['cx-kraken']).toBe('EUR/USD');
    expect(fallbackSymbols('cx-kraken')[0]).toMatchObject({ symbol: 'EUR/USD', base: 'EUR', quote: 'USD' });
    expect(ccxtFxRow('EUR/USD')).toBe(0.0001);
    expect(ccxtFxRow('USD/JPY')).toBe(0.01);
    expect(ccxtFxRow('BTC/USD')).toBeUndefined();
    expect(autoRowSize('cx-kraken', 'GBP/USD')).toBe(0.0001);
    expect(autoRowSize('cx-kraken', 'AUD/JPY')).toBe(0.01);
    expect(createFeed('cx-kraken', 'gbp/usd')?.symbol).toBe('GBP/USD');
  });

  it('without the desktop app the feed reports an error instead of throwing', () => {
    const f = createFeed('cx-gate', '')!;
    const st: string[] = [];
    f.onStatus((s) => st.push(s));
    f.start();
    expect(st).toEqual(['error']);
    f.stop();
  });
});
