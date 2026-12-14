/**
 * Market context for meme coins, plus the Compare and Position-size tools' maths.
 *
 * Market regime panel (keyless, CORS, verified live):
 *  - Majors: CoinGecko /coins/markets (BTC, ETH, SOL price, 24 h and 7 d change).
 *  - Meme sector heat: CoinGecko /coins/categories (Meme, Solana Meme, Base Meme, BNB memes, TON / Sui / Tron memes,
 *    AI memes …): market cap, 24 h market-cap change, 24 h volume.
 *  - CoinGecko /search/trending: the most-searched coins.
 *  - Chain activity: GeckoTerminal /networks/{net}/new_pools → new pools per hour (estimated from the spread of
 *    the latest 20 pools' creation times).
 *  - Gas / priority fee: eth_gasPrice on public RPCs (publicnode, mainnet.base.org, arb1.arbitrum.io) and Solana
 *    getRecentPrioritizationFees (solana-rpc.publicnode.com; api.mainnet-beta refuses browser calls with 403).
 *  - `regime()`: a transparent risk-on / neutral / risk-off read with every reason and its points.
 * Compare: `compareTable()` puts 2–4 tokens side by side and marks the best value per row.
 * Position size: `positionSize()` from account, risk %, entry, stop, taxes, slippage and pool depth.
 * Screening context, not financial advice. Nothing here trades.
 */
import { getJson } from './api';
import type { Part } from './scoring';

const MIN = 60_000;
const CG = 'https://api.coingecko.com/api/v3';
const GT = 'https://api.geckoterminal.com/api/v2';

type J = Record<string, unknown>;
const obj = (v: unknown): J | undefined => (v && typeof v === 'object' && !Array.isArray(v) ? (v as J) : undefined);
const optNum = (v: unknown): number | undefined => {
  const n = typeof v === 'number' ? v : typeof v === 'string' && v.trim() !== '' ? Number(v) : NaN;
  return Number.isFinite(n) ? n : undefined;
};
const str = (v: unknown): string => (typeof v === 'string' ? v : typeof v === 'number' ? String(v) : '');
const r1 = (x: number) => Math.round(x * 10) / 10;

// ── Majors ─────────────────────────────────────────────────────────────────

export interface Major {
  id: string;
  symbol: string;
  price?: number;
  chg24?: number;
  chg7d?: number;
  image?: string;
}

export function parseMarkets(raw: unknown): Major[] {
  return (Array.isArray(raw) ? raw : [])
    .map((x): Major | undefined => {
      const o = obj(x);
      if (!o || !str(o.id)) return undefined;
      return { id: str(o.id), symbol: str(o.symbol).toUpperCase(), price: optNum(o.current_price), chg24: optNum(o.price_change_percentage_24h_in_currency) ?? optNum(o.price_change_percentage_24h), chg7d: optNum(o.price_change_percentage_7d_in_currency), image: str(o.image) || undefined };
    })
    .filter((x): x is Major => !!x);
}

export const fetchMajors = async (): Promise<Major[]> => parseMarkets(await getJson(`${CG}/coins/markets?vs_currency=usd&ids=bitcoin,ethereum,solana&price_change_percentage=24h,7d`, 3 * MIN));

// ── Meme sectors ───────────────────────────────────────────────────────────

export interface Sector {
  id: string;
  name: string;
  mcap?: number;
  /** 24 h market-cap change, percent. */
  chg24?: number;
  vol24?: number;
  top: string[];
}

/** Categories shown first, in this order; other meme categories ≥ $20M follow by size. */
export const MEME_CATS = ['meme-token', 'solana-meme-coins', 'base-meme-coins', 'four-meme-ecosystem', 'ton-meme-coins', 'sui-meme', 'tron-meme', 'ai-meme-coins', 'bitcoin-meme'];

export function parseSectors(raw: unknown, minMcap = 20e6): Sector[] {
  const all = (Array.isArray(raw) ? raw : [])
    .map((x) => {
      const o = obj(x);
      if (!o) return undefined;
      const s: Sector = { id: str(o.id), name: str(o.name), mcap: optNum(o.market_cap), chg24: optNum(o.market_cap_change_24h), vol24: optNum(o.volume_24h), top: [] };
      const t = o.top_3_coins_id;
      if (Array.isArray(t)) s.top = t.map(str).filter(Boolean);
      return s;
    })
    .filter((x): x is Sector => !!x && !!x.id);
  const pinned = MEME_CATS.map((id) => all.find((s) => s.id === id)).filter((s): s is Sector => !!s);
  const rest = all.filter((s) => /meme/i.test(s.id) && !MEME_CATS.includes(s.id) && (s.mcap ?? 0) >= minMcap).sort((a, b) => (b.mcap ?? 0) - (a.mcap ?? 0));
  return [...pinned, ...rest].slice(0, 14);
}

