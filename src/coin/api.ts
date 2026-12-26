/**
 * Coin tab data access: keyless public APIs fetched straight from the renderer (all send CORS headers), with a
 * per-host request queue (spacing under each provider's free rate limit), a TTL cache and in-flight de-duplication.
 *   DexScreener  ~300 req/min  → 220 ms spacing, 60 s cache (pairs), 5 min (profiles)
 *   GeckoTerminal ~30 req/min  → 2.2 s spacing, 2 min cache
 *   GoPlus (free tier)         → 1.5 s spacing, 5 min cache per token
 *   honeypot.is / RugCheck / Sourcify / DEXTools → 0.6–1.2 s spacing, 5 min cache (Sourcify 1 h)
 * DEXTools is used only when the user saved an API key. Nothing here trades or touches a wallet.
 */
import { chainOf, isEvmAddress } from './chains';
import { scanSources, type CodeReport } from './contractScan';
import {
  bestPairs,
  bitqueryTradersQuery,
  mergeSecurity,
  parseBirdeyeOverview,
  parseBirdeyeSecurity,
  parseBitqueryTraders,
  parseDexPairs,
  parseDexProfiles,
  parseDextoolsAudit,
  parseGoPlusEvm,
  parseGoPlusSolana,
  parseGtOhlcv,
  parseGtPools,
  parseHoneypotIs,
  parseRugCheck,
  parseSourcify,
  type Candle,
  type Security,
  type SourceFile,
  type TokenPair,
  type TokenRef,
  type Traders,
} from './parsers';
import { PUBLIC_REST_HOSTS, publicFetch } from '../feeds/publicRest';
import { cgHits, parseCgCoins, parseCgPlatforms, parseClanker, parseJupTokens, parseZoraExplore, type CgPlatforms, type SourceHit, parseDextoolsRanking, parseCoinranking, CR_LISTS, crTtlMs, type CrList } from './sources';

const SPACING: Record<string, number> = {
  'api.dexscreener.com': 220,
  'api.geckoterminal.com': 2600, // free tier ~30 calls/min per IP: keep headroom for the 429 burst rules
  'api.gopluslabs.io': 1500,
  'api.honeypot.is': 600,
  'api.rugcheck.xyz': 1000,
  'sourcify.dev': 400,
  'public-api.dextools.io': 1200,
  'api.coinranking.com': 3_000, // keyless: 5 calls/min (≤ 5 lists per scan), 2,500/month (long cache, see crTtlMs)
  'public-api.birdeye.so': 1100,
  'streaming.bitquery.io': 1500,
  // Discovery sources (coin/sources.ts). Jupiter's keyless tier also serves the Trade window's quotes: keep it light.
  'lite-api.jup.ag': 400,
  'api.coingecko.com': 2500, // public API ~10–30 calls/min
  'api-sdk.zora.engineering': 800,
  'www.clanker.world': 1000,
};

interface Entry {
  t: number;
  data: unknown;
}
const cache = new Map<string, Entry>();
const inflight = new Map<string, Promise<unknown>>();
const nextSlot = new Map<string, number>();
/** Hosts whose 429 responses carry no CORS headers (seen by the page as a plain network failure). */
const CORSLESS_429 = new Set(['api.geckoterminal.com']);
const MAX_CACHE = 1500;

export interface CallLog {
  host: string;
  ok: boolean;
  status: number;
  ms: number;
  at: number;
  error?: string;
}
/** Last outcome per host (the Settings window shows it as the live source status). */
export const hostStatus = new Map<string, CallLog>();

const nativeFetch: typeof fetch = (...a) => fetch(...a);
let fetchImpl: typeof fetch = nativeFetch;
/** Test hook. */
export function setFetch(f: typeof fetch): void {
  fetchImpl = f;
}
export function clearCache(): void {
  cache.clear();
  inflight.clear();
}

