/**
 * Response parsers for the Coin tab's public data sources, each turning raw JSON into the tab's own shapes:
 *  - DexScreener: pairs (search, tokens/v1, pairs), token profiles and boosts.
 *  - GeckoTerminal: pools (trending / new) and OHLCV.
 *  - GoPlus Security (EVM and Solana), honeypot.is (simulated buy / sell), RugCheck (Solana report summary),
 *    DEXTools (optional key: audit), Sourcify v2 (verified source files).
 * Every parser is total: bad or missing fields become undefined, never a throw. Pure, no I/O.
 */
import { splitGtId } from './chains';

export type Win = 'm5' | 'h1' | 'h6' | 'h24';
export const WINS: readonly Win[] = ['m5', 'h1', 'h6', 'h24'];

export interface Social {
  type: string;
  url: string;
}

export interface TokenPair {
  chainId: string;
  dexId: string;
  pairAddress: string;
  address: string;
  name: string;
  symbol: string;
  quoteSymbol: string;
  priceUsd: number;
  liquidityUsd: number;
  /** The source sent no liquidity figure (liquidityUsd is then 0, which must not read as an emptied pool). */
  liqUnknown?: true;
  fdv: number;
  mcap: number;
  vol: Record<Win, number>;
  chg: Record<Win, number>;
  buys: Record<Win, number>;
  sells: Record<Win, number>;
  /** Pair creation (ms since epoch), 0 = unknown. */
  createdAt: number;
  imageUrl?: string;
  websites: string[];
  socials: Social[];
  boosts: number;
  /** 'launchpad' = built from a launchpad / token-list feed before DexScreener indexed the token (see coin/sources.ts). */
  source: 'dexscreener' | 'geckoterminal' | 'launchpad';
  /** Discovery sources that listed this token in the current scan (e.g. 'pump.fun', 'Jupiter', 'CoinGecko'). */
  origins?: string[];
  /** Launchpad that minted it (pump.fun, LaunchLab, Meteora DBC, four.meme, Clanker, Zora…), when a source said so. */
  launchpad?: string;
  /** Launchpad bonding-curve state: progress 0..100 toward migration (estimate), migratedTo when it graduated. */
  curve?: { progress?: number; complete: boolean; migratedTo?: string; migratedAt?: number };
  /** Creator / deployer wallet as reported by the launchpad. */
  creator?: string;
}

export interface Holder {
  address: string;
  /** Percent of supply, 0..100. */
  pct: number;
  tag?: string;
  isContract?: boolean;
  locked?: boolean;
}

export interface RiskItem {
  name: string;
  level: 'danger' | 'warn' | 'info';
  description?: string;
}

/** Normalized token security facts. undefined = the providers that answered did not say. Taxes in percent. */
export interface Security {
  sources: string[];
  isHoneypot?: boolean;
  simulationOk?: boolean;
  cannotBuy?: boolean;
  cannotSell?: boolean;
  buyTax?: number;
  sellTax?: number;
  transferTax?: number;
  openSource?: boolean;
  proxy?: boolean;
  mintable?: boolean;
  ownerRenounced?: boolean;
  ownerAddress?: string;
  ownerChangeBalance?: boolean;
  hiddenOwner?: boolean;
  canTakeBackOwnership?: boolean;
  blacklist?: boolean;
  whitelist?: boolean;
  tradingCooldown?: boolean;
  transferPausable?: boolean;
  taxModifiable?: boolean;
  selfdestruct?: boolean;
  externalCall?: boolean;
  antiWhaleModifiable?: boolean;
  /** Solana: an account-freeze authority is still set. */
  freezeAuthority?: boolean;
  metadataMutable?: boolean;
  transferHook?: boolean;
  closable?: boolean;
  honeypotSameCreator?: boolean;
  holderCount?: number;
  topHolders: Holder[];
  /** Share held by the top 10 (excluding burn / locked / LP pair addresses), percent. */
  top10Pct?: number;
  creatorPct?: number;
  ownerPct?: number;
  /** LP locked or burned, percent. */
  lpLockedPct?: number;
  lpHolders: Holder[];
  inCex: string[];
  risks: RiskItem[];
  /** RugCheck normalised risk score (0 good … 100 bad) when known. */
  rugScore?: number;
  /** honeypot.is risk word ('low', 'medium', 'high', 'very_high', 'honeypot'). */
  hpRisk?: string;
  notes: string[];
}

