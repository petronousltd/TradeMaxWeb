import { describe, expect, it } from 'vitest';
import { okxSwapId, parseBinanceLiq, parseBybitLiq, parseOkxLiq } from '../src/positioning/liquidations';

describe('multi-venue liquidations', () => {
  it('Binance forceOrder: S is the forced ORDER side (SELL closes a long)', () => {
    const msg = { stream: '!forceOrder@arr', data: { e: 'forceOrder', o: { s: 'BTCUSDT', S: 'SELL', q: '0.5', p: '60000', ap: '60010', z: '0.5', T: 1 } } };
    expect(parseBinanceLiq(msg, 'BTCUSDT')).toMatchObject({ venue: 'binance', liquidated: 'longs', price: 60010, qty: 0.5, usd: 30005 });
    expect(parseBinanceLiq(msg, 'ETHUSDT')).toBeUndefined();
  });

  it('Bybit allLiquidation: S is the POSITION side ("Buy" = a long was liquidated)', () => {
    const msg = { topic: 'allLiquidation.BTCUSDT', type: 'snapshot', ts: 2, data: [{ T: 2, s: 'BTCUSDT', S: 'Buy', v: '0.2', p: '61000' }, { T: 3, s: 'BTCUSDT', S: 'Sell', v: '1', p: '61500' }] };
    const r = parseBybitLiq(msg, 'BTCUSDT');
    expect(r.map((l) => [l.venue, l.liquidated, l.usd])).toEqual([
      ['bybit', 'longs', 12200],
      ['bybit', 'shorts', 61500],
    ]);
    expect(parseBybitLiq(msg, 'ETHUSDT')).toEqual([]);
  });

  it('OKX liquidation-orders (recorded live 2026-10-31): posSide + contracts × ctVal, filtered by instId', () => {
    const rec = { arg: { channel: 'liquidation-orders', instType: 'SWAP' }, data: [{ details: [{ bkLoss: '0', bkPx: '0.001528', ccy: '', posSide: 'long', side: 'sell', sz: '18353', ts: '1793475959314' }], instFamily: 'RSR-USDT', instId: 'RSR-USDT-SWAP', instType: 'SWAP', uly: 'RSR-USDT' }] };
    const [l] = parseOkxLiq(rec, 'RSR-USDT-SWAP', 10);
    expect(l).toMatchObject({ venue: 'okx', liquidated: 'longs', price: 0.001528, qty: 183530, ts: 1793475959314 });
    expect(l.usd).toBeCloseTo(0.001528 * 183530, 9);
    expect(parseOkxLiq(rec, 'BTC-USDT-SWAP', 0.01)).toEqual([]);
    const btc = { arg: { channel: 'liquidation-orders' }, data: [{ instId: 'BTC-USDT-SWAP', details: [{ bkPx: '60000', posSide: 'short', side: 'buy', sz: '25', ts: '5' }] }] };
    expect(parseOkxLiq(btc, 'BTC-USDT-SWAP', 0.01)[0]).toMatchObject({ liquidated: 'shorts', qty: 0.25, usd: 15000 });
  });

  it('maps Binance-style symbols to OKX perpetuals', () => {
    expect(okxSwapId('BTCUSDT')).toBe('BTC-USDT-SWAP');
    expect(okxSwapId('1000PEPEUSDC')).toBe('1000PEPE-USDC-SWAP');
    expect(okxSwapId('BTCUSD')).toBeUndefined();
  });
});