async function slot(host: string): Promise<void> {
  const gap = SPACING[host] ?? 300;
  const now = Date.now();
  const at = Math.max(now, nextSlot.get(host) ?? 0);
  nextSlot.set(host, at + gap);
  if (at > now) await new Promise((r) => setTimeout(r, at - now));
}

export class HttpError extends Error {
  constructor(
    public status: number,
    msg: string,
  ) {
    super(msg);
  }
}

/** GET JSON with cache (ttl ms), queue and de-dup. 4xx bodies that are JSON are returned when `allow4xx`. */
export async function getJson(url: string, ttl: number, opt: { headers?: Record<string, string>; allow4xx?: boolean; cacheKey?: string; body?: string } = {}): Promise<unknown> {
  const key = opt.cacheKey ?? url;
  const hit = cache.get(key);
  if (hit && Date.now() - hit.t < ttl) return hit.data;
  const fl = inflight.get(key);
  if (fl) return fl;
  const host = new URL(url).host;
  const p = (async () => {
    await slot(host);
    const t0 = Date.now();
    let status = 0;
    try {
      // Hosts without CORS headers go through the app's same-origin / desktop proxy (src/feeds/publicRest.ts).
      const f = fetchImpl === nativeFetch && PUBLIC_REST_HOSTS[host] && !opt.body ? publicFetch : fetchImpl;
      const r = await f(url, { method: opt.body ? 'POST' : 'GET', body: opt.body, headers: { Accept: 'application/json', ...(opt.body ? { 'Content-Type': 'application/json' } : {}), ...(opt.headers ?? {}) }, credentials: 'omit', signal: AbortSignal.timeout(20_000) });
      status = r.status;
      if (r.status === 429) {
        nextSlot.set(host, Date.now() + 15_000); // back off the whole host
        throw new HttpError(429, 'rate limited');
      }
      const text = await r.text();
      let data: unknown;
      try {
        data = text ? JSON.parse(text) : null;
      } catch {
        throw new HttpError(r.status, `bad JSON (${r.status})`);
      }
      if (!r.ok && !(opt.allow4xx && r.status < 500)) throw new HttpError(r.status, `HTTP ${r.status}`);
      hostStatus.set(host, { host, ok: true, status, ms: Date.now() - t0, at: Date.now() });
      if (cache.size > MAX_CACHE) cache.delete(cache.keys().next().value as string);
      cache.set(key, { t: Date.now(), data });
      return data;
    } catch (e) {
      hostStatus.set(host, { host, ok: false, status, ms: Date.now() - t0, at: Date.now(), error: e instanceof Error ? e.message : String(e) });
      // GeckoTerminal answers its 429 without CORS headers, so the browser only reports a network failure (status 0).
      // Treat that as the rate limit it almost always is: back the whole host off, like a readable 429.
      const limited = (e instanceof HttpError && e.status === 429) || (status === 0 && CORSLESS_429.has(host));
      if (limited) nextSlot.set(host, Math.max(nextSlot.get(host) ?? 0, Date.now() + 15_000));
      // While rate-limited, the last good answer beats an empty chart / table (callers still see fresh data next time).
      if (limited && hit) return hit.data;
      throw e;
    } finally {
      inflight.delete(key);
    }
  })();
  inflight.set(key, p);
  return p;
}

const MIN = 60_000;
const DS = 'https://api.dexscreener.com';
const GT = 'https://api.geckoterminal.com/api/v2';

// ── Discovery ──────────────────────────────────────────────────────────────

export async function dexSearch(q: string): Promise<TokenPair[]> {
  return parseDexPairs(await getJson(`${DS}/latest/dex/search?q=${encodeURIComponent(q.trim())}`, MIN));
}

