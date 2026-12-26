/**
 * "Auto early entry": the pure decision logic behind the Coin tab's early-entry scanner. No I/O here — the mount
 * (src/ui/coinAutoEntryMount.ts) fetches freshly-launched pools (GeckoTerminal new_pools), runs the deep scan,
 * the buy/sell test, the pump model and the on-chain explorer verification, then calls the functions here to decide.
 *
 * The one hard rule: a token is only ever proposed as an entry when its contract is 100% VERIFIED on its own chain's
 * explorer (EVM: source-verified via Etherscan V2 / Blockscout / Sourcify; Solana: mint & freeze authority gone and no
 * risky Token-2022 extension). Everything else is a configurable screening gate. Nothing here trades, signs or touches
 * a wallet, and nothing is ever a guarantee — these are screening heuristics on extremely high-risk tokens.
 * Not financial advice.
 */
import { chainOf, isEvmAddress } from './chains';
import { isDeadOwner, type ExplorerReport } from './explorers';
import { type PumpScore } from './pumpModel';
import { type Security, type TokenPair, type Win } from './parsers';
import { type SafetyResult } from './scoring';
import { DEFAULT_LIMITS, type Limits } from './tradeRules';
import type { Verdict as SellVerdict } from './sellTest';

export const AUTO_KEY = 'trademax.coin.autoentry.v1';

export interface AutoConfig {
  /** DexScreener chain ids to scan. */
  chains: string[];
  /** Master action switch: OFF means scan & rank only, never route a buy. */
  armed: boolean;
  /** Where a qualifying proposal is routed when armed. */
  target: 'paper' | 'real';
  /** Proposal size, USD (real proposals are also capped by tradeRules limits). */
  perTradeUsd: number;
  /** EARLY window: only pools younger than this many hours qualify. */
  maxAgeH: number;
  /** Ignore the first few minutes (no data / instant-rug window). */
  minAgeMin: number;
  minLiqUsd: number;
  maxLiqUsd: number;
  /** pumpModel score floor (0–100). */
  minPumpScore: number;
  /** LP locked/burned floor, percent (known values only). */
  minLpLockedPct: number;
  /** Top-10 holder concentration cap, percent (known values only). */
  maxTop10Pct: number;
  /** Buy share over m5+h1 must be at least this (0..1) — positive momentum. */
  minBuyShare: number;
  /** Same token is not re-proposed within this many minutes. */
  cooldownMin: number;
  /** Max proposals routed per scan sweep. */
  maxPerScan: number;
  /** Max proposals routed per rolling 24 h. */
  maxPerDay: number;
  /** Most candidates fully verified (deep scan + sell test + explorer) per sweep (rate-limit guard). */
  maxEvalPerScan: number;
  /** Seconds between sweeps. */
  pollSec: number;
  /** Whether the scan loop is running. */
  scanning: boolean;
}

export const DEFAULT_CONFIG: AutoConfig = {
  chains: [...DEFAULT_LIMITS.chains],
  armed: false,
  target: 'paper',
  perTradeUsd: 20,
  maxAgeH: 6,
  minAgeMin: 10,
  minLiqUsd: 15_000,
  maxLiqUsd: 2_000_000,
  minPumpScore: 60,
  minLpLockedPct: 80,
  maxTop10Pct: 40,
  minBuyShare: 0.52,
  cooldownMin: 720,
  maxPerScan: 2,
  maxPerDay: 6,
  maxEvalPerScan: 5,
  pollSec: 120,
  scanning: false,
};

// ── Contract verification ("100% verified on its own chain") ─────────────────

export interface VerifyResult {
  verified: boolean;
  /** Plain-language reason, shown in the UI. */
  reason: string;
  chainKind: 'evm' | 'solana' | 'other';
}

/** Token-2022 extensions that block a "verified" Solana verdict (a transfer fee alone is handled as a tax gate). */
const SOL_BLOCKING_EXT = new Set(['transferHook', 'permanentDelegate', 'nonTransferable', 'defaultAccountState', 'pausableConfig', 'pausable', 'mintCloseAuthority']);

/**
 * Turns an ExplorerReport into the hard verify verdict.
 *  EVM     → report.contract.verified === true (and, for a proxy, its implementation source too).
 *  Solana  → mint authority renounced/absent AND freeze authority absent AND no risky Token-2022 extension.
 *  other   → never "verified" (we cannot confirm the source on that chain here).
 */
