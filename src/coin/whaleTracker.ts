/**
 * Whale tracker: follows big wallets (top holders of a token, large buyers from its recent trades, wallets the user
 * adds) and reports what they do with their coins — new coin bought, position increased / decreased, fully sold,
 * large transfer in / out — plus a "smart money" signal when several tracked wallets buy the same token in a window.
 *
 * Holdings sources (all read-only; nothing here signs, sends or connects a wallet):
 *   EVM     Blockscout v2 /addresses/{a}/token-balances + /addresses/{a} (native), keyless, one instance per chain;
 *           Etherscan V2 tokentx + balance when the 'etherscanKey' is set (every EVM chain; holdings = net transfers,
 *           an estimate when the wallet's history is longer than one page).
 *   Solana  Jupiter lite-api /ultra/v1/balances (keyless, CORS), falling back to the public RPC
 *           getTokenAccountsByOwner (jsonParsed). Prices from DexScreener (pairs with < $5k liquidity are unpriced).
 * Every request goes through getJson (queued, cached, de-duplicated) after this module's own per-host pacing.
 *
 * 24/7: the tracked-wallet list lives in localStorage key `trademax.alerts.whales.v1` — mirrored to the web server and
 * personal (the server's PERSONAL_KEYS match /^trademax\.alerts/), so the server's headless alert engine loads it and
 * runs this same poller. Per-wallet snapshots and the feed live in `trademax.web.whales.state.v1`, which is never
 * mirrored (frequent writes would otherwise make the engine reload every few minutes).
 */
import { dexTokens, getJson } from './api';
import { chainOf, isEvmAddress, isSolanaAddress } from './chains';
import type { Holder, TokenPair } from './parsers';

// ── Types ──────────────────────────────────────────────────────────────────

export type WalletSource = 'manual' | 'holder' | 'buyer';

export interface TrackedWallet {
  id: string;
  address: string;
  /** DexScreener chainId ('solana', 'ethereum', 'base' …). */
  chainId: string;
  label: string;
  /** Send this wallet's moves to Telegram / WhatsApp / email. */
  alert: boolean;
  source: WalletSource;
  addedAt: number;
  /** The token it was imported from (top holder / large buyer of). */
  from?: { chainId: string; address: string; symbol: string };
  /** Found by the auto scan (coin/whaleAutoScan.ts): rotated out when quiet; your own wallets never are. */
  auto?: boolean;
}

export interface WhaleConfig {
  wallets: TrackedWallet[];
  /** Master switch for the background poller. */
  enabled: boolean;
  /** Master switch for notifications (each wallet also has its own). */
  alerts: boolean;
  /** Changes smaller than this (USD) are ignored. */
  minUsd: number;
  /** A change at least this large (USD) is flagged LARGE. */
  largeUsd: number;
  /** Smart money: at least this many tracked wallets… */
  smartK: number;
  /** …buying the same token within this many hours. */
  smartWindowH: number;
  /** Minutes between polls of one wallet (2–5, with ±20 % jitter). */
  pollMin: number;
}

export interface Holding {
  token: string;
  symbol: string;
  name: string;
  amount: number;
  priceUsd: number;
  usd: number;
}

export interface Snapshot {
  at: number;
  holdings: Record<string, Holding>;
  totalUsd: number;
  source: string;
  /** Holdings derived from transfers (Etherscan) — an estimate. */
  estimate?: boolean;
  /** Etherscan: last block read. */
  block?: number;
}

export type MoveType = 'BUY' | 'SELL' | 'IN' | 'OUT';

export interface WhaleEvent {
  id: string;
  ts: number;
  walletId: string;
  chainId: string;
  type: MoveType;
  token: string;
  symbol: string;
  /** Signed change in token units. */
  delta: number;
  usd: number;
  /** The wallet did not hold this token before. */
  newPosition: boolean;
  /** The wallet holds none of it now. */
  closed: boolean;
  large: boolean;
  /** BUY / SELL are inferred from a matching stablecoin / native leg in the same poll. */
  inferred: boolean;
}

export interface SmartSignal {
  key: string;
  chainId: string;
  token: string;
  symbol: string;
  wallets: string[];
  usd: number;
  firstTs: number;
  lastTs: number;
}

export interface WalletState {
  snap?: Snapshot;
  lastPoll?: number;
  lastError?: string;
  lastActivity?: number;
  nextAt?: number;
}

export const MAX_WALLETS = 50;
export const CFG_KEY = 'trademax.alerts.whales.v1';
export const STATE_KEY = 'trademax.web.whales.state.v1';
const FEED_MAX = 400;
const MIN = 60_000;

export const DEFAULT_CONFIG: WhaleConfig = { wallets: [], enabled: true, alerts: true, minUsd: 1000, largeUsd: 50_000, smartK: 3, smartWindowH: 6, pollMin: 3 };

// ── Chains ─────────────────────────────────────────────────────────────────

/** Keyless Blockscout instances (ethereum + optimism verified live; base / arbitrum / polygon sit behind a Cloudflare check that may refuse some clients). */
export const BLOCKSCOUT: Record<string, string> = {
  ethereum: 'https://eth.blockscout.com',
  optimism: 'https://optimism.blockscout.com',
  base: 'https://base.blockscout.com',
  arbitrum: 'https://arbitrum.blockscout.com',
  polygon: 'https://polygon.blockscout.com',
};

