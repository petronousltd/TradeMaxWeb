import { describe, expect, it } from 'vitest';
import { blackoutWindows, filterEvents, nextEvent, parseCalendar } from '../src/analysis/calendar';
import {
  fallbackSymbols,
  fetchSymbols,
  parseBinance,
  parseBybit,
  parseCoinbase,
  parseDeribit,
  parseHyperliquid,
  parseKraken,
  parseOkx,
  rowSizeForPrice,
  searchSymbols,
} from '../src/feeds/symbols';

describe('symbol lists', () => {
  it('parses each venue and keeps perps only', () => {
    expect(
      parseBinance([
        { symbol: 'BTCUSDT', lastPrice: '81000', quoteVolume: '9e9' },
        { symbol: 'BTCUSDT_261225', lastPrice: '82000', quoteVolume: '1e8' },
      ]).map((s) => s.symbol),
    ).toEqual(['BTCUSDT']);
    expect(parseBybit({ result: { list: [{ symbol: 'ETHUSDT', lastPrice: '3000', turnover24h: '5e9' }, { symbol: 'BTC-26DEC26', lastPrice: '1' }] } })).toEqual([
      { symbol: 'ETHUSDT', base: 'ETH', quote: 'USDT', last: 3000, quoteVolume: 5e9 },
    ]);
    expect(parseOkx({ data: [{ instId: 'SOL-USDT-SWAP', last: '200', volCcy24h: '1000' }] })[0]).toMatchObject({ base: 'SOL', quote: 'USDT', quoteVolume: 200_000 });
    expect(
      parseCoinbase(
        [
          { id: 'BTC-USD', base_currency: 'BTC', quote_currency: 'USD', status: 'online', trading_disabled: false },
          { id: 'OLD-USD', base_currency: 'OLD', quote_currency: 'USD', status: 'delisted' },
        ],
        { 'BTC-USD': { stats_24hour: { last: '80000', volume: '10' } } },
      ),
    ).toEqual([{ symbol: 'BTC-USD', base: 'BTC', quote: 'USD', last: 80000, quoteVolume: 800_000 }]);
    expect(parseKraken({ tickers: [{ symbol: 'PF_XBTUSD', last: 80000, volumeQuote: 1e9 }, { symbol: 'FI_XBTUSD_261225' }] })[0]).toMatchObject({
      symbol: 'PF_XBTUSD',
      base: 'BTC',
    });
    expect(
      parseDeribit([{ instrument_name: 'BTC-PERPETUAL', last: 1, volume_usd: 5 }, { instrument_name: 'BTC-27NOV26' }, { instrument_name: 'SOL_USDC-PERPETUAL' }]).map((s) => [
        s.symbol,
        s.quote,
      ]),
    ).toEqual([
      ['BTC-PERPETUAL', 'USD'],
      ['SOL_USDC-PERPETUAL', 'USDC'],
    ]);
    expect(parseHyperliquid([{ universe: [{ name: 'BTC' }, { name: 'MATIC', isDelisted: true }] }, [{ markPx: '80000', dayNtlVlm: '2e9' }, {}]])).toEqual([
      { symbol: 'BTC', base: 'BTC', quote: 'USD', last: 80000, quoteVolume: 2e9 },
    ]);
  });

  it('sorts by volume and falls back to a popular list when the venue is unreachable', async () => {
    const ok = await fetchSymbols('binance', {
      fetch: async () =>
        new Response(
          JSON.stringify([
            { symbol: 'ETHUSDT', lastPrice: '3000', quoteVolume: '1e9' },
            { symbol: 'BTCUSDT', lastPrice: '81000', quoteVolume: '9e9' },
          ]),
        ),
    });
    expect(ok.fallback).toBe(false);
    expect(ok.symbols.map((s) => s.symbol)).toEqual(['BTCUSDT', 'ETHUSDT']);
    const bad = await fetchSymbols('okx', { fetch: async () => Promise.reject(new TypeError('Failed to fetch')) });
    expect(bad.fallback).toBe(true);
    expect(bad.symbols[0].symbol).toBe('BTC-USDT-SWAP');
    expect(fallbackSymbols('kraken')[0].symbol).toBe('PF_XBTUSD');
  });

  it('ranks exact, base, prefix, then substring matches, ignoring separators', () => {
    const list = ['BTCUSDT', 'ETHUSDT', 'ETHBTC', 'WBTCUSDT', 'BTCDOMUSDT'].map((s) => ({ symbol: s, base: s.replace(/USDT$/, ''), quote: 'USDT' }));
    expect(searchSymbols(list, 'btc').map((s) => s.symbol)).toEqual(['BTCUSDT', 'BTCDOMUSDT', 'ETHBTC', 'WBTCUSDT']);
    expect(searchSymbols(list, 'eth-usdt')[0].symbol).toBe('ETHUSDT');
    expect(searchSymbols(list, '')).toHaveLength(5);
  });

  it('derives a footprint row size from price', () => {
    expect(rowSizeForPrice(81000)).toBe(5);
    expect(rowSizeForPrice(3000)).toBe(0.2);
    expect(rowSizeForPrice(180)).toBe(0.01);
    expect(rowSizeForPrice(0.2)).toBe(0.00001);
  });
});

describe('economic calendar', () => {
  const raw = [
    { title: 'CPI m/m', country: 'USD', date: '2026-10-29T08:30:00-04:00', impact: 'High', forecast: '0.3%', previous: '0.2%' },
    { title: 'Bank Holiday', country: 'NZD', date: '2026-10-26T15:00:00-04:00', impact: 'Holiday', forecast: '', previous: '' },
    { title: 'ifo', country: 'EUR', date: '2026-10-26T05:00:00-04:00', impact: 'Low', forecast: '90.0', previous: '89.9' },
    { title: 'bad', country: 'USD', date: 'nope', impact: 'High' },
  ];

  it('parses, sorts and filters by impact and currency', () => {
    const ev = parseCalendar(raw);
    expect(ev.map((e) => e.title)).toEqual(['ifo', 'Bank Holiday', 'CPI m/m']);
    expect(ev[2].ts).toBe(Date.UTC(2026, 9, 29, 12, 30));
    expect(filterEvents(ev, 'High').map((e) => e.title)).toEqual(['CPI m/m']);
    expect(filterEvents(ev, 'Low').map((e) => e.title)).toEqual(['ifo', 'CPI m/m']);
    expect(filterEvents(ev, 'Low', 'EUR').map((e) => e.title)).toEqual(['ifo']);
  });

  it('builds blackout windows and finds the next event', () => {
    const ev = filterEvents(parseCalendar(raw), 'High');
    const ts = Date.UTC(2026, 9, 29, 12, 30);
    expect(blackoutWindows(ev, 5, 10)).toEqual([{ from: ts - 300_000, to: ts + 600_000, title: 'USD CPI m/m' }]);
    expect(nextEvent(ev, ts - 1)?.title).toBe('CPI m/m');
    expect(nextEvent(ev, ts + 1)).toBeUndefined();
  });
});