export function interpretVerification(r: ExplorerReport): VerifyResult {
  if (r.kind === 'evm') {
    if (r.isContract === false) return { verified: false, reason: 'No contract code at this address', chainKind: 'evm' };
    const c = r.contract;
    if (c?.verified) {
      if (r.proxy?.implementation) {
        const iv = r.implSource?.verified === true;
        if (!iv) return { verified: false, reason: `Proxy is verified but its implementation (${short(r.proxy.implementation)}) source is not published`, chainKind: 'evm' };
        return { verified: true, reason: `Source-verified proxy + implementation on ${c.source}`, chainKind: 'evm' };
      }
      return { verified: true, reason: `Source-verified on ${c.source}${c.name ? ` (${c.name})` : ''}`, chainKind: 'evm' };
    }
    return { verified: false, reason: c ? 'Contract source not published / not verified on the explorer' : 'Could not read verification status from the explorer', chainKind: 'evm' };
  }
  if (r.kind === 'solana' && r.solana) {
    const s = r.solana;
    const why: string[] = [];
    if (s.mintAuthority && !isDeadOwner(s.mintAuthority)) why.push('mint authority still set (supply can be inflated)');
    if (s.freezeAuthority) why.push('freeze authority still set (accounts can be frozen)');
    if (s.token2022) for (const e of s.extensions) if (e.risky && SOL_BLOCKING_EXT.has(e.name)) why.push(`Token-2022 ${e.name}${e.detail ? ` (${e.detail})` : ''}`);
    if (!why.length) return { verified: true, reason: `Mint & freeze authority renounced/absent${s.token2022 ? ', no risky Token-2022 extension' : ' (standard SPL token program)'}`, chainKind: 'solana' };
    return { verified: false, reason: why.join('; '), chainKind: 'solana' };
  }
  return { verified: false, reason: `On-chain source verification is not available for ${chainOf(r.chainId).label || r.chainId || 'this chain'}`, chainKind: 'other' };
}

const short = (a: string) => (a.length > 12 ? `${a.slice(0, 6)}…${a.slice(-4)}` : a);

// ── Freshness / early rank ───────────────────────────────────────────────────

export const ageHours = (p: Pick<TokenPair, 'createdAt'>, now = Date.now()): number => (p.createdAt > 0 ? Math.max(0, (now - p.createdAt) / 3_600_000) : NaN);

/** Mean buy share over the given windows (0..1), NaN windows ignored. */
export function buyShare(p: Pick<TokenPair, 'buys' | 'sells'>, wins: readonly Win[] = ['m5', 'h1']): number {
  let sum = 0;
  let n = 0;
  for (const w of wins) {
    const t = p.buys[w] + p.sells[w];
    if (t > 0) {
      sum += p.buys[w] / t;
      n++;
    }
  }
  return n ? sum / n : NaN;
}

/**
 * 0–100 "surface the newest strong ones first" score: freshness (younger within the EARLY window), the pump score,
 * and current buy pressure. Pure ranking aid, not a probability.
 */
export function earlyScore(p: TokenPair, pumpScoreVal: number, maxAgeH: number, now = Date.now()): number {
  const ageH = ageHours(p, now);
  const fresh = Number.isFinite(ageH) && maxAgeH > 0 ? Math.max(0, Math.min(1, 1 - ageH / maxAgeH)) : 0.3;
  const pump = Math.max(0, Math.min(1, pumpScoreVal / 100));
  const bs = buyShare(p);
  const press = Number.isFinite(bs) ? Math.max(0, Math.min(1, (bs - 0.4) / 0.4)) : 0.4;
  return Math.round(100 * (0.45 * fresh + 0.4 * pump + 0.15 * press));
}

// ── Gate evaluation ──────────────────────────────────────────────────────────

export interface GateInput {
  pair: TokenPair;
  config: AutoConfig;
  verify: VerifyResult;
  pump?: PumpScore;
  safety?: SafetyResult;
  sellTest?: SellVerdict;
  sellTestAvailable: boolean;
  sec?: Partial<Security>;
  now?: number;
}

export interface GateResult {
  /** The hard verify gate. */
  verified: boolean;
  /** All gates passed AND verified. */
  pass: boolean;
  /** Why it qualifies (positive facts). */
  reasons: string[];
  /** Gate failures (first one is the headline skip reason). */
  failed: string[];
  /** It failed specifically because the contract is not verified. */
  skippedUnverified: boolean;
}

/**
 * Applies the verify gate plus the configurable screening gates. Unverified tokens never pass — they are reported under
 * "Skipped (unverified)". Pure: all inputs are supplied by the caller.
 */
