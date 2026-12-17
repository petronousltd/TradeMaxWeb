/**
 * One-coin perps check for the Coin detail link row (src/ui/coinMount.ts): does this token have a long / short
 * market on Hyperliquid, and does that market pass the phase-1 rules (src/perps/eligibility.ts)?
 * Read-only; markets, independent spot prices and order books are cached in memory for 60 s so re-renders are free.
 * Uses the rule settings saved by the Perps window (localStorage 'trademax.coin.perps.v1').
 */
import { fetchBook, fetchMarkets, fetchSpot, quotesFor, type SpotSources } from './data';
import { depthWithin, eligibility, matchDiscovered, oracleCheck, RULES, type DiscoveredCoin, type PerpMarket, type Rules, type Status } from './eligibility';

const TTL = 60_000;
type Cached<T> = { at: number; p: Promise<T> };
let mk: Cached<PerpMarket[]> | undefined;
let sp: Cached<SpotSources> | undefined;
const books = new Map<string, Cached<number>>();

function cached<T>(c: Cached<T> | undefined, load: () => Promise<T>): Cached<T> {
  if (c && Date.now() - c.at < TTL) return c;
  const n = { at: Date.now(), p: load() };
  n.p.catch(() => (n.at = 0)); // a failure is not cached
  return n;
}

function rules(): Rules {
  try {
    const j = JSON.parse(localStorage.getItem('trademax.coin.perps.v1') ?? '{}') as Partial<Rules>;
    const n = (x: unknown, d: number) => (typeof x === 'number' && Number.isFinite(x) && x >= 0 ? x : d);
    return { ...RULES, minDayVolUsd: n(j.minDayVolUsd, RULES.minDayVolUsd), minDepth1PctUsd: n(j.minDepth1PctUsd, RULES.minDepth1PctUsd), maxDeviation: n(j.maxDeviation, RULES.maxDeviation) };
  } catch {
    return { ...RULES };
  }
}

export interface CoinPerp {
  /** 'none' = no perp with this symbol; 'other' = a perp with this symbol tracks a different coin. */
  status: Status | 'none' | 'other';
  market?: string;
  url?: string;
  text: string;
  title: string;
}

export async function coinPerp(coin: DiscoveredCoin): Promise<CoinPerp> {
  mk = cached(mk, () => fetchMarkets());
  const markets = await mk.p;
  const [hit] = matchDiscovered([coin], markets);
  if (!hit.perp) return { status: 'none', text: 'No perp', title: 'Spot only: no long / short market' };
  const url = `https://app.hyperliquid.xyz/trade/${encodeURIComponent(hit.perp)}`;
  if (!hit.sameCoin) return { status: 'other', market: hit.perp, url, text: `${hit.perp}: other coin`, title: hit.note };
  const m = markets.find((x) => x.name === hit.perp)!;
  const R = rules();
  sp = cached(sp, () => fetchSpot());
  let b = books.get(m.name);
  if (m.dayVolUsd >= R.minDayVolUsd) {
    b = cached(b, async () => {
      const ob = await fetchBook(m.name);
      return depthWithin(ob.bids, ob.asks, 0.01).min;
    });
    books.set(m.name, b);
  }
  const [spot, depth] = await Promise.all([sp.p, b ? b.p.catch(() => undefined) : Promise.resolve(undefined)]);
  const e = eligibility(m, depth, oracleCheck(m.markPx, quotesFor(m.name, spot), Date.now(), R), R);
  const word = { eligible: '✅ long/short', suspended: '⏸ paused', unsupported: '⛔ no', pending: '…' }[e.status];
  return {
    status: e.status,
    market: m.name,
    url,
    text: `Perp ${m.name} ${word}`,
    title: `Hyperliquid ${m.name} (${hit.note}).\n${e.checks.map((c) => `${c.ok === true ? '✔' : c.ok === false ? '✘' : '…'} ${c.text}`).join('\n')}`,
  };
}
