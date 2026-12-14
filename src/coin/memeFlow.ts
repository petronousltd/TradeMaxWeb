/**
 * Coin → Meme-coin flow: pure data for the on-chain transaction globe/map.
 *
 * Streams live DEX swaps for one or more meme-coin pools from GeckoTerminal
 * (networks/{net}/pools/{pool}/trades — keyless, CORS `access-control-allow-origin: *`, verified live),
 * reusing src/coin/api.ts getJson (queued under the GeckoTerminal rate limit, TTL-cached, setFetch-mockable).
 *
 * CRITICAL HONESTY: on-chain transactions have no physical location. Each blockchain is anchored to a FIXED
 * point on the globe (chainNode) purely so swaps have somewhere to appear; the counterparty scatter point
 * (scatterPoint, hashed from the signer address) is decorative only. Nothing here is geography.
 *
 * Pure data + stream orchestration, no DOM. Nothing here trades, signs or connects a wallet.
 */
import { getJson } from './api';
import { chainOf } from './chains';
import { bestPairs, parseDexPairs } from './parsers';

const GT = 'https://api.geckoterminal.com/api/v2';

export interface MemeCoin {
  chainId: string;
  address: string;
  symbol: string;
  /** Deepest pool (pair) address on this chain; resolved by resolvePool when missing. */
  poolAddress: string;
}

export interface MemeTrade {
  txHash: string;
  /** Transaction signer (tx_from_address). */
  wallet: string;
  kind: 'buy' | 'sell';
  /** Trade value in USD (volume_in_usd). */
  usd: number;
  /** The meme token's USD price for this trade. */
  priceUsd: number;
  /** ms since epoch. */
  ts: number;
  chainId: string;
  address: string;
  poolAddress: string;
  symbol: string;
}

type J = Record<string, unknown>;
const obj = (v: unknown): J | undefined => (v && typeof v === 'object' && !Array.isArray(v) ? (v as J) : undefined);
const arr = (v: unknown): unknown[] => (Array.isArray(v) ? v : []);
const str = (v: unknown): string => (typeof v === 'string' ? v : typeof v === 'number' ? String(v) : '');
const num = (v: unknown): number => {
  const n = typeof v === 'number' ? v : typeof v === 'string' && v.trim() !== '' ? Number(v) : NaN;
  return Number.isFinite(n) ? n : 0;
};
const low = (s: string) => s.toLowerCase();

// ── Parsing ──────────────────────────────────────────────────────────────────

/** networks/{net}/pools/{pool}/trades → { data: [{ attributes: { block_timestamp, tx_hash, … } }] }. */
export function parseTrades(raw: unknown, ctx: Pick<MemeCoin, 'chainId' | 'address' | 'poolAddress' | 'symbol'>): MemeTrade[] {
  const out: MemeTrade[] = [];
  const token = low(ctx.address);
  for (const it of arr(obj(raw)?.data)) {
    const a = obj(obj(it)?.attributes);
    if (!a) continue;
    const txHash = str(a.tx_hash);
    if (!txHash) continue;
    // Which leg is the meme token? Use its USD price; fall back to the base (to) side.
    const fromT = low(str(a.from_token_address));
    const toT = low(str(a.to_token_address));
    const priceUsd = token && fromT === token ? num(a.price_from_in_usd) : token && toT === token ? num(a.price_to_in_usd) : num(a.price_to_in_usd) || num(a.price_from_in_usd);
    out.push({
      txHash,
      wallet: str(a.tx_from_address),
      kind: str(a.kind) === 'sell' ? 'sell' : 'buy',
      usd: num(a.volume_in_usd),
      priceUsd,
      ts: Date.parse(str(a.block_timestamp)) || 0,
      chainId: ctx.chainId,
      address: ctx.address,
      poolAddress: ctx.poolAddress,
      symbol: ctx.symbol,
    });
  }
  return out;
}

// ── Fetch / resolve (reuses api.ts getJson) ───────────────────────────────────

const POLL_TTL = 5_000;

/** Fetch a pool's recent trades (optionally only trades ≥ minUsd). Returns [] for chains GeckoTerminal does not index. */
export async function fetchPoolTrades(coin: Pick<MemeCoin, 'chainId' | 'address' | 'poolAddress' | 'symbol'>, minUsd = 0): Promise<MemeTrade[]> {
  const net = chainOf(coin.chainId).gt;
  if (!net || !coin.poolAddress) return [];
  const q = minUsd > 0 ? `?trade_volume_in_usd_greater_than=${Math.max(0, Math.floor(minUsd))}` : '';
  const raw = await getJson(`${GT}/networks/${net}/pools/${encodeURIComponent(coin.poolAddress)}/trades${q}`, POLL_TTL);
  return parseTrades(raw, coin);
}

