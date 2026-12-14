import { afterEach, describe, expect, it } from 'vitest';
import { buy, emitCoinTrade, newWallet, paperTradeDetail, posKey, sell, type CoinTradeDetail } from '../src/coin/paperWallet';

const TOK = { chainId: 'base', address: '0xAbC0000000000000000000000000000000000002', symbol: 'TST', pairAddress: '0xpair' };
const K = posKey(TOK.chainId, TOK.address);
const had = 'document' in globalThis;
afterEach(() => {
  if (!had) delete (globalThis as { document?: unknown }).document;
});

describe("'trademax:coin-trade-done' for paper fills", () => {
  it('fires with mode paper for a buy and a sell, with the shared shape', () => {
    const doc = new EventTarget();
    if (!had) (globalThis as { document?: unknown }).document = doc;
    const target = had ? document : doc;
    const got: CoinTradeDetail[] = [];
    const on = (e: Event) => got.push((e as CustomEvent).detail as CoinTradeDetail);
    target.addEventListener('trademax:coin-trade-done', on);
    const b = buy(newWallet(), TOK, 100, { price: 1, liquidityUsd: 1e6 }, { feePct: 0.3, taxPct: 2 }, 1000);
    if (!b.ok) throw new Error(b.error);
    emitCoinTrade(paperTradeDetail(b.trade, TOK.pairAddress));
    const s = sell(b.wallet, K, 1, { price: 1.5, liquidityUsd: 1e6 }, { feePct: 0.3 }, 2000, 'Auto: Take profit +50% (at 50.0%)');
    if (!s.ok) throw new Error(s.error);
    emitCoinTrade(paperTradeDetail(s.trade, TOK.pairAddress));
    target.removeEventListener('trademax:coin-trade-done', on);

    expect(got).toHaveLength(2);
    const [bd, sd] = got;
    expect(bd).toMatchObject({ mode: 'paper', side: 'buy', chainId: 'base', address: TOK.address, symbol: 'TST', pairAddress: '0xpair', usd: 100, taxPct: 2, ts: 1000, reason: 'manual', positionId: K });
    expect(bd.id).toMatch(/^paper-/);
    expect(bd.priceUsd).toBeCloseTo(100 / bd.qty, 10);
    expect(bd.feesUsd).toBeCloseTo(0.3, 10);
    expect(bd.realizedPnlUsd).toBeUndefined();
    expect(sd).toMatchObject({ mode: 'paper', side: 'sell', ts: 2000, reason: 'Take profit +50% (at 50.0%)' });
    expect(sd.id).not.toBe(bd.id);
    expect(sd.realizedPnlUsd).toBeCloseTo(s.trade.pnl!, 10);
    expect(sd.slippagePct).toBeGreaterThan(0);
  });

  it('is a no-op without a DOM', () => {
    if (had) return;
    expect(() => emitCoinTrade({ id: 'x', mode: 'paper', side: 'buy', chainId: 'c', address: 'a', symbol: 's', priceUsd: 1, qty: 1, usd: 1, ts: 0 })).not.toThrow();
  });
});
