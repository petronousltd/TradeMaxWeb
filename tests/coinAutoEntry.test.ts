import { describe, it, expect } from 'vitest';
import {
  DEFAULT_CONFIG,
  ageHours,
  buyShare,
  canPropose,
  dayCount,
  earlyScore,
  effectiveChains,
  emptyState,
  evaluateGates,
  interpretVerification,
  loadState,
  proposalUsd,
  recordProposal,
  recordSkip,
  saveState,
  tokenKey,
  type AutoConfig,
  type KV,
} from '../src/coin/autoEntry';
import type { ExplorerReport } from '../src/coin/explorers';
import type { TokenPair } from '../src/coin/parsers';
import type { SafetyResult } from '../src/coin/scoring';
import type { PumpScore } from '../src/coin/pumpModel';

const NOW = 1_700_000_000_000;

function pair(over: Partial<TokenPair> = {}): TokenPair {
  return {
    chainId: 'ethereum',
    dexId: 'uniswap',
    pairAddress: '0xpair',
    address: '0xabc0000000000000000000000000000000000001',
    name: 'Test',
    symbol: 'TST',
    quoteSymbol: 'WETH',
    priceUsd: 0.001,
    liquidityUsd: 60_000,
    fdv: 500_000,
    mcap: 500_000,
    vol: { m5: 1_000, h1: 20_000, h6: 80_000, h24: 200_000 },
    chg: { m5: 3, h1: 10, h6: 20, h24: 50 },
    buys: { m5: 70, h1: 120, h6: 400, h24: 1_000 },
    sells: { m5: 30, h1: 80, h6: 300, h24: 800 },
    createdAt: NOW - 3_600_000, // 1 h old
    websites: [],
    socials: [],
    boosts: 0,
    source: 'geckoterminal',
    ...over,
  };
}

const evmReport = (over: Partial<ExplorerReport>): ExplorerReport => ({ input: 'x', kind: 'evm', chainId: 'ethereum', address: '0xabc', at: NOW, isContract: true, holders: [], transfers: [], alsoOn: [], flags: [], answered: [], errors: {}, ...over } as ExplorerReport);
const solReport = (solana: Record<string, unknown>): ExplorerReport => ({ input: 'x', kind: 'solana', chainId: 'solana', address: 'So1', at: NOW, isContract: true, holders: [], transfers: [], alsoOn: [], flags: [], answered: [], errors: {}, solana: solana as unknown as ExplorerReport['solana'] } as ExplorerReport);

const okPump = (score = 72): PumpScore => ({ score, band: 'elevated', parts: [], blocks: [], features: {} as PumpScore['features'] });
const okSafety = (verdict: SafetyResult['verdict'] = 'caution', gates: string[] = []): SafetyResult => ({ score: 60, verdict, gates, parts: [] });

describe('interpretVerification — EVM', () => {
  it('verified when contract source is published', () => {
    const v = interpretVerification(evmReport({ contract: { verified: true, name: 'Tok', sources: [], source: 'Etherscan' } }));
    expect(v).toMatchObject({ verified: true, chainKind: 'evm' });
  });
  it('not verified when source is not published', () => {
    expect(interpretVerification(evmReport({ contract: { verified: false, sources: [], source: 'Etherscan' } })).verified).toBe(false);
  });
  it('not verified when there is no contract code', () => {
    expect(interpretVerification(evmReport({ isContract: false })).verified).toBe(false);
  });
  it('proxy must also have a verified implementation', () => {
    const base = { contract: { verified: true, sources: [], source: 'Etherscan' }, proxy: { kind: 'EIP-1967', implementation: '0xdeadbeef00000000000000000000000000000000' } };
    expect(interpretVerification(evmReport(base)).verified).toBe(false);
    expect(interpretVerification(evmReport({ ...base, implSource: { verified: true, sources: [], source: 'Etherscan' } })).verified).toBe(true);
  });
});