/** Wrapped native token per chain: prices the native balance and counts as a swap leg. */
export const WRAPPED: Record<string, string> = {
  ethereum: '0xc02aaa39b223fe8d0a0e5c4f27ead9083c756cc2',
  base: '0x4200000000000000000000000000000000000006',
  optimism: '0x4200000000000000000000000000000000000006',
  arbitrum: '0x82af49447d8a07e3bd95bd0d56f35241523fbab1',
  bsc: '0xbb4cdb9cbd36b01bd1cbaebf2de08d9173bc095c',
  polygon: '0x0d500b1d8e8ef31e21c99d1db9a6444d3adf1270',
  avalanche: '0xb31f66aa3c1e785363f0875a1b74e27b85fd66c7',
  solana: 'So11111111111111111111111111111111111111112',
};
export const NATIVE = 'native';
const NATIVE_SYM: Record<string, string> = { ethereum: 'ETH', base: 'ETH', optimism: 'ETH', arbitrum: 'ETH', bsc: 'BNB', polygon: 'POL', avalanche: 'AVAX', solana: 'SOL' };

const QUOTE_SYMS = new Set(['USDC', 'USDT', 'DAI', 'USDE', 'USDS', 'FDUSD', 'PYUSD', 'TUSD', 'USDB', 'USD1', 'BUSD', 'USDC.E', 'USDBC', 'WETH', 'ETH', 'WBNB', 'BNB', 'WPOL', 'POL', 'WMATIC', 'WAVAX', 'AVAX', 'SOL', 'WSOL', 'CBBTC', 'WBTC']);
export const isQuote = (chainId: string, h: Pick<Holding, 'token' | 'symbol'>): boolean => h.token === NATIVE || h.token.toLowerCase() === (WRAPPED[chainId] ?? '').toLowerCase() || QUOTE_SYMS.has(h.symbol.toUpperCase());

export type Support = { ok: true; via: string } | { ok: false; why: string };
/** Which source would track a wallet on this chain. */
export function support(chainId: string, hasEtherscan: boolean): Support {
  if (chainId === 'solana') return { ok: true, via: 'Jupiter balances (RPC fallback) + DexScreener prices' };
  const c = chainOf(chainId);
  if (!c.evm) return { ok: false, why: `${c.label}: no keyless holdings source yet` };
  if (BLOCKSCOUT[chainId]) return { ok: true, via: hasEtherscan ? 'Blockscout (Etherscan V2 fallback)' : 'Blockscout' };
  return hasEtherscan ? { ok: true, via: 'Etherscan V2 (holdings estimated from transfers)' } : { ok: false, why: `${c.label}: needs an Etherscan API key` };
}

export function validAddress(chainId: string, a: string): boolean {
  return chainId === 'solana' ? isSolanaAddress(a) : isEvmAddress(a);
}

// ── Parsers (pure) ─────────────────────────────────────────────────────────

const num = (v: unknown): number => {
  const n = typeof v === 'number' ? v : typeof v === 'string' ? Number(v) : NaN;
  return Number.isFinite(n) ? n : 0;
};
const str = (v: unknown): string => (typeof v === 'string' ? v : typeof v === 'number' ? String(v) : '');
const arr = (v: unknown): unknown[] => (Array.isArray(v) ? v : []);
const rec = (v: unknown): Record<string, unknown> => (v && typeof v === 'object' ? (v as Record<string, unknown>) : {});

/** Integer string ÷ 10^decimals without losing the top digits of huge values. */
export function units(raw: string, decimals: number): number {
  if (!/^\d+$/.test(raw)) return num(raw);
  const d = Math.max(0, Math.min(36, Math.floor(decimals)));
  if (raw.length <= 15) return Number(raw) / 10 ** d;
  const head = raw.length - d;
  return head > 0 ? Number(`${raw.slice(0, head)}.${raw.slice(head, head + 12)}`) : Number(`0.${'0'.repeat(-head)}${raw.slice(0, 15)}`);
}

/** Blockscout v2 token-balances → ERC-20 holdings (price from its exchange_rate; 0 = unpriced). */
export function parseBlockscoutBalances(raw: unknown): Holding[] {
  const out: Holding[] = [];
  for (const it of arr(raw)) {
    const o = rec(it);
    const t = rec(o.token);
    if (str(t.type) && str(t.type) !== 'ERC-20') continue;
    const token = str(t.address_hash || t.address).toLowerCase();
    if (!token) continue;
    const amount = units(str(o.value), num(t.decimals));
    const priceUsd = num(t.exchange_rate);
    out.push({ token, symbol: str(t.symbol) || '?', name: str(t.name), amount, priceUsd, usd: amount * priceUsd });
  }
  return out;
}

/** Blockscout v2 /addresses/{a}: native balance (wei) and its USD rate. */
export function parseBlockscoutNative(raw: unknown): { amount: number; priceUsd: number } | undefined {
  const o = rec(raw);
  if (o.coin_balance === undefined) return undefined;
  return { amount: units(str(o.coin_balance) || '0', 18), priceUsd: num(o.exchange_rate) };
}

/** Jupiter /ultra/v1/balances → mint → amount ('SOL' = native). */
export function parseJupBalances(raw: unknown): Record<string, number> {
  const out: Record<string, number> = {};
  for (const [k, v] of Object.entries(rec(raw))) {
    const a = num(rec(v).uiAmount);
    if (a > 0) out[k === 'SOL' ? NATIVE : k] = a;
  }
  return out;
}

