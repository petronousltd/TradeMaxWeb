/**
 * Perps phase 1 (docs/perps/DESIGN.md §5–§8): which perpetual markets are fit to trade long / short, and why.
 * Pure logic: no network, no keys, no orders.
 *
 *  - perpBase: Hyperliquid market name → spot symbol + unit ('kPEPE' = 1,000 PEPE, so its price is 1,000 × PEPE).
 *  - depthWithin: USD resting within ±x % of mid on each side of an L2 book (the thinner side counts).
 *  - oracleCheck: the venue's mark against an independent median of exchange spot prices (Binance / Bybit / OKX):
 *    fewer than 2 independent live prices, or a gap above the limit, suspends the market in TradeMax (§6).
 *  - eligibility: listed · max leverage known · 24 h volume · depth inside 1 % · oracle OK → every check with its reason.
 *  - matchDiscovered: the Coin tab's discovered tokens (src/coin/universe.ts) against the perp list. A symbol match
 *    is only a NAME match: fresh memecoins often reuse a famous ticker, and the perp tracks the large-cap coin.
 */

export interface PerpMarket {
  /** Venue market name, e.g. 'FARTCOIN', 'kPEPE'. */
  name: string;
  maxLeverage: number;
  delisted: boolean;
  markPx: number;
  oraclePx: number;
  /** Funding rate per hour (fraction, e.g. 0.0000125 = 0.00125 %/h). */
  fundingH: number;
  /** 24 h traded notional, USD. */
  dayVolUsd: number;
  /** Open interest, USD. */
  oiUsd: number;
  prevDayPx: number;
}

export interface BookLevel {
  px: number;
  sz: number;
}

export interface SpotQuote {
  source: string;
  px: number;
  /** When the price was read (ms). */
  at: number;
}

export interface Rules {
  minDayVolUsd: number;
  minDepth1PctUsd: number;
  /** Largest allowed |mark − independent median| / median. */
  maxDeviation: number;
  minIndependent: number;
  /** A quote older than this is stale (ms). */
  staleMs: number;
}

export const RULES: Rules = { minDayVolUsd: 1_000_000, minDepth1PctUsd: 50_000, maxDeviation: 0.02, minIndependent: 2, staleMs: 120_000 };

/** 'kPEPE' → { base: 'PEPE', unit: 1000 }; 'WIF' → { base: 'WIF', unit: 1 }. */
export function perpBase(name: string): { base: string; unit: number } {
  return /^k[A-Z0-9]/.test(name) ? { base: name.slice(1), unit: 1000 } : { base: name, unit: 1 };
}

export function median(xs: readonly number[]): number {
  const s = xs.filter((x) => Number.isFinite(x) && x > 0).sort((a, b) => a - b);
  if (!s.length) return NaN;
  const m = s.length >> 1;
  return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2;
}

/** USD within ±pct of mid on the bid side and the ask side; `min` is the thinner side. */
export function depthWithin(bids: readonly BookLevel[], asks: readonly BookLevel[], pct: number): { bid: number; ask: number; min: number; mid: number } {
  const bb = bids[0]?.px;
  const ba = asks[0]?.px;
  if (!(bb > 0) || !(ba > 0)) return { bid: 0, ask: 0, min: 0, mid: NaN };
  const mid = (bb + ba) / 2;
  const bid = bids.filter((l) => l.px >= mid * (1 - pct)).reduce((s, l) => s + l.px * l.sz, 0);
  const ask = asks.filter((l) => l.px <= mid * (1 + pct)).reduce((s, l) => s + l.px * l.sz, 0);
  return { bid, ask, min: Math.min(bid, ask), mid };
}

export interface OracleState {
  ok: boolean;
  /** Independent median, in the perp's units (×1000 for k-markets). */
  index: number;
  /** (mark − index) / index. */
  deviation: number;
  live: SpotQuote[];
  stale: SpotQuote[];
  reason: string;
}

/** Mark price against independent exchange spot prices (already scaled to the perp's unit). */
export function oracleCheck(markPx: number, quotes: readonly SpotQuote[], now: number, r: Rules = RULES): OracleState {
  const live = quotes.filter((q) => q.px > 0 && now - q.at <= r.staleMs);
  const stale = quotes.filter((q) => q.px > 0 && now - q.at > r.staleMs);
  const index = median(live.map((q) => q.px));
  const deviation = Number.isFinite(index) && markPx > 0 ? (markPx - index) / index : NaN;
  if (live.length < r.minIndependent)
    return { ok: false, index, deviation, live, stale, reason: `only ${live.length} independent live price${live.length === 1 ? '' : 's'} (need ${r.minIndependent})${stale.length ? `, ${stale.length} stale` : ''}` };
  if (!(Math.abs(deviation) <= r.maxDeviation)) return { ok: false, index, deviation, live, stale, reason: `mark ${pct(deviation)} away from the independent median (limit ${pct(r.maxDeviation, 1)})` };
  return { ok: true, index, deviation, live, stale, reason: `mark within ${pct(Math.abs(deviation))} of ${live.length} independent prices` };
}