/** Pairs for up to 30 token addresses per call, grouped by chain. */
/** Tokens dropped by DexScreener lookups that failed twice (shown on the scanner status so a gap is visible). */
export let dexTokensDropped = 0;
export const takeDexTokensDropped = () => {
  const n = dexTokensDropped;
  dexTokensDropped = 0;
  return n;
};
export async function dexTokens(refs: ReadonlyArray<{ chainId: string; address: string }>, ttl = MIN): Promise<TokenPair[]> {
  const byChain = new Map<string, string[]>();
  for (const r of refs) {
    const l = byChain.get(r.chainId) ?? [];
    if (!l.includes(r.address)) l.push(r.address);
    byChain.set(r.chainId, l);
  }
  const jobs: Promise<TokenPair[]>[] = [];
  for (const [c, addrs] of byChain) {
    for (let i = 0; i < addrs.length; i += 30) {
      const chunk = addrs.slice(i, i + 30);
      jobs.push(
        getJson(`${DS}/tokens/v1/${encodeURIComponent(c)}/${chunk.map(encodeURIComponent).join(',')}`, ttl)
          .then(parseDexPairs)
          // One retry after a pause: a rate-limited chunk used to drop 30 coins silently.
          .catch(() => new Promise<void>((r) => setTimeout(r, 1500)).then(() => getJson(`${DS}/tokens/v1/${encodeURIComponent(c)}/${chunk.map(encodeURIComponent).join(",")}`, ttl).then(parseDexPairs)))
          .catch(() => {
            dexTokensDropped += chunk.length;
            return [] as TokenPair[];
          }),
      );
    }
  }
  return (await Promise.all(jobs)).flat();
}

export async function dexTokenPairs(chainId: string, address: string): Promise<TokenPair[]> {
  return parseDexPairs(await getJson(`${DS}/token-pairs/v1/${encodeURIComponent(chainId)}/${encodeURIComponent(address)}`, MIN));
}

export async function dexProfiles(kind: 'profiles' | 'boosts-latest' | 'boosts-top'): Promise<TokenRef[]> {
  const path = kind === 'profiles' ? '/token-profiles/latest/v1' : kind === 'boosts-top' ? '/token-boosts/top/v1' : '/token-boosts/latest/v1';
  return parseDexProfiles(await getJson(DS + path, 5 * MIN));
}

export async function gtPools(kind: 'trending' | 'new', chainId?: string): Promise<TokenPair[]> {
  const net = chainId ? chainOf(chainId).gt : undefined;
  if (chainId && !net) return [];
  const path = kind === 'trending' ? (net ? `/networks/${net}/trending_pools` : '/networks/trending_pools') : net ? `/networks/${net}/new_pools` : '/networks/new_pools';
  return parseGtPools(await getJson(`${GT}${path}?include=base_token`, 2 * MIN));
}

export async function gtOhlcv(chainId: string, pool: string, tf: 'minute' | 'hour' | 'day', aggregate: number, limit = 200): Promise<Candle[]> {
  const net = chainOf(chainId).gt;
  if (!net) return [];
  return parseGtOhlcv(await getJson(`${GT}/networks/${net}/pools/${encodeURIComponent(pool)}/ohlcv/${tf}?aggregate=${aggregate}&limit=${limit}&currency=usd`, 2 * MIN));
}

// ── Extra discovery sources (coin/sources.ts) ─────────────────────────────