type J = Record<string, unknown>;
const obj = (v: unknown): J | undefined => (v && typeof v === 'object' && !Array.isArray(v) ? (v as J) : undefined);
const arr = (v: unknown): unknown[] => (Array.isArray(v) ? v : []);
const str = (v: unknown): string => (typeof v === 'string' ? v : typeof v === 'number' ? String(v) : '');
const num = (v: unknown): number => {
  const n = typeof v === 'number' ? v : typeof v === 'string' && v.trim() !== '' ? Number(v) : NaN;
  return Number.isFinite(n) ? n : 0;
};
const optNum = (v: unknown): number | undefined => {
  const n = typeof v === 'number' ? v : typeof v === 'string' && v.trim() !== '' ? Number(v) : NaN;
  return Number.isFinite(n) ? n : undefined;
};
/** GoPlus flags: "1" true, "0" false, "" / missing unknown. */
const flag = (v: unknown): boolean | undefined => (v === '1' || v === 1 || v === true ? true : v === '0' || v === 0 || v === false ? false : undefined);
const winRec = (o: unknown, f: (x: unknown) => number = num): Record<Win, number> => {
  const j = obj(o) ?? {};
  return { m5: f(j.m5), h1: f(j.h1), h6: f(j.h6), h24: f(j.h24) };
};

export const emptySecurity = (): Security => ({ sources: [], topHolders: [], lpHolders: [], inCex: [], risks: [], notes: [] });

const DEAD = /^(0x0{40}|0x0{36}dead|0xdead[0-9a-f]{36}|0x000000000000000000000000000000000000dead|11111111111111111111111111111111|1nc1nerator11111111111111111111111111111111)$/i;
export const isBurnAddress = (a: string) => DEAD.test(a.trim());

// ── DexScreener ────────────────────────────────────────────────────────────

export function parseDexPair(raw: unknown): TokenPair | undefined {
  const p = obj(raw);
  if (!p) return undefined;
  const base = obj(p.baseToken) ?? {};
  const address = str(base.address);
  const chainId = str(p.chainId);
  const pairAddress = str(p.pairAddress);
  if (!address || !chainId || !pairAddress) return undefined;
  const txns = obj(p.txns) ?? {};
  const buys = {} as Record<Win, number>;
  const sells = {} as Record<Win, number>;
  for (const w of ['m5', 'h1', 'h6', 'h24'] as Win[]) {
    const t = obj(txns[w]) ?? {};
    buys[w] = num(t.buys);
    sells[w] = num(t.sells);
  }
  const info = obj(p.info) ?? {};
  const websites = arr(info.websites).map((w) => str(obj(w)?.url)).filter(Boolean);
  const socials = arr(info.socials)
    .map((s) => ({ type: str(obj(s)?.type).toLowerCase(), url: str(obj(s)?.url) }))
    .filter((s) => s.url);
  return {
    chainId,
    dexId: str(p.dexId),
    pairAddress,
    address,
    name: str(base.name) || str(base.symbol) || address.slice(0, 6),
    symbol: str(base.symbol) || '?',
    quoteSymbol: str(obj(p.quoteToken)?.symbol),
    priceUsd: num(p.priceUsd),
    liquidityUsd: num(obj(p.liquidity)?.usd),
    ...(obj(p.liquidity)?.usd == null ? { liqUnknown: true as const } : {}),
    fdv: num(p.fdv),
    mcap: num(p.marketCap) || num(p.fdv),
    vol: winRec(p.volume),
    chg: winRec(p.priceChange),
    buys,
    sells,
    createdAt: num(p.pairCreatedAt),
    imageUrl: str(info.imageUrl) || undefined,
    websites,
    socials,
    boosts: num(obj(p.boosts)?.active),
    source: 'dexscreener',
  };
}