describe('interpretVerification — Solana', () => {
  it('verified when mint & freeze authority are gone and no risky extension', () => {
    const v = interpretVerification(solReport({ mintAuthority: null, freezeAuthority: null, token2022: false, extensions: [] }));
    expect(v).toMatchObject({ verified: true, chainKind: 'solana' });
  });
  it('blocked by a live mint authority', () => {
    expect(interpretVerification(solReport({ mintAuthority: 'Mint111', freezeAuthority: null, token2022: false, extensions: [] })).verified).toBe(false);
  });
  it('blocked by a freeze authority', () => {
    expect(interpretVerification(solReport({ mintAuthority: null, freezeAuthority: 'Freeze1', token2022: false, extensions: [] })).verified).toBe(false);
  });
  it('blocked by a Token-2022 transfer hook', () => {
    expect(interpretVerification(solReport({ mintAuthority: null, freezeAuthority: null, token2022: true, extensions: [{ name: 'transferHook', detail: 'prog', risky: true }] })).verified).toBe(false);
  });
  it('a transfer fee alone does not block verification (handled as a tax gate)', () => {
    expect(interpretVerification(solReport({ mintAuthority: null, freezeAuthority: null, token2022: true, extensions: [{ name: 'transferFeeConfig', detail: '1.00%', risky: true }] })).verified).toBe(true);
  });
});

describe('evaluateGates', () => {
  const base = () => ({
    pair: pair(),
    config: { ...DEFAULT_CONFIG },
    verify: { verified: true, reason: 'ok', chainKind: 'evm' as const },
    pump: okPump(),
    safety: okSafety(),
    sellTest: 'PASS' as const,
    sellTestAvailable: true,
    sec: { lpLockedPct: 92, top10Pct: 18 } as { lpLockedPct?: number; top10Pct?: number },
    now: NOW,
  });

  it('passes when verified and every gate is met', () => {
    const g = evaluateGates(base());
    expect(g.pass).toBe(true);
    expect(g.verified).toBe(true);
    expect(g.failed).toEqual([]);
  });
  it('an unverified contract is never entered and is flagged', () => {
    const g = evaluateGates({ ...base(), verify: { verified: false, reason: 'no source', chainKind: 'evm' } });
    expect(g.pass).toBe(false);
    expect(g.skippedUnverified).toBe(true);
    expect(g.failed[0]).toMatch(/Unverified/);
  });
  it('rejects a pool older than the early window', () => {
    const g = evaluateGates({ ...base(), pair: pair({ createdAt: NOW - 20 * 3_600_000 }) });
    expect(g.pass).toBe(false);
    expect(g.failed.join(' ')).toMatch(/early window/);
  });
  it('rejects liquidity out of band', () => {
    expect(evaluateGates({ ...base(), pair: pair({ liquidityUsd: 1_000 }) }).pass).toBe(false);
    expect(evaluateGates({ ...base(), pair: pair({ liquidityUsd: 9_000_000 }) }).pass).toBe(false);
  });
  it('rejects a low pump score or a hard block', () => {
    expect(evaluateGates({ ...base(), pump: okPump(30) }).pass).toBe(false);
    expect(evaluateGates({ ...base(), pump: { ...okPump(), blocks: ['Honeypot flagged'] } }).pass).toBe(false);
  });
  it('rejects a dangerous deep-scan verdict', () => {
    expect(evaluateGates({ ...base(), safety: okSafety('danger', ['mint']) }).pass).toBe(false);
    expect(evaluateGates({ ...base(), safety: okSafety('honeypot') }).pass).toBe(false);
  });
  it('requires a PASS buy/sell test when available', () => {
    expect(evaluateGates({ ...base(), sellTest: 'FAIL' }).pass).toBe(false);
    expect(evaluateGates({ ...base(), sellTest: 'WARN' }).pass).toBe(false);
    expect(evaluateGates({ ...base(), sellTestAvailable: false, sellTest: undefined }).pass).toBe(false);
  });
  it('enforces LP lock floor and holder concentration cap', () => {
    expect(evaluateGates({ ...base(), sec: { lpLockedPct: 20, top10Pct: 18 } }).pass).toBe(false);
    expect(evaluateGates({ ...base(), sec: { lpLockedPct: 92, top10Pct: 70 } }).pass).toBe(false);
  });
  it('requires positive momentum', () => {
    const bearish = pair({ buys: { m5: 10, h1: 10, h6: 10, h24: 10 }, sells: { m5: 90, h1: 90, h6: 90, h24: 90 }, chg: { m5: -5, h1: -10, h6: -2, h24: -1 } });
    expect(evaluateGates({ ...base(), pair: bearish }).pass).toBe(false);
  });
});