const JUPT = 'https://lite-api.jup.ag/tokens/v2';
const CG = 'https://api.coingecko.com/api/v3';
export type JupList = 'recent' | 'toptrending' | 'toporganicscore' | 'toptraded';
/** Jupiter token lists (Solana): newest tokens, or the top lists for a window. */
export async function jupTokens(kind: JupList, interval: '5m' | '1h' | '6h' | '24h' = '1h', limit = 50): Promise<SourceHit[]> {
  const url = kind === 'recent' ? `${JUPT}/recent` : `${JUPT}/${kind}/${interval}?limit=${limit}`;
  return parseJupTokens(await getJson(url, kind === 'recent' ? MIN : 2 * MIN), 'Jupiter');
}
let cgMap: { at: number; map: CgPlatforms } | undefined;
/** CoinGecko coin id → contracts (one ~3.8 MB call, kept 12 h in memory). */
async function cgPlatforms(): Promise<CgPlatforms> {
  if (cgMap && Date.now() - cgMap.at < 12 * 60 * MIN) return cgMap.map;
  const map = parseCgPlatforms(await getJson(`${CG}/coins/list?include_platform=true`, 12 * 60 * MIN, { cacheKey: 'cg-platforms' }));
  cgMap = { at: Date.now(), map };
  return map;
}
/** CoinGecko trending coins + the busiest meme-token markets, mapped to contract addresses. */
export async function cgDiscover(): Promise<SourceHit[]> {
  const [tr, mk] = await Promise.allSettled([getJson(`${CG}/search/trending`, 5 * MIN), getJson(`${CG}/coins/markets?vs_currency=usd&category=meme-token&order=volume_desc&per_page=60&page=1`, 5 * MIN)]);
  if (tr.status === 'rejected' && mk.status === 'rejected') throw tr.reason;
  const coins = [...(tr.status === 'fulfilled' ? parseCgCoins(tr.value) : []), ...(mk.status === 'fulfilled' ? parseCgCoins(mk.value) : [])];
  return cgHits(coins, await cgPlatforms());
}
/** DexScreener community takeovers (latest). */
export async function dexCto(): Promise<TokenRef[]> {
  return parseDexProfiles(await getJson(`${DS}/community-takeovers/latest/v1`, 5 * MIN));
}
/** Newest Zora coins (Base). */
export async function zoraNew(count = 40): Promise<SourceHit[]> {
  return parseZoraExplore(await getJson(`https://api-sdk.zora.engineering/explore?listType=NEW&count=${count}`, 2 * MIN));
}
/** Newest Clanker tokens (Base); www.clanker.world sends no CORS header, so this goes through the app proxy. */
export async function clankerNew(): Promise<SourceHit[]> {
  return parseClanker(await getJson('https://www.clanker.world/api/tokens?sort=desc&page=1', 2 * MIN));
}
/**
 * Coinranking lists (coinranking.com: Shitcoins, Top 100, Trending, Top gainers / losers, New coins) as hits, one call
 * per list. Each answer is cached crTtlMs(lists) so the keyless 2,500 calls/month hold even with the app open 24/7.
 */
export async function coinrankingLists(lists: readonly CrList[]): Promise<SourceHit[]> {
  const ttl = crTtlMs(lists.length);
  const out: SourceHit[] = [];
  const errs: string[] = [];
  for (const id of lists) {
    const l = CR_LISTS.find((x) => x.id === id);
    if (!l) continue;
    try {
      out.push(...parseCoinranking(await getJson(`https://api.coinranking.com/v2/${l.path}`, ttl), `Coinranking · ${l.label}`));
    } catch (e) {
      errs.push(`${l.label}: ${e instanceof Error ? e.message : String(e)}`);
    }
  }
  if (!out.length && errs.length) throw new Error(errs.join('; '));
  return out;
}

/** GeckoTerminal pools of one token (deepest first): finds a pool when DexScreener has none yet (e.g. a fresh launchpad coin). */
export async function gtTokenPools(chainId: string, address: string): Promise<TokenPair[]> {
  const net = chainOf(chainId).gt;
  if (!net) return [];
  return parseGtPools(await getJson(`${GT}/networks/${encodeURIComponent(net)}/tokens/${encodeURIComponent(address)}/pools?include=base_token&page=1`, 5 * MIN));
}

/** GeckoTerminal pools of one launchpad dex (busiest first), e.g. ('bsc', 'four-meme'). */
export async function gtDexPools(net: string, dex: string): Promise<TokenPair[]> {
  return parseGtPools(await getJson(`${GT}/networks/${encodeURIComponent(net)}/dexes/${encodeURIComponent(dex)}/pools?include=base_token&sort=h24_tx_count_desc`, 3 * MIN));
}
const WSOL = 'So11111111111111111111111111111111111111112';
/** SOL in USD from DexScreener's deepest wSOL pair (0 when unknown). */
export async function solUsd(): Promise<number> {
  const ps = await dexTokens([{ chainId: 'solana', address: WSOL }]);
  const best = bestPairs(ps.filter((p) => p.address === WSOL && p.priceUsd > 0))[0];
  return best?.priceUsd ?? 0;
}