export function evaluateGates(i: GateInput): GateResult {
  const { pair: p, config: cfg, verify } = i;
  const now = i.now ?? Date.now();
  const failed: string[] = [];
  const reasons: string[] = [];

  if (!cfg.chains.includes(p.chainId)) failed.push(`${chainOf(p.chainId).label} is not in your scan chains`);

  // Hard verify gate first.
  if (!verify.verified) failed.push(`Unverified contract — ${verify.reason}`);
  else reasons.push(`Verified: ${verify.reason}`);

  // Age (EARLY window).
  const ageH = ageHours(p, now);
  if (!Number.isFinite(ageH)) failed.push('Pool age unknown — cannot confirm it is an early entry');
  else {
    if (ageH * 60 < cfg.minAgeMin) failed.push(`Only ${Math.round(ageH * 60)} min old (min ${cfg.minAgeMin} min)`);
    if (ageH > cfg.maxAgeH) failed.push(`${fmtAge(ageH)} old — past the ${cfg.maxAgeH} h early window`);
    if (ageH <= cfg.maxAgeH && ageH * 60 >= cfg.minAgeMin) reasons.push(`Early: ${fmtAge(ageH)} old`);
  }

  // Liquidity band.
  if (p.liquidityUsd < cfg.minLiqUsd) failed.push(`Liquidity $${Math.round(p.liquidityUsd).toLocaleString('en-US')} below min $${cfg.minLiqUsd.toLocaleString('en-US')}`);
  else if (p.liquidityUsd > cfg.maxLiqUsd) failed.push(`Liquidity $${Math.round(p.liquidityUsd).toLocaleString('en-US')} above max $${cfg.maxLiqUsd.toLocaleString('en-US')}`);
  else reasons.push(`Liquidity $${Math.round(p.liquidityUsd).toLocaleString('en-US')}`);

  // Deep-scan verdict.
  if (i.safety) {
    if (i.safety.verdict === 'honeypot') failed.push('Deep scan: honeypot');
    else if (i.safety.verdict === 'danger') failed.push(`Deep scan: danger${i.safety.gates[0] ? ` (${i.safety.gates[0]})` : ''}`);
    else reasons.push(`Deep scan: ${i.safety.verdict} (safety ${i.safety.score})`);
  } else failed.push('Deep scan not available');

  // Pump model.
  if (i.pump) {
    if (i.pump.blocks.length) failed.push(`Pump model blocked: ${i.pump.blocks[0]}`);
    else if (i.pump.score < cfg.minPumpScore) failed.push(`Pump score ${i.pump.score} below ${cfg.minPumpScore}`);
    else reasons.push(`Pump score ${i.pump.score} (${i.pump.band})`);
  } else failed.push('Pump model not available');

  // Buy/sell test.
  if (i.sellTestAvailable) {
    if (i.sellTest !== 'PASS') failed.push(`Buy/sell test: ${i.sellTest ?? 'not run'} (PASS required)`);
    else reasons.push('Buy/sell test PASS');
  } else failed.push('Buy/sell test unavailable for this chain');

  // LP lock floor (known values only).
  const lp = i.sec?.lpLockedPct;
  if (lp !== undefined) {
    if (lp < cfg.minLpLockedPct) failed.push(`LP ${Math.round(lp)}% locked/burned below ${cfg.minLpLockedPct}%`);
    else reasons.push(`LP ${Math.round(lp)}% locked/burned`);
  }

  // Holder concentration cap (known values only).
  const top10 = i.sec?.top10Pct;
  if (top10 !== undefined) {
    if (top10 > cfg.maxTop10Pct) failed.push(`Top 10 hold ${Math.round(top10)}% above ${cfg.maxTop10Pct}%`);
    else reasons.push(`Top 10 hold ${Math.round(top10)}%`);
  }

  // Positive momentum.
  const bs = buyShare(p);
  if (Number.isFinite(bs)) {
    if (bs < cfg.minBuyShare) failed.push(`Buy share ${Math.round(bs * 100)}% below ${Math.round(cfg.minBuyShare * 100)}%`);
    else reasons.push(`Buyers ${Math.round(bs * 100)}% of recent trades`);
  } else failed.push('No recent trades to judge momentum');
  if (!(p.chg.h1 > 0 || p.chg.m5 > 0)) failed.push('Price not rising (m5/h1 not positive)');

  return { verified: verify.verified, pass: failed.length === 0, reasons, failed, skippedUnverified: !verify.verified };
}

function fmtAge(h: number): string {
  if (!Number.isFinite(h)) return '?';
  if (h < 1) return `${Math.round(h * 60)} min`;
  if (h < 48) return `${h >= 10 ? Math.round(h) : h.toFixed(1)} h`;
  return `${Math.round(h / 24)} d`;
}
export { fmtAge, short };