export const fetchSectors = async (): Promise<Sector[]> => parseSectors(await getJson(`${CG}/coins/categories`, 10 * MIN));

// ── Trending ───────────────────────────────────────────────────────────────

export interface TrendCoin {
  id: string;
  name: string;
  symbol: string;
  rank?: number;
  thumb?: string;
  chg24?: number;
  mcap?: string;
  price?: number;
}

export function parseTrending(raw: unknown): TrendCoin[] {
  const coins = obj(raw)?.coins;
  return (Array.isArray(coins) ? coins : [])
    .map((c): TrendCoin | undefined => {
      const it = obj(obj(c)?.item);
      if (!it) return undefined;
      const d = obj(it.data) ?? {};
      return { id: str(it.id), name: str(it.name), symbol: str(it.symbol), rank: optNum(it.market_cap_rank), thumb: str(it.thumb) || undefined, chg24: optNum(obj(d.price_change_percentage_24h)?.usd), mcap: str(d.market_cap) || undefined, price: optNum(d.price) };
    })
    .filter((x): x is TrendCoin => !!x && !!x.id)
    .slice(0, 15);
}

export const fetchTrending = async (): Promise<TrendCoin[]> => parseTrending(await getJson(`${CG}/search/trending`, 5 * MIN));

// ── Chain activity ─────────────────────────────────────────────────────────

export interface Activity {
  chainId: string;
  label: string;
  /** New pools per hour (estimate). */
  perHour?: number;
  sample: number;
  /** Minutes the sample spans. */
  spanMin?: number;
  error?: string;
}

/** new_pools page → pools / hour from the creation times of the sample. */
export function poolsPerHour(raw: unknown): { perHour?: number; sample: number; spanMin?: number } {
  const data = obj(raw)?.data;
  const ts = (Array.isArray(data) ? data : []).map((d) => Date.parse(str(obj(obj(d)?.attributes)?.pool_created_at))).filter(Number.isFinite).sort((a, b) => a - b);
  if (ts.length < 2) return { sample: ts.length };
  const span = ts[ts.length - 1] - ts[0];
  if (span <= 0) return { sample: ts.length, spanMin: 0 };
  return { perHour: ((ts.length - 1) / span) * 3_600_000, sample: ts.length, spanMin: span / 60_000 };
}

export const ACTIVITY_CHAINS: ReadonlyArray<[string, string, string]> = [
  ['solana', 'Solana', 'solana'],
  ['base', 'Base', 'base'],
  ['bsc', 'BNB Chain', 'bsc'],
  ['ethereum', 'Ethereum', 'eth'],
  ['arbitrum', 'Arbitrum', 'arbitrum'],
];

export async function fetchActivity(): Promise<Activity[]> {
  const out: Activity[] = [];
  for (const [chainId, label, net] of ACTIVITY_CHAINS) {
    try {
      out.push({ chainId, label, ...poolsPerHour(await getJson(`${GT}/networks/${net}/new_pools?page=1`, 5 * MIN)) });
    } catch (e) {
      out.push({ chainId, label, sample: 0, error: e instanceof Error ? e.message : String(e) });
    }
  }
  return out;
}

// ── Gas / priority fees ────────────────────────────────────────────────────

export interface Gas {
  chainId: string;
  label: string;
  /** EVM: gwei. */
  gwei?: number;
  /** Solana: micro-lamports per compute unit. The RPC reports, per recent slot, the lowest priority fee that landed for
   *  transactions writing the given account (wrapped SOL = DEX traffic): median / p75 / max of those, and the share of
   *  slots where even the cheapest such transaction paid one. */
  medianMicro?: number;
  p75Micro?: number;
  maxMicro?: number;
  paidShare?: number;
  error?: string;
}

export const EVM_RPCS: ReadonlyArray<[string, string, string]> = [
  ['ethereum', 'Ethereum', 'https://ethereum-rpc.publicnode.com'],
  ['base', 'Base', 'https://mainnet.base.org'],
  ['bsc', 'BNB Chain', 'https://bsc-rpc.publicnode.com'],
  ['arbitrum', 'Arbitrum', 'https://arb1.arbitrum.io/rpc'],
  ['polygon', 'Polygon', 'https://polygon-bor-rpc.publicnode.com'],
];
export const SOLANA_RPC = 'https://solana-rpc.publicnode.com';
/** Wrapped SOL mint: written by most DEX swaps, so its per-slot fee floor reflects trading traffic. */
export const WSOL = 'So11111111111111111111111111111111111111112';

