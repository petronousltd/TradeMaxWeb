/**
 * Hyperliquid trading client (docs/perps/DESIGN.md, option A, phase 2). Real orders on the user's OWN Hyperliquid
 * account; TradeMax never holds funds and never sees the wallet's private key.
 *
 *  - The user's wallet (MetaMask / Rabby …) signs approveAgent once: a fresh TRADE-ONLY key, made in this browser and
 *    kept in localStorage, may then place / cancel orders. Hyperliquid does not let an agent withdraw or transfer.
 *  - Withdrawals are signed by the user's wallet each time, only to the connected address, only up to `withdrawable`.
 *  - Testnet by default. Mainnet needs `armedMainnet` (typed REAL MONEY in the UI) and passes `checkOrder` rails:
 *    eligible market (phase-1 checks) unless reduce-only, notional ≤ maxNotionalUsd, leverage ≤ min(maxLev, market).
 * Storage: localStorage 'trademax.perps.trade.v1' (settings + agent keys per net:user), 'trademax.perps.audit.v1'.
 */
import type { Eip1193 } from '../coin/wallet';
import { floatToWire, newAgentKey, signL1, splitSig, userTypedData, type MP, type Sig } from './hlSign';

export type Net = 'testnet' | 'mainnet';
export const API: Record<Net, string> = { mainnet: 'https://api.hyperliquid.xyz', testnet: 'https://api.hyperliquid-testnet.xyz' };
export const APP: Record<Net, string> = { mainnet: 'https://app.hyperliquid.xyz', testnet: 'https://app.hyperliquid-testnet.xyz' };
export const LIVE_CONFIRM = 'REAL MONEY';
const SKEY = 'trademax.perps.trade.v1';
const AKEY = 'trademax.perps.audit.v1';

// ── settings, agent keys, audit ──
export interface AgentKey {
  address: string;
  priv: string;
  at: number;
}
export interface TradeSettings {
  net: Net;
  armedMainnet: boolean;
  maxNotionalUsd: number;
  maxLev: number;
  agents: Record<string, AgentKey>;
}
export const DEFAULT_SETTINGS: TradeSettings = { net: 'testnet', armedMainnet: false, maxNotionalUsd: 100, maxLev: 3, agents: {} };

const ls = {
  get: (k: string) => {
    try {
      return localStorage.getItem(k);
    } catch {
      return null;
    }
  },
  set: (k: string, v: string) => {
    try {
      localStorage.setItem(k, v);
    } catch {
      /* storage blocked */
    }
  },
};

export function loadSettings(): TradeSettings {
  try {
    const j = JSON.parse(ls.get(SKEY) ?? '{}') as Partial<TradeSettings>;
    return {
      net: j.net === 'mainnet' ? 'mainnet' : 'testnet',
      armedMainnet: j.armedMainnet === true,
      maxNotionalUsd: typeof j.maxNotionalUsd === 'number' && j.maxNotionalUsd > 0 ? j.maxNotionalUsd : DEFAULT_SETTINGS.maxNotionalUsd,
      maxLev: typeof j.maxLev === 'number' && j.maxLev >= 1 ? j.maxLev : DEFAULT_SETTINGS.maxLev,
      agents: j.agents && typeof j.agents === 'object' ? j.agents : {},
    };
  } catch {
    return { ...DEFAULT_SETTINGS, agents: {} };
  }
}
export function saveSettings(s: TradeSettings): void {
  ls.set(SKEY, JSON.stringify(s));
}
export const agentSlot = (net: Net, user: string) => `${net}:${user.toLowerCase()}`;

export interface AuditRow {
  at: number;
  net: Net;
  kind: 'order' | 'cancel' | 'close' | 'leverage' | 'withdraw' | 'approve';
  text: string;
  ok: boolean;
}
export function audit(row: Omit<AuditRow, 'at'>): void {
  const rows = loadAudit();
  rows.push({ at: Date.now(), ...row });
  ls.set(AKEY, JSON.stringify(rows.slice(-500)));
}
export function loadAudit(): AuditRow[] {
  try {
    const j = JSON.parse(ls.get(AKEY) ?? '[]');
    return Array.isArray(j) ? (j as AuditRow[]) : [];
  } catch {
    return [];
  }
}

// ── info (read) ──
type FetchFn = (url: string, init?: RequestInit) => Promise<Response>;
async function post<T>(net: Net, path: '/info' | '/exchange', body: unknown, f: FetchFn = fetch): Promise<T> {
  const r = await f(`${API[net]}${path}`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body), signal: AbortSignal.timeout(15_000) });
  const text = await r.text();
  if (!r.ok) throw new Error(`Hyperliquid ${r.status}: ${text.slice(0, 200)}`);
  return JSON.parse(text) as T;
}
export const info = <T>(net: Net, body: unknown, f?: FetchFn) => post<T>(net, '/info', body, f);

