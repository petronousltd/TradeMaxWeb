/**
 * Category setups (Trade ribbon → Forex / Crypto / Gold / Stocks / Indices / Synthetics / Commodities & Metals): the
 * strategies that passed the quant study on real market data (scripts/quantStudy — fetch → run → merge): ≥ 70 % winners, positive average R after
 * costs, profit factor ≥ 1.15, and still ≥ 65 % winners with a positive average on the most recent 30 % of every
 * market (never used for selection). 'category' setups held up pooled over the category's markets; 'market' setups
 * only on the one market listed.
 */
import study from './quantStudy.json';
import gatedStudy from './quantGated.json';
import { weltradeSpec } from '../feeds/weltrade';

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
  /** Expansion gate: the setup only passed when the candle expansion forecast said 'big' (or 'quiet') next. */
  gate?: 'big' | 'quiet';
  /** The same run without the gate (shown for comparison). */
  baseWinRate?: number;
  baseAvgR?: number;
}

export interface QuantCategory {
  label: string;
  markets: Array<{ venue: string; symbol: string; label: string }>;
  setups: QuantSetup[];
}

export const QUANT: { generated: string; rule: { minWinRate: number }; strategiesTested: number; runs: number; categories: Record<QuantCat, QuantCategory> } = study as never;

// Expansion-gated setups (scripts/expansionStudy.ts): runs that pass the 70 % rule only on trades taken when the candle
// expansion forecast said 'big' (or 'quiet') next — in categories where that forecast has skill — and beat their
// ungated version. Merged into each category, after its ungated setups.
for (const g of (gatedStudy as unknown as { setups: Array<QuantSetup & { cat: QuantCat }> }).setups) {
  const c = QUANT.categories[g.cat];
  if (c) c.setups.push(g);
}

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
  if (venue === 'weltrade') {
    const g = (weltradeSpec(symbol)?.group ?? '').toLowerCase();
    const b = s.replace(/_R$/, '');
    if (g === 'syntx' || /BREAKX|SPIKEX|SFX|GAINX|PAINX/.test(b)) return 'synthetic';
    if (g === 'metals' || /^(XAU|XAG|XPT|XPD)/.test(b)) return b.startsWith('XAU') ? 'gold' : 'commodities';
    if (g === 'commodities') return 'commodities';
    if (g === 'crypto') return 'crypto';
    if (g.startsWith('indices')) return 'indices';
    if (g.includes('stock')) return 'stocks';
    if (g.startsWith('forex') || /^[A-Z]{6}$/.test(b)) return 'forex';
    return undefined;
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

/**
 * The expansion state a setup must see to fire on this market + timeframe, or undefined when it may fire in any state
 * (it also passed without a gate, or is not a study setup).
 */
export function expansionGateFor(id: string, venue: string, symbol: string, tfMs: number): 'big' | 'quiet' | undefined {
  const rows = quantSetupsFor(venue, symbol, tfMs).filter((s) => s.id === id);
  if (!rows.length || rows.some((s) => !s.gate)) return undefined;
  return rows[0].gate;
}

/** True when strategy `id` passed the quant study (profitably) for this market + timeframe and has not fallen short live. */
export function isQuantVerified(id: string, venue: string, symbol: string, tfMs: number): boolean {
  return quantSetupsFor(venue, symbol, tfMs).some((s) => s.id === id && s.avgR > 0) && !isQuantDegraded(id, venue, symbol, tfMs);
}

// ── Live forward tracking ────────────────────────────────────────────────────
// The study is a snapshot. Every setup's LIVE results (signals that triggered after tracking began, on exact bars)
// are compared with the study; a setup that falls short is flagged and dropped from "Verified only" until it
// recovers. Rule: ≥ 10 live trades and a win rate under 55 % or a negative average R.

export interface ForwardRecord {
  detector: string;
  venue: string;
  symbol: string;
  tfMs: number;
  resultR?: number;
  firstSeen: number;
  approx: boolean;
}
export interface ForwardStats {
  n: number;
  winRate: number;
  avgR: number;
  degraded: boolean;
}

export const FORWARD_RULE = { minTrades: 10, minWinRate: 0.55, minAvgR: 0 };
export const forwardKey = (id: string, venue: string, symbol: string, tfMs: number): string => `${id}|${venue}|${symbol.toUpperCase()}|${tfMs}`;

/** Live results per setup + market + timeframe, from records closed after `since` (ms). */
export function forwardStats(records: readonly ForwardRecord[], since: number): Map<string, ForwardStats> {
  const acc = new Map<string, number[]>();
  for (const r of records) {
    if (r.resultR === undefined || r.approx || r.firstSeen < since) continue;
    const k = forwardKey(r.detector, r.venue, r.symbol, r.tfMs);
    const a = acc.get(k) ?? [];
    a.push(r.resultR);
    acc.set(k, a);
  }
  const out = new Map<string, ForwardStats>();
  for (const [k, rs] of acc) {
    const n = rs.length;
    const winRate = rs.filter((x) => x > 0).length / n;
    const avgR = rs.reduce((a, b) => a + b, 0) / n;
    out.set(k, { n, winRate, avgR, degraded: n >= FORWARD_RULE.minTrades && (winRate < FORWARD_RULE.minWinRate || avgR < FORWARD_RULE.minAvgR) });
  }
  return out;
}

let degraded = new Set<string>();
/** Keys (forwardKey) of setups whose live results fell short; isQuantVerified skips them. */
export function setQuantDegraded(keys: Iterable<string>): void {
  degraded = new Set(keys);
}
export const isQuantDegraded = (id: string, venue: string, symbol: string, tfMs: number): boolean => degraded.has(forwardKey(id, venue, symbol, tfMs));