describe('ranking helpers', () => {
  it('buyShare averages the buy fraction over the windows', () => {
    expect(buyShare(pair({ buys: { m5: 70, h1: 120, h6: 0, h24: 0 }, sells: { m5: 30, h1: 80, h6: 0, h24: 0 } }))).toBeCloseTo((0.7 + 0.6) / 2, 5);
  });
  it('earlyScore rewards fresher + stronger', () => {
    const fresh = earlyScore(pair({ createdAt: NOW - 600_000 }), 80, DEFAULT_CONFIG.maxAgeH, NOW);
    const old = earlyScore(pair({ createdAt: NOW - 5 * 3_600_000 }), 80, DEFAULT_CONFIG.maxAgeH, NOW);
    expect(fresh).toBeGreaterThan(old);
  });
  it('ageHours is NaN when creation is unknown', () => {
    expect(Number.isNaN(ageHours(pair({ createdAt: 0 }), NOW))).toBe(true);
  });
});

describe('proposal sizing & chains', () => {
  it('a real proposal never exceeds the trade per-trade limit', () => {
    const cfg: AutoConfig = { ...DEFAULT_CONFIG, perTradeUsd: 100, target: 'real' };
    expect(proposalUsd(cfg, { ...defaultLimits(), perTradeUsd: 50 })).toBe(50);
  });
  it('a paper proposal uses the configured size', () => {
    expect(proposalUsd({ ...DEFAULT_CONFIG, perTradeUsd: 100, target: 'paper' })).toBe(100);
  });
  it('real chains are intersected with the allowed trading chains', () => {
    const cfg: AutoConfig = { ...DEFAULT_CONFIG, chains: ['solana', 'ton'], target: 'real' };
    expect(effectiveChains(cfg, { ...defaultLimits(), chains: ['solana', 'ethereum'] })).toEqual(['solana']);
  });
});

describe('de-dupe, caps and persistence', () => {
  it('canPropose respects the cooldown and the daily cap', () => {
    const s = emptyState();
    s.config.cooldownMin = 60;
    s.config.maxPerDay = 2;
    const key = tokenKey('ethereum', '0xabc');
    expect(canPropose(s, key, NOW).ok).toBe(true);
    s.seen[key] = NOW;
    expect(canPropose(s, key, NOW + 10 * 60_000).ok).toBe(false); // within cooldown
    expect(canPropose(s, key, NOW + 61 * 60_000).ok).toBe(true); // past cooldown
    s.proposals = [prop(NOW), prop(NOW)];
    expect(dayCount(s, NOW)).toBe(2);
    expect(canPropose(s, tokenKey('ethereum', '0xother'), NOW).ok).toBe(false); // daily cap hit
  });
  it('recordSkip keeps one row per token (latest wins)', () => {
    const s = emptyState();
    recordSkip(s, { key: 'k', chainId: 'ethereum', address: '0x', symbol: 'A', at: 1, kind: 'gate', reason: 'old' });
    recordSkip(s, { key: 'k', chainId: 'ethereum', address: '0x', symbol: 'A', at: 2, kind: 'unverified', reason: 'new' });
    expect(s.skipped.length).toBe(1);
    expect(s.skipped[0].reason).toBe('new');
  });
  it('round-trips config and proposals through a KV store', () => {
    const store = new Map<string, string>();
    const kv: KV = { getItem: (k) => store.get(k) ?? null, setItem: (k, v) => void store.set(k, v) };
    const s = emptyState();
    s.config.armed = true;
    s.config.scanning = true;
    s.config.minPumpScore = 77;
    recordProposal(s, prop(NOW));
    saveState(s, kv);
    const back = loadState(kv);
    expect(back.config.minPumpScore).toBe(77);
    expect(back.config.armed).toBe(true); // armed persists
    expect(back.proposals.length).toBe(1);
  });
});

function prop(at: number) {
  return { key: `k${Math.random()}`, chainId: 'ethereum', address: '0x', symbol: 'A', at, mode: 'paper' as const, usd: 20, earlyScore: 50, reasons: [], note: 'paper-fill' };
}
function defaultLimits() {
  return { perTradeUsd: 50, dailyUsd: 200, maxSlippagePct: 3, maxImpactPct: 5, maxTaxPct: 10, chains: ['solana', 'ethereum', 'bsc', 'base'], deadlineMin: 10 };
}