export function parseGasPrice(raw: unknown): number | undefined {
  const r = str(obj(raw)?.result);
  if (!/^0x[0-9a-f]+$/i.test(r)) return undefined;
  return Number(BigInt(r)) / 1e9;
}

const quant = (s: number[], q: number) => (s.length ? s[Math.min(s.length - 1, Math.floor(q * (s.length - 1)))] : 0);
export function parsePrioFees(raw: unknown): Pick<Gas, 'medianMicro' | 'p75Micro' | 'maxMicro' | 'paidShare'> | undefined {
  const res = obj(raw)?.result;
  if (!Array.isArray(res) || !res.length) return undefined;
  const fees = res.map((x) => optNum(obj(x)?.prioritizationFee) ?? 0).sort((a, b) => a - b);
  const paid = fees.filter((f) => f > 0);
  return { medianMicro: quant(fees, 0.5), p75Micro: quant(fees, 0.75), maxMicro: fees[fees.length - 1], paidShare: (paid.length / fees.length) * 100 };
}

const rpc = (url: string, method: string, params: unknown[] = []) => getJson(url, MIN, { body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }), cacheKey: `rpc:${url}:${method}` });

export async function fetchGas(): Promise<Gas[]> {
  const evm = EVM_RPCS.map(async ([chainId, label, url]): Promise<Gas> => {
    try {
      return { chainId, label, gwei: parseGasPrice(await rpc(url, 'eth_gasPrice')) };
    } catch (e) {
      return { chainId, label, error: e instanceof Error ? e.message : String(e) };
    }
  });
  const sol = (async (): Promise<Gas> => {
    try {
      return { chainId: 'solana', label: 'Solana', ...(parsePrioFees(await rpc(SOLANA_RPC, 'getRecentPrioritizationFees', [[WSOL]])) ?? {}) };
    } catch (e) {
      return { chainId: 'solana', label: 'Solana', error: e instanceof Error ? e.message : String(e) };
    }
  })();
  return Promise.all([sol, ...evm]);
}

// ── Regime ─────────────────────────────────────────────────────────────────

export interface RegimeInput {
  majors: Major[];
  sectors: Sector[];
  trending?: TrendCoin[];
  activity?: Activity[];
}
export interface Regime {
  read: 'risk-on' | 'neutral' | 'risk-off' | 'unknown';
  score: number;
  parts: Part[];
}

/** A simple, transparent read: each input adds or takes points; ≥ +3 risk-on, ≤ −3 risk-off. */
export function regime(inp: RegimeInput): Regime {
  const parts: Part[] = [];
  const add = (label: string, pts: number, why: string) => parts.push({ label, pts, why });
  const m = (id: string) => inp.majors.find((x) => x.id === id);
  const step = (x: number | undefined, a: number, b: number) => (x === undefined ? 0 : x >= b ? 2 : x >= a ? 1 : x <= -b ? -2 : x <= -a ? -1 : 0);
  const btc = m('bitcoin');
  const sol = m('solana');
  const eth = m('ethereum');
  if (btc?.chg24 !== undefined) add('BTC 1d', step(btc.chg24, 2, 5), `Bitcoin ${btc.chg24 >= 0 ? '+' : ''}${r1(btc.chg24)}% in 24 h.`);
  if (btc?.chg7d !== undefined) add('BTC 7d', step(btc.chg7d, 5, 12), `Bitcoin ${btc.chg7d >= 0 ? '+' : ''}${r1(btc.chg7d)}% in 7 days.`);
  if (sol?.chg7d !== undefined) add('SOL 7d', step(sol.chg7d, 6, 15), `Solana (meme-heavy chain) ${sol.chg7d >= 0 ? '+' : ''}${r1(sol.chg7d)}% in 7 days.`);
  if (sol?.chg24 !== undefined) add('SOL 1d', Math.sign(step(sol.chg24, 3, 99)), `Solana ${sol.chg24 >= 0 ? '+' : ''}${r1(sol.chg24)}% in 24 h.`);
  if (eth?.chg7d !== undefined) add('ETH 7d', Math.sign(step(eth.chg7d, 6, 99)), `Ethereum ${eth.chg7d >= 0 ? '+' : ''}${r1(eth.chg7d)}% in 7 days.`);
  const meme = inp.sectors.find((s) => s.id === 'meme-token');
  if (meme?.chg24 !== undefined) {
    add('Meme sector 1d', step(meme.chg24, 1.5, 4), `Meme coins' market cap ${meme.chg24 >= 0 ? '+' : ''}${r1(meme.chg24)}% in 24 h.`);
    if (btc?.chg24 !== undefined) {
      const rel = meme.chg24 - btc.chg24;
      add('Memes vs BTC', rel > 2 ? 1 : rel < -2 ? -1 : 0, `Memes ${rel >= 0 ? 'out' : 'under'}performed Bitcoin by ${r1(Math.abs(rel))} pts in 24 h.`);
    }
  }
  const solMeme = inp.sectors.find((s) => s.id === 'solana-meme-coins');
  if (solMeme?.chg24 !== undefined) add('Solana memes 1d', Math.sign(step(solMeme.chg24, 2, 99)), `Solana memes ${solMeme.chg24 >= 0 ? '+' : ''}${r1(solMeme.chg24)}% in 24 h.`);
  if (inp.trending?.length) {
    const up = inp.trending.filter((t) => (t.chg24 ?? 0) > 0).length;
    const share = up / inp.trending.length;
    add('Trending breadth', share >= 0.7 ? 1 : share <= 0.3 ? -1 : 0, `${up} of ${inp.trending.length} trending coins are up in 24 h.`);
  }
  const solAct = inp.activity?.find((a) => a.chainId === 'solana');
  if (solAct?.perHour !== undefined) add('Solana launches', 0, `~${Math.round(solAct.perHour).toLocaleString('en-US')} new pools / hour (context: activity, not direction).`);
  if (!parts.length) return { read: 'unknown', score: 0, parts };
  const score = parts.reduce((s, p) => s + p.pts, 0);
  return { read: score >= 3 ? 'risk-on' : score <= -3 ? 'risk-off' : 'neutral', score, parts };
}