/** Resolve a token to its deepest-liquidity pool (DexScreener token-pairs). Returns undefined if none found. */
export async function resolvePool(chainId: string, address: string): Promise<{ poolAddress: string; symbol: string } | undefined> {
  try {
    const raw = await getJson(`https://api.dexscreener.com/token-pairs/v1/${encodeURIComponent(chainId)}/${encodeURIComponent(address)}`, 60_000);
    const best = [...bestPairs(parseDexPairs(raw))].sort((a, b) => b.liquidityUsd - a.liquidityUsd)[0];
    return best ? { poolAddress: best.pairAddress, symbol: best.symbol } : undefined;
  } catch {
    return undefined;
  }
}

/** Fill in pool addresses (and symbols) for coins that lack them. Pure of its own state; one call per coin. */
export async function resolveCoins(coins: ReadonlyArray<Partial<MemeCoin> & { chainId: string; address: string }>): Promise<MemeCoin[]> {
  const out: MemeCoin[] = [];
  for (const c of coins) {
    let poolAddress = c.poolAddress ?? '';
    let symbol = c.symbol ?? '';
    if (!poolAddress) {
      const r = await resolvePool(c.chainId, c.address);
      if (!r) continue;
      poolAddress = r.poolAddress;
      symbol = symbol || r.symbol;
    }
    out.push({ chainId: c.chainId, address: c.address, symbol: symbol || c.address.slice(0, 6), poolAddress });
  }
  return out;
}

// ── Blockchain anchor nodes (fixed, NOT geography) ────────────────────────────

/** A deliberately-placed point on the globe for each chain so its swaps have somewhere to appear. Not a location. */
export interface ChainNode {
  lon: number;
  lat: number;
  label: string;
  color: string;
}

const NODES: Record<string, ChainNode> = {
  ethereum: { lon: -30, lat: 40, label: 'Ethereum', color: '#8c9eff' },
  solana: { lon: -120, lat: 37, label: 'Solana', color: '#14f195' },
  bsc: { lon: 114, lat: 22, label: 'BNB Chain', color: '#f3ba2f' },
  base: { lon: -75, lat: 40, label: 'Base', color: '#2f6bff' },
  arbitrum: { lon: 10, lat: 20, label: 'Arbitrum', color: '#28a0f0' },
  polygon: { lon: 30, lat: 10, label: 'Polygon', color: '#8247e5' },
  avalanche: { lon: 60, lat: 30, label: 'Avalanche', color: '#e84142' },
  optimism: { lon: -20, lat: 55, label: 'Optimism', color: '#ff0420' },
  blast: { lon: 80, lat: 50, label: 'Blast', color: '#fcfc03' },
  sui: { lon: 140, lat: 0, label: 'Sui', color: '#6fbcf0' },
  ton: { lon: 95, lat: 45, label: 'TON', color: '#0098ea' },
  tron: { lon: 125, lat: -10, label: 'Tron', color: '#ff4b4b' },
  pulsechain: { lon: 0, lat: -30, label: 'PulseChain', color: '#ff57e6' },
  hyperevm: { lon: 150, lat: 35, label: 'HyperEVM', color: '#50d2c1' },
};

const DEG = Math.PI / 180;
/** Deterministic hash → unsigned 32-bit. */
export function hashStr(s: string): number {
  let h = 2166136261 >>> 0;
  for (let i = 0; i < s.length; i++) {
    h ^= s.charCodeAt(i);
    h = Math.imul(h, 16777619) >>> 0;
  }
  return h >>> 0;
}

/** Fixed anchor for a chain. Unknown chains get a stable pseudo-random point so they still render (clearly not geography). */
export function chainNode(chainId: string): ChainNode {
  const n = NODES[chainId];
  if (n) return n;
  const info = chainOf(chainId);
  const h = hashStr(chainId);
  const lon = ((h % 3600) / 10) - 180;
  const lat = (((h >>> 12) % 1200) / 10) - 60;
  const hue = h % 360;
  return { lon, lat, label: info.label, color: `hsl(${hue} 72% 62%)` };
}

/** Decorative "counterparty" point for a wallet, scattered deterministically by address hash. Not a location. */
export function scatterPoint(wallet: string): { lon: number; lat: number } {
  const h = hashStr(wallet || 'anon');
  const lon = ((h % 3600) / 10) - 180;
  // Keep within ±60° so points stay off the poles for a nicer arc.
  const lat = (((h >>> 11) % 1200) / 10) - 60;
  return { lon, lat };
}

