/**
 * Extra discovery sources for the Coin scanner and how their answers become scanner rows. Pure parsers, no I/O
 * (fetchers live in coin/api.ts). Each source yields SourceHits; the scanner resolves them through DexScreener
 * (pairs, liquidity, socials) and keeps the launchpad facts (launchpad, bonding curve, creator, origins) on the pair.
 * Tokens DexScreener has not indexed yet (minutes-old bonding-curve launches) become 'launchpad' rows built from the hit.
 *
 * Verified live 2026-12-14 (Node fetch, `Origin: https://example.com`):
 *   PumpPortal socket  wss://pumpportal.fun/api/data       ✔ foreign Origin accepted (new tokens + migrations, keyless)
 *   Jupiter tokens v2  lite-api.jup.ag/tokens/v2/…          ✔ 200, ACAO echoes the Origin, x-ratelimit headers
 *   CoinGecko public   api.coingecko.com/api/v3/…           ✔ 200, ACAO * (coins/list?include_platform=true ≈ 3.8 MB)
 *   DexScreener CTO    api.dexscreener.com/community-takeovers/latest/v1  ✔ 200, ACAO *
 *   Zora explore       api-sdk.zora.engineering/explore     ✔ 200, ACAO *
 *   Clanker            www.clanker.world/api/tokens         ✔ 200 but no ACAO → routed via the same-origin proxy
 *   GeckoTerminal dex pools (four.meme on BSC)              ✔ 200, ACAO * (GT's ~30/min limit applies)
 *   pump.fun frontend API                                   ✖ 403 "Not allowed by CORS" (404 without an Origin)
 *   four.meme own API                                        ✖ no public listing endpoint found (404) → GeckoTerminal
 */
import { curveOf, launchpadName, type PumpLaunch } from './pumpfun';
import type { Social, TokenPair } from './parsers';

export type SourceId = 'dexscreener' | 'geckoterminal' | 'dexcto' | 'pumpportal' | 'jupiter' | 'coingecko' | 'zora' | 'clanker' | 'gtlaunch' | 'dextools' | 'coinranking';
export type ScanMode = 'trending' | 'new' | 'launchpads';

export interface SourceDef {
  id: SourceId;
  label: string;
  /** Host shown in the live status (hostStatus key). */
  host: string;
  modes: ScanMode[];
  on: boolean;
  desc: string;
}
export const SOURCE_DEFS: readonly SourceDef[] = [
  { id: 'dexscreener', label: 'DexScreener', host: 'api.dexscreener.com', modes: ['trending', 'new'], on: true, desc: 'Boosted tokens (trending) and new token profiles' },
  { id: 'geckoterminal', label: 'GeckoTerminal', host: 'api.geckoterminal.com', modes: ['trending', 'new'], on: true, desc: 'Trending and new pools on every chain' },
  { id: 'dexcto', label: 'DexScreener CTO', host: 'api.dexscreener.com', modes: ['trending'], on: true, desc: 'Community takeovers (latest)' },
  { id: 'jupiter', label: 'Jupiter', host: 'lite-api.jup.ag', modes: ['trending', 'new', 'launchpads'], on: true, desc: 'Solana: trending / newest tokens with launchpad, organic score and audit fields' },
  { id: 'coingecko', label: 'CoinGecko', host: 'api.coingecko.com', modes: ['trending'], on: true, desc: 'Trending coins and top meme-token markets, mapped to contracts' },
  { id: 'pumpportal', label: 'pump.fun', host: 'pumpportal.fun', modes: ['launchpads'], on: true, desc: 'Live pump.fun launches and migrations (PumpPortal data socket)' },
  { id: 'zora', label: 'Zora', host: 'api-sdk.zora.engineering', modes: ['launchpads'], on: true, desc: 'Base: newest Zora coins' },
  { id: 'clanker', label: 'Clanker', host: 'www.clanker.world', modes: ['launchpads'], on: true, desc: 'Base: newest Clanker tokens (via the app proxy: no CORS)' },
  { id: 'dextools', label: 'DEXTools', host: 'public-api.dextools.io', modes: ['trending'], on: true, desc: 'Hot pools and top gainers per chain. Needs your DEXTools API key (Coin → Settings); skipped without one' },
  { id: 'coinranking', label: 'Coinranking', host: 'api.coinranking.com', modes: ['trending'], on: true, desc: 'Coinranking lists (pick them in Coin settings): Shitcoins, Top 100, Trending, Top gainers, Top losers, New coins, mapped to contracts. Keyless: 2,500 calls/month, so more lists = each refreshed less often' },
  { id: 'gtlaunch', label: 'four.meme', host: 'api.geckoterminal.com', modes: ['launchpads'], on: true, desc: 'BSC: busiest four.meme pools (GeckoTerminal)' },
];
export const sourceDef = (id: SourceId) => SOURCE_DEFS.find((d) => d.id === id) as SourceDef;
/**
 * DEXTools v2 ranking response ({ data: [{ rank, address: pool, mainToken: { address, name, symbol }, ... }] }) as hits.
 * Tolerant of shape drift: a row without a main-token address is skipped.
 */
