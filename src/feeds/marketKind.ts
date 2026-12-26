/**
 * What kind of market a chart shows. Decided by the symbol, not only by the feed: Weltrade, Deriv, Vest and Breakout
 * quote coins, gold, currencies and indices side by side.
 */
import { isSynthetic } from '../analysis/newsImpact';
import { cachedSymbol } from './symbols';

/** A computer-generated index rather than a real market (Deriv's own indices, Weltrade SyntX). */
export const generatedIndex = (kind: string, symbol = ''): boolean => (kind === 'weltrade' ? !!symbol && !/_r$/i.test(symbol) : isSynthetic(symbol));

const CRYPTO_FEED = /^(binance|bybit|okx|bitget|coinbase|kraken|deribit|hyperliquid|breakout|dexpool|bitstamp|bitfinex|phemex|whitebit|multi|cx-)/;
/** Metals, and Hyperliquid's builder markets (xyz:GOLD, xyz:SP500 …), which are not coins. */
const NOT_COIN = /XAU|XAG|GOLD|SILVER|^[a-z0-9]+:/i;
const COIN = /^(?:SOL|XRP|BNB|DOGE|ADA|LTC|BCH|DSH|DASH|AVAX|LINK|SUI|DOT|TON|TRX)(?:$|[^A-Z]|USD|EUR|GBP|PERP)/i;

/** A coin rather than gold, a stock, an index or a currency pair. */
export function cryptoMarket(kind: string, symbol = ''): boolean {
  if (/BTC|XBT|ETH/i.test(symbol)) return true;
  if (CRYPTO_FEED.test(kind) && kind !== 'cx-kraken') return !NOT_COIN.test(symbol);
  // The feed's own category, once its symbol list has loaded.
  const group = cachedSymbol(kind, symbol)?.market;
  if (group) return /crypto/i.test(group);
  return COIN.test(symbol.replace(/^(?:cry|[a-z0-9]+:)/i, ''));
}

/** When a new trading day starts: 'utc' = 00:00 UTC (coins and generated indices, 24/7), 'cme' = 18:00 New York. */
export const tradingDay = (kind: string, symbol = ''): 'utc' | 'cme' => (cryptoMarket(kind, symbol) || generatedIndex(kind, symbol) ? 'utc' : 'cme');
