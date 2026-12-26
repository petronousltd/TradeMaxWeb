/**
 * Semi-automatic exit rules, limits and the trade log for the Coin tab's real trading. Pure logic + storage, no I/O.
 *
 * Per position: take-profit ladder (sell X % of the original size at N× the entry price), stop-loss, trailing stop,
 * time stop and a rug guard (pool liquidity down > X % from its peak). A triggered rule NEVER sells by itself: the
 * open app prepares the sell and asks the user to approve it in the wallet; the server's 24/7 alert engine (a
 * headless copy of the app with no wallet) only sends the notification.
 *
 * Storage: one localStorage key, TRADE_KEY. The web build mirrors localStorage to the server (src/web/stateSync.ts),
 * so the alert engine page reads the same positions and rules. No keys, seeds or signatures are ever stored here —
 * only public wallet addresses, amounts and transaction hashes.
 */

export const TRADE_KEY = 'trademax.coin.trade.v1';

export interface LadderStep {
  /** Price multiple of the entry (2 = 2×). */
  mult: number;
  /** Percent of the ORIGINAL position to sell. */
  pct: number;
}

export interface RuleSet {
  tp: LadderStep[];
  /** Sell everything when the price is this % below entry (e.g. 35). 0/undefined = off. */
  stopLossPct?: number;
  /** Arms once the price reached activateMult × entry; sells everything on a dropPct fall from the high since. */
  trail?: { activateMult: number; dropPct: number };
  /** After `hours`, sell everything if the price is still below minMult × entry. */
  timeStop?: { hours: number; minMult: number };
  /** Sell everything when pool liquidity drops this % from its peak since entry. */
  rug?: { liqDropPct: number };
}

export const DEFAULT_RULES: RuleSet = {
  tp: [
    { mult: 2, pct: 50 },
    { mult: 3, pct: 25 },
  ],
  stopLossPct: 35,
  trail: { activateMult: 1.5, dropPct: 25 },
  timeStop: { hours: 48, minMult: 1.1 },
  rug: { liqDropPct: 40 },
};

export interface Position {
  id: string;
  chainId: string;
  address: string;
  symbol: string;
  pairAddress?: string;
  /** Public wallet address that holds it. */
  owner: string;
  decimals: number;
  /** Original size, smallest unit (decimal string). */
  qtyRaw: string;
  /** Sold so far, smallest unit. */
  soldRaw: string;
  /** Entry price per whole token, USD. */
  entryUsd: number;
  costUsd: number;
  openedAt: number;
  highUsd: number;
  highLiqUsd: number;
  rules: RuleSet;
  /** Rule keys already handled (sold, or dismissed by the user). */
  done: string[];
  status: 'open' | 'closed';
  /** 'trade' = bought here; 'manual' = an existing holding the user added. */
  origin: 'trade' | 'manual';
}

export type RuleKind = 'tp' | 'sl' | 'trail' | 'time' | 'rug';

export interface Trigger {
  /** Rule keys covered: tp0, tp1 …, sl, trail, time, rug. */
  keys: string[];
  kind: RuleKind;
  /** Percent of the ORIGINAL position to sell (already capped at what is left). */
  sellPct: number;
  reason: string;
}

export interface Pending extends Trigger {
  id: string;
  posId: string;
  at: number;
  priceUsd: number;
  pnlPct: number;
}

export interface LogEntry {
  at: number;
  chainId: string;
  side: 'buy' | 'sell' | 'approve';
  symbol: string;
  address: string;
  wallet: string;
  tx: string;
  status: 'sent' | 'confirmed' | 'failed' | 'unknown';
  /** Human amounts, e.g. "0.05 ETH" → "123,456 PEPE". */
  inText: string;
  outText: string;
  usd?: number;
  feeText?: string;
  feeUsd?: number;
  rule?: string;
  impactPct?: number;
}

/** A sent transaction whose outcome is not known yet; applied to positions and the journal once the chain confirms it. */
export interface Settling {
  tx: string;
  at: number;
  chainId: string;
  side: 'buy' | 'sell';
  address: string;
  symbol: string;
  pairAddress?: string;
  decimals: number;
  owner: string;
  /** Expected tokens (buy: quoted out, sell: amount in), smallest unit; the receipt's own figure wins. */
  qtyRaw: string;
  usd: number;
  nativeUsd: number;
  liquidityUsd: number;
  taxPct?: number;
  slippagePct?: number;
  reason: string;
  posId?: string;
  keys?: string[];
}