export type Status = 'eligible' | 'suspended' | 'unsupported' | 'pending';

export interface Check {
  id: 'listed' | 'leverage' | 'volume' | 'depth' | 'oracle';
  ok: boolean | undefined;
  text: string;
}

export interface Eligibility {
  status: Status;
  checks: Check[];
  /** The first failing check in plain words (or "all checks pass"). */
  reason: string;
}

/**
 * Every check with its reason. `depth1Pct` undefined = not measured yet (→ pending). A failing oracle check means
 * SUSPENDED (a temporary state); any other failure means UNSUPPORTED.
 */
export function eligibility(m: PerpMarket, depth1Pct: number | undefined, oracle: OracleState | undefined, r: Rules = RULES): Eligibility {
  const checks: Check[] = [
    { id: 'listed', ok: !m.delisted, text: m.delisted ? 'delisted on the venue' : 'listed on the venue' },
    { id: 'leverage', ok: m.maxLeverage > 0, text: m.maxLeverage > 0 ? `max leverage ${m.maxLeverage}×` : 'max leverage unknown' },
    { id: 'volume', ok: m.dayVolUsd >= r.minDayVolUsd, text: `24 h volume ${usd(m.dayVolUsd)} (need ${usd(r.minDayVolUsd)})` },
    { id: 'depth', ok: depth1Pct === undefined ? undefined : depth1Pct >= r.minDepth1PctUsd, text: depth1Pct === undefined ? 'order-book depth not measured yet' : `depth within 1 % ${usd(depth1Pct)} on the thinner side (need ${usd(r.minDepth1PctUsd)})` },
    { id: 'oracle', ok: oracle?.ok, text: oracle ? oracle.reason : 'independent prices not checked yet' },
  ];
  const firstBad = checks.find((c) => c.id !== 'oracle' && c.ok === false);
  if (firstBad) return { status: 'unsupported', checks, reason: firstBad.text };
  if (oracle && !oracle.ok) return { status: 'suspended', checks, reason: oracle.reason };
  const pending = checks.find((c) => c.ok === undefined);
  if (pending) return { status: 'pending', checks, reason: pending.text };
  return { status: 'eligible', checks, reason: 'all checks pass' };
}

/** Funding per hour → per 8 h and per year (simple, ×24×365), as fractions. */
export function fundingView(fundingH: number): { h8: number; apr: number } {
  return { h8: fundingH * 8, apr: fundingH * 24 * 365 };
}

export interface DiscoveredCoin {
  chainId: string;
  address: string;
  symbol: string;
  name: string;
  priceUsd: number;
  liq: number;
  createdAt: number;
}

export interface DiscoveredMatch {
  coin: DiscoveredCoin;
  /** Perp market with the same symbol, if any. */
  perp?: string;
  /** The coin's DEX price ÷ the perp's spot-unit price (≈ 1 when it is probably the same coin). */
  priceRatio?: number;
  sameCoin: boolean;
  note: string;
}

/**
 * Discovered tokens → perp market by symbol. Same symbol AND a price within ±10 % of the perp's spot-unit price is
 * "probably the same coin"; same symbol with a different price is another token reusing the name.
 */
export function matchDiscovered(coins: readonly DiscoveredCoin[], markets: readonly PerpMarket[]): DiscoveredMatch[] {
  const bySym = new Map<string, PerpMarket>();
  for (const m of markets) if (!m.delisted) bySym.set(perpBase(m.name).base.toUpperCase(), m);
  return coins.map((coin) => {
    const m = bySym.get(coin.symbol.trim().toUpperCase());
    if (!m) return { coin, sameCoin: false, note: 'no perp market — no DEX offers long / short on it (spot buy / sell only)' };
    const { unit } = perpBase(m.name);
    const ratio = coin.priceUsd > 0 && m.markPx > 0 ? coin.priceUsd / (m.markPx / unit) : NaN;
    const same = Number.isFinite(ratio) && Math.abs(ratio - 1) <= 0.1;
    return {
      coin,
      perp: m.name,
      priceRatio: Number.isFinite(ratio) ? ratio : undefined,
      sameCoin: same,
      note: same ? `perp ${m.name}: price matches, probably the same coin (check the contract)` : `name only: perp ${m.name} tracks another coin with this symbol (price ${Number.isFinite(ratio) ? `${ratio.toPrecision(3)}×` : 'unknown'})`,
    };
  });
}

export function usd(n: number): string {
  if (!Number.isFinite(n)) return '–';
  const a = Math.abs(n);
  return a >= 1e9 ? `$${(n / 1e9).toFixed(2)}B` : a >= 1e6 ? `$${(n / 1e6).toFixed(1)}M` : a >= 1e3 ? `$${(n / 1e3).toFixed(0)}k` : `$${n.toFixed(0)}`;
}

export function pct(x: number, d = 2): string {
  return Number.isFinite(x) ? `${(x * 100).toFixed(d)} %` : '–';
}