/** Solana RPC getTokenAccountsByOwner (jsonParsed) → mint → amount (summed across accounts). */
export function parseSolTokenAccounts(raw: unknown): Record<string, number> {
  const out: Record<string, number> = {};
  for (const it of arr(rec(rec(raw).result).value)) {
    const info = rec(rec(rec(rec(rec(it).account).data).parsed).info);
    const mint = str(info.mint);
    const a = num(rec(info.tokenAmount).uiAmount);
    if (mint && a > 0) out[mint] = (out[mint] ?? 0) + a;
  }
  return out;
}

export interface Transfer {
  token: string;
  symbol: string;
  name: string;
  /** Signed, in token units (positive = received). */
  delta: number;
  block: number;
  ts: number;
  hash: string;
}

/** Etherscan V2 tokentx → signed transfers for `wallet`. */
export function parseEtherscanTokenTx(raw: unknown, wallet: string): Transfer[] {
  const r = rec(raw);
  if (str(r.status) !== '1') return [];
  const me = wallet.toLowerCase();
  const out: Transfer[] = [];
  for (const it of arr(r.result)) {
    const o = rec(it);
    const amt = units(str(o.value), num(o.tokenDecimal));
    const to = str(o.to).toLowerCase();
    const from = str(o.from).toLowerCase();
    const sign = to === me && from !== me ? 1 : from === me && to !== me ? -1 : 0;
    if (!sign) continue;
    out.push({ token: str(o.contractAddress).toLowerCase(), symbol: str(o.tokenSymbol) || '?', name: str(o.tokenName), delta: sign * amt, block: num(o.blockNumber), ts: num(o.timeStamp) * 1000, hash: str(o.hash) });
  }
  return out;
}

export interface GtTrade {
  wallet: string;
  kind: 'buy' | 'sell';
  usd: number;
  ts: number;
}

/** GeckoTerminal /networks/{net}/pools/{pool}/trades → trades (tx_from_address = the signer). */
export function parseGtTrades(raw: unknown): GtTrade[] {
  const out: GtTrade[] = [];
  for (const it of arr(rec(raw).data)) {
    const a = rec(rec(it).attributes);
    const wallet = str(a.tx_from_address);
    if (!wallet) continue;
    out.push({ wallet, kind: str(a.kind) === 'sell' ? 'sell' : 'buy', usd: num(a.volume_in_usd), ts: Date.parse(str(a.block_timestamp)) || 0 });
  }
  return out;
}

export interface BuyerRow {
  wallet: string;
  buyUsd: number;
  sellUsd: number;
  trades: number;
}

/** Wallets ranked by USD bought in the trades (each at least `minUsd` in total). */
export function topBuyers(trades: readonly GtTrade[], minUsd: number, max = 25): BuyerRow[] {
  const by = new Map<string, BuyerRow>();
  for (const t of trades) {
    const r = by.get(t.wallet) ?? { wallet: t.wallet, buyUsd: 0, sellUsd: 0, trades: 0 };
    if (t.kind === 'buy') r.buyUsd += t.usd;
    else r.sellUsd += t.usd;
    r.trades++;
    by.set(t.wallet, r);
  }
  return [...by.values()].filter((r) => r.buyUsd >= minUsd).sort((a, b) => b.buyUsd - a.buyUsd).slice(0, max);
}

const BURN = new Set(['0x0000000000000000000000000000000000000000', '0x000000000000000000000000000000000000dead', '0xdead000000000000000042069420694206942069', '1nc1nerator11111111111111111111111111111111', '11111111111111111111111111111111']);
/** A few well-known exchange hot / cold wallets (GoPlus often leaves their tag empty). */
const KNOWN_CEX = new Set([
  '0xf977814e90da44bfa03b6295a0616a897441acec', // Binance 8
  '0x28c6c06298d514db089934071355e5743bf21d60', // Binance 14
  '0x21a31ee1afc51d94c2efccaa2092ad1028285549', // Binance 15
  '0xdfd5293d8e347dfe59e90efd55b2956a1343963d', // Binance 16
  '0x5a52e96bacdabb82fd05763e25335261b270efcb', // Binance 28
  '0xbe0eb53f46cd790cd13851d5eff43d12404d33e8', // Binance 7
  '0x71660c4005ba85c37ccec55d0c4493e66fe775d3', // Coinbase 1
  '0x503828976d22510aad0201ac7ec88293211d23da', // Coinbase 2
  '0xa9d1e08c7793af67e9d92fe308d5697fb81d3e43', // Coinbase 10
  '0x6cc5f688a315f3dc28a7781717a9a798a59fda7b', // OKX
  '0x5041ed759dd4afc3a72b8192c143f72f4724081a', // OKX 7
  '0x0d0707963952f2fba59dd06f2b425ace40b492fe', // Gate.io
  '0x1ab4973a48dc892cd9971ece8e01dcc7688f8f23', // Bitget
  '0xf89d7b9c864f589bbf53a82105107622b35eaa40', // Bybit
]);
const CEX_TAG = /binance|coinbase|okx|okex|kraken|bybit|kucoin|gate|bitget|huobi|htx|mexc|crypto\.com|bitfinex|upbit|exchange|cex/i;
const LP_TAG = /lp|pool|pair|uniswap|pancake|raydium|orca|meteora|pump|lock|burn|dead|null|vesting|team\.finance|unicrypt|bridge/i;

