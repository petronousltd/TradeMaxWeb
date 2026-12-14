/**
 * Paper wallet: a virtual USD balance for practising DEX token trades at live DexScreener prices. No real funds,
 * no wallet, no transactions — every fill is an estimate:
 *   price impact ≈ size / (liquidity / 2)   (constant-product pool, half the liquidity on each side)
 *   + DEX LP fee (default 0.3%) + the buy / sell tax measured by the sell test (sellTest.ts).
 * A token the sell test says cannot be sold fills a paper sell at $0 (that is what a real sell would return).
 * Optional auto-rules per position (take-profit %, stop-loss %, trailing %, time stop) are evaluated against live
 * prices while the app is open. Pure functions here; persistence is a JSON blob (localStorage in the app).
 */

export interface Rules {
  /** Take profit at +x% vs average entry. */
  tp?: number;
  /** Stop loss at −x% vs average entry. */
  sl?: number;
  /** Trailing stop: sell when price falls x% from the highest price seen since entry. */
  trail?: number;
  /** Time stop: sell after x minutes in the position. */
  timeMin?: number;
}

export interface Position {
  chainId: string;
  address: string;
  symbol: string;
  pairAddress?: string;
  qty: number;
  /** USD paid in total for the open quantity (incl. impact, fees, tax). */
  cost: number;
  opened: number;
  /** Highest price seen since entry (trailing stop). */
  peak: number;
  lastPrice: number;
  lastLiq: number;
  rules: Rules;
}

export interface Trade {
  id: string;
  at: number;
  side: 'buy' | 'sell';
  chainId: string;
  address: string;
  symbol: string;
  qty: number;
  /** Market price at the time (DexScreener). */
  price: number;
  /** Effective price per token after impact / fee / tax. */
  fillPrice: number;
  usd: number;
  impactPct: number;
  feePct: number;
  taxPct: number;
  /** Realized P/L of a sell. */
  pnl?: number;
  reason?: string;
}

export interface Wallet {
  start: number;
  cash: number;
  realized: number;
  positions: Record<string, Position>;
  history: Trade[];
  created: number;
}

export interface Market {
  price: number;
  liquidityUsd: number;
}
export interface Costs {
  feePct?: number;
  taxPct?: number;
  /** The sell test says this token cannot be sold. */
  cannotSell?: boolean;
}

export const DEFAULT_START = 10_000;
export const DEFAULT_FEE = 0.3;
const MAX_HISTORY = 500;

export const posKey = (chainId: string, address: string) => `${chainId}:${chainId === 'solana' ? address : address.toLowerCase()}`;

export function newWallet(start = DEFAULT_START, now = Date.now()): Wallet {
  const s = Number.isFinite(start) && start > 0 ? start : DEFAULT_START;
  return { start: s, cash: s, realized: 0, positions: {}, history: [], created: now };
}

/**
 * Resets a paper wallet to a fresh balance of `startUsd`: cash = startUsd, no open positions, empty history.
 * Rejects a non-positive / non-finite starting balance (the UI validates and confirms before calling this).
 */
export function resetWallet(startUsd: number, now = Date.now()): Wallet {
  if (!Number.isFinite(startUsd) || startUsd <= 0) throw new Error('Starting balance must be a positive number');
  return newWallet(startUsd, now);
}

/** Price impact in percent for a trade of `usd` against a pool with `liquidityUsd` (capped at 99%). */
export function impactPct(usd: number, liquidityUsd: number): number {
  if (!(liquidityUsd > 0)) return 99;
  return Math.min(99, (usd / (liquidityUsd / 2)) * 100);
}

let seq = 0;
const id = (now: number) => `${now.toString(36)}-${(seq++).toString(36)}`;

export type Result = { ok: true; wallet: Wallet; trade: Trade } | { ok: false; error: string };