/** Pool liquidity in USD; NaN when the source gave none. */
export const liqOf = (p: Pick<TokenPair, 'liquidityUsd' | 'liqUnknown'>): number => (p.liqUnknown ? NaN : p.liquidityUsd);

/** search → { pairs: [...] }; tokens/v1 and token-pairs → [...]; pairs → { pairs | pair }. */
export function parseDexPairs(raw: unknown): TokenPair[] {
  const j = obj(raw);
  const list = Array.isArray(raw) ? raw : j ? [...arr(j.pairs), ...(j.pair ? [j.pair] : [])] : [];
  return list.map(parseDexPair).filter((x): x is TokenPair => !!x);
}

export interface TokenRef {
  chainId: string;
  address: string;
  icon?: string;
  description?: string;
  links: Social[];
  boost?: number;
}

/** token-profiles/latest/v1 and token-boosts/{latest,top}/v1: arrays of { chainId, tokenAddress, links, … }. */
export function parseDexProfiles(raw: unknown): TokenRef[] {
  return arr(raw)
    .map((r) => {
      const o = obj(r);
      if (!o) return undefined;
      const chainId = str(o.chainId);
      const address = str(o.tokenAddress);
      if (!chainId || !address) return undefined;
      const links = arr(o.links)
        .map((l) => ({ type: (str(obj(l)?.type) || str(obj(l)?.label) || 'website').toLowerCase(), url: str(obj(l)?.url) }))
        .filter((l) => l.url);
      const ref: TokenRef = { chainId, address, links };
      if (str(o.icon)) ref.icon = str(o.icon);
      if (str(o.description)) ref.description = str(o.description);
      const b = optNum(o.totalAmount) ?? optNum(o.amount);
      if (b !== undefined) ref.boost = b;
      return ref;
    })
    .filter((x): x is TokenRef => !!x);
}

/** The deepest-liquidity pair per token (chain + address). */
export function bestPairs(pairs: readonly TokenPair[]): TokenPair[] {
  const m = new Map<string, TokenPair>();
  for (const p of pairs) {
    const k = `${p.chainId}:${p.address.toLowerCase()}`;
    const o = m.get(k);
    const boosts = Math.max(p.boosts, o?.boosts ?? 0);
    if (!o || p.liquidityUsd > o.liquidityUsd) m.set(k, { ...p, boosts });
    else if (boosts !== o.boosts) m.set(k, { ...o, boosts }); // keep the deeper pair but don't lose a boost seen on the shallower one
  }
  return [...m.values()];
}

// ── GeckoTerminal ──────────────────────────────────────────────────────────

/** networks/{net}/trending_pools | new_pools (with include=base_token): pools as TokenPair (no socials). */
export function parseGtPools(raw: unknown): TokenPair[] {
  const j = obj(raw) ?? {};
  const inc = new Map<string, J>();
  for (const x of arr(j.included)) {
    const o = obj(x);
    if (o && str(o.id)) inc.set(str(o.id), obj(o.attributes) ?? {});
  }
  const out: TokenPair[] = [];
  for (const x of arr(j.data)) {
    const d = obj(x);
    const a = obj(d?.attributes);
    if (!d || !a) continue;
    const baseId = str(obj(obj(obj(d.relationships)?.base_token)?.data)?.id);
    const { chain, address } = splitGtId(baseId || str(d.id));
    const pool = splitGtId(str(d.id));
    if (!chain || !address) continue;
    const t = inc.get(baseId) ?? {};
    const tx = obj(a.transactions) ?? {};
    const buys = {} as Record<Win, number>;
    const sells = {} as Record<Win, number>;
    for (const w of ['m5', 'h1', 'h6', 'h24'] as Win[]) {
      buys[w] = num(obj(tx[w])?.buys);
      sells[w] = num(obj(tx[w])?.sells);
    }
    const nm = str(a.name);
    const created = Date.parse(str(a.pool_created_at));
    out.push({
      chainId: chain.id,
      dexId: str(obj(obj(obj(d.relationships)?.dex)?.data)?.id),
      pairAddress: str(a.address) || pool.address,
      address,
      name: str(t.name) || nm.split(' / ')[0] || address.slice(0, 6),
      symbol: str(t.symbol) || nm.split(' / ')[0] || '?',
      quoteSymbol: nm.split(' / ')[1]?.split(' ')[0] ?? '',
      priceUsd: num(a.base_token_price_usd),
      liquidityUsd: num(a.reserve_in_usd),
      fdv: num(a.fdv_usd),
      mcap: num(a.market_cap_usd) || num(a.fdv_usd),
      vol: winRec(a.volume_usd),
      chg: winRec(a.price_change_percentage),
      buys,
      sells,
      createdAt: Number.isFinite(created) ? created : 0,
      imageUrl: str(t.image_url) && str(t.image_url) !== 'missing.png' ? str(t.image_url) : undefined,
      websites: [],
      socials: [],
      boosts: 0,
      source: 'geckoterminal',
    });
  }
  return out;
}