// ── Compare ────────────────────────────────────────────────────────────────

export type Better = 'max' | 'min' | 'none';
export interface CompareRow {
  key: string;
  label: string;
  help: string;
  better: Better;
  values: Array<number | undefined>;
  /** Display text per token. */
  text: string[];
  /** Index of the best value (undefined = no winner). */
  best?: number;
}

/** Index of the best defined value; ties or < 2 values → undefined. */
export function bestIndex(values: ReadonlyArray<number | undefined>, better: Better): number | undefined {
  if (better === 'none') return undefined;
  let bi: number | undefined;
  let bv = 0;
  let n = 0;
  let tie = false;
  values.forEach((v, i) => {
    if (v === undefined || !Number.isFinite(v)) return;
    n++;
    if (bi === undefined || (better === 'max' ? v > bv : v < bv)) {
      bi = i;
      bv = v;
      tie = false;
    } else if (v === bv) tie = true;
  });
  return n >= 2 && !tie ? bi : undefined;
}

export function compareRow(key: string, label: string, help: string, better: Better, values: Array<number | undefined>, fmt: (v: number) => string): CompareRow {
  return { key, label, help, better, values, text: values.map((v) => (v === undefined || !Number.isFinite(v) ? '—' : fmt(v))), best: bestIndex(values, better) };
}

// ── Position size ──────────────────────────────────────────────────────────

export interface SizeInput {
  account: number;
  riskPct: number;
  entry: number;
  stop: number;
  /** Optional target price for the P/L line. */
  target?: number;
  buyTaxPct?: number;
  sellTaxPct?: number;
  /** Slippage per side, percent. */
  slipPct?: number;
  /** Network / DEX fees per round trip, USD. */
  feesUsd?: number;
  /** Pool liquidity (both sides, USD) for the price-impact estimate. */
  liquidityUsd?: number;
}

export interface SizeResult {
  ok: boolean;
  error?: string;
  riskUsd: number;
  /** USD to spend. */
  sizeUsd: number;
  tokens: number;
  /** Size limited by the account (no leverage on a DEX). */
  capped: boolean;
  maxLossUsd: number;
  maxLossPct: number;
  /** Price move from entry needed to get back the money spent (taxes, slippage, fees), percent. */
  breakEvenPct: number;
  breakEvenPrice: number;
  /** Stop distance, percent. */
  stopPct: number;
  /** Share of a round trip lost to taxes and slippage at entry price, percent. */
  frictionPct: number;
  /** Price impact of the buy (and the sell at the stop) in a constant-product pool, percent. */
  impactBuyPct?: number;
  impactSellPct?: number;
  /** Largest buy that stays under 1% / 3% impact, USD. */
  size1PctUsd?: number;
  size3PctUsd?: number;
  impactLevel?: 'ok' | 'caution' | 'high' | 'extreme';
  targetPnlUsd?: number;
  targetR?: number;
  warnings: string[];
}