/** Merge discovery refs (profiles / boosts) and GeckoTerminal pools into enriched DexScreener pairs (best pair per token). */
export async function resolveTokens(refs: readonly TokenRef[], gtFallback: readonly TokenPair[] = []): Promise<TokenPair[]> {
  const all = [...refs.map((r) => ({ chainId: r.chainId, address: r.address })), ...gtFallback.map((p) => ({ chainId: p.chainId, address: p.address }))];
  const pairs = bestPairs(await dexTokens(all));
  const have = new Set(pairs.map((p) => `${p.chainId}:${p.address.toLowerCase()}`));
  // Profile links fill socials DexScreener's pair info lacks; GT pools DexScreener does not know are kept as-is.
  const refBy = new Map(refs.map((r) => [`${r.chainId}:${r.address.toLowerCase()}`, r]));
  for (const p of pairs) {
    const r = refBy.get(`${p.chainId}:${p.address.toLowerCase()}`);
    if (!r) continue;
    if (!p.imageUrl && r.icon) p.imageUrl = r.icon;
    for (const l of r.links) {
      if (l.type === 'website' || !l.type) {
        if (!p.websites.includes(l.url)) p.websites.push(l.url);
      } else if (!p.socials.some((s) => s.url === l.url)) p.socials.push(l);
    }
    if (r.boost && !p.boosts) p.boosts = r.boost;
  }
  for (const g of bestPairs(gtFallback)) if (!have.has(`${g.chainId}:${g.address.toLowerCase()}`)) pairs.push(g);
  return pairs;
}

// ── Deep scan ──────────────────────────────────────────────────────────────

export interface DeepScan {
  key: string;
  at: number;
  security: Security;
  /** Verified source (Sourcify) and its scan; undefined = not looked up (non-EVM) or not verified. */
  sources?: SourceFile[];
  code?: CodeReport;
  verified?: boolean;
  /** Provider → error text for the ones that failed. */
  errors: Record<string, string>;
  covered: string[];
  /** Providers that returned data for this token. */
  answered: string[];
  /** 24h unique traders (Bitquery) / wallets (Birdeye), when those keys are set. */
  traders?: Traders & { wallets24h?: number; source: string };
}

export interface DeepScanOpts {
  dextoolsKey?: string;
  dextoolsPlan?: string;
  birdeyeKey?: string;
  bitqueryKey?: string;
  /** Fetch verified source (Sourcify) and scan it. Default true. */
  code?: boolean;
}

const SEC_TTL = 5 * MIN;
const scans = new Map<string, DeepScan>();
export const scanKey = (chainId: string, address: string) => `${chainId}:${address.toLowerCase()}`;
export const cachedScan = (chainId: string, address: string): DeepScan | undefined => {
  const s = scans.get(scanKey(chainId, address));
  // A scan where a provider failed (rate limit, timeout) is only reused for a minute, so the retry can fill the gaps.
  return s && Date.now() - s.at < (Object.keys(s.errors ?? {}).length ? MIN : SEC_TTL) ? s : undefined;
};

/** Drops a token's deep scan and every cached provider answer for it (Rescan). */
export function forgetScan(chainId: string, address: string): void {
  scans.delete(scanKey(chainId, address));
  const low = address.toLowerCase();
  for (const k of [...cache.keys()]) if (k.toLowerCase().includes(low)) cache.delete(k);
}

const errText = (e: unknown) => (e instanceof Error ? e.message : String(e));

