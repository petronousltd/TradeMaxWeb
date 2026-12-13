import { describe, expect, it } from 'vitest';
import { EXCHANGES, ImpulseTracker, isOpen, parseBinance, parseBinanceLiq, parseBitstamp, parseBybit, parseBybitLiq, parseCoinbase, parseDeribit, parseKraken, parseOkx, subSolar, VenueStats } from '../src/stats/flowStreams';
import { LAND_B64, LAND_H, LAND_W } from '../src/ui/globeLand';

describe('flow globe parsers', () => {
  it('normalise aggressor side and notional per venue', () => {
    expect(parseBinance({ data: { e: 'aggTrade', s: 'ETHUSDT', p: '100', q: '2', m: true, T: 1 } })[0]).toMatchObject({ side: 'sell', usd: 200, asset: 'ETH' });
    expect(parseCoinbase({ channel: 'market_trades', events: [{ type: 'update', trades: [{ price: '10', size: '3', side: 'SELL', time: '2026-01-01T00:00:00Z' }] }] })[0]).toMatchObject({ side: 'buy', usd: 30 });
    expect(parseCoinbase({ channel: 'market_trades', events: [{ type: 'snapshot', trades: [{ price: '10', size: '3', side: 'SELL', time: 'x' }] }] })).toEqual([]);
    expect(parseOkx({ arg: { channel: 'trades' }, data: [{ px: '5', sz: '2', side: 'sell', ts: '1' }] })[0]).toMatchObject({ side: 'sell', usd: 10 });
    expect(parseBybit({ topic: 'publicTrade.BTCUSDT', data: [{ p: '5', v: '1', S: 'Buy', T: 1 }] })[0].side).toBe('buy');
    expect(parseKraken({ channel: 'trade', type: 'update', data: [{ price: 4, qty: 1, side: 'sell', timestamp: '2026-01-01T00:00:00Z' }] })[0].side).toBe('sell');
    expect(parseBitstamp({ event: 'trade', data: { price: 2, amount: 3, type: 1, timestamp: '1' } })[0]).toMatchObject({ side: 'sell', usd: 6 });
    const d = parseDeribit({ method: 'subscription', params: { channel: 'trades.option.BTC.100ms', data: [{ instrument_name: 'BTC-27DEC26-100000-C', amount: 10, price: 0.05, index_price: 100000, direction: 'buy', block_trade_id: 'x', timestamp: 1 }] } });
    expect(d.options[0]).toMatchObject({ usd: 1_000_000, premiumUsd: 50_000, block: true });
    expect(parseDeribit({ method: 'subscription', params: { channel: 'trades.BTC-PERPETUAL.100ms', data: [{ amount: 50000, price: 100000, direction: 'sell', timestamp: 1 }] } }).trades[0]).toMatchObject({ usd: 50000, qty: 0.5, mkt: 'perp' });
    expect(parseBybit({ topic: 'publicTrade.BTCUSDT', data: [{ p: '5', v: '1', S: 'Buy', T: 1 }] }, 'perp')[0].mkt).toBe('perp');
    expect(parseBinance({ data: { e: 'aggTrade', p: '1', q: '1', m: false, T: 1 } })[0].mkt).toBe('spot');
    expect(parseBinanceLiq({ data: { o: { S: 'SELL', ap: '100', z: '3', T: 1 } } })[0]).toMatchObject({ pos: 'long', usd: 300 });
    expect(parseBybitLiq({ topic: 'allLiquidation.BTCUSDT', data: [{ S: 'Sell', p: '10', v: '2', T: 1 }] })[0]).toMatchObject({ pos: 'short', usd: 20 });
  });
  it('rolls a 5-minute window', () => {
    const s = new VenueStats();
    s.add({ venue: 'okx', mkt: 'spot', asset: 'BTC', ts: 0, px: 1, qty: 1, usd: 100, side: 'buy' }, 1000);
    s.add({ venue: 'okx', mkt: 'spot', asset: 'BTC', ts: 0, px: 1, qty: 1, usd: 50, side: 'sell' }, 1100);
    expect(s.totals(1100)).toEqual({ buy: 100, sell: 50, n: 2 });
    expect(s.totals(1350)).toEqual({ buy: 0, sell: 50, n: 1 });
  });
  it('reports cross-venue follow-through after a whale print', () => {
    const tr = new ImpulseTracker();
    const last = new Map([['coinbase', 100]] as const);
    expect(tr.onTrade({ venue: 'binance', mkt: 'spot', asset: 'BTC', ts: 0, px: 100, qty: 5000, usd: 500000, side: 'buy' }, new Map(last), 250000, 0)).toEqual([]);
    const r = tr.onTrade({ venue: 'coinbase', mkt: 'spot', asset: 'BTC', ts: 0, px: 100.05, qty: 1, usd: 100, side: 'buy' }, new Map(last), 250000, 400);
    expect(r[0]).toMatchObject({ from: 'binance', to: 'coinbase', lagMs: 400 });
    expect(r[0].bps).toBeCloseTo(5, 5);
  });
  it('knows exchange sessions and the sun', () => {
    const nyse = EXCHANGES.find((x) => x.id === 'nyse')!;
    expect(isOpen(nyse, Date.parse('2026-12-14T15:00:00Z'))).toBe(true); // Mon 10:00 New York
    expect(isOpen(nyse, Date.parse('2026-12-13T15:00:00Z'))).toBe(false); // Sunday
    const s = subSolar(Date.parse('2026-06-21T12:00:00Z'));
    expect(s.lat).toBeCloseTo(23.4, 0);
    expect(Math.abs(s.lon)).toBeLessThan(3);
  });
  it('has a sane land mask', () => {
    const bin = atob(LAND_B64);
    expect(bin.length).toBe((LAND_W * LAND_H) / 8);
    const land = (lat: number, lon: number) => { const i = Math.floor(89.5 - lat + 0.5) * LAND_W + Math.floor(lon + 180); return !!(bin.charCodeAt(i >> 3) & (1 << (i & 7))); };
    expect(land(48.5, 2.5)).toBe(true); // France
    expect(land(0.5, -150.5)).toBe(false); // Pacific
  });
});

