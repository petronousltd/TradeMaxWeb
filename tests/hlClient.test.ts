import { beforeEach, describe, expect, it } from 'vitest';
import { buildOrder, checkOrder, closeAction, DEFAULT_SETTINGS, estLiqPx, parseAccount, roundPx, roundSz, withdraw, type Ctx, type Ticket } from '../src/perps/hlClient';

const meta = { index: 3, name: 'BTC', szDecimals: 5, maxLeverage: 40 };
const t = (o: Partial<Ticket> = {}): Ticket => ({ coin: 'BTC', isLong: true, usd: 50, lev: 2, kind: 'market', slip: 0.01, reduceOnly: false, ...o });
const ctx = (o: Partial<Ctx> = {}): Ctx => ({ net: 'testnet', settings: { ...DEFAULT_SETTINGS, agents: {} }, meta, mid: 50_000, status: 'eligible', ...o });

describe('Hyperliquid order maths', () => {
  it('rounds prices to 5 significant figures and 6 − szDecimals decimals', () => {
    expect(roundPx(50123.456, 5)).toBe(50123);
    expect(roundPx(1.234567, 2)).toBe(1.2346);
    expect(roundPx(0.0123456, 0)).toBe(0.012346);
    expect(roundPx(0.00012345678, 0)).toBe(0.000123);
    expect(roundPx(123456, 5)).toBe(123456);
  });
  it('rounds sizes down to the step', () => {
    expect(roundSz(0.0009999, 5)).toBe(0.00099);
    expect(roundSz(12.349, 2)).toBe(12.34);
  });
  it('estimates the liquidation price', () => {
    expect(estLiqPx(100, true, 10, 20)).toBeCloseTo(92.5);
    expect(estLiqPx(100, false, 10, 20)).toBeCloseTo(107.5);
  });
});

describe('order safety rails', () => {
  it('testnet: size and leverage limits only', () => {
    expect(checkOrder(t(), ctx())).toEqual([]);
    expect(checkOrder(t({ usd: 500 }), ctx()).join()).toMatch(/above your limit/);
    expect(checkOrder(t({ lev: 10 }), ctx()).join()).toMatch(/outside 1–3/);
    expect(checkOrder(t({ kind: 'limit' }), ctx()).join()).toMatch(/limit price/);
    expect(checkOrder(t({ usd: 0.0001 }), ctx()).join()).toMatch(/smallest step/);
  });
  it('mainnet: must be armed and the market must pass the checks, except to close', () => {
    const live = ctx({ net: 'mainnet' });
    expect(checkOrder(t(), live).join()).toMatch(/not armed/);
    const armed = ctx({ net: 'mainnet', settings: { ...DEFAULT_SETTINGS, agents: {}, armedMainnet: true } });
    expect(checkOrder(t(), armed)).toEqual([]);
    expect(checkOrder(t(), { ...armed, status: 'suspended' }).join()).toMatch(/only closing orders/);
    expect(checkOrder(t({ reduceOnly: true, usd: 10_000, lev: 1 }), { ...armed, status: 'suspended' })).toEqual([]);
  });
});

describe('order building', () => {
  it('market buy = IOC above mid; TP / SL are reduce-only triggers grouped normalTpsl', () => {
    const { action, sz, px } = buildOrder(t({ tpPct: 10, slPct: 5 }), meta, 50_000);
    expect(sz).toBe(0.001);
    expect(px).toBe(50500);
    const a = action as { orders: Array<{ a: number; b: boolean; p: string; s: string; r: boolean; t: Record<string, unknown> }>; grouping: string };
    expect(a.grouping).toBe('normalTpsl');
    expect(a.orders[0]).toMatchObject({ a: 3, b: true, p: '50500', s: '0.001', r: false, t: { limit: { tif: 'Ioc' } } });
    expect(a.orders[1]).toMatchObject({ b: false, r: true, t: { trigger: { tpsl: 'tp', triggerPx: '55000', isMarket: true } } });
    expect(a.orders[2]).toMatchObject({ b: false, r: true, t: { trigger: { tpsl: 'sl', triggerPx: '47500', isMarket: true } } });
  });
  it('short limit order, and closing a short buys back reduce-only', () => {
    const { action } = buildOrder(t({ isLong: false, kind: 'limit', limitPx: 51_000 }), meta, 50_000);
    expect((action as { orders: Array<{ b: boolean; t: unknown }>; grouping: string }).orders[0]).toMatchObject({ b: false, t: { limit: { tif: 'Gtc' } } });
    const c = closeAction({ coin: 'BTC', szi: -0.002, entryPx: 50_000, positionValue: 100, unrealizedPnl: 0, liquidationPx: null, leverage: 2, leverageType: 'isolated', marginUsed: 50 }, meta, 50_000) as { orders: Array<{ b: boolean; r: boolean; s: string; p: string }> };
    expect(c.orders[0]).toMatchObject({ b: true, r: true, s: '0.002', p: '50500' });
  });
});

describe('account and withdrawals', () => {
  it('parses clearinghouseState; withdrawable comes from the exchange, not from P/L', () => {
    const a = parseAccount({
      marginSummary: { accountValue: '120.5', totalMarginUsed: '25' },
      withdrawable: '95.5',
      assetPositions: [
        { position: { coin: 'BTC', szi: '0.001', entryPx: '50000', positionValue: '51', unrealizedPnl: '1', liquidationPx: '26000', leverage: { type: 'isolated', value: 2 }, marginUsed: '25' } },
        { position: { coin: 'ETH', szi: '0', entryPx: '0', positionValue: '0', unrealizedPnl: '0', liquidationPx: null, leverage: { type: 'cross', value: 1 }, marginUsed: '0' } },
      ],
    });
    expect(a).toMatchObject({ accountValue: 120.5, withdrawable: 95.5, marginUsed: 25 });
    expect(a.positions.map((p) => p.coin)).toEqual(['BTC']);
  });

  let calls: unknown[] = [];
  beforeEach(() => (calls = []));
  it('refuses to withdraw more than the verified withdrawable balance (wallet is never asked)', async () => {
    const provider = { request: async (a: unknown) => (calls.push(a), '0x1') };
    await expect(withdraw('testnet', provider, '0xabc', 100, 95.5)).rejects.toThrow(/only \$95.50 is withdrawable/);
    await expect(withdraw('testnet', provider, '0xabc', 0, 95.5)).rejects.toThrow(/above 0/);
    expect(calls).toEqual([]);
  });
});