/** Top holders worth following: not a contract, LP, locker, burn address or labelled exchange. */
export function filterHolders(holders: readonly Holder[], lpHolders: readonly Holder[] = [], max = 15): Holder[] {
  const lp = new Set(lpHolders.map((h) => h.address.toLowerCase()));
  return holders
    .filter((h) => {
      const a = h.address.toLowerCase();
      if (!h.address || BURN.has(a) || BURN.has(h.address) || KNOWN_CEX.has(a) || lp.has(a)) return false;
      if (h.isContract || h.locked) return false;
      if (h.tag && (CEX_TAG.test(h.tag) || LP_TAG.test(h.tag))) return false;
      return true;
    })
    .slice(0, max);
}

// ── Diff & signals (pure) ──────────────────────────────────────────────────

export interface DiffOpts {
  minUsd: number;
  largeUsd: number;
  /** Ignore relative changes below this share of the old position (rebasing / interest-bearing tokens). */
  minRel?: number;
}

/**
 * Holdings change between two polls → moves. A non-quote token that grew while stablecoins / the native coin shrank
 * by at least 30 % of its value is a BUY (else IN); one that shrank while they grew is a SELL (else OUT). Quote-asset
 * changes are reported only on their own (no other move in that poll) and only when LARGE.
 */
export function diffSnapshots(prev: Snapshot, next: Snapshot, wallet: Pick<TrackedWallet, 'id' | 'chainId'>, o: DiffOpts): WhaleEvent[] {
  const minRel = o.minRel ?? 0.01;
  const keys = new Set([...Object.keys(prev.holdings), ...Object.keys(next.holdings)]);
  type Ch = { h: Holding; delta: number; usd: number; was: number; now: number; quote: boolean };
  const changes: Ch[] = [];
  for (const k of keys) {
    const a = prev.holdings[k];
    const b = next.holdings[k];
    const was = a?.amount ?? 0;
    const now = b?.amount ?? 0;
    const delta = now - was;
    if (!delta) continue;
    const h = b ?? a!;
    const price = b?.priceUsd || a?.priceUsd || 0;
    if (!price) continue; // unpriced (spam airdrops, illiquid): cannot be valued
    if (was > 0 && now > 0 && Math.abs(delta) / was < minRel) continue;
    changes.push({ h, delta, usd: Math.abs(delta) * price, was, now, quote: isQuote(wallet.chainId, h) });
  }
  const quoteOut = changes.filter((c) => c.quote && c.delta < 0).reduce((s, c) => s + c.usd, 0);
  const quoteIn = changes.filter((c) => c.quote && c.delta > 0).reduce((s, c) => s + c.usd, 0);
  const assets = changes.filter((c) => !c.quote && c.usd >= o.minUsd);
  const out: WhaleEvent[] = [];
  const mk = (c: Ch, type: MoveType, inferred: boolean): WhaleEvent => ({
    id: `${wallet.id}|${c.h.token}|${next.at}`,
    ts: next.at,
    walletId: wallet.id,
    chainId: wallet.chainId,
    type,
    token: c.h.token,
    symbol: c.h.symbol,
    delta: c.delta,
    usd: c.usd,
    newPosition: c.was <= 0,
    closed: c.now <= 0,
    large: c.usd >= o.largeUsd,
    inferred,
  });
  for (const c of assets) {
    if (c.delta > 0) out.push(quoteOut >= 0.3 * c.usd ? mk(c, 'BUY', true) : mk(c, 'IN', false));
    else out.push(quoteIn >= 0.3 * c.usd ? mk(c, 'SELL', true) : mk(c, 'OUT', false));
  }
  if (!out.length) for (const c of changes) if (c.quote && c.usd >= Math.max(o.largeUsd, o.minUsd)) out.push(mk(c, c.delta > 0 ? 'IN' : 'OUT', false));
  return out.sort((a, b) => b.usd - a.usd);
}

/** Tokens bought (BUY, or IN of a new position) by at least `k` distinct tracked wallets within `windowMs`. */
export function smartMoney(events: readonly WhaleEvent[], k: number, windowMs: number, now = Date.now()): SmartSignal[] {
  const by = new Map<string, SmartSignal>();
  for (const e of events) {
    if (now - e.ts > windowMs) continue;
    if (!(e.type === 'BUY' || (e.type === 'IN' && e.newPosition))) continue;
    const key = `${e.chainId}:${e.token.toLowerCase()}`;
    const s = by.get(key) ?? { key, chainId: e.chainId, token: e.token, symbol: e.symbol, wallets: [], usd: 0, firstTs: e.ts, lastTs: e.ts };
    if (!s.wallets.includes(e.walletId)) s.wallets.push(e.walletId);
    s.usd += e.usd;
    s.firstTs = Math.min(s.firstTs, e.ts);
    s.lastTs = Math.max(s.lastTs, e.ts);
    by.set(key, s);
  }
  return [...by.values()].filter((s) => s.wallets.length >= Math.max(2, k)).sort((a, b) => b.wallets.length - a.wallets.length || b.usd - a.usd);
}

/** Next poll delay: pollMin clamped to 2–5 min, ±20 % jitter. */
export function pollDelay(pollMin: number, rand: () => number = Math.random): number {
  const m = Math.max(2, Math.min(5, pollMin || 3));
  return Math.round(m * MIN * (0.8 + 0.4 * rand()));
}

export function totalOf(h: Record<string, Holding>): number {
  return Object.values(h).reduce((s, x) => s + x.usd, 0);
}

