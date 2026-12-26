import { describe, expect, it } from 'vitest';
import { tradingDay } from '../src/feeds/marketKind';

describe('trading day start is decided by the market', () => {
  const cases: Array<[string, string, 'utc' | 'cme']> = [
    ['weltrade', 'EURUSD_r', 'cme'],
    ['weltrade', 'XAUUSD_r', 'cme'],
    ['weltrade', 'DXYUSD_r', 'cme'],
    ['weltrade', 'BTCUSD_r', 'utc'],
    ['weltrade', 'DSHUSD_r', 'utc'],
    ['weltrade', 'FX-Vol-60', 'utc'],
    ['deriv', 'frxXAUUSD', 'cme'],
    ['deriv', 'cryBTCUSD', 'utc'],
    ['deriv', 'R_100', 'utc'],
    ['breakout', 'xyz:GOLD', 'cme'],
    ['breakout', 'xyz:SP500', 'cme'],
    ['breakout', 'kPEPE', 'utc'],
    ['vest', 'NDX-USD-PERP', 'cme'],
    ['vest', 'GC-PERP', 'cme'],
    ['vest', 'EUR-USD-PERP', 'cme'],
    ['vest', 'SOL-PERP', 'utc'],
    ['binance', 'HYPEUSDT', 'utc'],
    ['hyperliquid', 'HYPE', 'utc'],
    ['alpaca', 'ABNB', 'cme'],
    ['databento', 'NQ.c.0', 'cme'],
  ];
  it.each(cases)('%s %s → %s', (kind, symbol, day) => expect(tradingDay(kind, symbol)).toBe(day));
});
