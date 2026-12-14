import { describe, expect, it } from 'vitest';
import * as R from '../src/coin/tradeRules';

const H = 3600_000;
function pos(over: Partial<R.Position> = {}): R.Position {
  return {
    id: 'p1',
    chainId: 'solana',
    address: 'Mint',
    symbol: 'PEPE',
    owner: 'Owner',
    decimals: 6,
    qtyRaw: '1000000000',
    soldRaw: '0',
    entryUsd: 1,
    costUsd: 1000,
    openedAt: 0,
    highUsd: 1,
    highLiqUsd: 100_000,
    rules: R.cloneRules(R.DEFAULT_RULES),
    done: [],
    status: 'open',
    origin: 'trade',
    ...over,
  };
}
const snap = (priceUsd: number, liquidityUsd = 100_000, now = H) => ({ priceUsd, liquidityUsd, now });
const run = (p: R.Position, s: R.Snap) => (R.trackHighs(p, s), R.evaluate(p, s));

describe('rule engine', () => {
  it('nothing in the quiet zone', () => {
    expect(run(pos(), snap(1.2))).toBeUndefined();
  });
  it('take-profit ladder step by step', () => {
    const p = pos();
    const a = run(p, snap(2.1))!;
    expect(a).toMatchObject({ kind: 'tp', keys: ['tp0'], sellPct: 50 });
    p.done.push('tp0');
    p.soldRaw = '500000000';
    expect(run(p, snap(2.5))).toBeUndefined();
    expect(run(p, snap(3.2))).toMatchObject({ keys: ['tp1'], sellPct: 25 });
  });
  it('merges steps reached in one jump', () => {
    expect(run(pos({ rules: { tp: R.DEFAULT_RULES.tp } }), snap(3.5))).toMatchObject({ keys: ['tp0', 'tp1'], sellPct: 75 });
  });
  it('caps the sell at what is left', () => {
    expect(run(pos({ soldRaw: '800000000' }), snap(2.2))?.sellPct).toBeCloseTo(20, 5);
    expect(run(pos({ soldRaw: '1000000000' }), snap(5))).toBeUndefined();
  });
  it('stop-loss sells the rest', () => {
    expect(run(pos({ soldRaw: '500000000', done: ['tp0'] }), snap(0.6))).toMatchObject({ kind: 'sl', sellPct: 50 });
    expect(run(pos(), snap(0.7))).toBeUndefined();
  });
  it('trailing stop arms at the activation multiple', () => {
    const p = pos({ rules: { tp: [], trail: { activateMult: 1.5, dropPct: 25 } } });
    expect(run(p, snap(1.4))).toBeUndefined();
    expect(run(p, snap(1.1))).toBeUndefined(); // never armed
    expect(run(p, snap(2))).toBeUndefined();
    expect(p.highUsd).toBe(2);
    expect(run(p, snap(1.6))).toBeUndefined(); // 20 % off the high
    expect(run(p, snap(1.45))?.kind).toBe('trail');
  });
  it('time stop only when still below the minimum multiple', () => {
    const p = pos({ rules: { tp: [], timeStop: { hours: 48, minMult: 1.1 } } });
    expect(run(p, snap(1, 1e5, 47 * H))).toBeUndefined();
    expect(run(p, snap(1, 1e5, 49 * H))?.kind).toBe('time');
    expect(run(p, snap(1.2, 1e5, 49 * H))).toBeUndefined();
  });
  it('rug guard wins over everything and measures from the liquidity peak', () => {
    const p = pos();
    run(p, snap(1.5, 300_000));
    expect(p.highLiqUsd).toBe(300_000);
    expect(run(p, snap(2.5, 200_000))?.kind).toBe('tp');
    expect(run(p, snap(2.5, 150_000))).toMatchObject({ kind: 'rug', sellPct: 100 });
  });
  it('done rules do not fire again; closed positions never fire', () => {
    expect(run(pos({ done: ['sl'] }), snap(0.1))?.kind).not.toBe('sl');
    expect(run(pos({ status: 'closed' }), snap(10))).toBeUndefined();
  });
  it('sell amounts', () => {
    const p = pos({ soldRaw: '700000000' });
    expect(R.sellAmount(p, 50)).toBe(300000000n);
    expect(R.sellAmount(pos(), 25)).toBe(250000000n);
    expect(R.sellAmount(pos(), 25, 100n)).toBe(100n);
    expect(R.remainingPct(p)).toBeCloseTo(30, 5);
  });
  it('pending ids', () => {
    expect(R.pendingId('p1', ['tp0', 'tp1'])).toBe('p1:tp0+tp1');
  });
});