export interface Candle {
  t: number;
  o: number;
  h: number;
  l: number;
  c: number;
  v: number;
}

/** networks/{net}/pools/{pool}/ohlcv/{tf}: ohlcv_list [[ts, o, h, l, c, v], …] newest first → oldest first (ms). */
export function parseGtOhlcv(raw: unknown): Candle[] {
  const list = arr(obj(obj(obj(raw)?.data)?.attributes)?.ohlcv_list);
  const out: Candle[] = [];
  for (const r of list) {
    const a = arr(r);
    if (a.length < 6) continue;
    const c = { t: num(a[0]) * 1000, o: num(a[1]), h: num(a[2]), l: num(a[3]), c: num(a[4]), v: num(a[5]) };
    if (c.t > 0 && c.c > 0) out.push(c);
  }
  return out.sort((a, b) => a.t - b.t);
}

// ── GoPlus Security ────────────────────────────────────────────────────────

const pctOf = (v: unknown) => {
  const n = optNum(v);
  return n === undefined ? undefined : n * 100;
};

const holdersOf = (list: unknown, max = 20): Holder[] =>
  arr(list)
    .slice(0, max)
    .map((h) => {
      const o = obj(h) ?? {};
      const out: Holder = { address: str(o.address) || str(o.account), pct: (optNum(o.percent) ?? 0) * 100 };
      if (str(o.tag)) out.tag = str(o.tag);
      if (o.is_contract !== undefined) out.isContract = num(o.is_contract) === 1;
      if (o.is_locked !== undefined) out.locked = num(o.is_locked) === 1;
      return out;
    })
    .filter((h) => h.address);

/** Top-10 share excluding burn addresses, locked holders and the token's own DEX pairs. */
export function top10Share(holders: readonly Holder[], exclude: ReadonlySet<string> = new Set()): number | undefined {
  if (!holders.length) return undefined;
  const real = holders.filter((h) => !h.locked && !isBurnAddress(h.address) && !exclude.has(h.address.toLowerCase()));
  return real.slice(0, 10).reduce((s, h) => s + h.pct, 0);
}

const lpLocked = (lp: readonly Holder[]): number | undefined =>
  lp.length ? Math.min(100, lp.filter((h) => h.locked || isBurnAddress(h.address)).reduce((s, h) => s + h.pct, 0)) : undefined;

function goplusResult(raw: unknown): J | undefined {
  const j = obj(raw);
  if (!j || num(j.code) !== 1) return undefined;
  const r = obj(j.result);
  if (!r) return undefined;
  const first = Object.values(r)[0];
  return obj(first);
}