export function buy(w: Wallet, tok: { chainId: string; address: string; symbol: string; pairAddress?: string }, usd: number, m: Market, c: Costs = {}, now = Date.now()): Result {
  if (!(usd > 0)) return { ok: false, error: 'Enter an amount above $0' };
  if (usd > w.cash + 1e-9) return { ok: false, error: `Not enough paper cash ($${w.cash.toFixed(2)})` };
  if (!(m.price > 0)) return { ok: false, error: 'No live price' };
  const imp = impactPct(usd, m.liquidityUsd);
  if (imp >= 99) return { ok: false, error: 'Order is larger than the pool can fill' };
  const fee = c.feePct ?? DEFAULT_FEE;
  const tax = Math.max(0, Math.min(100, c.taxPct ?? 0));
  const qty = ((usd * (1 - fee / 100)) / (m.price * (1 + imp / 100))) * (1 - tax / 100);
  if (!(qty > 0)) return { ok: false, error: 'Buy would deliver 0 tokens (100% tax)' };
  const k = posKey(tok.chainId, tok.address);
  const prev = w.positions[k];
  const pos: Position = prev
    ? { ...prev, qty: prev.qty + qty, cost: prev.cost + usd, peak: Math.max(prev.peak, m.price), lastPrice: m.price, lastLiq: m.liquidityUsd }
    : { chainId: tok.chainId, address: tok.address, symbol: tok.symbol, pairAddress: tok.pairAddress, qty, cost: usd, opened: now, peak: m.price, lastPrice: m.price, lastLiq: m.liquidityUsd, rules: {} };
  const trade: Trade = { id: id(now), at: now, side: 'buy', chainId: tok.chainId, address: tok.address, symbol: tok.symbol, qty, price: m.price, fillPrice: usd / qty, usd, impactPct: imp, feePct: fee, taxPct: tax };
  return { ok: true, trade, wallet: { ...w, cash: w.cash - usd, positions: { ...w.positions, [k]: pos }, history: [trade, ...w.history].slice(0, MAX_HISTORY) } };
}

/** Sells `fraction` (0..1] of a position. */
export function sell(w: Wallet, key: string, fraction: number, m: Market, c: Costs = {}, now = Date.now(), reason?: string): Result {
  const pos = w.positions[key];
  if (!pos) return { ok: false, error: 'No such position' };
  const f = Math.max(0, Math.min(1, fraction));
  if (!(f > 0)) return { ok: false, error: 'Nothing to sell' };
  if (!(m.price > 0)) return { ok: false, error: 'No live price' };
  const qty = f >= 0.9999 ? pos.qty : pos.qty * f;
  const gross = qty * m.price;
  const imp = impactPct(gross, m.liquidityUsd);
  const fee = c.feePct ?? DEFAULT_FEE;
  const tax = Math.max(0, Math.min(100, c.taxPct ?? 0));
  const usd = c.cannotSell ? 0 : gross * (1 - imp / 100) * (1 - fee / 100) * (1 - tax / 100);
  const costPart = pos.cost * (qty / pos.qty);
  const pnl = usd - costPart;
  const trade: Trade = { id: id(now), at: now, side: 'sell', chainId: pos.chainId, address: pos.address, symbol: pos.symbol, qty, price: m.price, fillPrice: usd / qty, usd, impactPct: imp, feePct: fee, taxPct: c.cannotSell ? 100 : tax, pnl, reason: c.cannotSell ? [reason, 'sell test: cannot sell → filled at $0'].filter(Boolean).join(' · ') : reason };
  const positions = { ...w.positions };
  if (qty >= pos.qty - 1e-12) delete positions[key];
  else positions[key] = { ...pos, qty: pos.qty - qty, cost: pos.cost - costPart, lastPrice: m.price, lastLiq: m.liquidityUsd };
  return { ok: true, trade, wallet: { ...w, cash: w.cash + usd, realized: w.realized + pnl, positions, history: [trade, ...w.history].slice(0, MAX_HISTORY) } };
}

export const avgEntry = (p: Position) => (p.qty > 0 ? p.cost / p.qty : 0);
/** Mark-to-market value at the last price (no exit costs). */
export const valueOf = (p: Position) => p.qty * p.lastPrice;
/** Estimated USD you would get selling everything now (impact + fee + tax). */
export function exitValue(p: Position, c: Costs = {}): number {
  if (c.cannotSell) return 0;
  const g = valueOf(p);
  return g * (1 - impactPct(g, p.lastLiq) / 100) * (1 - (c.feePct ?? DEFAULT_FEE) / 100) * (1 - (c.taxPct ?? 0) / 100);
}

export interface Summary {
  cash: number;
  positionsValue: number;
  equity: number;
  unrealized: number;
  realized: number;
  returnPct: number;
}
export function summary(w: Wallet): Summary {
  let positionsValue = 0;
  let cost = 0;
  for (const p of Object.values(w.positions)) {
    positionsValue += valueOf(p);
    cost += p.cost;
  }
  const equity = w.cash + positionsValue;
  return { cash: w.cash, positionsValue, equity, unrealized: positionsValue - cost, realized: w.realized, returnPct: w.start > 0 ? (equity / w.start - 1) * 100 : 0 };
}

/** Applies a fresh price to a position (peak tracking). */
export function mark(p: Position, m: Market): Position {
  return { ...p, lastPrice: m.price > 0 ? m.price : p.lastPrice, lastLiq: m.liquidityUsd > 0 ? m.liquidityUsd : p.lastLiq, peak: Math.max(p.peak, m.price > 0 ? m.price : 0) };
}