/** Unit vector (x,y,z) for a lon/lat in degrees — shared with the globe renderer. */
export const toVec = (lat: number, lon: number): [number, number, number] => [Math.cos(lat * DEG) * Math.cos(lon * DEG), Math.sin(lat * DEG), Math.cos(lat * DEG) * Math.sin(lon * DEG)];

// ── Aggregates ────────────────────────────────────────────────────────────────

export interface Totals {
  buy: number;
  sell: number;
  n: number;
}
const addTo = (m: Map<string, Totals>, k: string, t: MemeTrade) => {
  const c = m.get(k) ?? { buy: 0, sell: 0, n: 0 };
  if (t.kind === 'buy') c.buy += t.usd;
  else c.sell += t.usd;
  c.n++;
  m.set(k, c);
};
export const totalsByCoin = (trades: readonly MemeTrade[]): Map<string, Totals> => {
  const m = new Map<string, Totals>();
  for (const t of trades) addTo(m, `${t.chainId}:${low(t.address)}`, t);
  return m;
};
export const totalsByChain = (trades: readonly MemeTrade[]): Map<string, Totals> => {
  const m = new Map<string, Totals>();
  for (const t of trades) addTo(m, t.chainId, t);
  return m;
};

/**
 * The `n` largest swaps in the buffer whose token's CONTRACT is verified (isVerified(t) === true),
 * optionally restricted to the last `windowMs`. Pure: verification state is supplied by the caller
 * (the UI resolves each tracked coin's on-chain explorer verification once and caches it), so this
 * stays testable and does no I/O. Sorted by USD descending, ties broken by most-recent; zero-USD
 * (and, within a window, stale) trades are ignored. Does not mutate the input buffer.
 */
export function topVerifiedSwaps(
  trades: readonly MemeTrade[],
  isVerified: (t: Pick<MemeTrade, 'chainId' | 'address'>) => boolean,
  n = 5,
  opts: { windowMs?: number; now?: number } = {},
): MemeTrade[] {
  const now = opts.now ?? Date.now();
  const since = opts.windowMs && opts.windowMs > 0 ? now - opts.windowMs : -Infinity;
  return trades
    .filter((t) => t.usd > 0 && t.ts >= since && isVerified(t))
    .slice()
    .sort((a, b) => b.usd - a.usd || b.ts - a.ts)
    .slice(0, Math.max(0, n));
}

/** Buy / sell USD per time bucket, oldest bucket first, ending at `now`. */
export function volumeTimeline(trades: readonly MemeTrade[], bucketMs: number, buckets: number, now = Date.now()): { buy: Float64Array; sell: Float64Array } {
  const buy = new Float64Array(buckets);
  const sell = new Float64Array(buckets);
  const start = now - bucketMs * buckets;
  for (const t of trades) {
    if (t.ts <= start || t.ts > now) continue;
    const i = Math.min(buckets - 1, Math.floor((t.ts - start) / bucketMs));
    if (t.kind === 'buy') buy[i] += t.usd;
    else sell[i] += t.usd;
  }
  return { buy, sell };
}

// ── Stream orchestration ──────────────────────────────────────────────────────

export interface StreamOpts {
  /** Rolling buffer cap (newest kept). Default 600. */
  max?: number;
  /** Ignore trades below this USD. Default 0. */
  minUsd?: number;
  /** New trade seen (oldest-first within a poll, so pulses animate in order). */
  onTrade?: (t: MemeTrade) => void;
  onError?: (coin: MemeCoin, err: unknown) => void;
  /** Test / injection hook; defaults to fetchPoolTrades. */
  fetcher?: (coin: MemeCoin, minUsd: number) => Promise<MemeTrade[]>;
}

/**
 * Polls each coin's pool for recent trades, dedupes by tx_hash across polls, and keeps a rolling buffer.
 * Buffer order is newest-first (trades[0] is the most recent). Timer-driven via start(); tests call pollAll().
 */
export class MemeFlowStream {
  coins: MemeCoin[];
  /** Newest first. */
  trades: MemeTrade[] = [];
  minUsd: number;
  private max: number;
  private onTrade?: StreamOpts['onTrade'];
  private onError?: StreamOpts['onError'];
  private fetcher: NonNullable<StreamOpts['fetcher']>;
  private seen = new Set<string>();
  private seenOrder: string[] = [];
  private timer: ReturnType<typeof setInterval> | undefined;
  private busy = false;

