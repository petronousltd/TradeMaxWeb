/**
 * Breakout Prop (breakoutprop.com, a Kraken company) — every market on the Breakout Terminal (66 crypto pairs and
 * 8 RWAs: XYZ100, S&P500, GOLD, SILVER, CL, BRENTOIL, NATGAS, COPPER), list from breakoutprop.com/symbols
 * (2026-11-09) with Breakout's leverage, max total size and fee.
 *
 * The Breakout Terminal's own price feed is private (it needs your login), so live data comes from the matching
 * Hyperliquid market, public and key-free: crypto from the main perp dex (BONK / FLOKI / PEPE / SHIB are listed
 * per 1000 as kBONK …), RWAs from the HIP-3 "xyz" dex whose names Breakout uses (S&P500 = xyz:SP500). These are
 * close proxies, not Breakout's quotes — Breakout prices crypto from centralised-exchange liquidity, so expect
 * small differences in price and spread. Market data only; nothing here trades.
 */
import { HyperliquidFeed } from './exchanges';

/** Coins Hyperliquid lists per 1000 units (k prefix): kBONK, kFLOKI, kPEPE, kSHIB. */
const K_LISTED: ReadonlySet<string> = new Set(['BONK', 'FLOKI', 'PEPE', 'SHIB']);

/** [Breakout symbol, Hyperliquid coin, picker group, max total size USD, leverage, fee %] */
export const BREAKOUT_MARKETS: ReadonlyArray<readonly [string, string, string, number, number, number]> = [
  ['XYZ100', 'xyz:XYZ100', 'indices', 1_000_000, 10, 0.02],
  ['S&P500', 'xyz:SP500', 'indices', 2_000_000, 10, 0.02],
  ['GOLD', 'xyz:GOLD', 'commodities', 500_000, 5, 0.02],
  ['SILVER', 'xyz:SILVER', 'commodities', 200_000, 5, 0.02],
  ['CL', 'xyz:CL', 'commodities', 200_000, 5, 0.02],
  ['BRENTOIL', 'xyz:BRENTOIL', 'commodities', 200_000, 5, 0.02],
  ['NATGAS', 'xyz:NATGAS', 'commodities', 50_000, 3, 0.02],
  ['COPPER', 'xyz:COPPER', 'commodities', 50_000, 10, 0.02],
  ...(
    [
      ['BTC', 1_000_000, 10],
      ['ETH', 1_000_000, 5],
      ['SOL', 500_000, 5],
      ['BNB', 400_000, 5],
      ['XRP', 300_000, 5],
      ['HYPE', 200_000, 3],
      ['TRX', 200_000, 5],
      ['AAVE', 150_000, 5],
      ['ADA', 150_000, 5],
      ['FIL', 150_000, 5],
      ['ONDO', 150_000, 3],
      ['DOGE', 100_000, 5],
      ['LINK', 100_000, 5],
      ['LTC', 100_000, 5],
      ['SUI', 100_000, 5],
      ['UNI', 100_000, 5],
      ['ZEC', 100_000, 3],
      ['ASTER', 50_000, 5],
      ['AVAX', 50_000, 5],
      ['BCH', 50_000, 5],
      ['DOT', 50_000, 5],
      ['ENA', 50_000, 3],
      ['ETC', 50_000, 5],
      ['HBAR', 50_000, 5],
      ['NEAR', 50_000, 3],
      ['PENGU', 50_000, 3],
      ['PEPE', 50_000, 3],
      ['SHIB', 50_000, 3],
      ['TAO', 50_000, 5],
      ['TRUMP', 50_000, 5],
      ['WLD', 50_000, 3],
      ['XPL', 50_000, 3],
      ['AIXBT', 25_000, 2],
      ['ALGO', 25_000, 2],
      ['APT', 25_000, 5],
      ['ARB', 25_000, 5],
      ['ATOM', 25_000, 2],
      ['BONK', 25_000, 2],
      ['CRV', 25_000, 5],
      ['ETHFI', 25_000, 2],
      ['FARTCOIN', 25_000, 2],
      ['FLOKI', 25_000, 2],
      ['GRASS', 25_000, 2],
      ['ICP', 25_000, 2],
      ['INJ', 25_000, 5],
      ['JTO', 25_000, 2],
      ['JUP', 25_000, 2],
      ['KAITO', 25_000, 2],
      ['LDO', 25_000, 5],
      ['LIT', 25_000, 2],
      ['MON', 25_000, 2],
      ['MOODENG', 25_000, 2],
      ['OP', 25_000, 5],
      ['PENDLE', 25_000, 2],
      ['PNUT', 25_000, 2],
      ['POL', 25_000, 2],
      ['POPCAT', 25_000, 2],
      ['PUMP', 25_000, 3],
      ['RENDER', 25_000, 2],
      ['S', 25_000, 2],
      ['STX', 25_000, 2],
      ['TIA', 25_000, 2],
      ['VIRTUAL', 25_000, 2],
      ['WIF', 25_000, 2],
      ['XLM', 25_000, 2],
      ['ZRO', 25_000, 2],
    ] as const
  ).map(([b, max, lev]) => [`${b}USD`, K_LISTED.has(b) ? `k${b}` : b, 'crypto', max, lev, 0.04] as const),
];

const BY_SYMBOL = new Map(BREAKOUT_MARKETS.map((m) => [m[0], m]));

/**
 * Any way of typing a Breakout market → the Hyperliquid coin that prices it:
 * BTCUSD / btc / BTC-USD → BTC, PEPEUSD → kPEPE, S&P500 / SP500 / spx → xyz:SP500, gold → xyz:GOLD, LIGHTERUSD → LIT.
 */
export function breakoutCoin(raw: string): string {
  const s = raw.trim().toUpperCase().replace(/[\s/_-]/g, '');
  const hit = BY_SYMBOL.get(s) ?? BY_SYMBOL.get(`${s}USD`);
  if (hit) return hit[1];
  if (s === 'SP500' || s === 'SPX' || s === 'S&P' || s === 'ES') return 'xyz:SP500';
  if (s === 'NQ' || s === 'NDX' || s === 'NAS100') return 'xyz:XYZ100';
  if (s === 'LIGHTERUSD' || s === 'LIGHTER') return 'LIT';
  if (s === 'XAU' || s === 'XAUUSD') return 'xyz:GOLD';
  if (s === 'XAG' || s === 'XAGUSD') return 'xyz:SILVER';
  if (s === 'WTI' || s === 'USOIL') return 'xyz:CL';
  if (s === 'BRENT' || s === 'UKOIL') return 'xyz:BRENTOIL';
  if (s === 'NG' || s === 'GAS') return 'xyz:NATGAS';
  if (s === 'HG') return 'xyz:COPPER';
  // Anything else: a crypto pair typed with or without USD — Hyperliquid's coin name.
  const base = s.replace(/USDT?$/, '') || 'BTC';
  return K_LISTED.has(base) ? `k${base}` : base;
}

/** The Breakout market of a Hyperliquid coin (for labels), or undefined. */
export function breakoutMarketOf(coin: string): (typeof BREAKOUT_MARKETS)[number] | undefined {
  return BREAKOUT_MARKETS.find((m) => m[1] === coin);
}

/** Live trades + book for one Breakout market, priced from its Hyperliquid twin (see the module note). */
export class BreakoutFeed extends HyperliquidFeed {
  readonly name: string = 'Breakout Prop (prices via Hyperliquid)';
}