/** Which rule (if any) fires for the position at its last price. */
export function ruleHit(p: Position, now = Date.now()): string | undefined {
  const r = p.rules;
  const e = avgEntry(p);
  if (!(p.lastPrice > 0) || !(e > 0)) return undefined;
  const chg = (p.lastPrice / e - 1) * 100;
  if (r.tp !== undefined && r.tp > 0 && chg >= r.tp) return `Take profit +${r.tp}% (at ${chg.toFixed(1)}%)`;
  if (r.sl !== undefined && r.sl > 0 && chg <= -r.sl) return `Stop loss −${r.sl}% (at ${chg.toFixed(1)}%)`;
  if (r.trail !== undefined && r.trail > 0 && p.peak > 0) {
    const dd = (1 - p.lastPrice / p.peak) * 100;
    if (dd >= r.trail) return `Trailing stop ${r.trail}% (−${dd.toFixed(1)}% from high)`;
  }
  if (r.timeMin !== undefined && r.timeMin > 0 && now - p.opened >= r.timeMin * 60_000) return `Time stop ${r.timeMin} min`;
  return undefined;
}

export function setRules(w: Wallet, key: string, rules: Rules): Wallet {
  const p = w.positions[key];
  if (!p) return w;
  const clean: Rules = {};
  for (const k of ['tp', 'sl', 'trail', 'timeMin'] as const) {
    const v = rules[k];
    if (v !== undefined && Number.isFinite(v) && v > 0) clean[k] = v;
  }
  return { ...w, positions: { ...w.positions, [key]: { ...p, rules: clean } } };
}

/** Parses a stored wallet; anything malformed yields a fresh one. */
export function loadWallet(json: string | null | undefined): Wallet {
  try {
    const w = JSON.parse(json ?? '') as Partial<Wallet>;
    if (!w || typeof w.cash !== 'number' || typeof w.start !== 'number' || typeof w.positions !== 'object' || !w.positions) return newWallet();
    const positions: Record<string, Position> = {};
    for (const [k, p] of Object.entries(w.positions)) if (p && typeof p.qty === 'number' && p.qty > 0 && typeof p.address === 'string') positions[k] = { ...p, rules: p.rules ?? {}, peak: p.peak ?? p.lastPrice ?? 0 };
    return { start: w.start, cash: w.cash, realized: typeof w.realized === 'number' ? w.realized : 0, positions, history: Array.isArray(w.history) ? w.history.slice(0, MAX_HISTORY) : [], created: w.created ?? Date.now() };
  } catch {
    return newWallet();
  }
}

// ── Shared trade event ('trademax:coin-trade-done', consumed by the trade journal) ─

export interface CoinTradeDetail {
  id: string;
  mode: 'paper' | 'real';
  side: 'buy' | 'sell';
  chainId: string;
  address: string;
  symbol: string;
  pairAddress?: string;
  priceUsd: number;
  qty: number;
  usd: number;
  feesUsd?: number;
  taxPct?: number;
  slippagePct?: number;
  txHash?: string;
  ts: number;
  reason?: string;
  positionId?: string;
  realizedPnlUsd?: number;
}

/** Maps a paper fill to the shared trade-event detail. */
export function paperTradeDetail(t: Trade, pairAddress?: string): CoinTradeDetail {
  return {
    id: `paper-${t.id}`,
    mode: 'paper',
    side: t.side,
    chainId: t.chainId,
    address: t.address,
    symbol: t.symbol,
    pairAddress,
    priceUsd: t.fillPrice,
    qty: t.qty,
    usd: t.usd,
    feesUsd: t.side === 'buy' ? (t.usd * t.feePct) / 100 : (t.qty * t.price * (1 - t.impactPct / 100) * t.feePct) / 100,
    taxPct: t.taxPct,
    slippagePct: t.impactPct,
    ts: t.at,
    reason: t.reason ? (/^manual$/i.test(t.reason) ? 'manual' : t.reason.replace(/^Auto:\s*/, '')) : 'manual',
    positionId: posKey(t.chainId, t.address),
    realizedPnlUsd: t.side === 'sell' ? t.pnl : undefined,
  };
}

/** Dispatches 'trademax:coin-trade-done' on document (no-op without a DOM). */
export function emitCoinTrade(detail: CoinTradeDetail): void {
  if (typeof document === 'undefined') return;
  document.dispatchEvent(new CustomEvent('trademax:coin-trade-done', { detail }));
}
