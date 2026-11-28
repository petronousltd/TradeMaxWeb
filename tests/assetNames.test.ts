import { describe, expect, it } from 'vitest';
import { assetName, genericName, nameFromLogo, withNames } from '../src/feeds/assetNames';
import { searchSymbols, SymbolInfo } from '../src/feeds/symbols';
import { parseVestExchangeInfo } from '../src/feeds/vest';

describe('asset display names', () => {
  it('stocks, ETFs, commodities, indices, forex and coins', () => {
    expect(assetName('PLTR', 'USD', 'stocks', 'vest')).toBe('Palantir Technologies');
    expect(assetName('SMH', 'USD', 'etfs', 'vest')).toBe('VanEck Semiconductor ETF');
    expect(assetName('NG', 'USD', 'commodities', 'vest')).toBe('Natural Gas');
    expect(assetName('NQ', 'USD', 'indices', 'vest')).toBe('Nasdaq-100');
    expect(assetName('JPY', 'USD', 'forex', 'vest')).toBe('Japanese Yen / US Dollar');
    expect(assetName('BTC', 'USDT', '', 'binance')).toBe('Bitcoin');
  });

  it('the venue category settles clashes: PL is Platinum on a commodities tab, a stock venue prefers stocks', () => {
    expect(assetName('PL', 'USD', 'commodities', 'vest')).toBe('Platinum');
    expect(assetName('COIN', 'USD', 'stocks', 'vest')).toBe('Coinbase');
  });

  it('ticker variants: 1000PEPE, kPEPE, xyz:TSLA', () => {
    expect(assetName('1000PEPE', 'USDT', '', 'binance')).toBe('Pepe (×1000)');
    expect(assetName('kPEPE', 'USD', '', 'hyperliquid')).toBe('Pepe (×1000)');
    expect(assetName('xyz:TSLA', 'USD', '', 'hyperliquid')).toBe('Tesla');
  });

  it('unknown tickers stay unnamed', () => {
    expect(assetName('ZZZQ', 'USD', '', 'binance')).toBeUndefined();
  });

  it('company from a logo URL, none for countries / coins', () => {
    expect(nameFromLogo('https://s3-symbol-logo.tradingview.com/hims-and-hers-health--big.svg')).toBe('Hims & Hers Health');
    expect(nameFromLogo('https://s3-symbol-logo.tradingview.com/metal/gold--big.svg')).toBe('Gold');
    expect(nameFromLogo('https://s3-symbol-logo.tradingview.com/country/JP--big.svg')).toBeUndefined();
    expect(nameFromLogo('https://s3-symbol-logo.tradingview.com/crypto/XTVCBTC--big.svg')).toBeUndefined();
  });

  it('generic names are replaced, real ones kept', () => {
    expect(genericName('PLTR Perpetual Future', { symbol: 'PLTR-USD-PERP', base: 'PLTR' })).toBe(true);
    expect(genericName('BTCUSDT', { symbol: 'BTCUSDT', base: 'BTC' })).toBe(true);
    expect(genericName('Volatility 100 Index', { symbol: 'R_100', base: 'R_100' })).toBe(false);
    const out = withNames(
      [
        { symbol: 'BTCUSDT', base: 'BTC', quote: 'USDT' },
        { symbol: 'R_100', base: 'R_100', quote: 'USD', name: 'Volatility 100 Index' },
        { symbol: 'PLTR-USD-PERP', base: 'PLTR', quote: 'USD', name: 'PLTR · PLTR Perpetual Future', market: 'stocks' },
      ],
      'vest',
    );
    expect(out.map((s) => s.name)).toEqual(['Bitcoin', 'Volatility 100 Index', 'PLTR · Palantir Technologies']);
  });

  it('Vest exchangeInfo keeps the logo; searching by name finds the ticker', () => {
    const m = parseVestExchangeInfo({ symbols: [{ symbol: 'PLTR-USD-PERP', displayName: 'PLTR Perpetual Future', imageUrl: 'https://s3-symbol-logo.tradingview.com/palantir--big.svg', asset: 'stock' }] });
    expect(m[0].logo).toMatch(/palantir/);
    const list: SymbolInfo[] = [
      { symbol: 'AAPL-USD-PERP', base: 'AAPL', quote: 'USD', name: 'AAPL · Apple' },
      { symbol: 'PLTR-USD-PERP', base: 'PLTR', quote: 'USD', name: 'PLTR · Palantir Technologies' },
    ];
    expect(searchSymbols(list, 'palantir')[0].symbol).toBe('PLTR-USD-PERP');
  });
});