/** All security providers that cover the chain, merged; plus the contract source scan for EVM tokens. */
export async function deepScan(pair: Pick<TokenPair, 'chainId' | 'address'>, opt: DeepScanOpts = {}): Promise<DeepScan> {
  const key = scanKey(pair.chainId, pair.address);
  const cached = cachedScan(pair.chainId, pair.address);
  if (cached) return cached;
  const c = chainOf(pair.chainId);
  const a = pair.address;
  const errors: Record<string, string> = {};
  const covered: string[] = [];
  const jobs: Array<Promise<{ source: string; data: Partial<Security> | undefined }>> = [];
  const job = (source: string, p: Promise<Partial<Security> | undefined>) => {
    covered.push(source);
    jobs.push(
      p.then(
        (data) => {
          if (!data) errors[source] = 'no data for this token';
          return { source, data };
        },
        (e) => {
          errors[source] = errText(e);
          return { source, data: undefined };
        },
      ),
    );
  };
  if (c.goplus === 'solana') {
    job('GoPlus', getJson(`https://api.gopluslabs.io/api/v1/solana/token_security?contract_addresses=${encodeURIComponent(a)}`, SEC_TTL).then(parseGoPlusSolana));
    job('RugCheck', getJson(`https://api.rugcheck.xyz/v1/tokens/${encodeURIComponent(a)}/report/summary`, SEC_TTL, { allow4xx: true }).then(parseRugCheck));
  } else if (c.goplus) {
    job('GoPlus', getJson(`https://api.gopluslabs.io/api/v1/token_security/${c.goplus}?contract_addresses=${encodeURIComponent(a)}`, SEC_TTL).then(parseGoPlusEvm));
  }
  if (c.honeypotIs && isEvmAddress(a)) job('honeypot.is', getJson(`https://api.honeypot.is/v2/IsHoneypot?address=${a}&chainID=${c.evm}`, SEC_TTL, { allow4xx: true }).then(parseHoneypotIs));
  if (opt.dextoolsKey && c.dextools) {
    const plan = opt.dextoolsPlan || 'trial';
    job(
      'DEXTools',
      getJson(`https://public-api.dextools.io/${plan}/v2/token/${c.dextools}/${encodeURIComponent(a)}/audit`, SEC_TTL, { headers: { 'X-API-KEY': opt.dextoolsKey }, cacheKey: `dextools:${plan}:${c.dextools}:${a}` }).then(parseDextoolsAudit),
    );
  }
  let traders: DeepScan['traders'];
  const extra: Promise<void>[] = [];
  if (opt.birdeyeKey && c.birdeye) {
    const h = { 'X-API-KEY': opt.birdeyeKey, 'x-chain': c.birdeye };
    job('Birdeye', getJson(`https://public-api.birdeye.so/defi/token_security?address=${encodeURIComponent(a)}`, SEC_TTL, { headers: h, cacheKey: `birdeye-sec:${c.birdeye}:${a}` }).then(parseBirdeyeSecurity));
    extra.push(
      getJson(`https://public-api.birdeye.so/defi/token_overview?address=${encodeURIComponent(a)}`, SEC_TTL, { headers: h, cacheKey: `birdeye-ov:${c.birdeye}:${a}` }).then(
        (raw) => {
          const o = parseBirdeyeOverview(raw);
          if (o && (o.wallets24h !== undefined || o.trades24h !== undefined)) traders = { ...(traders ?? {}), wallets24h: o.wallets24h, trades: traders?.trades ?? o.trades24h, source: traders?.source ? `${traders.source} + Birdeye` : 'Birdeye' };
          if (o?.holders) birdeyeHolders = o.holders;
        },
        () => undefined,
      ),
    );
  }
  let birdeyeHolders: number | undefined;
  if (opt.bitqueryKey && c.bitquery) {
    covered.push('Bitquery');
    const q = bitqueryTradersQuery(c.bitquery, a, new Date(Date.now() - 86_400_000).toISOString());
    extra.push(
      getJson('https://streaming.bitquery.io/graphql', SEC_TTL, { headers: { Authorization: `Bearer ${opt.bitqueryKey}` }, body: JSON.stringify(q), cacheKey: `bitquery:${c.bitquery}:${a}` }).then(
        (raw) => {
          const t = parseBitqueryTraders(raw);
          const gqlErr = (raw as { errors?: Array<{ message?: string }> } | null)?.errors?.[0]?.message;
          if (t) traders = { ...(traders ?? {}), ...t, source: traders?.source ? `Bitquery + ${traders.source}` : 'Bitquery' };
          else errors.Bitquery = gqlErr ?? 'no data for this token';
        },
        (e) => {
          errors.Bitquery = errText(e);
        },
      ),
    );
  }
  let sources: SourceFile[] | undefined;
  let verified: boolean | undefined;
  const codeJob =
    opt.code !== false && c.evm && isEvmAddress(a)
      ? getJson(`https://sourcify.dev/server/v2/contract/${c.evm}/${a}?fields=sources`, 60 * MIN, { allow4xx: true }).then(
          (raw) => {
            sources = parseSourcify(raw);
            verified = sources.length > 0;
          },
          (e) => {
            errors.Sourcify = errText(e);
          },
        )
      : Promise.resolve();
  if (opt.code !== false && c.evm) covered.push('Sourcify');
  const [parts] = await Promise.all([Promise.all(jobs), codeJob, ...extra]);
  const security = mergeSecurity(parts);
  if (birdeyeHolders !== undefined) security.holderCount = Math.max(security.holderCount ?? 0, birdeyeHolders);
  const code = sources?.length ? scanSources(sources) : undefined;
  if (verified === false && security.openSource === true) security.notes.push('Verified on the explorer (per GoPlus / honeypot.is) but not on Sourcify: code scan unavailable.');
  if (!covered.length) security.notes.push(`No security provider covers ${c.label} yet: treat as unverified.`);
  const answered = [...security.sources, ...(verified ? ['Sourcify'] : []), ...(traders && !errors.Bitquery && traders.source.includes('Bitquery') ? ['Bitquery'] : [])];
  const out: DeepScan = { key, at: Date.now(), security, sources, code, verified, errors, covered, answered, traders };
  scans.set(key, out);
  return out;
}