describe('on-chain transfers', () => {
  it('parses a blockchain.info utx message', async () => {
    const { parseUtx } = await import('../src/stats/flowStreams');
    const t = parseUtx({ op: 'utx', x: { hash: 'ab', time: 1700000000, inputs: [{ prev_out: { value: 6e9 } }], out: [{ addr: 'bc1big', value: 5e9 }, { addr: 'bc1chg', value: 0.99e9 }] } });
    expect(t).toMatchObject({ hash: 'ab', btc: 59.9, topAddr: 'bc1big', topBtc: 50, inputs: 1, outputs: 2, ts: 1700000000000 });
    expect(parseUtx({ op: 'block' })).toBeUndefined();
  });
});

describe('net flow between venues', () => {
  it('routes net selling to net buying, largest first', async () => {
    const { netFlows } = await import('../src/stats/flowStreams');
    const f = netFlows([{ id: 'binance', net: -300 }, { id: 'okx', net: -100 }, { id: 'coinbase', net: 250 }, { id: 'kraken', net: 150 }]);
    expect(f).toEqual([
      { from: 'binance', to: 'coinbase', usd: 250 },
      { from: 'binance', to: 'kraken', usd: 50 },
      { from: 'okx', to: 'kraken', usd: 100 },
    ]);
    expect(netFlows([{ id: 'binance', net: -10 }, { id: 'okx', net: 10 }], 50)).toEqual([]);
  });
});

describe('multi-asset symbols', () => {
  it('extracts the base coin from venue symbols', async () => {
    const { baseOf } = await import('../src/stats/flowStreams');
    expect(['BTCUSDT', 'BTC-USD', 'BTC/USD', 'live_trades_btcusd', 'BTC-PERPETUAL', 'BTC-27DEC26-100000-C', 'PEPEUSDT', 'ETH-USDT'].map(baseOf)).toEqual(['BTC', 'BTC', 'BTC', 'BTC', 'BTC', 'BTC', 'PEPE', 'ETH']);
  });
});