export interface AssetMeta {
  index: number;
  name: string;
  szDecimals: number;
  maxLeverage: number;
}
export async function assets(net: Net, f?: FetchFn): Promise<Map<string, AssetMeta>> {
  const m = await info<{ universe: Array<{ name: string; szDecimals: number; maxLeverage: number; isDelisted?: boolean }> }>(net, { type: 'meta' }, f);
  const out = new Map<string, AssetMeta>();
  m.universe.forEach((u, index) => {
    if (!u.isDelisted) out.set(u.name, { index, name: u.name, szDecimals: u.szDecimals, maxLeverage: u.maxLeverage });
  });
  return out;
}
export async function mids(net: Net, f?: FetchFn): Promise<Record<string, number>> {
  const m = await info<Record<string, string>>(net, { type: 'allMids' }, f);
  return Object.fromEntries(Object.entries(m).map(([k, v]) => [k, Number(v)]));
}

export interface Position {
  coin: string;
  szi: number;
  entryPx: number;
  positionValue: number;
  unrealizedPnl: number;
  liquidationPx: number | null;
  leverage: number;
  leverageType: string;
  marginUsed: number;
}
export interface Account {
  accountValue: number;
  /** Verified by Hyperliquid: the only amount that may be withdrawn (unrealised profit is not included). */
  withdrawable: number;
  marginUsed: number;
  positions: Position[];
}
export function parseAccount(j: {
  marginSummary?: { accountValue?: string; totalMarginUsed?: string };
  withdrawable?: string;
  assetPositions?: Array<{ position: { coin: string; szi: string; entryPx: string; positionValue: string; unrealizedPnl: string; liquidationPx: string | null; leverage: { type: string; value: number }; marginUsed: string } }>;
}): Account {
  return {
    accountValue: Number(j.marginSummary?.accountValue ?? 0),
    withdrawable: Number(j.withdrawable ?? 0),
    marginUsed: Number(j.marginSummary?.totalMarginUsed ?? 0),
    positions: (j.assetPositions ?? [])
      .map(({ position: p }) => ({
        coin: p.coin,
        szi: Number(p.szi),
        entryPx: Number(p.entryPx),
        positionValue: Number(p.positionValue),
        unrealizedPnl: Number(p.unrealizedPnl),
        liquidationPx: p.liquidationPx === null ? null : Number(p.liquidationPx),
        leverage: p.leverage?.value ?? 0,
        leverageType: p.leverage?.type ?? '',
        marginUsed: Number(p.marginUsed),
      }))
      .filter((p) => p.szi !== 0),
  };
}
export async function account(net: Net, user: string, f?: FetchFn): Promise<Account> {
  return parseAccount(await info(net, { type: 'clearinghouseState', user }, f));
}
export interface OpenOrder {
  coin: string;
  side: 'B' | 'A';
  limitPx: number;
  sz: number;
  oid: number;
  timestamp: number;
  reduceOnly?: boolean;
  orderType?: string;
}
export async function openOrders(net: Net, user: string, f?: FetchFn): Promise<OpenOrder[]> {
  const r = await info<Array<Record<string, unknown>>>(net, { type: 'frontendOpenOrders', user }, f);
  return r.map((o) => ({ coin: String(o.coin), side: o.side === 'B' ? 'B' : 'A', limitPx: Number(o.limitPx), sz: Number(o.sz), oid: Number(o.oid), timestamp: Number(o.timestamp), reduceOnly: o.reduceOnly === true, orderType: o.orderType ? String(o.orderType) : undefined }));
}

// ── order maths ──
/** Hyperliquid perp price rule: ≤ 5 significant figures and ≤ (6 − szDecimals) decimals; integers always allowed. */
export function roundPx(px: number, szDecimals: number): number {
  if (!(px > 0)) return NaN;
  if (Number.isInteger(px) && px >= 1e4) return px;
  const sig = Number(px.toPrecision(5));
  const dec = Math.max(0, 6 - szDecimals);
  return Number(sig.toFixed(dec));
}
/** Size rounded DOWN to the market's size step (never more than asked). */
export function roundSz(sz: number, szDecimals: number): number {
  const f = 10 ** szDecimals;
  return Math.floor(sz * f + 1e-9) / f;
}
/** Rough liquidation price for a fresh isolated position (maintenance margin = half the initial at max leverage). */
export function estLiqPx(entry: number, isLong: boolean, lev: number, maxLev: number): number {
  const mmr = 1 / (2 * maxLev);
  return isLong ? entry * (1 - 1 / lev + mmr) : entry * (1 + 1 / lev - mmr);
}