export interface Limits {
  perTradeUsd: number;
  dailyUsd: number;
  maxSlippagePct: number;
  maxImpactPct: number;
  maxTaxPct: number;
  chains: string[];
  deadlineMin: number;
}

export const DEFAULT_LIMITS: Limits = { perTradeUsd: 50, dailyUsd: 200, maxSlippagePct: 3, maxImpactPct: 5, maxTaxPct: 10, chains: ['solana', 'ethereum', 'bsc', 'base', 'polygon', 'arbitrum'], deadlineMin: 10 };

/**
 * How a trade reaches the chain:
 *  'approve'     the user signs each transaction in their connected browser wallet (path A, the default).
 *  'unattended'  a loaded hot-wallet key (src/coin/hotWallet.ts) signs automatically within the limits below (path B).
 * Off by default ('approve'); unattended is only ever active when `armed` is also on AND a hot key is loaded.
 */
export type AutoSignMode = 'approve' | 'unattended';

export interface TradeState {
  v: 1;
  armed: boolean;
  armedAt?: number;
  limits: Limits;
  defaults: RuleSet;
  positions: Position[];
  pending: Pending[];
  log: LogEntry[];
  settling: Settling[];
  /** The web version's address (desktop: "Open in browser to sign"). */
  webUrl: string;
  notify: boolean;
  pollSec: number;
  /** Signing path for armed auto-trading. 'approve' (default) = user signs each tx; 'unattended' = hot wallet signs. */
  autoSign: AutoSignMode;
  /** PUBLIC hot-wallet addresses, shown so the engine knows which positions it may auto-sign for. Never a key. */
  hotEvmAddress?: string;
  hotSolAddress?: string;
}

export const MAX_LOG = 1000;

export const emptyState = (): TradeState => ({ v: 1, armed: false, limits: { ...DEFAULT_LIMITS, chains: [...DEFAULT_LIMITS.chains] }, defaults: cloneRules(DEFAULT_RULES), positions: [], pending: [], log: [], settling: [], webUrl: '', notify: true, pollSec: 30, autoSign: 'approve' });

export const cloneRules = (r: RuleSet): RuleSet => JSON.parse(JSON.stringify(r)) as RuleSet;

export interface KV {
  getItem(k: string): string | null;
  setItem(k: string, v: string): void;
}
export const localKV = (): KV | undefined => {
  try {
    return typeof localStorage === 'undefined' ? undefined : localStorage;
  } catch {
    return undefined;
  }
};

export function loadState(kv: KV | undefined = localKV()): TradeState {
  const d = emptyState();
  try {
    const raw = kv?.getItem(TRADE_KEY);
    if (!raw) return d;
    const s = JSON.parse(raw) as Partial<TradeState>;
    return {
      ...d,
      ...s,
      v: 1,
      armed: s.armed === true,
      limits: { ...d.limits, ...(s.limits ?? {}) },
      defaults: s.defaults ?? d.defaults,
      positions: Array.isArray(s.positions) ? s.positions.filter((p) => p && typeof p.id === 'string') : [],
      pending: Array.isArray(s.pending) ? s.pending : [],
      log: Array.isArray(s.log) ? s.log.slice(0, MAX_LOG) : [],
      settling: Array.isArray(s.settling) ? s.settling.filter((x) => x && typeof x.tx === 'string') : [],
      // Off by default: an unknown / tampered value can never silently enable unattended signing.
      autoSign: s.autoSign === 'unattended' ? 'unattended' : 'approve',
      hotEvmAddress: typeof s.hotEvmAddress === 'string' ? s.hotEvmAddress : undefined,
      hotSolAddress: typeof s.hotSolAddress === 'string' ? s.hotSolAddress : undefined,
    };
  } catch {
    return d;
  }
}

export function saveState(s: TradeState, kv: KV | undefined = localKV()): void {
  try {
    kv?.setItem(TRADE_KEY, JSON.stringify({ ...s, log: s.log.slice(0, MAX_LOG) }));
  } catch {
    /* quota */
  }
}

// ── Rule validation ─────────────────────────────────────────────────────────