/** GoPlus EVM / Tron token_security. */
export function parseGoPlusEvm(raw: unknown): Partial<Security> | undefined {
  const r = goplusResult(raw);
  if (!r || !Object.keys(r).length) return undefined;
  const owner = str(r.owner_address);
  const pairs = new Set(arr(r.dex).map((d) => str(obj(d)?.pair).toLowerCase()).filter(Boolean));
  const topHolders = holdersOf(r.holders);
  const lpHolders = holdersOf(r.lp_holders);
  const s: Partial<Security> = {
    isHoneypot: flag(r.is_honeypot),
    cannotBuy: flag(r.cannot_buy),
    cannotSell: flag(r.cannot_sell_all),
    buyTax: pctOf(r.buy_tax),
    sellTax: pctOf(r.sell_tax),
    transferTax: pctOf(r.transfer_tax),
    openSource: flag(r.is_open_source),
    proxy: flag(r.is_proxy),
    mintable: flag(r.is_mintable),
    ownerAddress: owner || undefined,
    // Only an explicit zero/dead owner means renounced. An empty / unreported owner_address is
    // "unknown", not renounced — reporting it as renounced would wrongly treat live owner powers as dead.
    ownerRenounced: owner ? isBurnAddress(owner) : undefined,
    ownerChangeBalance: flag(r.owner_change_balance),
    hiddenOwner: flag(r.hidden_owner),
    canTakeBackOwnership: flag(r.can_take_back_ownership),
    blacklist: flag(r.is_blacklisted),
    whitelist: flag(r.is_whitelisted),
    tradingCooldown: flag(r.trading_cooldown),
    transferPausable: flag(r.transfer_pausable),
    taxModifiable: flag(r.slippage_modifiable) || flag(r.personal_slippage_modifiable) ? true : flag(r.slippage_modifiable),
    selfdestruct: flag(r.selfdestruct),
    externalCall: flag(r.external_call),
    antiWhaleModifiable: flag(r.anti_whale_modifiable),
    honeypotSameCreator: flag(r.honeypot_with_same_creator),
    holderCount: optNum(r.holder_count),
    topHolders,
    top10Pct: top10Share(topHolders, pairs),
    creatorPct: pctOf(r.creator_percent),
    ownerPct: pctOf(r.owner_percent),
    lpHolders,
    lpLockedPct: lpLocked(lpHolders),
    inCex: arr(obj(r.is_in_cex)?.cex_list).map(str).filter(Boolean),
  };
  return s;
}

const authSet = (v: unknown) => {
  const o = obj(v);
  return o ? flag(o.status) : undefined;
};

/** GoPlus Solana token_security. */
export function parseGoPlusSolana(raw: unknown): Partial<Security> | undefined {
  const r = goplusResult(raw);
  if (!r || !Object.keys(r).length) return undefined;
  const topHolders = holdersOf(r.holders);
  const lpHolders = holdersOf(r.lp_holders);
  const dex = arr(r.dex).map((d) => obj(d) ?? {});
  const deepest = dex.sort((a, b) => num(b.tvl) - num(a.tvl))[0];
  const burned = deepest ? optNum(deepest.burn_percent) : undefined;
  const fee = obj(r.transfer_fee);
  const feeRate = fee ? optNum(fee.fee_rate) : undefined;
  const mint = authSet(r.mintable);
  const s: Partial<Security> = {
    mintable: mint,
    ownerRenounced: mint === undefined ? undefined : !mint,
    freezeAuthority: authSet(r.freezable),
    ownerChangeBalance: authSet(r.balance_mutable_authority),
    closable: authSet(r.closable),
    metadataMutable: authSet(r.metadata_mutable),
    taxModifiable: authSet(r.transfer_fee_upgradable),
    transferHook: arr(r.transfer_hook).length > 0 ? true : r.transfer_hook !== undefined ? false : undefined,
    cannotSell: flag(r.non_transferable),
    transferTax: feeRate !== undefined ? feeRate / 100 : undefined,
    holderCount: optNum(r.holder_count),
    topHolders,
    top10Pct: top10Share(topHolders, new Set(dex.map((d) => str(d.id).toLowerCase()))),
    lpHolders,
    lpLockedPct: burned ?? lpLocked(lpHolders),
    openSource: true, // SPL tokens run the audited token program, not custom code
  };
  return s;
}

// ── honeypot.is ────────────────────────────────────────────────────────────