export interface Ticket {
  coin: string;
  isLong: boolean;
  /** Position size in USD notional. */
  usd: number;
  lev: number;
  kind: 'market' | 'limit';
  limitPx?: number;
  /** Max slippage for market orders (fraction). */
  slip: number;
  /** Optional stop-loss / take-profit, as % move from entry (e.g. 5 = 5 %). */
  slPct?: number;
  tpPct?: number;
  reduceOnly: boolean;
}

export interface Ctx {
  net: Net;
  settings: TradeSettings;
  meta: AssetMeta | undefined;
  mid: number;
  /** Phase-1 status of this market on mainnet ('eligible' to open new risk). */
  status: string | undefined;
}

/** Every reason this ticket must NOT be sent (empty = OK). */
export function checkOrder(t: Ticket, c: Ctx): string[] {
  const p: string[] = [];
  if (!c.meta) p.push(`${t.coin} is not listed on ${c.net}`);
  if (!(c.mid > 0)) p.push('no live price');
  if (!(t.usd > 0)) p.push('size must be above 0');
  if (c.net === 'mainnet') {
    if (!c.settings.armedMainnet) p.push(`real money is not armed (type ${LIVE_CONFIRM} to arm)`);
    if (!t.reduceOnly && c.status !== 'eligible') p.push(`${t.coin} does not pass the market checks (${c.status ?? 'unknown'}): only closing orders allowed`);
  }
  if (!t.reduceOnly && t.usd > c.settings.maxNotionalUsd) p.push(`size $${t.usd} is above your limit $${c.settings.maxNotionalUsd}`);
  const cap = Math.min(c.settings.maxLev, c.meta?.maxLeverage ?? 1);
  if (!t.reduceOnly && (t.lev < 1 || t.lev > cap)) p.push(`leverage ${t.lev}× is outside 1–${cap}×`);
  if (t.kind === 'limit' && !(t.limitPx && t.limitPx > 0)) p.push('limit price missing');
  if (c.meta && c.mid > 0 && roundSz(t.usd / (t.kind === 'limit' && t.limitPx ? t.limitPx : c.mid), c.meta.szDecimals) <= 0) p.push('size is below the smallest step');
  if (t.slPct !== undefined && !(t.slPct > 0 && t.slPct < 100)) p.push('stop-loss % must be between 0 and 100');
  if (t.tpPct !== undefined && !(t.tpPct > 0)) p.push('take-profit % must be above 0');
  return p;
}

/** The order action for a ticket (entry + optional reduce-only TP / SL triggers, grouped 'normalTpsl'). */
export function buildOrder(t: Ticket, meta: AssetMeta, mid: number): { action: MP; sz: number; px: number } {
  const ref = t.kind === 'limit' && t.limitPx ? t.limitPx : mid;
  const sz = roundSz(t.usd / ref, meta.szDecimals);
  const px = roundPx(t.kind === 'market' ? mid * (t.isLong ? 1 + t.slip : 1 - t.slip) : (t.limitPx as number), meta.szDecimals);
  const leg = (isBuy: boolean, p: number, reduce: boolean, type: MP) => ({ a: meta.index, b: isBuy, p: floatToWire(p), s: floatToWire(sz), r: reduce, t: type });
  const orders: MP[] = [leg(t.isLong, px, t.reduceOnly, { limit: { tif: t.kind === 'market' ? 'Ioc' : 'Gtc' } })];
  const trig = (pct: number, tpsl: 'tp' | 'sl') => {
    const up = (tpsl === 'tp') === t.isLong;
    const tp = roundPx(ref * (up ? 1 + pct / 100 : 1 - pct / 100), meta.szDecimals);
    return leg(!t.isLong, tp, true, { trigger: { isMarket: true, triggerPx: floatToWire(tp), tpsl } });
  };
  if (!t.reduceOnly && t.tpPct) orders.push(trig(t.tpPct, 'tp'));
  if (!t.reduceOnly && t.slPct) orders.push(trig(t.slPct, 'sl'));
  return { action: { type: 'order', orders, grouping: orders.length > 1 ? 'normalTpsl' : 'na' }, sz, px };
}

// ── exchange (write) ──
let lastNonce = 0;
const nextNonce = () => (lastNonce = Math.max(Date.now(), lastNonce + 1));