// ── Fetchers ───────────────────────────────────────────────────────────────

/** Extra spacing per host on top of getJson's queue (hosts getJson does not know get only 300 ms there). */
const PACE: Record<string, number> = {
  'eth.blockscout.com': 1200,
  'optimism.blockscout.com': 1200,
  'base.blockscout.com': 1200,
  'arbitrum.blockscout.com': 1200,
  'polygon.blockscout.com': 1200,
  'lite-api.jup.ag': 1100,
  'api.mainnet-beta.solana.com': 2000,
  'api.etherscan.io': 400,
};
const paceNext = new Map<string, number>();
async function paced(url: string, ttl: number, opt: Parameters<typeof getJson>[2] = {}): Promise<unknown> {
  const host = new URL(url).host;
  const gap = PACE[host];
  if (gap) {
    const now = Date.now();
    const at = Math.max(now, paceNext.get(host) ?? 0);
    paceNext.set(host, at + gap);
    if (at > now) await new Promise((r) => setTimeout(r, at - now));
  }
  return getJson(url, ttl, opt);
}

/** DexScreener prices (best-liquidity pair per token, ≥ $5k liquidity), cached 3 min. */
const priceCache = new Map<string, { p: number; sym: string; name: string; t: number }>();
export async function pricesFor(chainId: string, tokens: readonly string[], max = 120): Promise<Map<string, { p: number; sym: string; name: string }>> {
  const out = new Map<string, { p: number; sym: string; name: string }>();
  const need: string[] = [];
  for (const t of tokens) {
    const c = priceCache.get(`${chainId}:${t.toLowerCase()}`);
    if (c && Date.now() - c.t < 3 * MIN) out.set(t.toLowerCase(), c);
    else if (need.length < max) need.push(t);
  }
  if (need.length) {
    const pairs: TokenPair[] = await dexTokens(need.map((address) => ({ chainId, address }))).catch(() => []);
    const best = new Map<string, TokenPair>();
    for (const p of pairs) {
      const k = p.address.toLowerCase();
      if (p.liquidityUsd < 5000 || !p.priceUsd) continue;
      const b = best.get(k);
      if (!b || p.liquidityUsd > b.liquidityUsd) best.set(k, p);
    }
    for (const t of need) {
      const k = t.toLowerCase();
      const p = best.get(k);
      const v = { p: p?.priceUsd ?? 0, sym: p?.symbol ?? '', name: p?.name ?? '', t: Date.now() };
      priceCache.set(`${chainId}:${k}`, v);
      out.set(k, v);
    }
  }
  return out;
}

const TTL = 50_000;

async function solanaBalances(address: string): Promise<{ bal: Record<string, number>; source: string }> {
  try {
    const raw = await paced(`https://lite-api.jup.ag/ultra/v1/balances/${encodeURIComponent(address)}`, TTL);
    return { bal: parseJupBalances(raw), source: 'Jupiter' };
  } catch (e) {
    const body = JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'getTokenAccountsByOwner', params: [address, { programId: 'TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA' }, { encoding: 'jsonParsed' }] });
    try {
      const raw = await paced('https://api.mainnet-beta.solana.com', TTL, { body, cacheKey: `solrpc:${address}` });
      if (rec(raw).error) throw new Error(str(rec(rec(raw).error).message) || 'RPC error');
      return { bal: parseSolTokenAccounts(raw), source: 'Solana RPC' };
    } catch {
      throw e;
    }
  }
}

async function snapSolana(w: TrackedWallet): Promise<Snapshot> {
  const { bal, source } = await solanaBalances(w.address);
  const mints = Object.keys(bal);
  const px = await pricesFor('solana', mints.map((m) => (m === NATIVE ? WRAPPED.solana : m)));
  const holdings: Record<string, Holding> = {};
  for (const m of mints) {
    const p = px.get((m === NATIVE ? WRAPPED.solana : m).toLowerCase());
    const amount = bal[m];
    const priceUsd = p?.p ?? 0;
    holdings[m] = { token: m, symbol: m === NATIVE ? 'SOL' : p?.sym || `${m.slice(0, 4)}…`, name: m === NATIVE ? 'Solana' : p?.name ?? '', amount, priceUsd, usd: amount * priceUsd };
  }
  return { at: Date.now(), holdings, totalUsd: totalOf(holdings), source: `${source} + DexScreener` };
}

async function snapBlockscout(w: TrackedWallet, base: string): Promise<Snapshot> {
  const a = encodeURIComponent(w.address);
  const [rawBal, rawAddr] = await Promise.all([paced(`${base}/api/v2/addresses/${a}/token-balances`, TTL), paced(`${base}/api/v2/addresses/${a}`, TTL).catch(() => undefined)]);
  const list = parseBlockscoutBalances(rawBal).slice(0, 400);
  const unpriced = list.filter((h) => !h.priceUsd).map((h) => h.token);
  const px = unpriced.length ? await pricesFor(w.chainId, unpriced, 60) : new Map();
  const holdings: Record<string, Holding> = {};
  for (const h of list) {
    const p = h.priceUsd || px.get(h.token)?.p || 0;
    holdings[h.token] = { ...h, priceUsd: p, usd: h.amount * p };
  }
  const nat = parseBlockscoutNative(rawAddr);
  if (nat && nat.amount > 0) holdings[NATIVE] = { token: NATIVE, symbol: NATIVE_SYM[w.chainId] ?? 'ETH', name: 'Native coin', amount: nat.amount, priceUsd: nat.priceUsd, usd: nat.amount * nat.priceUsd };
  return { at: Date.now(), holdings, totalUsd: totalOf(holdings), source: 'Blockscout' };
}