describe('rule validation', () => {
  it('accepts the defaults', () => {
    expect(R.validateRules(R.DEFAULT_RULES)).toEqual([]);
  });
  it('flags bad ladders and stops', () => {
    expect(R.validateRules({ tp: [{ mult: 0.5, pct: 50 }] })[0]).toMatch(/above 1/);
    expect(R.validateRules({ tp: [{ mult: 3, pct: 50 }, { mult: 2, pct: 10 }] }).join()).toMatch(/rise/);
    expect(R.validateRules({ tp: [{ mult: 2, pct: 80 }, { mult: 3, pct: 40 }] }).join()).toMatch(/at most 100/);
    expect(R.validateRules({ tp: [], stopLossPct: 120 }).join()).toMatch(/Stop-loss/);
    expect(R.validateRules({ tp: [], rug: { liqDropPct: 0 } }).join()).toMatch(/Rug/);
  });
});

describe('limits and guard', () => {
  const base = { armed: true, limits: { ...R.DEFAULT_LIMITS }, log: [] as R.LogEntry[] };
  const t = (o: Partial<R.TradeCheck> = {}): R.TradeCheck => ({ side: 'buy', chainId: 'solana', usd: 20, slippagePct: 1, impactPct: 1, taxPct: 0, ...o });
  it('passes within limits', () => {
    expect(R.checkLimits(t(), base)).toEqual([]);
  });
  it('refuses when not armed (off by default)', () => {
    expect(R.emptyState().armed).toBe(false);
    expect(R.checkLimits(t(), { ...base, armed: false })[0]).toMatch(/off/);
  });
  it('per-trade, slippage, impact, tax, chain', () => {
    const r = R.checkLimits(t({ usd: 80, slippagePct: 5, impactPct: 9, taxPct: 20, chainId: 'avalanche' }), base).join('\n');
    for (const w of ['per-trade', 'Slippage', 'impact', 'tax', 'allowed chains']) expect(r).toContain(w);
  });
  it('daily max counts the last 24 h of buys only', () => {
    const now = 10 * 86_400_000;
    const log = [
      { at: now - H, side: 'buy', usd: 150, status: 'confirmed' },
      { at: now - 2 * H, side: 'buy', usd: 100, status: 'failed' },
      { at: now - 30 * H, side: 'buy', usd: 100, status: 'confirmed' },
      { at: now - H, side: 'sell', usd: 500, status: 'confirmed' },
    ] as R.LogEntry[];
    expect(R.spent24h(log, now)).toBe(150);
    expect(R.checkLimits(t({ usd: 40 }), { ...base, log }, now)).toEqual([]);
    expect(R.checkLimits(t({ usd: 60 }), { ...base, log }, now).join()).toMatch(/Daily/);
  });
  it('sells skip spend limits; impact / tax on sells are overridable', () => {
    const r = R.checkLimits(t({ side: 'sell', usd: 10_000, impactPct: 30 }), base);
    expect(r).toHaveLength(1);
    expect(R.SELL_OVERRIDABLE.test(r[0])).toBe(true);
    expect(R.SELL_OVERRIDABLE.test('Real trading is off — arm it')).toBe(false);
  });
  it('pre-trade guard', () => {
    expect(R.guardBuy({ verdict: 'safe', sellTest: 'PASS', sellTestAvailable: true })).toEqual([]);
    expect(R.guardBuy({ verdict: 'honeypot', sellTest: 'PASS', sellTestAvailable: true })[0]).toMatch(/honeypot/);
    expect(R.guardBuy({ verdict: 'danger', sellTestAvailable: false })[0]).toMatch(/danger/);
    expect(R.guardBuy({ verdict: 'safe', cannotSell: true, sellTestAvailable: false })[0]).toMatch(/selling/);
    expect(R.guardBuy({ verdict: 'caution', sellTest: 'WARN', sellTestAvailable: true })[0]).toMatch(/PASS required/);
    expect(R.guardBuy({ sellTestAvailable: false })[0]).toMatch(/Deep scan not available/);
  });
});