export function validateRules(r: RuleSet): string[] {
  const e: string[] = [];
  let sum = 0;
  let prev = 1;
  r.tp.forEach((s, i) => {
    if (!(s.mult > 1)) e.push(`TP ${i + 1}: the multiple must be above 1×`);
    if (s.mult <= prev && i > 0) e.push(`TP ${i + 1}: multiples must rise step by step`);
    if (!(s.pct > 0 && s.pct <= 100)) e.push(`TP ${i + 1}: sell 1–100 %`);
    prev = s.mult;
    sum += s.pct;
  });
  if (sum > 100.0001) e.push(`The take-profit ladder sells ${sum} % — at most 100 %`);
  if (r.stopLossPct !== undefined && r.stopLossPct !== 0 && !(r.stopLossPct > 0 && r.stopLossPct < 100)) e.push('Stop-loss: 1–99 % below entry');
  if (r.trail && (!(r.trail.activateMult >= 1) || !(r.trail.dropPct > 0 && r.trail.dropPct < 100))) e.push('Trailing stop: activate at ≥ 1×, drop 1–99 %');
  if (r.timeStop && (!(r.timeStop.hours > 0) || !(r.timeStop.minMult > 0))) e.push('Time stop: hours and minimum multiple must be above 0');
  if (r.rug && !(r.rug.liqDropPct > 0 && r.rug.liqDropPct < 100)) e.push('Rug guard: liquidity drop 1–99 %');
  return e;
}

// ── Engine ──────────────────────────────────────────────────────────────────

export interface Snap {
  priceUsd: number;
  /** NaN = the source gave none: the rug guard waits for a real figure. */
  liquidityUsd: number;
  now: number;
}

const big = (s: string) => {
  try {
    return BigInt(s || '0');
  } catch {
    return 0n;
  }
};
/** Percent of the original size still held (0–100). */
export function remainingPct(p: Pick<Position, 'qtyRaw' | 'soldRaw'>): number {
  const q = big(p.qtyRaw);
  if (q <= 0n) return 0;
  const left = q - big(p.soldRaw);
  return left <= 0n ? 0 : Number((left * 1_000_000n) / q) / 10_000;
}

export const multOf = (p: Pick<Position, 'entryUsd'>, price: number) => (p.entryUsd > 0 ? price / p.entryUsd : 0);
export const pnlPct = (p: Pick<Position, 'entryUsd'>, price: number) => (p.entryUsd > 0 ? (price / p.entryUsd - 1) * 100 : 0);

/** Highs updated with a new observation (mutates and returns whether anything changed). */
export function trackHighs(p: Position, s: Snap): boolean {
  let ch = false;
  if (s.priceUsd > p.highUsd) {
    p.highUsd = s.priceUsd;
    ch = true;
  }
  if (s.liquidityUsd > p.highLiqUsd) {
    p.highLiqUsd = s.liquidityUsd;
    ch = true;
  }
  return ch;
}

const fmtX = (m: number) => `${m >= 10 ? m.toFixed(1) : m.toFixed(2)}×`;

/**
 * Rules that fire now and have not been handled. Full exits (rug guard first, then stop-loss, trailing, time) win
 * over the ladder and come alone; ladder steps reached together are merged into one sell.
 * Uses p.highUsd / p.highLiqUsd as they are (call trackHighs first).
 */