async function snapEtherscan(w: TrackedWallet, key: string, prev?: Snapshot): Promise<Snapshot> {
  const c = chainOf(w.chainId);
  const base = `https://api.etherscan.io/v2/api?chainid=${c.evm}&module=account&address=${encodeURIComponent(w.address)}`;
  const fromBlock = prev?.block && prev.source.startsWith('Etherscan') ? prev.block + 1 : 0;
  const page = fromBlock ? 200 : 1000;
  const url = `${base}&action=tokentx&startblock=${fromBlock}&page=1&offset=${page}&sort=${fromBlock ? 'asc' : 'desc'}&apikey=${encodeURIComponent(key)}`;
  const raw = await paced(url, TTL, { cacheKey: `etherscan:tokentx:${c.evm}:${w.address}:${fromBlock}` });
  const r = rec(raw);
  if (str(r.status) !== '1' && !/no transactions/i.test(str(r.message))) throw new Error(str(r.result) || str(r.message) || 'Etherscan error');
  const tx = parseEtherscanTokenTx(raw, w.address);
  const holdings: Record<string, Holding> = {};
  if (fromBlock && prev) for (const [k, h] of Object.entries(prev.holdings)) holdings[k] = { ...h };
  let block = prev?.block ?? 0;
  for (const t of tx) {
    const h = holdings[t.token] ?? { token: t.token, symbol: t.symbol, name: t.name, amount: 0, priceUsd: 0, usd: 0 };
    h.amount = Math.max(0, h.amount + t.delta);
    holdings[t.token] = h;
    block = Math.max(block, t.block);
  }
  for (const [k, h] of Object.entries(holdings)) if (k !== NATIVE && h.amount <= 0) delete holdings[k];
  const balRaw = await paced(`${base}&action=balance&tag=latest&apikey=${encodeURIComponent(key)}`, TTL, { cacheKey: `etherscan:bal:${c.evm}:${w.address}` }).catch(() => undefined);
  const wei = str(rec(balRaw).result);
  const tokens = Object.keys(holdings).filter((k) => k !== NATIVE);
  const wrapped = WRAPPED[w.chainId];
  const px = await pricesFor(w.chainId, wrapped ? [...tokens, wrapped] : tokens, 80);
  for (const h of Object.values(holdings)) {
    h.priceUsd = px.get(h.token)?.p ?? 0;
    h.usd = h.amount * h.priceUsd;
  }
  if (/^\d+$/.test(wei) && wei !== '0') {
    const amount = units(wei, 18);
    const p = wrapped ? px.get(wrapped)?.p ?? 0 : 0;
    holdings[NATIVE] = { token: NATIVE, symbol: NATIVE_SYM[w.chainId] ?? 'ETH', name: 'Native coin', amount, priceUsd: p, usd: amount * p };
  } else delete holdings[NATIVE];
  const estimate = (prev?.estimate ?? false) || (!fromBlock && tx.length >= page);
  return { at: Date.now(), holdings, totalUsd: totalOf(holdings), source: 'Etherscan V2', estimate, block };
}

/** One wallet's holdings now. */
export async function snapshotWallet(w: TrackedWallet, etherscanKey: string, prev?: Snapshot): Promise<Snapshot> {
  if (w.chainId === 'solana') return snapSolana(w);
  const bs = BLOCKSCOUT[w.chainId];
  if (bs && !(prev?.source.startsWith('Etherscan') && etherscanKey)) {
    try {
      return await snapBlockscout(w, bs);
    } catch (e) {
      if (!etherscanKey) throw e;
    }
  }
  if (!etherscanKey) throw new Error(`${chainOf(w.chainId).label}: needs an Etherscan API key`);
  return snapEtherscan(w, etherscanKey, prev);
}

/** Large buyers in a pool's recent trades (GeckoTerminal, last ~300 trades ≥ $minUsd each). */
export async function poolBuyers(chainId: string, pool: string, minUsd: number): Promise<BuyerRow[]> {
  const net = chainOf(chainId).gt;
  if (!net) return [];
  const raw = await getJson(`https://api.geckoterminal.com/api/v2/networks/${net}/pools/${encodeURIComponent(pool)}/trades?trade_volume_in_usd_greater_than=${Math.max(0, Math.floor(minUsd))}`, 2 * MIN);
  return topBuyers(parseGtTrades(raw), minUsd);
}

// ── Store & poller ─────────────────────────────────────────────────────────

export interface KV {
  get(k: string): string | null;
  set(k: string, v: string): void;
}
export const localKV = (): KV => ({
  get: (k) => {
    try {
      return localStorage.getItem(k);
    } catch {
      return null;
    }
  },
  set: (k, v) => {
    try {
      localStorage.setItem(k, v);
    } catch {
      /* quota */
    }
  },
});

export function loadConfig(kv: KV): WhaleConfig {
  try {
    const j = JSON.parse(kv.get(CFG_KEY) ?? 'null') as Partial<WhaleConfig> | null;
    if (!j || typeof j !== 'object') return { ...DEFAULT_CONFIG, wallets: [] };
    const wallets = (Array.isArray(j.wallets) ? j.wallets : []).filter((w): w is TrackedWallet => !!w && typeof w.address === 'string' && typeof w.chainId === 'string').slice(0, MAX_WALLETS);
    return { ...DEFAULT_CONFIG, ...j, wallets };
  } catch {
    return { ...DEFAULT_CONFIG, wallets: [] };
  }
}

