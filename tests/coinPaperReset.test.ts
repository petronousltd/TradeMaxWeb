import { describe, expect, it } from 'vitest';
import { buy, DEFAULT_START, posKey, resetWallet, type Wallet } from '../src/coin/paperWallet';

const TOK = { chainId: 'bsc', address: '0xAbC0000000000000000000000000000000000001', symbol: 'TST' };

/** A wallet with one open position and some history, to prove reset clears them. */
function usedWallet(): Wallet {
  const r = buy({ start: DEFAULT_START, cash: DEFAULT_START, realized: 123, positions: {}, history: [], created: 0 }, TOK, 500, { price: 1, liquidityUsd: 200_000 }, {}, 1);
  if (!r.ok) throw new Error(r.error);
  return r.wallet;
}

describe('resetWallet', () => {
  it('sets cash and start to the chosen amount', () => {
    const w = resetWallet(2500);
    expect(w.start).toBe(2500);
    expect(w.cash).toBe(2500);
  });

  it('clears open positions, history and realized P/L', () => {
    const used = usedWallet();
    expect(Object.keys(used.positions)).toContain(posKey(TOK.chainId, TOK.address));
    expect(used.history.length).toBeGreaterThan(0);
    const w = resetWallet(10_000);
    expect(Object.keys(w.positions)).toHaveLength(0);
    expect(w.history).toHaveLength(0);
    expect(w.realized).toBe(0);
  });

  it('rejects a non-positive or non-finite starting balance', () => {
    expect(() => resetWallet(0)).toThrow();
    expect(() => resetWallet(-100)).toThrow();
    expect(() => resetWallet(Number.NaN)).toThrow();
    expect(() => resetWallet(Number.POSITIVE_INFINITY)).toThrow();
  });

  it('accepts a custom timestamp for the created field', () => {
    expect(resetWallet(1000, 42).created).toBe(42);
  });
});
