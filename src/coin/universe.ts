/**
 * Coin universe: every coin any Coin source found (scanner: Trending / New / Launchpads with all their sources —
 * DexScreener, GeckoTerminal, Jupiter, pump.fun, CoinGecko, Coinranking, DEXTools, Zora, Clanker, four.meme … —
 * plus the auto pipeline's Find), one entry per token with its deepest pool and its name. The main chart's
 * "DEX pool" market list reads it, so coins show by name (BONK / SOL), not by contract address.
 * Kept in memory and in localStorage (`trademax.coin.universe.v1`, at most 600 entries, dropped after 24 h).
 * Event: 'trademax:coin-universe' (window) after each change.
 */
import { chainOf } from './chains';
import type { TokenPair } from './parsers';

export const UNIVERSE_KEY = 'trademax.coin.universe.v1';
export const UNIVERSE_MAX = 600;
const TTL = 24 * 3_600_000;

export interface UniverseCoin {
  chainId: string;
  address: string;
  /** Deepest known pool (GeckoTerminal / DexScreener pool address). */
  pool: string;
  symbol: string;
  quote: string;
  name: string;
  priceUsd: number;
  vol24: number;
  chg24: number;
  liq: number;
  /** Pair creation time (ms), 0 when unknown. */
  createdAt: number;
  /** Sources that listed it ('DexScreener', 'pump.fun', 'Coinranking · Trending' …). */
  origins: string[];
  /** Last time a source returned it (ms). */
  seen: number;
}

const coins = new Map<string, UniverseCoin>();
const key = (chainId: string, address: string) => `${chainId}:${address.toLowerCase()}`;
let loaded = false;

function load(now: number): void {
  if (loaded) return;
  loaded = true;
  try {
    const arr = JSON.parse(globalThis.localStorage?.getItem(UNIVERSE_KEY) ?? '[]') as unknown;
    if (!Array.isArray(arr)) return;
    for (const c of arr as UniverseCoin[])
      if (c && typeof c.chainId === 'string' && typeof c.address === 'string' && typeof c.pool === 'string' && now - (c.seen || 0) < TTL) coins.set(key(c.chainId, c.address), { ...c, origins: Array.isArray(c.origins) ? c.origins : [] });
  } catch {
    /* corrupt cache: start empty */
  }
}

function save(): void {
  try {
    globalThis.localStorage?.setItem(UNIVERSE_KEY, JSON.stringify([...coins.values()]));
  } catch {
    /* storage full / blocked: memory only */
  }
}

/** Adds / refreshes coins from any source. Pairs without a pool are skipped (nothing to chart). Returns how many were new. */
export function noteCoins(pairs: readonly TokenPair[], origin?: string, now = Date.now()): number {
  load(now);
  let fresh = 0;
  for (const p of pairs) {
    if (!p?.chainId || !p.address || !p.pairAddress || p.source === 'launchpad') continue;
    const k = key(p.chainId, p.address);
    const old = coins.get(k);
    const origins = [...new Set([...(old?.origins ?? []), ...(p.origins ?? []), ...(origin ? [origin] : [])])].slice(0, 8);
    const liq = p.liquidityUsd || 0;
    // Keep the deeper pool when two sources disagree.
    const keepOld = !!old && old.liq > liq;
    if (!old) fresh++;
    coins.set(k, {
      chainId: p.chainId,
      address: p.address,
      pool: keepOld ? old!.pool : p.pairAddress,
      symbol: p.symbol || old?.symbol || p.address.slice(0, 6),
      quote: (keepOld ? old!.quote : p.quoteSymbol) || old?.quote || '',
      name: p.name || old?.name || '',
      priceUsd: p.priceUsd || old?.priceUsd || 0,
      vol24: p.vol?.h24 ?? old?.vol24 ?? 0,
      chg24: p.chg?.h24 ?? old?.chg24 ?? 0,
      liq: keepOld ? old!.liq : liq,
      createdAt: p.createdAt || old?.createdAt || 0,
      origins,
      seen: now,
    });
  }
  if (coins.size > UNIVERSE_MAX) {
    const drop = [...coins.values()].sort((a, b) => a.seen - b.seen || a.vol24 - b.vol24).slice(0, coins.size - UNIVERSE_MAX);
    for (const c of drop) coins.delete(key(c.chainId, c.address));
  }
  save();
  if (typeof window !== 'undefined' && typeof CustomEvent !== 'undefined') window.dispatchEvent(new CustomEvent('trademax:coin-universe', { detail: { n: coins.size, fresh } }));
  return fresh;
}

/** Every known coin seen in the last 24 h, busiest first. */
export function universe(now = Date.now()): UniverseCoin[] {
  load(now);
  for (const [k, c] of coins) if (now - c.seen >= TTL) coins.delete(k);
  return [...coins.values()].sort((a, b) => b.vol24 - a.vol24);
}

/** GeckoTerminal `network:pool` chart symbol of a coin ('' when the chain has no GeckoTerminal network). */
export function chartSymbol(c: Pick<UniverseCoin, 'chainId' | 'pool'>): string {
  const net = chainOf(c.chainId).gt;
  if (!net || !c.pool) return '';
  return `${net}:${/^0x[0-9a-f]+$/i.test(c.pool) ? c.pool.toLowerCase() : c.pool}`;
}

/** Test hook. */
export function _resetUniverse(): void {
  coins.clear();
  loaded = true;
}
