import { describe, expect, it } from 'vitest';
import * as R from '../src/coin/tradeRules';
import * as S from '../src/coin/swap';
import { bestPairs, isBurnAddress, parseGoPlusEvm, type TokenPair } from '../src/coin/parsers';

// Regression tests for the Coin-tab logic audit fixes.

describe('checkLimits: a sell can always exit', () => {
  const limits = { ...R.DEFAULT_LIMITS, chains: ['solana'] };
  const t = (o: Partial<R.TradeCheck> = {}): R.TradeCheck => ({ side: 'sell', chainId: 'ethereum', usd: 9_999, slippagePct: 1, impactPct: 1, taxPct: 0, ...o });

  it('does not block a sell when disarmed or on a now-disallowed chain', () => {
    // Disarmed + chain not in the allowed list + huge size: a protective exit must still be allowed.
    const r = R.checkLimits(t(), { armed: false, limits, log: [] });
    expect(r).toEqual([]);
  });

  it('still blocks a BUY when disarmed and on a disallowed chain', () => {
    const r = R.checkLimits(t({ side: 'buy' }), { armed: false, limits, log: [] }).join('\n');
    expect(r).toMatch(/off/); // not armed
    expect(r).toMatch(/allowed chains/); // chain gate
  });

  it('a sell still surfaces slippage / impact / tax as overridable reasons', () => {
    const r = R.checkLimits(t({ impactPct: 999 }), { armed: false, limits, log: [] });
    expect(r).toHaveLength(1);
    expect(R.SELL_OVERRIDABLE.test(r[0])).toBe(true);
  });
});

describe('evmPlan: no zero-slippage swaps', () => {
  const TOKEN = '0x1111111111111111111111111111111111111111';
  const OWNER = '0x2222222222222222222222222222222222222222';
  const q = (minOut: bigint): S.Quote => ({ chainId: 'ethereum', side: 'buy', token: TOKEN, amountIn: 10n ** 18n, amountOut: 1000n, minOut, impactPct: 1, slippagePct: 1, taxPct: 0, route: 'test', at: Date.now() });

  it('refuses to build a swap whose minimum-out is zero', () => {
    expect(() => S.evmPlan(q(0n), OWNER, 5)).toThrow(/slippage|minimum/i);
  });

  it('builds a plan when minimum-out is positive', () => {
    expect(S.evmPlan(q(900n), OWNER, 5).swap.to).toBeTruthy();
  });
});

describe('parseGoPlusEvm: ownership renounce', () => {
  const gp = (owner: string) => ({ code: 1, result: { '0xabc': { owner_address: owner, is_honeypot: '0' } } });

  it('an empty / unreported owner is unknown, not renounced', () => {
    expect(parseGoPlusEvm(gp(''))!.ownerRenounced).toBeUndefined();
  });
  it('an explicit zero / dead owner is renounced; a live owner is not', () => {
    expect(parseGoPlusEvm(gp('0x0000000000000000000000000000000000000000'))!.ownerRenounced).toBe(true);
    expect(parseGoPlusEvm(gp('0x1111111111111111111111111111111111111111'))!.ownerRenounced).toBe(false);
  });
});

describe('isBurnAddress: prefix dead', () => {
  it('matches 0xdead… prefix burns as well as the zero and suffix-dead addresses', () => {
    expect(isBurnAddress('0xdead000000000000000042069420694206942069')).toBe(true);
    expect(isBurnAddress('0x000000000000000000000000000000000000dEaD')).toBe(true);
    expect(isBurnAddress('0x0000000000000000000000000000000000000000')).toBe(true);
    expect(isBurnAddress('0x1111111111111111111111111111111111111111')).toBe(false);
  });
});

describe('bestPairs: keep the deeper pair but never lose a boost', () => {
  const P = (o: Partial<TokenPair>): TokenPair => ({ chainId: 'ethereum', address: '0xtoken', pairAddress: '0xp', liquidityUsd: 0, boosts: 0, ...o }) as unknown as TokenPair;

  it('carries a boost from the shallower pair onto the kept deeper pair', () => {
    const out = bestPairs([P({ pairAddress: '0xdeep', liquidityUsd: 1_000_000, boosts: 0 }), P({ pairAddress: '0xshallow', liquidityUsd: 1_000, boosts: 7 })]);
    expect(out).toHaveLength(1);
    expect(out[0].pairAddress).toBe('0xdeep'); // deeper pair kept
    expect(out[0].boosts).toBe(7); // but the boost is not lost
  });
});