export function evaluate(p: Position, s: Snap): Trigger | undefined {
  if (p.status !== 'open' || !(s.priceUsd > 0) || !(p.entryUsd > 0)) return undefined;
  const left = remainingPct(p);
  if (left <= 0.0001) return undefined;
  const r = p.rules;
  const done = new Set(p.done);
  const m = multOf(p, s.priceUsd);
  const full = (kind: RuleKind, key: string, reason: string): Trigger => ({ keys: [key], kind, sellPct: left, reason });
  if (r.rug && !done.has('rug') && p.highLiqUsd > 0 && s.liquidityUsd >= 0 && s.liquidityUsd <= p.highLiqUsd * (1 - r.rug.liqDropPct / 100)) {
    const drop = (1 - s.liquidityUsd / p.highLiqUsd) * 100;
    return full('rug', 'rug', `Rug guard: liquidity down ${drop.toFixed(0)} % from its peak ($${Math.round(p.highLiqUsd).toLocaleString('en-US')} → $${Math.round(s.liquidityUsd).toLocaleString('en-US')})`);
  }
  if (r.stopLossPct && !done.has('sl') && s.priceUsd <= p.entryUsd * (1 - r.stopLossPct / 100)) return full('sl', 'sl', `Stop-loss: price ${pnlPct(p, s.priceUsd).toFixed(1)} % vs entry (limit −${r.stopLossPct} %)`);
  if (r.trail && !done.has('trail') && p.highUsd >= p.entryUsd * r.trail.activateMult && s.priceUsd <= p.highUsd * (1 - r.trail.dropPct / 100)) {
    return full('trail', 'trail', `Trailing stop: ${((1 - s.priceUsd / p.highUsd) * 100).toFixed(0)} % off the high of ${fmtX(multOf(p, p.highUsd))} (limit ${r.trail.dropPct} %)`);
  }
  if (r.timeStop && !done.has('time') && s.now - p.openedAt >= r.timeStop.hours * 3600_000 && m < r.timeStop.minMult) {
    return full('time', 'time', `Time stop: ${r.timeStop.hours} h passed and the price is ${fmtX(m)} (needed ${fmtX(r.timeStop.minMult)})`);
  }
  const hit = r.tp.map((st, i) => ({ st, i })).filter(({ st, i }) => !done.has(`tp${i}`) && m >= st.mult);
  if (!hit.length) return undefined;
  const pct = Math.min(left, hit.reduce((a, h) => a + h.st.pct, 0));
  return { keys: hit.map((h) => `tp${h.i}`), kind: 'tp', sellPct: pct, reason: `Take profit: price ${fmtX(m)} entry — sell ${pct.toFixed(pct % 1 ? 1 : 0)} % (step${hit.length > 1 ? 's' : ''} ${hit.map((h) => `${h.i + 1} at ${fmtX(h.st.mult)}`).join(', ')})` };
}

export const pendingId = (posId: string, keys: readonly string[]) => `${posId}:${keys.join('+')}`;

/** Smallest units to sell for a trigger: sellPct of the original, capped at what is left and at the wallet balance. */
export function sellAmount(p: Pick<Position, 'qtyRaw' | 'soldRaw'>, sellPct: number, balance?: bigint): bigint {
  const q = big(p.qtyRaw);
  const left = q - big(p.soldRaw);
  let a = (q * BigInt(Math.round(sellPct * 10_000))) / 1_000_000n;
  if (a > left) a = left;
  if (balance !== undefined && a > balance) a = balance;
  return a < 0n ? 0n : a;
}

// ── Limits ──────────────────────────────────────────────────────────────────

/** USD spent on buys in the last 24 h (failed transactions excluded). */
export function spent24h(log: readonly LogEntry[], now = Date.now()): number {
  return log.filter((l) => l.side === 'buy' && l.status !== 'failed' && now - l.at < 86_400_000).reduce((a, l) => a + (l.usd ?? 0), 0);
}

export interface TradeCheck {
  side: 'buy' | 'sell';
  chainId: string;
  usd: number;
  slippagePct: number;
  impactPct: number;
  /** Expected buy tax (buys) / sell tax (sells), percent; undefined = unknown. */
  taxPct?: number;
}

/** Why a trade is refused (empty = within limits). Sells skip the spend limits (selling only lowers risk). */
export function checkLimits(t: TradeCheck, s: Pick<TradeState, 'armed' | 'limits' | 'log'>, now = Date.now()): string[] {
  const L = s.limits;
  const out: string[] = [];
  // Arming and the allowed-chain list govern taking on NEW risk, so they gate buys only.
  // A sell only lowers risk (stop-loss, rug-guard exit), so it must never be blocked by them —
  // otherwise disarming or dropping a chain would trap an existing position with no way out.
  if (t.side === 'buy') {
    if (!s.armed) out.push('Real trading is off — arm it in Auto rules');
    if (!L.chains.includes(t.chainId)) out.push(`${t.chainId} is not in your allowed chains`);
  }
  if (t.slippagePct > L.maxSlippagePct) out.push(`Slippage ${t.slippagePct} % is above your max ${L.maxSlippagePct} %`);
  if (t.impactPct > L.maxImpactPct) out.push(`Price impact ${t.impactPct.toFixed(2)} % is above your max ${L.maxImpactPct} %`);
  if (t.taxPct !== undefined && t.taxPct > L.maxTaxPct) out.push(`${t.side === 'buy' ? 'Buy' : 'Sell'} tax ${t.taxPct} % is above your max ${L.maxTaxPct} %`);
  if (t.side === 'buy') {
    if (!(t.usd > 0)) out.push('Amount unknown');
    // Half a cent of slack: the USD amount went through the native price and back.
    if (t.usd > L.perTradeUsd + 0.005) out.push(`$${t.usd.toFixed(2)} is above your per-trade max $${L.perTradeUsd}`);
    const used = spent24h(s.log, now);
    if (used + t.usd > L.dailyUsd + 0.005) out.push(`Daily max $${L.dailyUsd}: $${used.toFixed(2)} used in the last 24 h`);
  }
  return out;
}