// ── DEXTools info (optional) ───────────────────────────────────────────────

/**
 * DEXTools rankings (hot pools + top gainers) as scanner hits, one call per ranking per chain. Needs the user's own
 * DEXTools API key (paid plans; the key is sent as X-API-KEY straight from the page to public-api.dextools.io).
 * Chains map through chains.ts `dextools` slugs; at most 4 chains per run (the trial plan allows ~1 call/s).
 */
export async function dextoolsHot(chainIds: readonly string[], key: string, plan = 'trial'): Promise<SourceHit[]> {
  if (!key) return [];
  const out: SourceHit[] = [];
  for (const chainId of chainIds.slice(0, 4)) {
    const slug = chainOf(chainId).dextools;
    if (!slug) continue;
    for (const list of ['hotpools', 'gainers'] as const) {
      const raw = await getJson(`https://public-api.dextools.io/${plan}/v2/ranking/${slug}/${list}`, 3 * MIN, { headers: { 'X-API-KEY': key }, cacheKey: `dextools-rank:${plan}:${slug}:${list}` });
      out.push(...parseDextoolsRanking(raw, chainId));
    }
  }
  return out;
}

export async function dextoolsInfo(chainId: string, address: string, key: string, plan = 'trial'): Promise<Record<string, unknown> | undefined> {
  const slug = chainOf(chainId).dextools;
  if (!slug || !key) return undefined;
  const raw = (await getJson(`https://public-api.dextools.io/${plan}/v2/token/${slug}/${encodeURIComponent(address)}/info`, SEC_TTL, { headers: { 'X-API-KEY': key }, cacheKey: `dextools-info:${plan}:${slug}:${address}` })) as { data?: Record<string, unknown> } | null;
  return raw?.data;
}
