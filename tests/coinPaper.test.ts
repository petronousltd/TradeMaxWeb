import { describe, expect, it } from 'vitest';
import { avgEntry, buy, exitValue, impactPct, loadWallet, mark, newWallet, posKey, ruleHit, sell, setRules, summary, type Wallet } from '../src/coin/paperWallet';

const TOK = { chainId: 'bsc', address: '0xAbC0000000000000000000000000000000000001', symbol: 'TST' };
const K = posKey(TOK.chainId, TOK.address);
const ok = (r: ReturnType<typeof buy>): Wallet => {
  if (!r.ok) throw new Error(r.error);
  return r.wallet;
};

describe('paper wallet', () => {
  it('starts at $10,000 by default and validates the start', () => {
    expect(newWallet().cash).toBe(10_000);
    expect(newWallet(500).start).toBe(500);
    expect(newWallet(-1).start).toBe(10_000);
  });

  it('impact ≈ size / (liquidity / 2), capped', () => {
    expect(impactPct(1000, 200_000)).toBeCloseTo(1, 10);
    expect(impactPct(1e9, 1000)).toBe(99);
    expect(impactPct(10, 0)).toBe(99);
  });

  it('buys with impact, LP fee and buy tax; tracks average entry', () => {
    const w0 = newWallet(10_000, 0);
    const r = buy(w0, TOK, 1000, { price: 1, liquidityUsd: 200_000 }, { feePct: 0.3, taxPct: 5 }, 1);
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    // 1000 × 0.997 / 1.01 × 0.95
    expect(r.trade.qty).toBeCloseTo((1000 * 0.997 * 0.95) / 1.01, 6);
    expect(r.wallet.cash).toBe(9000);
    const p = r.wallet.positions[K];
    expect(avgEntry(p)).toBeCloseTo(1000 / r.trade.qty, 10);
    const w2 = ok(buy(r.wallet, TOK, 1000, { price: 2, liquidityUsd: 200_000 }, { feePct: 0, taxPct: 0 }, 2));
    expect(w2.positions[K].cost).toBe(2000);
    expect(w2.positions[K].peak).toBe(2);
    expect(w2.history).toHaveLength(2);
  });

  it('rejects bad buys', () => {
    const w = newWallet(100);
    expect(buy(w, TOK, 200, { price: 1, liquidityUsd: 1e6 }).ok).toBe(false);
    expect(buy(w, TOK, 0, { price: 1, liquidityUsd: 1e6 }).ok).toBe(false);
    expect(buy(w, TOK, 50, { price: 0, liquidityUsd: 1e6 }).ok).toBe(false);
    expect(buy(w, TOK, 50, { price: 1, liquidityUsd: 1e6 }, { taxPct: 100 }).ok).toBe(false);
  });

  it('sells partially and fully with realized P/L', () => {
    let w = ok(buy(newWallet(10_000), TOK, 1000, { price: 1, liquidityUsd: 1e12 }, { feePct: 0, taxPct: 0 }));
    const half = sell(w, K, 0.5, { price: 2, liquidityUsd: 1e12 }, { feePct: 0, taxPct: 0 });
    expect(half.ok).toBe(true);
    if (!half.ok) return;
    expect(half.trade.usd).toBeCloseTo(1000, 3);
    expect(half.trade.pnl).toBeCloseTo(500, 3);
    w = half.wallet;
    expect(w.positions[K].qty).toBeCloseTo(500, 3);
    expect(w.positions[K].cost).toBeCloseTo(500, 3);
    const all = sell(w, K, 1, { price: 1, liquidityUsd: 1e12 }, { feePct: 0, taxPct: 10 });
    if (!all.ok) throw new Error();
    expect(all.trade.usd).toBeCloseTo(450, 3);
    expect(all.wallet.positions[K]).toBeUndefined();
    expect(all.wallet.realized).toBeCloseTo(450, 3);
    expect(all.wallet.cash).toBeCloseTo(10_450, 3);
  });

  it('a token the sell test says cannot be sold fills at $0', () => {
    const w = ok(buy(newWallet(), TOK, 100, { price: 1, liquidityUsd: 1e9 }));
    const r = sell(w, K, 1, { price: 1, liquidityUsd: 1e9 }, { cannotSell: true });
    if (!r.ok) throw new Error();
    expect(r.trade.usd).toBe(0);
    expect(r.trade.pnl).toBeCloseTo(-100, 6);
    expect(r.trade.reason).toMatch(/cannot sell/);
    expect(exitValue(w.positions[K], { cannotSell: true })).toBe(0);
  });

  it('summary marks positions at the last price', () => {
    let w = ok(buy(newWallet(1000), TOK, 500, { price: 1, liquidityUsd: 1e12 }, { feePct: 0 }));
    w = { ...w, positions: { [K]: mark(w.positions[K], { price: 1.5, liquidityUsd: 1e12 }) } };
    const s = summary(w);
    expect(s.positionsValue).toBeCloseTo(750, 3);
    expect(s.equity).toBeCloseTo(1250, 3);
    expect(s.unrealized).toBeCloseTo(250, 3);
    expect(s.returnPct).toBeCloseTo(25, 3);
  });

  it('auto-rules: take-profit, stop-loss, trailing, time stop', () => {
    let w = ok(buy(newWallet(), TOK, 100, { price: 1, liquidityUsd: 1e12 }, { feePct: 0 }, 0));
    w = setRules(w, K, { tp: 50, sl: 20, trail: 10, timeMin: 60 });
    const p = w.positions[K];
    expect(ruleHit(mark(p, { price: 1.05, liquidityUsd: 1e12 }), 1000)).toBeUndefined();
    expect(ruleHit(mark(p, { price: 1.6, liquidityUsd: 1e12 }), 1000)).toMatch(/Take profit/);
    expect(ruleHit(mark(p, { price: 0.75, liquidityUsd: 1e12 }), 1000)).toMatch(/Stop loss/);
    const peaked = mark(mark(p, { price: 1.4, liquidityUsd: 1e12 }), { price: 1.2, liquidityUsd: 1e12 });
    expect(peaked.peak).toBe(1.4);
    expect(ruleHit(peaked, 1000)).toMatch(/Trailing/);
    expect(ruleHit(mark(p, { price: 1.01, liquidityUsd: 1e12 }), 61 * 60_000)).toMatch(/Time stop/);
    expect(setRules(w, K, { tp: -1, sl: Number.NaN }).positions[K].rules).toEqual({});
  });

  it('round-trips through JSON and survives garbage', () => {
    const w = ok(buy(newWallet(), TOK, 100, { price: 1, liquidityUsd: 1e9 }));
    const back = loadWallet(JSON.stringify(w));
    expect(back.positions[K].qty).toBeCloseTo(w.positions[K].qty, 10);
    expect(back.history).toHaveLength(1);
    expect(loadWallet('{oops').cash).toBe(10_000);
    expect(loadWallet(null).cash).toBe(10_000);
    expect(loadWallet(JSON.stringify({ cash: 5, start: 5, positions: { x: { qty: -1, address: 'a' } } })).positions).toEqual({});
  });
});