export function parseHoneypotIs(raw: unknown): Partial<Security> | undefined {
  const j = obj(raw);
  if (!j || (!j.honeypotResult && !j.simulationResult && !j.summary)) return undefined;
  const sim = obj(j.simulationResult) ?? {};
  const code = obj(j.contractCode) ?? {};
  const flags = arr(j.flags)
    .concat(arr(obj(j.summary)?.flags))
    .map((f): RiskItem | undefined => {
      if (typeof f === 'string') return { name: f, level: 'warn' };
      const o = obj(f);
      if (!o) return undefined;
      const sev = str(o.severity).toLowerCase();
      return { name: str(o.flag) || str(o.description) || 'flag', level: sev === 'critical' || sev === 'high' ? 'danger' : sev === 'info' || sev === 'low' ? 'info' : 'warn', description: str(o.description) || undefined };
    })
    .filter((x): x is RiskItem => !!x);
  const simOk = typeof j.simulationSuccess === 'boolean' ? j.simulationSuccess : undefined;
  const s: Partial<Security> = {
    isHoneypot: typeof obj(j.honeypotResult)?.isHoneypot === 'boolean' ? (obj(j.honeypotResult)?.isHoneypot as boolean) : undefined,
    simulationOk: simOk,
    buyTax: optNum(sim.buyTax),
    sellTax: optNum(sim.sellTax),
    transferTax: optNum(sim.transferTax),
    openSource: typeof code.openSource === 'boolean' ? code.openSource : undefined,
    proxy: typeof code.isProxy === 'boolean' ? code.isProxy : undefined,
    holderCount: optNum(obj(j.token)?.totalHolders),
    hpRisk: str(obj(j.summary)?.risk) || undefined,
    risks: flags,
  };
  const ha = obj(j.holderAnalysis);
  if (ha && num(ha.siphoned) > 0) s.notes = [`${num(ha.siphoned)} holder wallets were siphoned (honeypot.is)`];
  return s;
}

// ── RugCheck (Solana) ──────────────────────────────────────────────────────

export function parseRugCheck(raw: unknown): Partial<Security> | undefined {
  const j = obj(raw);
  if (!j || (!Array.isArray(j.risks) && j.score === undefined)) return undefined;
  const risks = arr(j.risks)
    .map((r): RiskItem | undefined => {
      const o = obj(r);
      if (!o) return undefined;
      const lv = str(o.level).toLowerCase();
      return { name: str(o.name) || 'risk', level: lv === 'danger' ? 'danger' : lv === 'warn' ? 'warn' : 'info', description: [str(o.description), str(o.value)].filter(Boolean).join(' · ') || undefined };
    })
    .filter((x): x is RiskItem => !!x);
  const s: Partial<Security> = { risks, rugScore: optNum(j.score_normalised) };
  const lp = optNum(j.lpLockedPct);
  if (lp !== undefined) s.lpLockedPct = lp;
  const names = risks.map((r) => r.name.toLowerCase());
  if (names.some((n) => n.includes('mint authority'))) s.mintable = true;
  if (names.some((n) => n.includes('freeze authority'))) s.freezeAuthority = true;
  return s;
}

// ── DEXTools (optional paid key) ───────────────────────────────────────────

const taxMax = (v: unknown): number | undefined => {
  const o = obj(v);
  if (!o) return undefined;
  const m = optNum(o.max) ?? optNum(o.min);
  return m === undefined ? undefined : m <= 1 ? m * 100 : m;
};
const yes = (v: unknown): boolean | undefined => (v === 'yes' || v === true ? true : v === 'no' || v === false ? false : undefined);

/** /v2/token/{chain}/{address}/audit → { statusCode, data: { isHoneypot: 'yes'|'no', sellTax: {min,max}, … } }. */
export function parseDextoolsAudit(raw: unknown): Partial<Security> | undefined {
  const d = obj(obj(raw)?.data);
  if (!d) return undefined;
  const renounced = yes(d.isContractRenounced);
  return {
    isHoneypot: yes(d.isHoneypot),
    openSource: yes(d.isOpenSource),
    mintable: yes(d.isMintable),
    proxy: yes(d.isProxy),
    blacklist: yes(d.isBlacklisted),
    taxModifiable: yes(d.slippageModifiable),
    ownerRenounced: renounced,
    buyTax: taxMax(d.buyTax),
    sellTax: taxMax(d.sellTax),
    risks: yes(d.isPotentiallyScam) ? [{ name: 'DEXTools: potentially scam', level: 'danger' }] : [],
  };
}