/** Limits that can be overridden for a SELL with an explicit confirmation (never for buys). */
export const SELL_OVERRIDABLE = /^(Slippage|Price impact|Sell tax)/;

// ── Pre-trade guard ─────────────────────────────────────────────────────────

export interface GuardInput {
  /** safetyScore verdict of the deep scan. */
  verdict?: 'safe' | 'caution' | 'danger' | 'honeypot' | 'unknown';
  isHoneypot?: boolean;
  cannotSell?: boolean;
  /** Buy/sell test verdict (src/coin/sellTest.ts); undefined = not run / not available. */
  sellTest?: 'PASS' | 'WARN' | 'FAIL';
  sellTestAvailable: boolean;
}
/** Reasons a BUY is blocked by the safety checks (empty = allowed). */
export function guardBuy(g: GuardInput): string[] {
  const out: string[] = [];
  if (g.verdict === undefined) out.push('Deep scan not available — run it first');
  if (g.isHoneypot || g.verdict === 'honeypot') out.push('Deep scan: honeypot');
  else if (g.verdict === 'danger') out.push('Deep scan: danger');
  if (g.cannotSell) out.push('Deep scan: selling is blocked');
  if (g.sellTestAvailable && g.sellTest !== 'PASS') out.push(g.sellTest ? `Buy/sell test: ${g.sellTest} (PASS required)` : 'Buy/sell test not run yet');
  return out;
}

// ── Single auto-execution gate (both signing paths go through here) ───────────

export interface AutoExecDecision {
  /** True only when every limit (and, for buys, every safety guard) passes. */
  ok: boolean;
  /** Each reason the trade may NOT auto-execute (empty when ok). */
  reasons: string[];
}

/**
 * The ONE place that decides whether an armed trade may execute without a human pressing a button. Both the
 * extension approve-each path and the unattended hot-wallet path call this so neither can ever bypass the limits:
 * it runs checkLimits for every trade and, for buys, guardBuy (honeypot / sell-test / verdict) on top.
 * `guard` is required for buys and ignored for sells (a sell only lowers risk).
 */
export function mayAutoExecute(t: TradeCheck, s: Pick<TradeState, 'armed' | 'limits' | 'log'>, guard?: GuardInput, now = Date.now()): AutoExecDecision {
  const reasons = checkLimits(t, s, now);
  if (t.side === 'buy') {
    reasons.push(...(guard ? guardBuy(guard) : ['Safety guard not available — refusing to auto-buy']));
    // A person may judge an "unknown" scan; unattended, no answer from the safety providers is not a pass.
    if (guard?.verdict === 'unknown') reasons.push('Deep scan: no safety data (providers did not answer)');
  }
  return { ok: reasons.length === 0, reasons };
}

// ── Messages ────────────────────────────────────────────────────────────────

export function fmtUsdPx(v: number): string {
  if (!Number.isFinite(v)) return '—';
  if (v >= 1) return `$${v.toLocaleString('en-US', { maximumFractionDigits: 4 })}`;
  if (v === 0) return '$0';
  const d = Math.min(12, Math.max(2, 2 - Math.floor(Math.log10(v)) + 2));
  return `$${v.toFixed(d)}`;
}