export function parseDextoolsRanking(raw: unknown, chainId: string): SourceHit[] {
  const rows = (raw as { data?: unknown } | null)?.data;
  if (!Array.isArray(rows)) return [];
  const out: SourceHit[] = [];
  for (const r of rows) {
    const t = (r as { mainToken?: { address?: unknown; name?: unknown; symbol?: unknown } } | null)?.mainToken;
    const address = typeof t?.address === 'string' ? t.address : '';
    if (!address) continue;
    out.push({ chainId, address, origin: 'DEXTools', name: typeof t?.name === 'string' ? t.name : undefined, symbol: typeof t?.symbol === 'string' ? t.symbol : undefined, links: [] });
  }
  return out;
}

/** Coinranking lists the keyless API serves (All-time highs / Most favorited have no public endpoint). */
export const CR_LISTS = [
  { id: 'shitcoins', label: 'Shitcoins', path: 'coins?tags%5B%5D=shitcoins&orderBy=24hVolume&orderDirection=desc&limit=50' },
  { id: 'top100', label: 'Top 100', path: 'coins?orderBy=marketCap&orderDirection=desc&limit=100' },
  { id: 'trending', label: 'Trending', path: 'coins/trending?limit=50' },
  { id: 'gainers', label: 'Top gainers', path: 'coins?orderBy=change&orderDirection=desc&timePeriod=24h&limit=50' },
  { id: 'losers', label: 'Top losers', path: 'coins?orderBy=change&orderDirection=asc&timePeriod=24h&limit=50' },
  { id: 'new', label: 'New coins', path: 'coins?orderBy=listedAt&orderDirection=desc&limit=50' },
] as const;
export type CrList = (typeof CR_LISTS)[number]['id'];
export const CR_DEFAULT: CrList[] = ['shitcoins', 'trending', 'gainers', 'new'];
/** At most this many lists: the keyless burst limit is 5 calls a minute. */
export const CR_MAX_LISTS = 5;
/** Saved list ids, cleaned (unknown dropped, at most CR_MAX_LISTS, default when none). */
export function crListsOf(v: unknown): CrList[] {
  const ids = new Set<string>(CR_LISTS.map((l) => l.id));
  const out = Array.isArray(v) ? [...new Set(v.filter((x): x is CrList => typeof x === 'string' && ids.has(x)))].slice(0, CR_MAX_LISTS) : [];
  return out.length ? out : [...CR_DEFAULT];
}
/** Cache time per list so all ticked lists together stay near 2,200 calls a month (20 min × number of lists). */
export const crTtlMs = (n: number) => 20 * 60_000 * Math.max(1, n);

/** Coinranking blockchain slugs → DexScreener chain ids (only chains the app can check / trade). */
const CR_CHAINS: Record<string, string> = { ethereum: 'ethereum', 'bnb-smart-chain': 'bsc', solana: 'solana', base: 'base', polygon: 'polygon', arbitrum: 'arbitrum', optimism: 'optimism', avalanche: 'avalanche', 'linea': 'linea', tron: 'tron' };