describe('storage', () => {
  const kv = () => {
    const m = new Map<string, string>();
    return { getItem: (k: string) => m.get(k) ?? null, setItem: (k: string, v: string) => void m.set(k, v), m };
  };
  it('round-trips and never contains secrets fields', () => {
    const k = kv();
    const s = R.emptyState();
    s.positions.push(pos());
    s.armed = true;
    R.saveState(s, k);
    const back = R.loadState(k);
    expect(back.positions[0].symbol).toBe('PEPE');
    expect(back.armed).toBe(true);
    expect(k.m.get(R.TRADE_KEY)).not.toMatch(/privateKey|seed|mnemonic/i);
  });
  it('bad JSON → defaults, disarmed', () => {
    const k = kv();
    k.setItem(R.TRADE_KEY, '{oops');
    expect(R.loadState(k)).toMatchObject({ armed: false, positions: [] });
    k.setItem(R.TRADE_KEY, JSON.stringify({ armed: 'yes', limits: { perTradeUsd: 5 } }));
    const s = R.loadState(k);
    expect(s.armed).toBe(false);
    expect(s.limits.perTradeUsd).toBe(5);
    expect(s.limits.maxTaxPct).toBe(R.DEFAULT_LIMITS.maxTaxPct);
  });
  it('the key is mirrored to the server alert engine (not in the sync exclude list)', async () => {
    const { syncable } = await import('../src/web/stateSync');
    expect(syncable(R.TRADE_KEY)).toBe(true);
  });
});

describe('messages', () => {
  it('alert says approval is needed and gives P/L', () => {
    const p = pos();
    const m = R.alertMessage(p, { keys: ['sl'], kind: 'sl', sellPct: 100, reason: 'Stop-loss: x' }, snap(0.6), 'Solana');
    expect(m.title).toMatch(/stop-loss — approval needed/);
    expect(m.body).toContain('P/L -40.0 %');
    expect(m.body).toContain('Nothing was sold');
    expect(m.body).toContain('Mint');
  });
  it('CSV escapes quotes', () => {
    const csv = R.csvOf([{ at: 0, chainId: 'bsc', side: 'buy', symbol: 'A"B', address: '0x1', wallet: '0x2', tx: '0xabc', status: 'confirmed', inText: '1 BNB', outText: '2 A' }], (c, t) => `https://x/${c}/${t}`);
    expect(csv.split('\n')[1]).toContain('"A""B"');
    expect(csv).toContain('https://x/bsc/0xabc');
  });
  it('price formatting', () => {
    expect(R.fmtUsdPx(1234.5)).toBe('$1,234.5');
    expect(R.fmtUsdPx(0.00001234)).toMatch(/^\$0\.0000123/);
  });
});

describe('trade-done event (journal contract)', () => {
  it('builds a real sell with realized P/L and emits it', () => {
    const d = R.realTradeDetail({ side: 'sell', chainId: 'base', address: '0xT', symbol: 'TOK', qty: 100, usd: 300, feesUsd: 2, taxPct: 1, slippagePct: 2, txHash: '0xhash', ts: 5, reason: R.reasonOf({ kind: 'tp', keys: ['tp0'] }, R.DEFAULT_RULES), positionId: 'p1', entryUsd: 1 });
    expect(d).toMatchObject({ id: '0xhash', mode: 'real', side: 'sell', priceUsd: 3, qty: 100, usd: 300, txHash: '0xhash', reason: 'take-profit 2x', positionId: 'p1', realizedPnlUsd: 198 });
    const t = new EventTarget();
    let got: unknown;
    t.addEventListener('trademax:coin-trade-done', (e) => (got = (e as CustomEvent).detail));
    R.emitCoinTrade(d, t);
    expect(got).toEqual(d);
  });
  it('buys default to manual, no realized P/L', () => {
    const d = R.realTradeDetail({ side: 'buy', chainId: 'solana', address: 'M', symbol: 'X', qty: 0, usd: 10, txHash: 's', ts: 1, entryUsd: 1 });
    expect(d.reason).toBe('manual');
    expect(d.priceUsd).toBe(0);
    expect(d.realizedPnlUsd).toBeUndefined();
  });
  it('reason names', () => {
    expect(R.reasonOf({ kind: 'tp', keys: ['tp0', 'tp1'] }, R.DEFAULT_RULES)).toBe('take-profit 2x+3x');
    expect(['sl', 'trail', 'time', 'rug'].map((k) => R.reasonOf({ kind: k as R.RuleKind, keys: [k] }))).toEqual(['stop-loss', 'trailing', 'time stop', 'rug guard']);
  });
});
