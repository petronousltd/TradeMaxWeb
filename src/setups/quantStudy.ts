/**
 * Category setups (Trade ribbon → Forex / Crypto / Gold / Stocks / Indices / Synthetics / Commodities & Metals): the
 * strategies that passed the quant study on real market data (scripts/quantStudy — fetch → run → merge): ≥ 70 % winners, positive average R after
 * costs, profit factor ≥ 1.15, and still ≥ 65 % winners with a positive average on the most recent 30 % of every
 * market (never used for selection). 'category' setups held up pooled over the category's markets; 'market' setups
 * only on the one market listed.
 */
import study from './quantStudy.json';

export type QuantCat = 'forex' | 'crypto' | 'gold' | 'stocks' | 'indices' | 'synthetic' | 'commodities';
export const QUANT_CATS: QuantCat[] = ['forex', 'crypto', 'gold', 'stocks', 'indices', 'synthetic', 'commodities'];

export interface QuantSetup {
  id: string;
  name: string;
  family: string;
  tf: string;
  scope: 'category' | 'market';
  venue?: string;
  symbol?: string;
  market?: string;
  trades: number;
  winRate: number;
  avgR: number;
  pf: number;
  maxDD: number;
  oosTrades: number;
  oosWinRate: number;
  oosAvgR: number;
  breadth?: number;
  marketsTraded?: number;
}

export interface QuantCategory {
  label: string;
  markets: Array<{ venue: string; symbol: string; label: string }>;
  setups: QuantSetup[];
}

export const QUANT: { generated: string; rule: { minWinRate: number }; strategiesTested: number; runs: number; categories: Record<QuantCat, QuantCategory> } = study as never;

const TF_MS: Record<string, number> = { '5m': 300_000, '15m': 900_000, '1h': 3_600_000, '4h': 14_400_000 };
export const quantTfMs = (tf: string): number => TF_MS[tf] ?? 0;

const INDEX = /^(XYZ100|SP500|JP225|KR200|NIFTY|IBOV|DXY|VIX|NAS100|SPX500|US30|US500|DE30|DE40|UK100|HK50|AU200|EU50|FR40)/;
const GOLD = /^(GOLD|XAU|PAXG|XAUT)/;
/** Other metals, energy and grains → Commodities & Metals. */
const COMMODITY = /^(SILVER|PLATINUM|PALLADIUM|COPPER|ALUMINIUM|XAG|XPT|XPD|CL|BRENTOIL|NATGAS|HO|TTF|CORN|WHEAT|URANIUM|WTICO|BCO|XCU)$/;
const FIAT = /^(USD|EUR|GBP|JPY|CHF|CAD|AUD|NZD|SGD|HKD|MXN|ZAR|TRY|SEK|NOK|PLN)$/;
const CRYPTO_KINDS = /^(binance|bybit|okx|bitget|coinbase|kraken|deribit|hyperliquid|bitstamp|bitfinex|bitmex|phemex|whitebit|multi|multi-open|cx-)/;

/** Category of a market (feed kind + symbol), or undefined when it belongs to none (e.g. Hyperliquid FX tokens). */
export function categoryOf(venue: string, symbol: string): QuantCat | undefined {
  const s = symbol.toUpperCase();
  if (venue === 'cx-kraken') {
    const [b, q] = s.split('/');
    return FIAT.test(b ?? '') && FIAT.test(q ?? '') ? 'forex' : undefined;
  }
  if (venue === 'deriv') {
    if (s.startsWith('FRXXAU')) return 'gold';
    if (/^FRX(XAG|XPT|XPD)/.test(s)) return 'commodities';
    if (s.startsWith('FRX')) return 'forex';
    if (s.startsWith('OTC_')) return 'indices';
    // Everything else Deriv streams is a synthetic index (Volatility, Boom / Crash, Jump, Step, Range, Daily, baskets).
    return /^(R_|1HZ|BOOM|CRASH|JD|STPRNG|RB|RDB|WLD)/.test(s) ? 'synthetic' : undefined;
  }
  if (venue === 'oanda') {
    const [b, q] = s.split('_');
    if (GOLD.test(b ?? '')) return 'gold';
    if (COMMODITY.test(b ?? '')) return 'commodities';
    if (INDEX.test(b ?? '')) return 'indices';
    return FIAT.test(b ?? '') && FIAT.test(q ?? '') ? 'forex' : undefined;
  }
  if ((venue === 'hyperliquid' || venue === 'energy') && s.startsWith('XYZ:')) {
    const a = s.slice(4);
    if (GOLD.test(a)) return 'gold';
    if (COMMODITY.test(a)) return 'commodities';
    if (INDEX.test(a)) return 'indices';
    if (/^(JPY|EUR|GBP|KRW)$/.test(a)) return undefined;
    return 'stocks';
  }
  if (venue === 'finnhub' || venue === 'alpaca') return s.startsWith('OANDA:') ? 'forex' : 'stocks';
  if (CRYPTO_KINDS.test(venue)) return /^(PAXG|XAUT)/.test(s.replace(/^T(?=PAXG|XAUT)/, '')) ? 'gold' : 'crypto';
  return undefined;
}

/** Setups that apply to this market + timeframe (category-wide ones on its category, plus its own market ones). */
export function quantSetupsFor(venue: string, symbol: string, tfMs: number): QuantSetup[] {
  const cat = categoryOf(venue, symbol);
  if (!cat) return [];
  const sym = symbol.toUpperCase();
  return QUANT.categories[cat].setups.filter((s) => quantTfMs(s.tf) === tfMs && (s.scope === 'category' || (s.venue === venue && s.symbol?.toUpperCase() === sym)));
}

/** True when strategy `id` passed the quant study (profitably) for this market + timeframe. */
export function isQuantVerified(id: string, venue: string, symbol: string, tfMs: number): boolean {
  return quantSetupsFor(venue, symbol, tfMs).some((s) => s.id === id && s.avgR > 0);
}