// ── Birdeye (optional key) ─────────────────────────────────────────────────

/**
 * /defi/token_security → { success, data }. Solana: camelCase fields (freezeable, mutableMetadata, top10HolderPercent
 * as a fraction, nonTransferable, transferFeeEnable, isToken2022, fakeToken). EVM: GoPlus-style snake_case flags.
 */
export function parseBirdeyeSecurity(raw: unknown): Partial<Security> | undefined {
  const j = obj(raw);
  const d = obj(j?.data);
  if (!j || j.success === false || !d || !Object.keys(d).length) return undefined;
  if ('is_honeypot' in d || 'buy_tax' in d || 'is_open_source' in d) return parseGoPlusEvm({ code: 1, result: { t: d } });
  const b = (v: unknown) => (typeof v === 'boolean' ? v : v === null ? false : undefined);
  const f = (v: unknown) => {
    const n = optNum(v);
    return n === undefined ? undefined : n <= 1 ? n * 100 : n;
  };
  const s: Partial<Security> = {
    freezeAuthority: b(d.freezeable) ?? (d.freezeAuthority === null ? false : typeof d.freezeAuthority === 'string' && d.freezeAuthority ? true : undefined),
    metadataMutable: b(d.mutableMetadata),
    cannotSell: b(d.nonTransferable),
    taxModifiable: b(d.transferFeeEnable),
    top10Pct: f(d.top10UserPercent) ?? f(d.top10HolderPercent),
    creatorPct: f(d.creatorPercentage),
    ownerPct: f(d.ownerPercentage),
    risks: d.fakeToken === true ? [{ name: 'Birdeye: fake token (impersonates another mint)', level: 'danger' }] : [],
  };
  if (d.isToken2022 === true) s.notes = ['Token-2022 mint (extensions such as transfer fees / hooks possible)'];
  return s;
}

/** /defi/token_overview → { data: { holder, uniqueWallet24h, trade24h, … } }. */
export function parseBirdeyeOverview(raw: unknown): { holders?: number; wallets24h?: number; trades24h?: number } | undefined {
  const d = obj(obj(raw)?.data);
  if (!d) return undefined;
  return { holders: optNum(d.holder), wallets24h: optNum(d.uniqueWallet24h), trades24h: optNum(d.trade24h) };
}

// ── Bitquery (optional key, GraphQL v2) ────────────────────────────────────

export interface Traders {
  trades?: number;
  buyers?: number;
  sellers?: number;
}

/** { data: { EVM | Solana: { DEXTradeByTokens: [{ trades, buyers, sellers }] } } } → 24h trader counts. */
export function parseBitqueryTraders(raw: unknown): Traders | undefined {
  const d = obj(obj(raw)?.data);
  const cube = obj(d?.EVM) ?? obj(d?.Solana);
  const row = obj(arr(cube?.DEXTradeByTokens)[0]);
  if (!row) return undefined;
  return { trades: optNum(row.trades), buyers: optNum(row.buyers), sellers: optNum(row.sellers) };
}

/** The GraphQL query for 24h unique buyers / sellers / trades of one token. */
export function bitqueryTradersQuery(network: string, address: string, since: string): { query: string; variables: Record<string, string> } {
  const sol = network === 'solana';
  const where = sol ? '{Trade: {Currency: {MintAddress: {is: $token}}}, Block: {Time: {since: $since}}}' : '{Trade: {Currency: {SmartContract: {is: $token}}}, Block: {Time: {since: $since}}}';
  const fields = sol ? 'trades: count buyers: uniq(of: Trade_Account_Owner, if: {Trade: {Side: {Type: {is: buy}}}}) sellers: uniq(of: Trade_Account_Owner, if: {Trade: {Side: {Type: {is: sell}}}})' : 'trades: count buyers: uniq(of: Trade_Buyer) sellers: uniq(of: Trade_Seller)';
  const cube = sol ? 'Solana' : `EVM(network: ${network.replace(/[^a-z_]/g, '')}, dataset: combined)`;
  return { query: `query ($token: String!, $since: DateTime) { ${cube} { DEXTradeByTokens(where: ${where}) { ${fields} } } }`, variables: { token: address, since } };
}