interface Persist {
  wallets: Record<string, WalletState>;
  feed: WhaleEvent[];
  /** Smart-money keys already alerted → time. */
  sent: Record<string, number>;
}

export interface Alert {
  kind: 'move' | 'smart';
  title: string;
  status: string;
  body: string;
  symbol: string;
  dedupeKey: string;
  ts: number;
}

export interface TrackerDeps {
  kv?: KV;
  etherscanKey?: () => string;
  /** Called for each alert-worthy move / smart-money signal (the mount sends it through the notification outbox). */
  onAlert?: (a: Alert) => void;
  now?: () => number;
  rand?: () => number;
  /** Max wallets polled at the same time. */
  concurrency?: number;
}

const walletId = (chainId: string, address: string) => `${chainId}:${chainId === 'solana' ? address : address.toLowerCase()}`;
const fmtUsd = (v: number) => (v >= 1e6 ? `$${(v / 1e6).toFixed(2)}M` : v >= 1e3 ? `$${(v / 1e3).toFixed(1)}k` : `$${v.toFixed(0)}`);
export const short = (a: string) => (a.length > 12 ? `${a.slice(0, 6)}…${a.slice(-4)}` : a);

export function moveWord(e: Pick<WhaleEvent, 'type' | 'newPosition' | 'closed'>): string {
  if (e.type === 'BUY') return e.newPosition ? 'NEW BUY' : 'BUY';
  if (e.type === 'SELL') return e.closed ? 'SOLD ALL' : 'SELL';
  if (e.type === 'IN') return e.newPosition ? 'NEW (IN)' : 'IN';
  return e.closed ? 'OUT (ALL)' : 'OUT';
}

export class WhaleTracker {
  cfg: WhaleConfig;
  st: Persist;
  private readonly kv: KV;
  private readonly d: Required<Omit<TrackerDeps, 'kv' | 'onAlert'>> & Pick<TrackerDeps, 'onAlert'>;
  private timer?: ReturnType<typeof setInterval>;
  private running = new Set<string>();
  private listeners = new Set<() => void>();
  private saveTimer?: ReturnType<typeof setTimeout>;

  constructor(deps: TrackerDeps = {}) {
    this.kv = deps.kv ?? localKV();
    this.d = { etherscanKey: () => '', now: () => Date.now(), rand: Math.random, concurrency: 2, ...deps };
    this.cfg = loadConfig(this.kv);
    this.st = this.loadState();
  }

  private loadState(): Persist {
    try {
      const j = JSON.parse(this.kv.get(STATE_KEY) ?? 'null') as Partial<Persist> | null;
      return { wallets: j?.wallets && typeof j.wallets === 'object' ? j.wallets : {}, feed: Array.isArray(j?.feed) ? j.feed : [], sent: j?.sent && typeof j.sent === 'object' ? j.sent : {} };
    } catch {
      return { wallets: {}, feed: [], sent: {} };
    }
  }

  onChange(cb: () => void): () => void {
    this.listeners.add(cb);
    return () => this.listeners.delete(cb);
  }
  private changed(): void {
    for (const l of this.listeners) l();
  }

  saveConfig(): void {
    this.kv.set(CFG_KEY, JSON.stringify(this.cfg));
    this.changed();
  }
  /** Re-read the mirrored config (another tab / device changed it). */
  reloadConfig(): void {
    this.cfg = loadConfig(this.kv);
    this.changed();
  }
  private saveState(): void {
    if (this.saveTimer) return;
    this.saveTimer = setTimeout(() => {
      this.saveTimer = undefined;
      this.flush();
    }, 500);
  }
  flush(): void {
    if (this.saveTimer) clearTimeout(this.saveTimer);
    this.saveTimer = undefined;
    const ids = new Set(this.cfg.wallets.map((w) => w.id));
    for (const k of Object.keys(this.st.wallets)) if (!ids.has(k)) delete this.st.wallets[k];
    this.kv.set(STATE_KEY, JSON.stringify(this.st));
  }

  state(id: string): WalletState {
    return (this.st.wallets[id] ??= {});
  }

  /** Adds a wallet (returns why not, or undefined). */
  add(w: { address: string; chainId: string; label?: string; source?: WalletSource; from?: TrackedWallet['from']; alert?: boolean; auto?: boolean }): string | undefined {
    const address = w.address.trim();
    if (!validAddress(w.chainId, address)) return `Not a ${chainOf(w.chainId).label} address`;
    const sup = support(w.chainId, !!this.d.etherscanKey());
    if (!sup.ok) return sup.why;
    const id = walletId(w.chainId, address);
    if (this.cfg.wallets.some((x) => x.id === id)) return 'Already tracked';
    if (this.cfg.wallets.length >= MAX_WALLETS) return `Limit reached: ${MAX_WALLETS} wallets (free API rate limits)`;
    this.cfg.wallets.push({ id, address, chainId: w.chainId, label: (w.label ?? '').trim().slice(0, 40) || short(address), alert: w.alert ?? true, source: w.source ?? 'manual', addedAt: this.d.now(), from: w.from, ...(w.auto ? { auto: true } : {}) });
    this.state(id).nextAt = this.d.now() + Math.round(this.d.rand() * 20_000);
    this.saveConfig();
    return undefined;
  }