  constructor(coins: readonly MemeCoin[], opts: StreamOpts = {}) {
    this.coins = [...coins];
    this.max = opts.max ?? 600;
    this.minUsd = opts.minUsd ?? 0;
    this.onTrade = opts.onTrade;
    this.onError = opts.onError;
    this.fetcher = opts.fetcher ?? fetchPoolTrades;
  }

  setCoins(coins: readonly MemeCoin[]): void {
    this.coins = [...coins];
  }

  private remember(txHash: string): boolean {
    if (this.seen.has(txHash)) return false;
    this.seen.add(txHash);
    this.seenOrder.push(txHash);
    // Cap the dedupe memory at a few buffers' worth.
    if (this.seenOrder.length > this.max * 4) {
      const drop = this.seenOrder.splice(0, this.max);
      for (const h of drop) this.seen.delete(h);
    }
    return true;
  }

  /** Fetch one coin, add only unseen trades. Returns the new trades (oldest-first). */
  async pollCoin(coin: MemeCoin): Promise<MemeTrade[]> {
    let raw: MemeTrade[];
    try {
      raw = await this.fetcher(coin, this.minUsd);
    } catch (e) {
      this.onError?.(coin, e);
      return [];
    }
    // GeckoTerminal returns newest-first; reverse so new trades are appended oldest-first.
    const fresh: MemeTrade[] = [];
    for (let i = raw.length - 1; i >= 0; i--) {
      const t = raw[i];
      if (t.usd < this.minUsd) continue;
      if (!t.txHash || !this.remember(t.txHash)) continue;
      fresh.push(t);
    }
    if (fresh.length) {
      // Newest-first buffer.
      for (const t of fresh) {
        this.trades.unshift(t);
        this.onTrade?.(t);
      }
      if (this.trades.length > this.max) this.trades.length = this.max;
    }
    return fresh;
  }

  /** Poll every coin once (sequentially; api.ts already spaces GeckoTerminal requests). */
  async pollAll(): Promise<MemeTrade[]> {
    if (this.busy) return [];
    this.busy = true;
    const all: MemeTrade[] = [];
    try {
      for (const c of this.coins) all.push(...(await this.pollCoin(c)));
    } finally {
      this.busy = false;
    }
    return all;
  }

  start(intervalMs = 8_000): void {
    this.stop();
    void this.pollAll();
    this.timer = setInterval(() => void this.pollAll(), Math.max(6_000, Math.min(12_000, intervalMs)));
  }

  stop(): void {
    if (this.timer) clearInterval(this.timer);
    this.timer = undefined;
  }

  totalsByCoin(): Map<string, Totals> {
    return totalsByCoin(this.trades);
  }
  totalsByChain(): Map<string, Totals> {
    return totalsByChain(this.trades);
  }
  timeline(bucketMs: number, buckets: number, now?: number): { buy: Float64Array; sell: Float64Array } {
    return volumeTimeline(this.trades, bucketMs, buckets, now);
  }
}

/** A few well-known meme coins used when the user is tracking nothing (pools resolved at mount). */
export const DEFAULT_MEME_COINS: ReadonlyArray<{ chainId: string; address: string; symbol: string }> = [
  { chainId: 'ethereum', address: '0x6982508145454ce325ddbe47a25d4ec3d2311933', symbol: 'PEPE' },
  { chainId: 'solana', address: 'DezXAZ8z7PnrnRJjz3wXBoRgixCa6xjnB7YaB1pPB263', symbol: 'BONK' },
  { chainId: 'solana', address: 'EKpQGSJtjMFqKZ9KQanSqYXRcF8fBopzLHYxdM65zcjm', symbol: 'WIF' },
];

/** Watchlist key other Coin modules use (array of { chainId, address, symbol, added }). */
export const WATCH_KEY = 'trademax.coin.watch.v1';

/** Read the user's tracked coins from localStorage (shape used by coinMount). Safe without a DOM / storage. */
export function readWatchlist(store?: { getItem(k: string): string | null }): Array<{ chainId: string; address: string; symbol: string }> {
  try {
    const ls = store ?? (typeof localStorage !== 'undefined' ? localStorage : undefined);
    if (!ls) return [];
    const v = JSON.parse(ls.getItem(WATCH_KEY) ?? '[]') as Array<{ chainId?: unknown; address?: unknown; symbol?: unknown }>;
    if (!Array.isArray(v)) return [];
    return v
      .filter((x) => x && typeof x.chainId === 'string' && typeof x.address === 'string')
      .map((x) => ({ chainId: x.chainId as string, address: x.address as string, symbol: typeof x.symbol === 'string' ? x.symbol : '' }));
  } catch {
    return [];
  }
}