/**
 * Sizes a spot DEX buy so that a fill at the stop loses `riskPct` of the account, after buy / sell tax, slippage on both
 * sides and fixed fees. Price impact uses a constant-product pool with half the liquidity on the quote side: buying
 * dx of a quote reserve x pays on average (x + dx) / x of spot.
 */
export function positionSize(i: SizeInput): SizeResult {
  const warnings: string[] = [];
  const bad = (error: string): SizeResult => ({ ok: false, error, riskUsd: 0, sizeUsd: 0, tokens: 0, capped: false, maxLossUsd: 0, maxLossPct: 0, breakEvenPct: 0, breakEvenPrice: 0, stopPct: 0, frictionPct: 0, warnings });
  if (!(i.account > 0)) return bad('Enter the account size.');
  if (!(i.riskPct > 0) || i.riskPct > 100) return bad('Risk % must be between 0 and 100.');
  if (!(i.entry > 0)) return bad('Enter the entry price.');
  if (!(i.stop > 0) || i.stop >= i.entry) return bad('The stop must be below the entry (spot buy).');
  const bt = (i.buyTaxPct ?? 0) / 100;
  const st = (i.sellTaxPct ?? 0) / 100;
  const sl = (i.slipPct ?? 0) / 100;
  const fees = Math.max(0, i.feesUsd ?? 0);
  if (bt >= 1 || st >= 1 || sl >= 1) return bad('Taxes and slippage must be below 100%.');
  const k = (1 - bt) * (1 - st) * (1 - sl) ** 2; // round-trip keep factor at an unchanged price
  const lossFrac = 1 - k * (i.stop / i.entry);
  const riskUsd = (i.account * i.riskPct) / 100;
  if (riskUsd <= fees) return bad('The fixed fees are larger than the risk budget.');
  let size = (riskUsd - fees) / lossFrac;
  let capped = false;
  if (size > i.account) {
    size = i.account;
    capped = true;
    warnings.push('Size capped at the account balance: the stop is too close for this risk on a spot buy.');
  }
  const tokens = (size * (1 - bt) * (1 - sl)) / i.entry;
  const maxLoss = size * lossFrac + fees;
  const bePrice = (i.entry * (1 + fees / size)) / k;
  const res: SizeResult = {
    ok: true,
    riskUsd,
    sizeUsd: size,
    tokens,
    capped,
    maxLossUsd: maxLoss,
    maxLossPct: (maxLoss / i.account) * 100,
    breakEvenPct: (bePrice / i.entry - 1) * 100,
    breakEvenPrice: bePrice,
    stopPct: (1 - i.stop / i.entry) * 100,
    frictionPct: (1 - k) * 100,
    warnings,
  };
  if (i.liquidityUsd && i.liquidityUsd > 0) {
    const x = i.liquidityUsd / 2;
    res.impactBuyPct = (size / x) * 100;
    const sellUsd = tokens * i.stop;
    res.impactSellPct = (sellUsd / (x * Math.sqrt(i.stop / i.entry) + sellUsd)) * 100;
    res.size1PctUsd = x * 0.01;
    res.size3PctUsd = x * 0.03;
    const imp = Math.max(res.impactBuyPct, res.impactSellPct);
    res.impactLevel = imp > 10 ? 'extreme' : imp > 3 ? 'high' : imp > 1 ? 'caution' : 'ok';
    if (res.impactLevel !== 'ok') warnings.push(`Estimated price impact ${r1(res.impactBuyPct)}% on the buy: set slippage above it, or size down (≤ $${Math.round(res.size1PctUsd).toLocaleString('en-US')} keeps it near 1%).`);
    if (res.impactBuyPct > (i.slipPct ?? 0)) warnings.push('Your slippage setting is below the estimated impact: the buy may fail or fill worse than planned.');
  } else warnings.push('No liquidity given: price impact not estimated.');
  if ((i.sellTaxPct ?? 0) > 10) warnings.push(`Sell tax ${i.sellTaxPct}%: a big part of any exit goes to the contract.`);
  if (res.breakEvenPct > res.stopPct) warnings.push('Break-even move is larger than the stop distance: costs dominate this trade.');
  if (i.target && i.target > 0) {
    const proceeds = tokens * i.target * (1 - st) * (1 - sl);
    res.targetPnlUsd = proceeds - size - fees;
    res.targetR = maxLoss > 0 ? res.targetPnlUsd / maxLoss : undefined;
  }
  return res;
}