  remove(id: string): void {
    this.cfg.wallets = this.cfg.wallets.filter((w) => w.id !== id);
    delete this.st.wallets[id];
    this.saveConfig();
    this.saveState();
  }

  update(id: string, patch: Partial<Pick<TrackedWallet, 'label' | 'alert'>>): void {
    const w = this.cfg.wallets.find((x) => x.id === id);
    if (!w) return;
    Object.assign(w, patch);
    this.saveConfig();
  }

  start(tickMs = 15_000): void {
    if (this.timer) return;
    this.timer = setInterval(() => void this.tick(), tickMs);
    void this.tick();
  }
  stop(): void {
    clearInterval(this.timer);
    this.timer = undefined;
    this.flush();
  }

  /** Polls every wallet whose turn has come (at most `concurrency` at once). */
  async tick(): Promise<void> {
    if (!this.cfg.enabled) return;
    const now = this.d.now();
    const due = this.cfg.wallets.filter((w) => !this.running.has(w.id) && (this.state(w.id).nextAt ?? 0) <= now).sort((a, b) => (this.state(a.id).nextAt ?? 0) - (this.state(b.id).nextAt ?? 0));
    const room = Math.max(0, this.d.concurrency - this.running.size);
    await Promise.all(due.slice(0, room).map((w) => this.poll(w)));
  }

  /** Polls one wallet now; returns its new moves. */
  async poll(w: TrackedWallet): Promise<WhaleEvent[]> {
    if (this.running.has(w.id)) return [];
    this.running.add(w.id);
    const s = this.state(w.id);
    try {
      const prev = s.snap;
      const snap = await snapshotWallet(w, this.d.etherscanKey(), prev);
      s.lastError = undefined;
      s.lastPoll = this.d.now();
      s.snap = snap;
      let events: WhaleEvent[] = [];
      if (prev) {
        events = diffSnapshots(prev, snap, w, { minUsd: this.cfg.minUsd, largeUsd: this.cfg.largeUsd });
        if (events.length) {
          s.lastActivity = snap.at;
          this.st.feed = [...events, ...this.st.feed].slice(0, FEED_MAX);
          // A baseline older than 2 h (engine restart, laptop asleep): show the changes, do not alert stale news.
          if (snap.at - prev.at < 2 * 3600_000) this.alertMoves(w, events, snap);
          this.checkSmart();
        }
      }
      return events;
    } catch (e) {
      s.lastError = e instanceof Error ? e.message : String(e);
      s.lastPoll = this.d.now();
      return [];
    } finally {
      s.nextAt = this.d.now() + pollDelay(this.cfg.pollMin, this.d.rand);
      this.running.delete(w.id);
      this.saveState();
      this.changed();
    }
  }

  private alertMoves(w: TrackedWallet, events: readonly WhaleEvent[], snap: Snapshot): void {
    if (!this.cfg.alerts || !w.alert || !this.d.onAlert) return;
    const c = chainOf(w.chainId).label;
    for (const e of events.slice(0, 5)) {
      const word = moveWord(e);
      const pos = snap.holdings[e.token];
      const lines = [
        `${w.label} (${short(w.address)}, ${c})`,
        `${word} ${Math.abs(e.delta).toLocaleString('en-US', { maximumFractionDigits: 4 })} ${e.symbol} ≈ ${fmtUsd(e.usd)}${e.large ? ' · LARGE' : ''}`,
        pos ? `Position now ≈ ${fmtUsd(pos.usd)}` : 'Position now: none',
        e.inferred ? 'BUY / SELL inferred from a matching stablecoin / native leg (estimate).' : 'Transfer (no matching swap leg seen).',
        `Token: ${e.token}`,
        'Not financial advice.',
      ];
      this.d.onAlert({ kind: 'move', title: `🐋 ${w.label}: ${word} ${e.symbol}`, status: word, body: lines.join('\n'), symbol: e.symbol, dedupeKey: `whale|${e.id}`, ts: e.ts });
    }
  }

  signals(): SmartSignal[] {
    return smartMoney(this.st.feed, this.cfg.smartK, this.cfg.smartWindowH * 3600_000, this.d.now());
  }

  private checkSmart(): void {
    const now = this.d.now();
    const win = this.cfg.smartWindowH * 3600_000;
    for (const [k, t] of Object.entries(this.st.sent)) if (now - t > win) delete this.st.sent[k];
    for (const s of this.signals()) {
      if (this.st.sent[s.key]) continue;
      this.st.sent[s.key] = now;
      if (!this.cfg.alerts || !this.d.onAlert) continue;
      const names = s.wallets.map((id) => this.cfg.wallets.find((w) => w.id === id)?.label ?? id);
      this.d.onAlert({
        kind: 'smart',
        title: `🧠 Smart money: ${s.wallets.length} tracked wallets bought ${s.symbol}`,
        status: 'SMART MONEY',
        body: [`${chainOf(s.chainId).label} · ${s.token}`, `${s.wallets.length} wallets in ${this.cfg.smartWindowH} h, ≈ ${fmtUsd(s.usd)} together`, `Wallets: ${names.join(', ')}`, 'Not financial advice.'].join('\n'),
        symbol: s.symbol,
        dedupeKey: `whale-smart|${s.key}|${Math.floor(s.firstTs / win)}`,
        ts: now,
      });
    }
  }
}