// ── Sourcify v2 ────────────────────────────────────────────────────────────

export interface SourceFile {
  path: string;
  content: string;
}

/** /server/v2/contract/{chainId}/{address}?fields=sources → { sources: { path: { content } } }. */
export function parseSourcify(raw: unknown): SourceFile[] {
  const src = obj(obj(raw)?.sources);
  if (!src) return [];
  return Object.entries(src)
    .map(([path, v]) => ({ path, content: str(obj(v)?.content) }))
    .filter((f) => f.content);
}

// ── Merge ──────────────────────────────────────────────────────────────────

const DANGER_KEYS = ['isHoneypot', 'cannotBuy', 'cannotSell', 'proxy', 'mintable', 'ownerChangeBalance', 'hiddenOwner', 'canTakeBackOwnership', 'blacklist', 'whitelist', 'tradingCooldown', 'transferPausable', 'taxModifiable', 'selfdestruct', 'externalCall', 'antiWhaleModifiable', 'freezeAuthority', 'metadataMutable', 'transferHook', 'closable', 'honeypotSameCreator'] as const;
const MAX_KEYS = ['buyTax', 'sellTax', 'transferTax', 'top10Pct', 'creatorPct', 'ownerPct', 'rugScore'] as const;

/**
 * Merges provider answers: a danger flag is true if ANY provider says so (false only when one says false and none
 * says true), taxes and concentration take the worst value, the simulation fails if any failed, openSource and
 * ownerRenounced need every answering provider to agree, LP lock takes the lowest, lists concatenate.
 */
export function mergeSecurity(parts: ReadonlyArray<{ source: string; data: Partial<Security> | undefined }>): Security {
  const s = emptySecurity();
  for (const { source, data } of parts) {
    if (!data) continue;
    s.sources.push(source);
    for (const k of DANGER_KEYS) {
      const v = data[k];
      if (v === undefined) continue;
      s[k] = (s[k] ?? false) || v;
    }
    for (const k of MAX_KEYS) {
      const v = data[k];
      if (v === undefined) continue;
      s[k] = s[k] === undefined ? v : Math.max(s[k] as number, v);
    }
    if (data.simulationOk !== undefined) s.simulationOk = (s.simulationOk ?? true) && data.simulationOk;
    if (data.openSource !== undefined) s.openSource = (s.openSource ?? true) && data.openSource;
    if (data.ownerRenounced !== undefined) s.ownerRenounced = (s.ownerRenounced ?? true) && data.ownerRenounced;
    if (data.lpLockedPct !== undefined) s.lpLockedPct = s.lpLockedPct === undefined ? data.lpLockedPct : Math.min(s.lpLockedPct, data.lpLockedPct);
    if (data.holderCount !== undefined) s.holderCount = Math.max(s.holderCount ?? 0, data.holderCount);
    if (data.ownerAddress && !s.ownerAddress) s.ownerAddress = data.ownerAddress;
    if (data.hpRisk) s.hpRisk = data.hpRisk;
    if (data.topHolders?.length && !s.topHolders.length) s.topHolders = data.topHolders;
    if (data.lpHolders?.length && !s.lpHolders.length) s.lpHolders = data.lpHolders;
    if (data.inCex?.length) s.inCex = [...new Set([...s.inCex, ...data.inCex])];
    if (data.risks?.length) s.risks.push(...data.risks.map((r) => ({ ...r, name: r.name })));
    if (data.notes?.length) s.notes.push(...data.notes);
  }
  return s;
}