export interface ExchangeResult {
  status: 'ok' | 'err';
  response?: unknown;
}

/** Signs an L1 action with the agent key and posts it. Throws with Hyperliquid's message on any error status. */
export async function sendL1(net: Net, agent: AgentKey, action: MP, f?: FetchFn): Promise<unknown> {
  const nonce = nextNonce();
  const signature = signL1(agent.priv, action, nonce, net === 'mainnet');
  const r = await post<ExchangeResult>(net, '/exchange', { action, nonce, signature, vaultAddress: null }, f);
  if (r.status !== 'ok') throw new Error(typeof r.response === 'string' ? r.response : JSON.stringify(r.response));
  // Per-order errors come back inside an ok response.
  const statuses = (r.response as { data?: { statuses?: Array<Record<string, unknown>> } })?.data?.statuses ?? [];
  const errs = statuses.map((s) => s.error).filter(Boolean);
  if (errs.length) throw new Error(errs.join('; '));
  return r.response;
}

export const cancelAction = (asset: number, oid: number): MP => ({ type: 'cancel', cancels: [{ a: asset, o: oid }] });
export const leverageAction = (asset: number, lev: number, isCross: boolean): MP => ({ type: 'updateLeverage', asset, isCross, leverage: Math.round(lev) });
/** Reduce-only IOC that flattens a position (slippage-capped). */
export function closeAction(p: Position, meta: AssetMeta, mid: number, slip = 0.01): MP {
  const isBuy = p.szi < 0;
  const px = roundPx(mid * (isBuy ? 1 + slip : 1 - slip), meta.szDecimals);
  return { type: 'order', orders: [{ a: meta.index, b: isBuy, p: floatToWire(px), s: floatToWire(roundSz(Math.abs(p.szi), meta.szDecimals)), r: true, t: { limit: { tif: 'Ioc' } } }], grouping: 'na' };
}

// ── user-signed (wallet) ──
async function walletSign(provider: Eip1193, user: string, typed: ReturnType<typeof userTypedData>): Promise<Sig> {
  const hex = (await provider.request({ method: 'eth_signTypedData_v4', params: [user, JSON.stringify(typed)] })) as string;
  return splitSig(hex);
}
async function walletChain(provider: Eip1193): Promise<number> {
  return Number.parseInt(String(await provider.request({ method: 'eth_chainId' })), 16);
}

/** Makes a fresh trade-only key and asks the user's wallet to approve it on Hyperliquid. */
export async function approveAgent(net: Net, provider: Eip1193, user: string, f?: FetchFn): Promise<AgentKey> {
  const key = newAgentKey();
  const chain = await walletChain(provider);
  const nonce = nextNonce();
  const msg = { hyperliquidChain: net === 'mainnet' ? 'Mainnet' : 'Testnet', agentAddress: key.address.toLowerCase(), agentName: 'TradeMax', nonce };
  const signature = await walletSign(provider, user, userTypedData('HyperliquidTransaction:ApproveAgent', msg, chain));
  const action = { type: 'approveAgent', signatureChainId: `0x${chain.toString(16)}`, ...msg };
  const r = await post<ExchangeResult>(net, '/exchange', { action, nonce, signature }, f);
  if (r.status !== 'ok') throw new Error(typeof r.response === 'string' ? r.response : JSON.stringify(r.response));
  return { address: key.address, priv: key.priv, at: Date.now() };
}

/** Withdraw USDC to the connected wallet itself (Hyperliquid → Arbitrum). Only up to the verified withdrawable balance. */
export async function withdraw(net: Net, provider: Eip1193, user: string, amount: number, withdrawable: number, f?: FetchFn): Promise<void> {
  if (!(amount > 0)) throw new Error('amount must be above 0');
  if (amount > withdrawable + 1e-9) throw new Error(`only $${withdrawable.toFixed(2)} is withdrawable (open positions and unrealised profit are not)`);
  const chain = await walletChain(provider);
  const time = nextNonce();
  const msg = { hyperliquidChain: net === 'mainnet' ? 'Mainnet' : 'Testnet', destination: user.toLowerCase(), amount: floatToWire(Math.floor(amount * 1e6) / 1e6), time };
  const signature = await walletSign(provider, user, userTypedData('HyperliquidTransaction:Withdraw', msg, chain));
  const action = { type: 'withdraw3', signatureChainId: `0x${chain.toString(16)}`, ...msg };
  const r = await post<ExchangeResult>(net, '/exchange', { action, nonce: time, signature }, f);
  if (r.status !== 'ok') throw new Error(typeof r.response === 'string' ? r.response : JSON.stringify(r.response));
}
