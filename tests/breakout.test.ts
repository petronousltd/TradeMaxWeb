import { describe, expect, it } from 'vitest';
import { BREAKOUT_MARKETS, breakoutCoin, BreakoutFeed, breakoutMarketOf } from '../src/feeds/breakout';
import { HyperliquidFeed } from '../src/feeds/exchanges';
import { hasHistory } from '../src/feeds/history';
import { autoRowSize, createFeed, normalizeSymbol } from '../src/feeds/registry';
import { fallbackSymbols } from '../src/feeds/symbols';

describe('Breakout Prop markets', () => {
  it('lists every market on breakoutprop.com/symbols: 66 crypto + 8 RWAs', () => {
    expect(BREAKOUT_MARKETS.length).toBe(74);
    expect(BREAKOUT_MARKETS.filter((m) => m[2] === 'crypto').length).toBe(66);
    expect(BREAKOUT_MARKETS.filter((m) => m[2] !== 'crypto').map((m) => m[0])).toEqual(['XYZ100', 'S&P500', 'GOLD', 'SILVER', 'CL', 'BRENTOIL', 'NATGAS', 'COPPER']);
    expect(new Set(BREAKOUT_MARKETS.map((m) => m[0])).size).toBe(74);
    expect(BREAKOUT_MARKETS.find((m) => m[0] === 'BTCUSD')).toEqual(['BTCUSD', 'BTC', 'crypto', 1_000_000, 10, 0.04]);
    expect(BREAKOUT_MARKETS.find((m) => m[0] === 'S&P500')).toEqual(['S&P500', 'xyz:SP500', 'indices', 2_000_000, 10, 0.02]);
  });

  it('maps any way of typing a market to its Hyperliquid twin', () => {
    const cases: Record<string, string> = {
      BTCUSD: 'BTC',
      btc: 'BTC',
      'ETH-USD': 'ETH',
      PEPEUSD: 'kPEPE',
      shib: 'kSHIB',
      'S&P500': 'xyz:SP500',
      sp500: 'xyz:SP500',
      es: 'xyz:SP500',
      XYZ100: 'xyz:XYZ100',
      nq: 'xyz:XYZ100',
      gold: 'xyz:GOLD',
      xauusd: 'xyz:GOLD',
      BRENTOIL: 'xyz:BRENTOIL',
      wti: 'xyz:CL',
      LIGHTERUSD: 'LIT',
      SUSD: 'S',
    };
    for (const [typed, coin] of Object.entries(cases)) expect(breakoutCoin(typed), typed).toBe(coin);
    expect(breakoutMarketOf('xyz:SP500')?.[0]).toBe('S&P500');
  });

  it('creates a Hyperliquid-priced feed with history, depth and sensible rows', () => {
    expect(normalizeSymbol('breakout', 'S&P500')).toBe('xyz:SP500');
    const f = createFeed('breakout', 'GOLD');
    expect(f).toBeInstanceOf(BreakoutFeed);
    expect(f).toBeInstanceOf(HyperliquidFeed);
    expect(f!.symbol).toBe('xyz:GOLD');
    expect(f!.feedKind).toBe('breakout');
    expect(f!.hasDepth).toBe(true);
    expect(hasHistory(f!)).toBe(true);
    expect(autoRowSize('breakout', 'BTC')).toBe(5);
    expect(autoRowSize('breakout', 'xyz:GOLD')).toBe(0.2);
    expect(autoRowSize('breakout', 'xyz:SP500')).toBe(0.5);
  });

  it('symbol list: Breakout names, groups and limits', () => {
    const l = fallbackSymbols('breakout');
    expect(l.length).toBe(74);
    expect(new Set(l.map((s) => s.market))).toEqual(new Set(['crypto', 'indices', 'commodities']));
    expect(l.find((s) => s.symbol === 'XYZ100')?.name).toBe('10× · max $1,000,000 · fee 0.02% · priced from Hyperliquid xyz:XYZ100');
    expect(l.find((s) => s.symbol === 'PEPEUSD')?.base).toBe('PEPE');
  });
});