/**
 * Coinranking /v2/coins answer as hits: each coin's first contract on a supported chain ("ethereum/0x…").
 * Coins with no supported contract (native coins, Cosmos factory denoms…) are skipped.
 */
export function parseCoinranking(raw: unknown, origin = 'Coinranking'): SourceHit[] {
  const coins = arr(obj(obj(raw)?.data)?.coins);
  const out: SourceHit[] = [];
  for (const c0 of coins) {
    const c = obj(c0);
    if (!c) continue;
    let chainId = '';
    let address = '';
    for (const ca of arr(c.contractAddresses)) {
      const s = str(ca).trim();
      const i = s.indexOf('/');
      const ch = i > 0 ? CR_CHAINS[s.slice(0, i)] : undefined;
      const a = i > 0 ? s.slice(i + 1).trim() : '';
      if (ch && a && !a.includes('/')) {
        chainId = ch;
        address = a;
        break;
      }
    }
    if (!chainId) continue;
    const hit: SourceHit = { chainId, address, origin, name: str(c.name) || undefined, symbol: str(c.symbol) || undefined, links: [] };
    const icon = str(c.iconUrl);
    if (/^https:\/\//.test(icon)) hit.icon = icon;
    const f = (v: unknown) => {
      const n = typeof v === 'number' ? v : typeof v === 'string' && v.trim() ? Number(v) : NaN;
      return Number.isFinite(n) ? n : undefined;
    };
    const mc = f(c.marketCap);
    if (mc !== undefined) hit.mcapUsd = mc;
    const px = f(c.price);
    if (px !== undefined) hit.priceUsd = px;
    const vol = f(c['24hVolume']);
    if (vol !== undefined) hit.vol24 = vol;
    const ch = f(c.change);
    if (ch !== undefined) hit.chg24 = ch;
    out.push(hit);
  }
  return out;
}

export const sourceOn = (id: SourceId, prefs: Partial<Record<string, boolean>> | undefined) => prefs?.[id] ?? sourceDef(id).on;

export interface SourceHit {
  chainId: string;
  address: string;
  /** Source label shown on the row ('pump.fun', 'Jupiter', 'CoinGecko', …). */
  origin: string;
  launchpad?: string;
  name?: string;
  symbol?: string;
  icon?: string;
  createdAt?: number;
  mcapUsd?: number;
  priceUsd?: number;
  liquidityUsd?: number;
  vol24?: number;
  chg24?: number;
  buys24?: number;
  sells24?: number;
  creator?: string;
  links: Social[];
  curve?: TokenPair['curve'];
}

type J = Record<string, unknown>;
const obj = (v: unknown): J | undefined => (v && typeof v === 'object' && !Array.isArray(v) ? (v as J) : undefined);
const arr = (v: unknown): unknown[] => (Array.isArray(v) ? v : []);
const str = (v: unknown): string => (typeof v === 'string' ? v : typeof v === 'number' ? String(v) : '');
const num = (v: unknown): number | undefined => {
  const x = typeof v === 'number' ? v : typeof v === 'string' && v.trim() ? Number(v) : NaN;
  return Number.isFinite(x) ? x : undefined;
};
const time = (v: unknown): number | undefined => {
  const t = typeof v === 'number' ? v : Date.parse(str(v));
  return Number.isFinite(t) && t > 0 ? t : undefined;
};
const httpUrl = (u: string) => (/^https?:\/\//i.test(u) ? u : '');
const linkType = (name: string, url: string): string => {
  const n = name.toLowerCase();
  if (n === 'x' || n.includes('twitter') || /\/\/(www\.)?(x|twitter)\.com\//i.test(url)) return 'twitter';
  if (n.includes('telegram') || /t\.me\//i.test(url)) return 'telegram';
  if (n.includes('discord')) return 'discord';
  if (n.includes('farcaster') || /warpcast\.com/i.test(url)) return 'farcaster';
  return 'website';
};
const addLink = (links: Social[], name: string, url: unknown) => {
  const u = httpUrl(str(url));
  if (u && !links.some((l) => l.url === u)) links.push({ type: linkType(name, u), url: u });
};

// ── Jupiter tokens v2 ──────────────────────────────────────────────────────

/** lite-api.jup.ag/tokens/v2/{recent | toptrending/1h | toporganicscore/1h | toptraded/1h | search}: Solana tokens. */
export function parseJupTokens(raw: unknown, origin = 'Jupiter'): SourceHit[] {
  return arr(raw)
    .map((r): SourceHit | undefined => {
      const t = obj(r);
      const address = str(t?.id);
      if (!t || !address) return undefined;
      const links: Social[] = [];
      addLink(links, 'twitter', t.twitter);
      addLink(links, 'telegram', t.telegram);
      addLink(links, 'discord', t.discord);
      addLink(links, 'website', t.website);
      const st = obj(t.stats24h);
      const hit: SourceHit = { chainId: 'solana', address, origin, links, name: str(t.name) || undefined, symbol: str(t.symbol) || undefined };
      if (httpUrl(str(t.icon))) hit.icon = str(t.icon);
      const lp = launchpadName(str(t.launchpad) || undefined);
      if (lp) hit.launchpad = lp;
      const created = time(obj(t.firstPool)?.createdAt) ?? time(t.createdAt);
      if (created) hit.createdAt = created;
      const mc = num(t.mcap) ?? num(t.fdv);
      if (mc !== undefined) hit.mcapUsd = mc;
      const px = num(t.usdPrice);
      if (px !== undefined) hit.priceUsd = px;
      const liq = num(t.liquidity);
      if (liq !== undefined) hit.liquidityUsd = liq;
      if (st) {
        const v = (num(st.buyVolume) ?? 0) + (num(st.sellVolume) ?? 0);
        if (v > 0) hit.vol24 = v;
        const c = num(st.priceChange);
        if (c !== undefined) hit.chg24 = c;
        const b = num(st.numBuys);
        if (b !== undefined) hit.buys24 = b;
        const s = num(st.numSells);
        if (s !== undefined) hit.sells24 = s;
      }
      if (str(t.dev)) hit.creator = str(t.dev);
      if (str(t.graduatedPool)) hit.curve = { complete: true, progress: 100, migratedAt: time(t.graduatedAt) };
      else if (lp) hit.curve = { complete: false };
      return hit;
    })
    .filter((x): x is SourceHit => !!x);
}

// ── CoinGecko ──────────────────────────────────────────────────────────────

/** CoinGecko platform key → scanner chain id (only chains the scanner covers). */
const CG_PLATFORM: Record<string, string> = {
  solana: 'solana',
  ethereum: 'ethereum',
  'binance-smart-chain': 'bsc',
  base: 'base',
  'arbitrum-one': 'arbitrum',
  'polygon-pos': 'polygon',
  avalanche: 'avalanche',
  'optimistic-ethereum': 'optimism',
  tron: 'tron',
  sui: 'sui',
  'the-open-network': 'ton',
  sonic: 'sonic',
  blast: 'blast',
  linea: 'linea',
  hyperevm: 'hyperevm',
  berachain: 'berachain',
  abstract: 'abstract',
};
export type CgPlatforms = Map<string, Array<{ chainId: string; address: string }>>;
/** coins/list?include_platform=true → coin id → contract addresses on supported chains. */
export function parseCgPlatforms(raw: unknown): CgPlatforms {
  const m: CgPlatforms = new Map();
  for (const r of arr(raw)) {
    const o = obj(r);
    const id = str(o?.id);
    const pl = obj(o?.platforms);
    if (!id || !pl) continue;
    const out: Array<{ chainId: string; address: string }> = [];
    for (const [k, v] of Object.entries(pl)) {
      const c = CG_PLATFORM[k];
      const a = str(v).trim();
      if (c && a) out.push({ chainId: c, address: a });
    }
    if (out.length) m.set(id, out);
  }
  return m;
}
export interface CgCoin {
  id: string;
  name: string;
  symbol: string;
  image?: string;
  mcap?: number;
  price?: number;
  vol24?: number;
  chg24?: number;
}
/** search/trending (coins[].item) and coins/markets rows → CoinGecko coins. */
export function parseCgCoins(raw: unknown): CgCoin[] {
  const o = obj(raw);
  const list = o ? arr(o.coins).map((c) => obj(obj(c)?.item)) : arr(raw).map(obj);
  const out: CgCoin[] = [];
  for (const c of list) {
    const id = str(c?.id);
    if (!c || !id) continue;
    const d = obj(c.data);
    const coin: CgCoin = { id, name: str(c.name), symbol: str(c.symbol).toUpperCase() };
    const img = str(c.image) || str(c.large) || str(c.small) || str(c.thumb);
    if (httpUrl(img)) coin.image = img;
    const mc = num(c.market_cap) ?? (d ? num(String(d.market_cap ?? '').replace(/[$,]/g, '')) : undefined);
    if (mc) coin.mcap = mc;
    const px = num(c.current_price) ?? num(d?.price);
    if (px !== undefined) coin.price = px;
    const v = num(c.total_volume) ?? (d ? num(String(d.total_volume ?? '').replace(/[$,]/g, '')) : undefined);
    if (v) coin.vol24 = v;
    const ch = num(c.price_change_percentage_24h) ?? num(obj(d?.price_change_percentage_24h)?.usd);
    if (ch !== undefined) coin.chg24 = ch;
    out.push(coin);
  }
  return out;
}
/** CoinGecko coins mapped to contracts (one hit per supported chain the coin is deployed on). */
export function cgHits(coins: readonly CgCoin[], platforms: CgPlatforms): SourceHit[] {
  const out: SourceHit[] = [];
  const seen = new Set<string>();
  for (const c of coins) {
    for (const p of platforms.get(c.id) ?? []) {
      const k = `${p.chainId}:${p.address.toLowerCase()}`;
      if (seen.has(k)) continue;
      seen.add(k);
      out.push({ chainId: p.chainId, address: p.address, origin: 'CoinGecko', name: c.name, symbol: c.symbol, icon: c.image, mcapUsd: c.mcap, priceUsd: c.price, vol24: c.vol24, chg24: c.chg24, links: [] });
    }
  }
  return out;
}

// ── Base launchpads ────────────────────────────────────────────────────────

const EVM_CHAIN: Record<number, string> = { 1: 'ethereum', 8453: 'base', 42161: 'arbitrum', 56: 'bsc', 10: 'optimism', 137: 'polygon', 130: 'unichain', 2741: 'abstract' };
const isEvm = (a: string) => /^0x[0-9a-fA-F]{40}$/.test(a);

/** api-sdk.zora.engineering/explore?listType=NEW → Zora coins. */
export function parseZoraExplore(raw: unknown): SourceHit[] {
  const edges = arr(obj(obj(raw)?.exploreList)?.edges);
  const out: SourceHit[] = [];
  for (const e of edges) {
    const n = obj(obj(e)?.node);
    const address = str(n?.address);
    if (!n || !isEvm(address) || n.platformBlocked === true) continue;
    const chainId = EVM_CHAIN[num(n.chainId) ?? 8453];
    if (!chainId) continue;
    const media = obj(n.mediaContent);
    const hit: SourceHit = { chainId, address, origin: 'Zora', launchpad: 'Zora', name: str(n.name) || undefined, symbol: str(n.symbol) || undefined, links: [] };
    const img = str(obj(media?.previewImage)?.small) || str(media?.small) || str(obj(media?.previewImage)?.medium);
    if (httpUrl(img)) hit.icon = img;
    const c = time(n.createdAt);
    if (c) hit.createdAt = c;
    const mc = num(n.marketCap);
    if (mc !== undefined) hit.mcapUsd = mc;
    const v = num(n.volume24h);
    if (v !== undefined) hit.vol24 = v;
    if (isEvm(str(n.creatorAddress))) hit.creator = str(n.creatorAddress);
    const handle = str(obj(n.creatorProfile)?.handle);
    if (handle && /^[\w.-]{1,40}$/.test(handle)) addLink(hit.links, 'website', `https://zora.co/@${handle}`);
    out.push(hit);
  }
  return out;
}

/** www.clanker.world/api/tokens (newest first) → Clanker tokens. */
export function parseClanker(raw: unknown): SourceHit[] {
  const out: SourceHit[] = [];
  for (const r of arr(obj(raw)?.data)) {
    const t = obj(r);
    const address = str(t?.contract_address);
    if (!t || !isEvm(address)) continue;
    const chainId = EVM_CHAIN[num(t.chain_id) ?? 8453];
    if (!chainId) continue;
    const hit: SourceHit = { chainId, address, origin: 'Clanker', launchpad: 'Clanker', name: str(t.name) || undefined, symbol: str(t.symbol) || undefined, links: [] };
    if (httpUrl(str(t.img_url))) hit.icon = str(t.img_url);
    const c = time(t.deployed_at) ?? time(t.created_at);
    if (c) hit.createdAt = c;
    for (const l of arr(t.socialLinks)) addLink(hit.links, str(obj(l)?.name), obj(l)?.link);
    const m = obj(t.market);
    if (m) {
      const mc = num(m.marketCap);
      if (mc !== undefined) hit.mcapUsd = mc;
      const px = num(m.priceUsd);
      if (px !== undefined) hit.priceUsd = px;
      const liq = num(m.liquidityUsd);
      if (liq !== undefined) hit.liquidityUsd = liq;
      const v = num(m.volume24h);
      if (v !== undefined) hit.vol24 = v;
      const ch = num(m.priceChangePercent24h);
      if (ch !== undefined) hit.chg24 = ch;
      const b = num(m.buys24h);
      if (b !== undefined) hit.buys24 = b;
      const s = num(m.sells24h);
      if (s !== undefined) hit.sells24 = s;
    }
    const creator = str(t.msg_sender) || str(t.admin);
    if (isEvm(creator)) hit.creator = creator;
    out.push(hit);
  }
  return out;
}

// ── pump.fun live launches ────────────────────────────────────────────────

/** PumpPortal launches → hits (market cap in USD needs the SOL price; 0 leaves it unknown). */
export function pumpHits(launches: readonly PumpLaunch[], solUsd: number): SourceHit[] {
  return launches.map((l) => {
    const hit: SourceHit = { chainId: 'solana', address: l.mint, origin: 'pump.fun', launchpad: 'pump.fun', name: l.name || undefined, symbol: l.symbol || undefined, createdAt: l.seenAt, links: [] };
    if (l.creator) hit.creator = l.creator;
    if (l.marketCapSol !== undefined && solUsd > 0) hit.mcapUsd = l.marketCapSol * solUsd;
    hit.curve = l.migratedAt ? { complete: true, progress: 100, migratedAt: l.migratedAt, migratedTo: l.migratedPool === 'pump-amm' || !l.migratedPool ? 'PumpSwap' : l.migratedPool } : { complete: false, ...(l.progress !== undefined ? { progress: l.progress } : {}) };
    return hit;
  });
}

// ── Merging ────────────────────────────────────────────────────────────────

const zero = () => ({ m5: 0, h1: 0, h6: 0, h24: 0 });
/** A scanner row for a token no market-data source indexed yet, built from what its launchpad / list said. */
export function hitToPair(h: SourceHit): TokenPair {
  const mc = h.mcapUsd ?? 0;
  const p: TokenPair = {
    chainId: h.chainId,
    dexId: 'launchpad',
    pairAddress: h.address,
    address: h.address,
    name: h.name || h.address.slice(0, 6),
    symbol: h.symbol || '?',
    quoteSymbol: h.chainId === 'solana' ? 'SOL' : '',
    priceUsd: h.priceUsd ?? (mc > 0 ? mc / 1e9 : 0),
    liquidityUsd: h.liquidityUsd ?? 0,
    fdv: mc,
    mcap: mc,
    vol: { ...zero(), h24: h.vol24 ?? 0 },
    chg: { ...zero(), h24: h.chg24 ?? 0 },
    buys: { ...zero(), h24: h.buys24 ?? 0 },
    sells: { ...zero(), h24: h.sells24 ?? 0 },
    createdAt: h.createdAt ?? 0,
    websites: h.links.filter((l) => l.type === 'website').map((l) => l.url),
    socials: h.links.filter((l) => l.type !== 'website'),
    boosts: 0,
    source: 'launchpad',
  };
  if (h.icon) p.imageUrl = h.icon;
  return p;
}

const keyOf = (c: string, a: string) => `${c}:${a.toLowerCase()}`;
/**
 * Puts the source facts on the resolved pairs (origins, launchpad, curve, creator, missing icon / socials / age) and
 * appends hits no pair matched as 'launchpad' rows. `origins` maps token key → labels of every source that listed it.
 */
export function mergeHits(pairs: readonly TokenPair[], hits: readonly SourceHit[], origins: ReadonlyMap<string, ReadonlySet<string>>, solUsd: number): TokenPair[] {
  const byKey = new Map<string, SourceHit[]>();
  for (const h of hits) {
    const k = keyOf(h.chainId, h.address);
    const l = byKey.get(k) ?? [];
    l.push(h);
    byKey.set(k, l);
  }
  const apply = (p0: TokenPair, hs: readonly SourceHit[]): TokenPair => {
    const p: TokenPair = { ...p0, websites: [...p0.websites], socials: [...p0.socials] };
    const k = keyOf(p.chainId, p.address);
    for (const h of hs) {
      p.launchpad ??= h.launchpad;
      p.creator ??= h.creator;
      if (!p.imageUrl && h.icon) p.imageUrl = h.icon;
      if (!p.createdAt && h.createdAt) p.createdAt = h.createdAt;
      if (h.curve && (!p.curve || (h.curve.complete && !p.curve.complete))) p.curve = { ...h.curve };
      for (const l of h.links) {
        if (l.type === 'website') {
          if (!p.websites.includes(l.url)) p.websites.push(l.url);
        } else if (!p.socials.some((s) => s.url === l.url)) p.socials.push(l);
      }
    }
    const o = origins.get(k);
    if (o?.size) p.origins = [...o];
    const c = curveOf(p, solUsd);
    if (c.launchpad) p.launchpad = c.launchpad;
    if (c.curve) p.curve = c.curve;
    return p;
  };
  const out = pairs.map((p) => apply(p, byKey.get(keyOf(p.chainId, p.address)) ?? []));
  const have = new Set(out.map((p) => keyOf(p.chainId, p.address)));
  for (const [k, hs] of byKey) {
    if (have.has(k)) continue;
    have.add(k);
    // A bare mint (e.g. a migration event for a launch this session never saw) is not worth a nameless row.
    if (!hs.some((h) => h.name || h.symbol)) continue;
    // Merge every hit's numbers: the first with a value wins.
    const base: SourceHit = { ...hs[0], links: [] };
    for (const h of hs) for (const f of ['name', 'symbol', 'icon', 'createdAt', 'mcapUsd', 'priceUsd', 'liquidityUsd', 'vol24', 'chg24', 'buys24', 'sells24'] as const) if (base[f] === undefined && h[f] !== undefined) (base as unknown as Record<string, unknown>)[f] = h[f];
    out.push(apply(hitToPair(base), hs));
  }
  return out;
}

/** Records that `label` listed each token (for the row's source tags). */
export function noteOrigins(into: Map<string, Set<string>>, label: string, items: ReadonlyArray<{ chainId: string; address: string }>): void {
  for (const it of items) {
    const k = keyOf(it.chainId, it.address);
    const s = into.get(k) ?? new Set<string>();
    s.add(label);
    into.set(k, s);
  }
}