/** EVM-and-verifiable address check (used by the mount to decide which scan to run / whether a sell test applies). */
export const isEvmVerifiable = (chainId: string, address: string): boolean => !!chainOf(chainId).evm && isEvmAddress(address);

// ── Proposal size ─────────────────────────────────────────────────────────────

/** Proposal size in USD: for a real target, never above the tradeRules per-trade cap. */
export function proposalUsd(cfg: AutoConfig, limits: Limits = DEFAULT_LIMITS): number {
  const base = cfg.perTradeUsd > 0 ? cfg.perTradeUsd : DEFAULT_CONFIG.perTradeUsd;
  return cfg.target === 'real' ? Math.max(0, Math.min(base, limits.perTradeUsd)) : base;
}

/** For a real target, scan chains intersected with the allowed trading chains (buys on other chains would be blocked). */
export function effectiveChains(cfg: AutoConfig, limits: Limits = DEFAULT_LIMITS): string[] {
  return cfg.target === 'real' ? cfg.chains.filter((c) => limits.chains.includes(c)) : [...cfg.chains];
}

// ── Persistent state (proposals, skips, de-dupe) ──────────────────────────────

export interface Proposal {
  key: string;
  chainId: string;
  address: string;
  symbol: string;
  at: number;
  mode: 'paper' | 'real';
  usd: number;
  earlyScore: number;
  reasons: string[];
  /** Routing note: 'ticket' (real buy ticket opened) / 'paper-fill' / 'blocked'. */
  note: string;
}

export interface Skip {
  key: string;
  chainId: string;
  address: string;
  symbol: string;
  at: number;
  kind: 'unverified' | 'gate';
  reason: string;
}

export interface AutoState {
  v: 1;
  config: AutoConfig;
  /** key → last proposal time (cooldown). */
  seen: Record<string, number>;
  proposals: Proposal[];
  skipped: Skip[];
}

export const tokenKey = (chainId: string, address: string): string => `${chainId}:${chainId === 'solana' ? address : address.toLowerCase()}`;

const CAP = 200;

export const emptyState = (): AutoState => ({ v: 1, config: { ...DEFAULT_CONFIG, chains: [...DEFAULT_CONFIG.chains] }, seen: {}, proposals: [], skipped: [] });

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

export function loadState(kv: KV | undefined = localKV()): AutoState {
  const d = emptyState();
  try {
    const raw = kv?.getItem(AUTO_KEY);
    if (!raw) return d;
    const s = JSON.parse(raw) as Partial<AutoState>;
    return {
      v: 1,
      config: { ...d.config, ...(s.config ?? {}), chains: Array.isArray(s.config?.chains) ? [...(s.config as AutoConfig).chains] : d.config.chains, armed: s.config?.armed === true, scanning: s.config?.scanning === true },
      seen: s.seen && typeof s.seen === 'object' ? { ...s.seen } : {},
      proposals: Array.isArray(s.proposals) ? s.proposals.slice(0, CAP) : [],
      skipped: Array.isArray(s.skipped) ? s.skipped.slice(0, CAP) : [],
    };
  } catch {
    return d;
  }
}

export function saveState(s: AutoState, kv: KV | undefined = localKV()): void {
  try {
    kv?.setItem(AUTO_KEY, JSON.stringify({ ...s, proposals: s.proposals.slice(0, CAP), skipped: s.skipped.slice(0, CAP) }));
  } catch {
    /* quota / private mode */
  }
}

/** Proposals routed in the rolling 24 h window. */
export function dayCount(s: Pick<AutoState, 'proposals'>, now = Date.now()): number {
  return s.proposals.filter((p) => !p.note.startsWith('blocked') && now - p.at < 86_400_000).length;
}

/** May this token be proposed now? (verified+passing is assumed; this is the cooldown + daily cap check). */
export function canPropose(s: AutoState, key: string, now = Date.now()): { ok: boolean; reason?: string } {
  const last = s.seen[key];
  if (last !== undefined && now - last < s.config.cooldownMin * 60_000) return { ok: false, reason: `cooldown (${Math.ceil((s.config.cooldownMin * 60_000 - (now - last)) / 60_000)} min left)` };
  if (dayCount(s, now) >= s.config.maxPerDay) return { ok: false, reason: `daily cap ${s.config.maxPerDay} reached` };
  return { ok: true };
}

export function recordProposal(s: AutoState, p: Proposal): void {
  s.seen[p.key] = p.at;
  s.proposals = [p, ...s.proposals].slice(0, CAP);
}

export function recordSkip(s: AutoState, skip: Skip): void {
  // one skip row per token (latest wins) to keep the list readable
  s.skipped = [skip, ...s.skipped.filter((x) => x.key !== skip.key)].slice(0, CAP);
}