/** The notification for a triggered rule (Telegram / WhatsApp / email via the app's outbox). */
export function alertMessage(p: Position, t: Trigger, s: Snap, chainLabel: string, auto?: 'sold' | 'sent'): { title: string; body: string } {
  const pl = pnlPct(p, s.priceUsd);
  const valueNow = p.costUsd * multOf(p, s.priceUsd) * (remainingPct(p) / 100);
  return {
    title: `${p.symbol} (${chainLabel}): ${t.kind === 'tp' ? 'take-profit' : t.kind === 'sl' ? 'stop-loss' : t.kind === 'trail' ? 'trailing stop' : t.kind === 'time' ? 'time stop' : 'RUG GUARD'} — ${auto === 'sold' ? 'sold automatically' : auto === 'sent' ? 'sell sent' : 'approval needed'}`,
    body: [
      t.reason,
      `Price ${fmtUsdPx(s.priceUsd)} · entry ${fmtUsdPx(p.entryUsd)} · P/L ${pl >= 0 ? '+' : ''}${pl.toFixed(1)} % · held ≈ $${valueNow.toFixed(2)} (estimate)`,
      `${auto === 'sold' ? 'Sold' : auto === 'sent' ? 'Sell sent' : 'Prepared sell'}: ${t.sellPct.toFixed(t.sellPct % 1 ? 1 : 0)} % of the original position.`,
      auto === 'sold' ? 'Signed by your hot wallet and confirmed on the chain. See Coin → Trade log.' : auto === 'sent' ? 'Signed by your hot wallet; the chain has not confirmed it yet. See Coin → Trade log.' : 'Nothing was sold: open TradeMax (Coin → Trade → Auto rules) and approve the sell in your wallet.',
      `Token ${p.address}`,
    ].join('\n'),
  };
}

export function csvOf(log: readonly LogEntry[], txUrl: (chainId: string, tx: string) => string): string {
  const q = (v: unknown) => `"${String(v ?? '').replace(/"/g, '""')}"`;
  const head = ['time', 'chain', 'side', 'symbol', 'token', 'wallet', 'status', 'in', 'out', 'usd', 'fee', 'fee_usd', 'impact_pct', 'rule', 'tx', 'explorer'];
  const rows = log.map((l) => [new Date(l.at).toISOString(), l.chainId, l.side, l.symbol, l.address, l.wallet, l.status, l.inText, l.outText, l.usd?.toFixed(2), l.feeText, l.feeUsd?.toFixed(4), l.impactPct?.toFixed(2), l.rule, l.tx, txUrl(l.chainId, l.tx)].map(q).join(','));
  return [head.join(','), ...rows].join('\n');
}

// ── Shared trade-done event (journal contract) ──────────────────────────────

export interface CoinTradeDone {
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

/** The journal's short reason for a trigger: 'take-profit 2x', 'stop-loss', 'trailing', 'time stop', 'rug guard'. */
export function reasonOf(t: Pick<Trigger, 'kind' | 'keys'>, rules?: RuleSet): string {
  if (t.kind === 'tp') {
    const m = t.keys.map((k) => rules?.tp[Number(k.slice(2))]?.mult).filter((x): x is number => x !== undefined);
    return m.length ? `take-profit ${m.map((x) => `${x}x`).join('+')}` : 'take-profit';
  }
  return { sl: 'stop-loss', trail: 'trailing', time: 'time stop', rug: 'rug guard' }[t.kind];
}

/** Detail for a confirmed real trade. qty = whole tokens; usd = notional; entryUsd (sells) gives realized P/L. */
export function realTradeDetail(o: { side: 'buy' | 'sell'; chainId: string; address: string; symbol: string; pairAddress?: string; qty: number; usd: number; feesUsd?: number; taxPct?: number; slippagePct?: number; txHash: string; ts: number; reason?: string; positionId?: string; entryUsd?: number }): CoinTradeDone {
  const d: CoinTradeDone = {
    id: o.txHash,
    mode: 'real',
    side: o.side,
    chainId: o.chainId,
    address: o.address,
    symbol: o.symbol,
    pairAddress: o.pairAddress,
    priceUsd: o.qty > 0 ? o.usd / o.qty : 0,
    qty: o.qty,
    usd: o.usd,
    feesUsd: o.feesUsd,
    taxPct: o.taxPct,
    slippagePct: o.slippagePct,
    txHash: o.txHash,
    ts: o.ts,
    reason: o.reason ?? 'manual',
    positionId: o.positionId,
  };
  if (o.side === 'sell' && o.entryUsd !== undefined && o.entryUsd > 0) d.realizedPnlUsd = o.usd - o.qty * o.entryUsd - (o.feesUsd ?? 0);
  return d;
}

/** Dispatches 'trademax:coin-trade-done' on document (the auto-tracking journal listens). */
export function emitCoinTrade(detail: CoinTradeDone, target: Pick<EventTarget, 'dispatchEvent'> | undefined = typeof document === 'undefined' ? undefined : document): void {
  target?.dispatchEvent(new CustomEvent('trademax:coin-trade-done', { detail }));
}
