import { createHmac } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { createServer, IncomingMessage } from 'node:http';
import { createRequire } from 'node:module';
import { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, afterEach, describe, expect, it } from 'vitest';
import type { BridgeCommand } from '../src/feeds/bridgeProtocol';
import { BINANCE_USDM_BROKER, BinanceUsdmBroker, toStep } from '../src/exec/brokers/binance';
import { BYBIT_BROKER, BybitBroker } from '../src/exec/brokers/bybit';
import type { BrokerContext, BrokerRequest, BrokerResponse, BrokerTransport } from '../src/exec/brokers/types';

const require = createRequire(import.meta.url);

type Handler = (req: BrokerRequest) => [number, unknown];

/** Fake main-process transport: records every request and answers from per-route handlers. */
class FakeTransport implements BrokerTransport {
  readonly reqs: BrokerRequest[] = [];
  readonly routes = new Map<string, Handler>();
  constructor(
    private readonly settingsV: Record<string, string | number | boolean | undefined>,
    private readonly fallback: unknown,
  ) {}
  on(method: string, path: string, h: Handler | unknown): this {
    this.routes.set(`${method} ${path}`, typeof h === 'function' ? (h as Handler) : () => [200, h]);
    return this;
  }
  async request(_broker: string, req: BrokerRequest): Promise<BrokerResponse> {
    this.reqs.push(req);
    const h = this.routes.get(`${req.method} ${req.path}`);
    const [status, body] = h ? h(req) : [400, this.fallback];
    return { status, body: JSON.stringify(body) };
  }
  open(): never {
    throw new Error('no websocket in tests');
  }
  async settings() {
    return this.settingsV;
  }
  find(method: string, path: string): BrokerRequest[] {
    return this.reqs.filter((r) => r.method === method && r.path === path);
  }
}

interface Harness {
  ctx: BrokerContext;
  events: Array<Record<string, unknown>>;
  statuses: Array<[string, string]>;
  of(t: string): Array<Record<string, unknown>>;
}

function harness(transport: BrokerTransport, symbol = 'BTCUSDT', last = 65000): Harness {
  const events: Array<Record<string, unknown>> = [];
  const statuses: Array<[string, string]> = [];
  return {
    events,
    statuses,
    of: (t) => events.filter((e) => e.t === t),
    ctx: { symbol, transport, emit: (m) => events.push(m), status: (l, t) => statuses.push([l, t]), lastPrice: () => last, now: () => 1_760_000_000_000 },
  };
}

// ─────────────────────────────── Binance USDⓈ-M ───────────────────────────────

const binanceFilters = (symbol: string) => ({
  symbol,
  status: 'TRADING',
  filters: [
    { filterType: 'PRICE_FILTER', minPrice: '556.80', maxPrice: '4529764', tickSize: '0.10' },
    { filterType: 'LOT_SIZE', minQty: '0.001', maxQty: '1000', stepSize: '0.001' },
    { filterType: 'MARKET_LOT_SIZE', minQty: '0.001', maxQty: '120', stepSize: '0.001' },
    { filterType: 'MAX_NUM_ORDERS', limit: 200 },
    { filterType: 'MIN_NOTIONAL', notional: '100' },
  ],
});

function binanceTransport(over: Record<string, string | number | boolean | undefined> = {}) {
  const t = new FakeTransport({ baseUrl: 'https://demo-fapi.binance.com', recvWindow: 5000, hasApiKey: true, hasApiSecret: true, ...over }, { code: -1000, msg: 'no route' });
  t.on('GET', '/fapi/v1/exchangeInfo', { timezone: 'UTC', symbols: [binanceFilters('BTCUSDT'), binanceFilters('ETHUSDT')] })
    .on('GET', '/fapi/v3/account', { totalWalletBalance: '1000.50000000', totalMarginBalance: '1012.25000000', totalUnrealizedProfit: '11.75000000', availableBalance: '900.0', assets: [], positions: [] })
    .on('GET', '/fapi/v1/userTrades', (r: BrokerRequest) => [200, r.query?.limit === 1 ? [{ id: 100, orderId: 1, symbol: 'BTCUSDT', side: 'BUY', price: '60000', qty: '0.001', realizedPnl: '0', time: 1 }] : []])
    .on('GET', '/fapi/v3/positionRisk', [])
    .on('POST', '/fapi/v1/order', (r: BrokerRequest) => [200, { orderId: 5001, clientOrderId: r.query?.newClientOrderId ?? 'auto', symbol: r.query?.symbol, status: r.query?.type === 'MARKET' ? 'FILLED' : 'NEW', type: r.query?.type, side: r.query?.side }])
    .on('POST', '/fapi/v1/algoOrder', (r: BrokerRequest) => [200, { algoId: 9000 + t.find('POST', '/fapi/v1/algoOrder').length, clientAlgoId: r.query?.clientAlgoId, algoType: 'CONDITIONAL', orderType: r.query?.type, algoStatus: 'NEW' }])
    .on('DELETE', '/fapi/v1/algoOrder', (r: BrokerRequest) => [200, { algoId: 9001, clientAlgoId: r.query?.clientAlgoId, code: '200', msg: 'success' }])
    .on('DELETE', '/fapi/v1/order', (r: BrokerRequest) => [200, { orderId: 5001, clientOrderId: r.query?.origClientOrderId, status: 'CANCELED' }])
    .on('DELETE', '/fapi/v1/allOpenOrders', { code: 200, msg: 'The operation of cancel all open order is done.' })
    .on('DELETE', '/fapi/v1/algoOpenOrders', { code: 200, msg: 'The operation of cancel all open order is done.' })
    .on('GET', '/fapi/v1/openOrders', [])
    .on('GET', '/fapi/v1/openAlgoOrders', []);
  return t;
}

async function startBinance(t: FakeTransport) {
  const h = harness(t);
  const b = new BinanceUsdmBroker(1e9);
  b.start(h.ctx);
  await b.idle();
  return { b, h };
}

const order = (o: Partial<Extract<BridgeCommand, { t: 'order' }>> = {}): BridgeCommand => ({
  t: 'order',
  id: 'TMabc1',
  account: 'x',
  symbol: 'BTCUSDT',
  side: 'buy',
  qty: 0.0127,
  type: 'market',
  sl: 64999.97,
  tp: 70000.04,
  tif: 'day',
  tag: 'test',
  ...o,
});

const live: Array<{ stop(): void }> = [];
afterEach(() => {
  for (const b of live.splice(0)) b.stop();
});

describe('Binance USDⓈ-M adapter', () => {
  it('reports the account (testnet = demo) and the kind maps to the Binance futures feed', async () => {
    const t = binanceTransport();
    const { b, h } = await startBinance(t);
    live.push(b);
    expect(h.of('account')[0]).toMatchObject({ id: 'binance-usdm', name: 'Binance USDⓈ-M', balance: 1000.5, equity: 1012.25, currency: 'USDT', ordersAllowed: true, demo: true });
    expect(BINANCE_USDM_BROKER.feedKinds).toEqual(['binance']);
    expect(BINANCE_USDM_BROKER.create().broker).toBe('binance-usdm');
    expect(h.statuses.at(-1)).toEqual(['info', 'connected (testnet)']);

    const t2 = binanceTransport({ baseUrl: 'https://fapi.binance.com', hasApiSecret: false });
    const { b: b2, h: h2 } = await startBinance(t2);
    live.push(b2);
    expect(h2.of('account')[0]).toMatchObject({ ordersAllowed: false, demo: false });
    expect(t2.reqs).toHaveLength(0);
  });

  it('places a market entry plus closePosition SL / TP algo orders, rounded to the filters', async () => {
    const t = binanceTransport();
    const { b, h } = await startBinance(t);
    live.push(b);
    expect(b.command(order())).toBe(true);
    await b.idle();
    expect(t.find('POST', '/fapi/v1/order')[0].query).toEqual({ symbol: 'BTCUSDT', side: 'BUY', type: 'MARKET', quantity: '0.012', newClientOrderId: 'TMabc1', newOrderRespType: 'RESULT' });
    const algos = t.find('POST', '/fapi/v1/algoOrder').map((r) => r.query);
    expect(algos).toEqual([
      { algoType: 'CONDITIONAL', symbol: 'BTCUSDT', side: 'SELL', type: 'STOP_MARKET', triggerPrice: '65000.0', closePosition: 'true', clientAlgoId: 'TMabc1-sl' },
      { algoType: 'CONDITIONAL', symbol: 'BTCUSDT', side: 'SELL', type: 'TAKE_PROFIT_MARKET', triggerPrice: '70000.0', closePosition: 'true', clientAlgoId: 'TMabc1-tp' },
    ]);
    expect(h.of('order-ack')).toEqual([{ t: 'order-ack', id: 'TMabc1', account: 'binance-usdm', status: 'filled', brokerId: '5001' }]);
  });

  it('limit and stop entries: LIMIT GTC on /order, STOP_MARKET on the algo endpoint; SL placed only once they fill', async () => {
    const t = binanceTransport();
    const { b } = await startBinance(t);
    live.push(b);
    b.command(order({ id: 'L1', type: 'limit', price: 64000.06, side: 'sell', sl: 66000, tp: undefined }));
    b.command(order({ id: 'S1', type: 'stop', price: 66000.04, sl: 65000, tp: undefined }));
    await b.idle();
    expect(t.find('POST', '/fapi/v1/order')[0].query).toMatchObject({ type: 'LIMIT', timeInForce: 'GTC', price: '64000.1', quantity: '0.012', newClientOrderId: 'L1', side: 'SELL' });
    let algos = t.find('POST', '/fapi/v1/algoOrder').map((r) => r.query);
    // Working entries: no closePosition SL yet (it would close whatever position the symbol has).
    expect(algos).toHaveLength(1);
    expect(algos[0]).toMatchObject({ type: 'STOP_MARKET', side: 'BUY', quantity: '0.012', triggerPrice: '66000.0', clientAlgoId: 'S1' });

    // The limit fills (orderId 5001) and the stop entry triggers (algo → order 6001): both get their SL.
    t.on('GET', '/fapi/v1/userTrades', (r: BrokerRequest) => [200, r.query?.fromId === 101 ? [
      { id: 101, orderId: 5001, symbol: 'BTCUSDT', side: 'SELL', price: '64000.1', qty: '0.012', realizedPnl: '0', time: 2 },
      { id: 102, orderId: 6001, symbol: 'BTCUSDT', side: 'BUY', price: '66000', qty: '0.012', realizedPnl: '0', time: 3 },
    ] : []]);
    t.on('GET', '/fapi/v1/algoOrder', (r: BrokerRequest) => [200, { clientAlgoId: r.query?.clientAlgoId, algoStatus: 'FINISHED', actualOrderId: r.query?.clientAlgoId === 'S1' ? '6001' : '' }]);
    await b.pollNow();
    algos = t.find('POST', '/fapi/v1/algoOrder').map((r) => r.query);
    expect(algos[1]).toMatchObject({ type: 'STOP_MARKET', side: 'BUY', clientAlgoId: 'L1-sl', triggerPrice: '66000.0', closePosition: 'true' });
    expect(algos[2]).toMatchObject({ type: 'STOP_MARKET', side: 'SELL', clientAlgoId: 'S1-sl', closePosition: 'true' });
  });

  it('rejects on API error JSON and below the minimum notional (nothing else sent)', async () => {
    const t = binanceTransport();
    t.on('POST', '/fapi/v1/order', () => [400, { code: -2019, msg: 'Margin is insufficient.' }]);
    const { b, h } = await startBinance(t);
    live.push(b);
    b.command(order());
    b.command(order({ id: 'small', qty: 0.001 })); // 0.001 × 65000 = 65 < 100 USDT
    await b.idle();
    expect(h.of('order-reject')).toEqual([
      { t: 'order-reject', id: 'TMabc1', account: 'binance-usdm', reason: '-2019 Margin is insufficient.' },
      { t: 'order-reject', id: 'small', account: 'binance-usdm', reason: expect.stringContaining('minimum notional') },
    ]);
    expect(t.find('POST', '/fapi/v1/algoOrder')).toHaveLength(0);
    expect(t.find('POST', '/fapi/v1/order')).toHaveLength(1);
  });

  it('flattens when the stop-loss is refused', async () => {
    const t = binanceTransport();
    t.on('POST', '/fapi/v1/algoOrder', () => [400, { code: -2021, msg: 'Order would immediately trigger.' }]);
    t.on('GET', '/fapi/v3/positionRisk', [{ symbol: 'BTCUSDT', positionSide: 'BOTH', positionAmt: '0.012', entryPrice: '65000.0', unRealizedProfit: '0' }]);
    const { b, h } = await startBinance(t);
    live.push(b);
    b.command(order());
    await b.idle();
    expect(h.statuses.some(([l, s]) => l === 'error' && s.includes('stop-loss'))).toBe(true);
    expect(t.find('POST', '/fapi/v1/order')[1].query).toMatchObject({ side: 'SELL', type: 'MARKET', quantity: '0.012', reduceOnly: 'true' });
  });

  it('polls fills with roles (entry / sl via actualOrderId / exit) and positions', async () => {
    const t = binanceTransport();
    const { b, h } = await startBinance(t);
    live.push(b);
    b.command(order());
    await b.idle();
    let trades: unknown[] = [{ id: 101, orderId: 5001, symbol: 'BTCUSDT', side: 'BUY', price: '65010.5', qty: '0.012', realizedPnl: '0', time: 1_760_000_001_000, buyer: true, maker: false }];
    t.on('GET', '/fapi/v1/userTrades', (r: BrokerRequest) => [200, trades.filter((x) => (x as { id: number }).id >= Number(r.query?.fromId ?? 0))]);
    t.on('GET', '/fapi/v3/positionRisk', [{ symbol: 'BTCUSDT', positionSide: 'BOTH', positionAmt: '0.012', entryPrice: '65010.5', breakEvenPrice: '65020', markPrice: '65100', unRealizedProfit: '1.07400000' }]);
    await b.pollNow();
    expect(t.find('GET', '/fapi/v1/userTrades').at(-1)!.query).toMatchObject({ symbol: 'BTCUSDT', fromId: 101 });
    expect(h.of('fill')).toEqual([{ t: 'fill', id: 'TMabc1', account: 'binance-usdm', symbol: 'BTCUSDT', side: 'buy', qty: 0.012, price: 65010.5, ts: 1_760_000_001_000, role: 'entry' }]);
    expect(h.of('position').at(-1)).toEqual({ t: 'position', account: 'binance-usdm', symbol: 'BTCUSDT', qty: 0.012, avg: 65010.5, upnl: 1.074 });

    // The stop-loss algo order triggered → regular order 7777 filled.
    trades = [{ id: 102, orderId: 7777, symbol: 'BTCUSDT', side: 'SELL', price: '64990', qty: '0.012', realizedPnl: '-0.246', time: 1_760_000_002_000 }];
    t.on('GET', '/fapi/v1/algoOrder', (r: BrokerRequest) => [200, { clientAlgoId: r.query?.clientAlgoId, algoStatus: r.query?.clientAlgoId === 'TMabc1-sl' ? 'FINISHED' : 'CANCELED', actualOrderId: r.query?.clientAlgoId === 'TMabc1-sl' ? '7777' : '' }]);
    t.on('GET', '/fapi/v3/positionRisk', []);
    await b.pollNow();
    expect(h.of('fill')[1]).toMatchObject({ id: 'TMabc1', side: 'sell', qty: 0.012, price: 64990, role: 'sl' });
    expect(h.of('position').at(-1)).toMatchObject({ symbol: 'BTCUSDT', qty: 0, avg: 0 });

    // Unknown closing order (closed in the Binance app) → exit.
    trades = [{ id: 103, orderId: 8888, symbol: 'BTCUSDT', side: 'SELL', price: '65000', qty: '0.005', realizedPnl: '0.5', time: 1_760_000_003_000 }];
    await b.pollNow();
    expect(h.of('fill')[2]).toMatchObject({ id: '8888', role: 'exit' });
    await b.pollNow(); // same trade not reported twice
    expect(h.of('fill')).toHaveLength(3);
  });

  it('modify cancels + replaces the protective order; cancel by origClientOrderId', async () => {
    const t = binanceTransport();
    const { b, h } = await startBinance(t);
    live.push(b);
    b.command(order());
    await b.idle();
    b.command({ t: 'modify', id: 'TMabc1', account: 'x', sl: 65200.04 });
    await b.idle();
    expect(t.find('DELETE', '/fapi/v1/algoOrder')[0].query).toEqual({ clientAlgoId: 'TMabc1-sl' });
    expect(t.find('POST', '/fapi/v1/algoOrder').at(-1)!.query).toMatchObject({ type: 'STOP_MARKET', side: 'SELL', triggerPrice: '65200.0', closePosition: 'true', clientAlgoId: 'TMabc1-sl3' });
    expect(h.of('order-ack').at(-1)).toMatchObject({ id: 'TMabc1', status: 'modified' });

    b.command(order({ id: 'L2', type: 'limit', price: 60000, tp: undefined }));
    await b.idle();
    b.command({ t: 'cancel', id: 'L2', account: 'x' });
    await b.idle();
    expect(t.find('DELETE', '/fapi/v1/order')[0].query).toEqual({ symbol: 'BTCUSDT', origClientOrderId: 'L2' });
    // The unfilled limit never had a closePosition SL placed, so there is nothing more to cancel.
    expect(t.find('POST', '/fapi/v1/algoOrder').some((r) => String(r.query?.clientAlgoId).startsWith('L2'))).toBe(false);
    expect(h.of('order-ack').at(-1)).toMatchObject({ id: 'L2', status: 'cancelled' });
  });

  it('flatten (symbol) and kill switch (every symbol with a position or working order)', async () => {
    const t = binanceTransport();
    t.on('GET', '/fapi/v3/positionRisk', [
      { symbol: 'BTCUSDT', positionSide: 'BOTH', positionAmt: '-0.020', entryPrice: '65000', unRealizedProfit: '-2' },
      { symbol: 'ETHUSDT', positionSide: 'BOTH', positionAmt: '1.500', entryPrice: '3000', unRealizedProfit: '4' },
    ]);
    t.on('GET', '/fapi/v1/openAlgoOrders', [{ algoId: 1, clientAlgoId: 'x', symbol: 'SOLUSDT', orderType: 'STOP_MARKET' }]);
    const { b } = await startBinance(t);
    live.push(b);
    b.command({ t: 'flatten', account: 'x', symbol: 'BTCUSDT' });
    await b.idle();
    expect(t.find('DELETE', '/fapi/v1/allOpenOrders').map((r) => r.query)).toEqual([{ symbol: 'BTCUSDT' }]);
    expect(t.find('DELETE', '/fapi/v1/algoOpenOrders').map((r) => r.query)).toEqual([{ symbol: 'BTCUSDT' }]);
    expect(t.find('POST', '/fapi/v1/order').map((r) => r.query)).toEqual([{ symbol: 'BTCUSDT', side: 'BUY', type: 'MARKET', quantity: '0.020', reduceOnly: 'true', newOrderRespType: 'RESULT' }]);

    t.reqs.length = 0;
    b.command({ t: 'flatten', account: 'x' });
    await b.idle();
    expect(t.find('DELETE', '/fapi/v1/allOpenOrders').map((r) => r.query?.symbol).sort()).toEqual(['BTCUSDT', 'ETHUSDT', 'SOLUSDT']);
    expect(t.find('DELETE', '/fapi/v1/algoOpenOrders').map((r) => r.query?.symbol).sort()).toEqual(['BTCUSDT', 'ETHUSDT', 'SOLUSDT']);
    expect(t.find('POST', '/fapi/v1/order').map((r) => [r.query?.symbol, r.query?.side, r.query?.quantity, r.query?.reduceOnly])).toEqual([
      ['BTCUSDT', 'BUY', '0.020', 'true'],
      ['ETHUSDT', 'SELL', '1.500', 'true'],
    ]);
  });

  it('rounds quantities down and prices to the nearest tick', () => {
    expect(toStep(0.0129, 0.001, 'floor')).toBe('0.012');
    expect(toStep(0.003, 0.001, 'floor')).toBe('0.003');
    expect(toStep(64999.97, 0.1, 'round')).toBe('65000.0');
    expect(toStep(1.23456, 0.0001, 'round')).toBe('1.2346');
    expect(toStep(7, 1, 'floor')).toBe('7');
  });
});

// ─────────────────────────────── Bybit ───────────────────────────────

const ok = (result: unknown) => ({ retCode: 0, retMsg: 'OK', result, retExtInfo: {}, time: 1_760_000_000_000 });

function bybitTransport(over: Record<string, string | number | boolean | undefined> = {}) {
  const t = new FakeTransport({ baseUrl: 'https://api-testnet.bybit.com', recvWindow: 5000, hasApiKey: true, hasApiSecret: true, ...over }, { retCode: 10001, retMsg: 'no route', result: {} });
  t.on('GET', '/v5/market/instruments-info', (r: BrokerRequest) => [
    200,
    ok({
      category: 'linear',
      list: [
        {
          symbol: r.query?.symbol,
          contractType: 'LinearPerpetual',
          status: 'Trading',
          priceFilter: { minPrice: '0.10', maxPrice: '1999999.80', tickSize: '0.10' },
          lotSizeFilter: { maxOrderQty: '1190.000', minOrderQty: '0.001', qtyStep: '0.001', postOnlyMaxOrderQty: '1190.000', maxMktOrderQty: '119.000', minNotionalValue: '5' },
        },
      ],
      nextPageCursor: '',
    }),
  ])
    .on('GET', '/v5/account/wallet-balance', ok({ list: [{ accountType: 'UNIFIED', totalEquity: '3000.5', totalWalletBalance: '2990.25', totalAvailableBalance: '2500', totalPerpUPL: '10.25', coin: [] }] }))
    .on('GET', '/v5/position/list', ok({ list: [], category: 'linear', nextPageCursor: '' }))
    .on('GET', '/v5/execution/list', ok({ list: [], category: 'linear', nextPageCursor: '' }))
    .on('POST', '/v5/order/create', (r: BrokerRequest) => [200, ok({ orderId: `oid-${t.find('POST', '/v5/order/create').length}`, orderLinkId: (r.body as Record<string, unknown>).orderLinkId ?? '' })])
    .on('POST', '/v5/order/amend', (r: BrokerRequest) => [200, ok({ orderId: 'oid-1', orderLinkId: (r.body as Record<string, unknown>).orderLinkId })])
    .on('POST', '/v5/order/cancel', (r: BrokerRequest) => [200, ok({ orderId: 'oid-1', orderLinkId: (r.body as Record<string, unknown>).orderLinkId })])
    .on('POST', '/v5/order/cancel-all', ok({ list: [], success: '1' }))
    .on('POST', '/v5/position/trading-stop', ok({}));
  return t;
}

async function startBybit(t: FakeTransport) {
  const h = harness(t);
  const b = new BybitBroker(1e9);
  b.start(h.ctx);
  await b.idle();
  live.push(b);
  return { b, h };
}

const bybitPos = (symbol: string, side: 'Buy' | 'Sell', size: string, avgPrice: string, unrealisedPnl = '0') => ({ positionIdx: 0, symbol, side, size, avgPrice, positionValue: '0', markPrice: avgPrice, unrealisedPnl, takeProfit: '', stopLoss: '' });

describe('Bybit linear adapter', () => {
  it('reports the UNIFIED wallet (testnet = demo) and maps to the Bybit feed', async () => {
    const t = bybitTransport();
    const { h } = await startBybit(t);
    expect(t.find('GET', '/v5/account/wallet-balance')[0].query).toEqual({ accountType: 'UNIFIED' });
    expect(h.of('account')[0]).toMatchObject({ id: 'bybit', balance: 2990.25, equity: 3000.5, ordersAllowed: true, demo: true });
    expect(BYBIT_BROKER.feedKinds).toEqual(['bybit']);
    const { h: h2 } = await startBybit(bybitTransport({ baseUrl: 'https://api.bybit.com' }));
    expect(h2.of('account')[0]).toMatchObject({ demo: false });
    const { h: h3 } = await startBybit(bybitTransport({ baseUrl: 'https://api-demo.bybit.com' }));
    expect(h3.of('account')[0]).toMatchObject({ demo: true });
  });

  it('creates the order with attached SL / TP (tpslMode Full), rounded, orderLinkId = id', async () => {
    const t = bybitTransport();
    const { b, h } = await startBybit(t);
    b.command(order({ side: 'sell', sl: 66000.06, tp: 60000.04 }));
    await b.idle();
    expect(t.find('POST', '/v5/order/create')[0].body).toEqual({
      category: 'linear',
      symbol: 'BTCUSDT',
      side: 'Sell',
      orderType: 'Market',
      qty: '0.012',
      orderLinkId: 'TMabc1',
      positionIdx: 0,
      tpslMode: 'Full',
      stopLoss: '66000.1',
      slTriggerBy: 'LastPrice',
      takeProfit: '60000.0',
      tpTriggerBy: 'LastPrice',
    });
    expect(h.of('order-ack')).toEqual([{ t: 'order-ack', id: 'TMabc1', account: 'bybit', status: 'accepted', brokerId: 'oid-1' }]);

    b.command(order({ id: 'S2', type: 'stop', price: 66000.04, tp: undefined }));
    b.command(order({ id: 'L2', type: 'limit', price: 64000.06, tp: undefined }));
    await b.idle();
    expect(t.find('POST', '/v5/order/create')[1].body).toMatchObject({ orderType: 'Market', triggerPrice: '66000.0', triggerDirection: 1, triggerBy: 'LastPrice', orderLinkId: 'S2', stopLoss: '65000.0' });
    expect(t.find('POST', '/v5/order/create')[2].body).toMatchObject({ orderType: 'Limit', price: '64000.1', timeInForce: 'GTC', orderLinkId: 'L2' });
  });

  it('rejects on retCode ≠ 0 and below the minimum quantity', async () => {
    const t = bybitTransport();
    t.on('POST', '/v5/order/create', () => [200, { retCode: 110007, retMsg: 'ab not enough for new order', result: {}, retExtInfo: {}, time: 1 }]);
    const { b, h } = await startBybit(t);
    b.command(order());
    b.command(order({ id: 'tiny', qty: 0.0004 }));
    await b.idle();
    expect(h.of('order-reject')).toEqual([
      { t: 'order-reject', id: 'TMabc1', account: 'bybit', reason: '110007 ab not enough for new order' },
      { t: 'order-reject', id: 'tiny', account: 'bybit', reason: expect.stringContaining('below the minimum') },
    ]);
    expect(t.find('POST', '/v5/order/create')).toHaveLength(1);
  });

  it('polls executions (entry / sl / tp / exit roles) and positions', async () => {
    const t = bybitTransport();
    const { b, h } = await startBybit(t);
    b.command(order());
    await b.idle();
    const ex = (execId: string, o: Record<string, unknown>) => ({ symbol: 'BTCUSDT', execFee: '0.01', execId, execType: 'Trade', isMaker: false, orderType: 'Market', stopOrderType: 'UNKNOWN', orderLinkId: '', orderId: 'x', closedSize: '0', ...o });
    let list: unknown[] = [
      ex('e2', { side: 'Sell', execPrice: '64900', execQty: '0.005', execTime: '1760000002000', stopOrderType: 'StopLoss', orderId: 'sl-1', closedSize: '0.005' }),
      ex('e1', { side: 'Buy', execPrice: '65010.5', execQty: '0.012', execTime: '1760000001000', orderLinkId: 'TMabc1', orderId: 'oid-1' }),
    ];
    t.on('GET', '/v5/execution/list', () => [200, ok({ list, nextPageCursor: '', category: 'linear' })]);
    t.on('GET', '/v5/position/list', ok({ list: [bybitPos('BTCUSDT', 'Buy', '0.007', '65010.5', '0.63')], category: 'linear', nextPageCursor: '' }));
    await b.pollNow();
    expect(t.find('GET', '/v5/execution/list').at(-1)!.query).toMatchObject({ category: 'linear', symbol: 'BTCUSDT' });
    expect(t.find('GET', '/v5/position/list').at(-1)!.query).toEqual({ category: 'linear', settleCoin: 'USDT' });
    expect(h.of('fill')).toEqual([
      { t: 'fill', id: 'TMabc1', account: 'bybit', symbol: 'BTCUSDT', side: 'buy', qty: 0.012, price: 65010.5, ts: 1_760_000_001_000, role: 'entry' },
      { t: 'fill', id: 'sl-1', account: 'bybit', symbol: 'BTCUSDT', side: 'sell', qty: 0.005, price: 64900, ts: 1_760_000_002_000, role: 'sl' },
    ]);
    expect(h.of('position').at(-1)).toEqual({ t: 'position', account: 'bybit', symbol: 'BTCUSDT', qty: 0.007, avg: 65010.5, upnl: 0.63 });

    list = [
      ...list,
      ex('e3', { side: 'Sell', execPrice: '70000', execQty: '0.004', execTime: '1760000003000', stopOrderType: 'TakeProfit', orderId: 'tp-1', closedSize: '0.004' }),
      ex('e4', { side: 'Sell', execPrice: '70010', execQty: '0.003', execTime: '1760000004000', orderId: 'manual', closedSize: '0.003' }),
      ex('f1', { side: 'Sell', execPrice: '70010', execQty: '0', execTime: '1760000004500', execType: 'Funding' }),
    ];
    t.on('GET', '/v5/position/list', ok({ list: [bybitPos('BTCUSDT', '' as 'Buy', '0', '0')], category: 'linear', nextPageCursor: '' }));
    await b.pollNow();
    expect(h.of('fill').slice(2).map((f) => [f.id, f.role, f.qty])).toEqual([
      ['tp-1', 'tp', 0.004],
      ['manual', 'exit', 0.003],
    ]);
    expect(h.of('position').at(-1)).toMatchObject({ qty: 0 });
  });

  it('modify: amend while working, trading-stop once the position is open; cancel by orderLinkId', async () => {
    const t = bybitTransport();
    const { b, h } = await startBybit(t);
    b.command(order({ id: 'L3', type: 'limit', price: 64000 }));
    await b.idle();
    b.command({ t: 'modify', id: 'L3', account: 'x', sl: 63000.04, price: 64100 });
    await b.idle();
    expect(t.find('POST', '/v5/order/amend').map((r) => r.body)).toEqual([
      { category: 'linear', symbol: 'BTCUSDT', orderLinkId: 'L3', price: '64100.0' },
      { category: 'linear', symbol: 'BTCUSDT', orderLinkId: 'L3', stopLoss: '63000.0' },
    ]);
    t.on('GET', '/v5/position/list', ok({ list: [bybitPos('BTCUSDT', 'Buy', '0.012', '64000')], category: 'linear' }));
    b.command({ t: 'modify', id: 'L3', account: 'x', sl: 63500, tp: 66000 });
    await b.idle();
    expect(t.find('POST', '/v5/position/trading-stop')[0].body).toEqual({ category: 'linear', symbol: 'BTCUSDT', tpslMode: 'Full', positionIdx: 0, stopLoss: '63500.0', takeProfit: '66000.0' });
    expect(h.of('order-ack').filter((a) => a.status === 'modified')).toHaveLength(2);

    b.command({ t: 'cancel', id: 'L3', account: 'x' });
    await b.idle();
    expect(t.find('POST', '/v5/order/cancel')[0].body).toEqual({ category: 'linear', symbol: 'BTCUSDT', orderLinkId: 'L3' });
    expect(h.of('order-ack').at(-1)).toMatchObject({ id: 'L3', status: 'cancelled' });
  });

  it('flatten (symbol) and kill switch (all USDT positions)', async () => {
    const t = bybitTransport();
    t.on('GET', '/v5/position/list', (r: BrokerRequest) => [
      200,
      ok({ list: [bybitPos('BTCUSDT', 'Sell', '0.020', '65000'), bybitPos('ETHUSDT', 'Buy', '1.50', '3000')].filter((p) => !r.query?.symbol || p.symbol === r.query.symbol), category: 'linear' }),
    ]);
    const { b } = await startBybit(t);
    b.command({ t: 'flatten', account: 'x', symbol: 'BTCUSDT' });
    await b.idle();
    expect(t.find('POST', '/v5/order/cancel-all')[0].body).toEqual({ category: 'linear', symbol: 'BTCUSDT' });
    expect(t.find('POST', '/v5/order/create').map((r) => r.body)).toEqual([{ category: 'linear', symbol: 'BTCUSDT', side: 'Buy', orderType: 'Market', qty: '0.020', reduceOnly: true, positionIdx: 0 }]);

    t.reqs.length = 0;
    b.command({ t: 'flatten', account: 'x' });
    await b.idle();
    expect(t.find('POST', '/v5/order/cancel-all')[0].body).toEqual({ category: 'linear', settleCoin: 'USDT' });
    expect(t.find('POST', '/v5/order/create').map((r) => [(r.body as Record<string, unknown>).symbol, (r.body as Record<string, unknown>).side, (r.body as Record<string, unknown>).qty])).toEqual([
      ['BTCUSDT', 'Buy', '0.020'],
      ['ETHUSDT', 'Sell', '1.50'],
    ]);
  });
});

// ─────────────────────────────── main-process modules ───────────────────────────────

interface BrokerModule {
  id: string;
  schema: { fields: Record<string, unknown>; secrets: string[] };
  validField(name: string, v: unknown): boolean | undefined;
  buildRequest(req: Record<string, unknown>, ctx: unknown): { url: string; method: string; headers: Record<string, string>; body?: string };
  sign(secret: string, payload: string): string;
}
const binanceMod = require('../electron/brokers/binance-usdm.cjs') as BrokerModule;
const bybitMod = require('../electron/brokers/bybit.cjs') as BrokerModule;

const KEY = 'vmPUZE6mv9SD5VNHk4HlWFsOr6aKE2zvsw0MuIgwCIPy6utIco14y7Ju91duEh8A';
const SECRET = 'NhqPtmdSJYdKjVHjA7PZj4Mge3R5YNiP1e3UZjInClVN65XAbvqqM6A7H5fATj0j';
const mctx = (fields: Record<string, unknown>, secrets: Record<string, string> = { apiKey: KEY, apiSecret: SECRET }) => ({ fields, secret: (n: string) => secrets[n], now: () => 1_499_827_319_559 });
const hmac = (s: string, p: string) => createHmac('sha256', s).update(p).digest('hex');

describe('electron/brokers/binance-usdm.cjs', () => {
  it('signs with HMAC-SHA256 (Binance documentation vector)', () => {
    expect(binanceMod.sign(SECRET, 'symbol=LTCBTC&side=BUY&type=LIMIT&timeInForce=GTC&quantity=1&price=0.1&recvWindow=5000&timestamp=1499827319559')).toBe(
      'c8db56825ae71d6d79447849e617115f4a920fa2acdcab2b053c4b2838bd6b71',
    );
  });

  it('builds signed requests: timestamp + recvWindow + signature over the query, X-MBX-APIKEY header', () => {
    const spec = binanceMod.buildRequest({ method: 'POST', path: '/fapi/v1/order', query: { symbol: 'BTCUSDT', side: 'BUY', type: 'MARKET', quantity: '0.012', newClientOrderId: 'TMabc1' } }, mctx({ baseUrl: 'https://fapi.binance.com', recvWindow: 7000 }));
    const u = new URL(spec.url);
    expect(`${u.origin}${u.pathname}`).toBe('https://fapi.binance.com/fapi/v1/order');
    const qs = u.search.slice(1);
    const unsigned = 'symbol=BTCUSDT&side=BUY&type=MARKET&quantity=0.012&newClientOrderId=TMabc1&timestamp=1499827319559&recvWindow=7000';
    expect(qs).toBe(`${unsigned}&signature=${hmac(SECRET, unsigned)}`);
    expect(spec.method).toBe('POST');
    expect(spec.headers).toEqual({ 'X-MBX-APIKEY': KEY });
    expect(spec.body).toBeUndefined();
    // Caller-supplied timestamp / signature are ignored (set here only).
    const s2 = binanceMod.buildRequest({ method: 'GET', path: '/fapi/v3/account', query: { signature: 'evil', timestamp: 1 } }, mctx({ baseUrl: 'https://demo-fapi.binance.com', recvWindow: 5000 }));
    expect(new URL(s2.url).search).toBe(`?timestamp=1499827319559&recvWindow=5000&signature=${hmac(SECRET, 'timestamp=1499827319559&recvWindow=5000')}`);
    // exchangeInfo is public: no key, no signature.
    const pub = binanceMod.buildRequest({ method: 'GET', path: '/fapi/v1/exchangeInfo' }, mctx({ baseUrl: 'https://fapi.binance.com' }, {}));
    expect(pub.url).toBe('https://fapi.binance.com/fapi/v1/exchangeInfo');
    expect(pub.headers).toEqual({});
  });

  it('refuses paths / methods outside the USDⓈ-M allow-list and missing keys, never leaking secrets', () => {
    const c = mctx({ baseUrl: 'https://fapi.binance.com' });
    for (const [method, path] of [
      ['POST', '/sapi/v1/capital/withdraw/apply'],
      ['GET', '/api/v3/account'],
      ['GET', '/fapi/v1/../../sapi/v1/asset/transfer'],
      ['POST', '/fapi/v1/order?x=1'],
      ['GET', '/fapi/v1/leverage'],
      ['POST', '/fapi/v1/userTrades'],
      ['GET', 'constructor'],
    ]) {
      let msg = '';
      expect(() => {
        try {
          binanceMod.buildRequest({ method, path }, c);
        } catch (e) {
          msg = String((e as Error).message);
          throw e;
        }
      }).toThrow();
      expect(msg).not.toContain(SECRET);
      expect(msg).not.toContain(KEY);
    }
    expect(() => binanceMod.buildRequest({ method: 'GET', path: '/fapi/v3/account' }, mctx({ baseUrl: 'https://fapi.binance.com' }, { apiSecret: SECRET }))).toThrow(/API key not set/);
    try {
      binanceMod.buildRequest({ method: 'GET', path: '/fapi/v3/account' }, mctx({ baseUrl: 'https://fapi.binance.com' }, { apiKey: KEY }));
      expect.unreachable();
    } catch (e) {
      expect(String((e as Error).message)).toMatch(/secret not set/);
      expect(String((e as Error).message)).not.toContain(KEY);
    }
    expect(() => binanceMod.buildRequest({ method: 'GET', path: '/fapi/v3/account' }, mctx({ baseUrl: 'https://evil.example' }))).toThrow(/base URL/);
  });

  it('validField: live / testnet / loopback base URLs only, sane recvWindow', () => {
    expect(binanceMod.id).toBe('binance-usdm');
    expect(binanceMod.schema).toEqual({ fields: { baseUrl: 'https://fapi.binance.com', recvWindow: 5000 }, secrets: ['apiKey', 'apiSecret'] });
    for (const u of ['https://fapi.binance.com', 'https://demo-fapi.binance.com/', 'https://testnet.binancefuture.com', 'http://127.0.0.1:8080', 'http://localhost:9']) expect(binanceMod.validField('baseUrl', u)).toBe(true);
    for (const u of ['https://evil.example', 'http://fapi.binance.com', 'https://fapi.binance.com.evil.example', 'https://u:p@fapi.binance.com', 'https://fapi.binance.com/path', 'http://10.0.0.1', 'nonsense']) expect(binanceMod.validField('baseUrl', u)).toBe(false);
    expect(binanceMod.validField('recvWindow', 5000)).toBe(true);
    expect(binanceMod.validField('recvWindow', 60001)).toBe(false);
    expect(binanceMod.validField('recvWindow', 1.5)).toBe(false);
    expect(binanceMod.validField('host', 'x')).toBeUndefined();
  });
});

describe('electron/brokers/bybit.cjs', () => {
  it('signs GET: timestamp + key + recvWindow + queryString (Bybit headers)', () => {
    const spec = bybitMod.buildRequest({ method: 'GET', path: '/v5/position/list', query: { category: 'linear', symbol: 'BTCUSDT' } }, mctx({ baseUrl: 'https://api.bybit.com', recvWindow: 5000 }));
    expect(spec.url).toBe('https://api.bybit.com/v5/position/list?category=linear&symbol=BTCUSDT');
    expect(spec.headers).toEqual({
      'X-BAPI-API-KEY': KEY,
      'X-BAPI-TIMESTAMP': '1499827319559',
      'X-BAPI-RECV-WINDOW': '5000',
      'X-BAPI-SIGN': hmac(SECRET, `1499827319559${KEY}5000category=linear&symbol=BTCUSDT`),
    });
    // Known vector: HMAC-SHA256("secret", "1658384314791XXXXXXXXXX5000category=option&symbol=BTC-29JUL22-25000-C").
    expect(bybitMod.sign('secret', '1658384314791XXXXXXXXXX5000category=option&symbol=BTC-29JUL22-25000-C')).toBe(hmac('secret', '1658384314791XXXXXXXXXX5000category=option&symbol=BTC-29JUL22-25000-C'));
  });

  it('signs POST over the exact JSON body that is sent', () => {
    const body = { category: 'linear', symbol: 'BTCUSDT', side: 'Buy', orderType: 'Market', qty: '0.012', orderLinkId: 'TMabc1', stopLoss: '64000.0', tpslMode: 'Full' };
    const spec = bybitMod.buildRequest({ method: 'POST', path: '/v5/order/create', body }, mctx({ baseUrl: 'https://api-testnet.bybit.com', recvWindow: 10000 }));
    expect(spec.url).toBe('https://api-testnet.bybit.com/v5/order/create');
    expect(spec.body).toBe(JSON.stringify(body));
    expect(spec.headers['Content-Type']).toBe('application/json');
    expect(spec.headers['X-BAPI-RECV-WINDOW']).toBe('10000');
    expect(spec.headers['X-BAPI-SIGN']).toBe(hmac(SECRET, `1499827319559${KEY}10000${JSON.stringify(body)}`));
    const pub = bybitMod.buildRequest({ method: 'GET', path: '/v5/market/instruments-info', query: { category: 'linear', symbol: 'BTCUSDT' } }, mctx({ baseUrl: 'https://api.bybit.com' }, {}));
    expect(pub.headers).toEqual({});
  });

  it('refuses other paths, wrong methods and missing keys without leaking secrets', () => {
    const c = mctx({ baseUrl: 'https://api.bybit.com' });
    for (const [method, path] of [
      ['POST', '/v5/asset/withdraw/create'],
      ['POST', '/v5/asset/transfer/inter-transfer'],
      ['GET', '/v5/order/create'],
      ['POST', '/v5/position/list'],
      ['POST', '/v5/order/create/../../asset/withdraw/create'],
      ['GET', '__proto__'],
    ]) {
      let msg = '';
      try {
        bybitMod.buildRequest({ method, path, body: {} }, c);
      } catch (e) {
        msg = String((e as Error).message);
      }
      expect(msg).not.toBe('');
      expect(msg).not.toContain(SECRET);
      expect(msg).not.toContain(KEY);
    }
    expect(() => bybitMod.buildRequest({ method: 'POST', path: '/v5/order/create', body: [] }, c)).toThrow(/JSON object/);
    try {
      bybitMod.buildRequest({ method: 'GET', path: '/v5/position/list' }, mctx({ baseUrl: 'https://api.bybit.com' }, { apiKey: KEY }));
      expect.unreachable();
    } catch (e) {
      expect(String((e as Error).message)).toMatch(/secret not set/);
      expect(String((e as Error).message)).not.toContain(KEY);
    }
    expect(() => bybitMod.buildRequest({ method: 'GET', path: '/v5/position/list' }, mctx({ baseUrl: 'https://api.bybit.com' }, { apiSecret: SECRET }))).toThrow(/API key not set/);
  });

  it('validField: live / testnet / demo / loopback only', () => {
    expect(bybitMod.schema).toEqual({ fields: { baseUrl: 'https://api.bybit.com', recvWindow: 5000 }, secrets: ['apiKey', 'apiSecret'] });
    for (const u of ['https://api.bybit.com', 'https://api-testnet.bybit.com', 'https://api-demo.bybit.com', 'https://api.bytick.com', 'http://127.0.0.1:1234']) expect(bybitMod.validField('baseUrl', u)).toBe(true);
    for (const u of ['https://evil.example', 'http://api.bybit.com', 'https://api.bybit.com.evil.example', 'https://api.bybit.com/v5', 'http://192.168.1.2']) expect(bybitMod.validField('baseUrl', u)).toBe(false);
    expect(bybitMod.validField('recvWindow', 20000)).toBe(true);
    expect(bybitMod.validField('recvWindow', 0)).toBe(false);
  });
});

describe('vendorNet brokerRequest end to end (loopback server, no exchange contacted)', () => {
  const dir = mkdtempSync(join(tmpdir(), 'tmbroker-'));
  afterAll(() => rmSync(dir, { recursive: true, force: true }));
  const safeStorage = {
    isEncryptionAvailable: () => true,
    encryptString: (s: string) => Buffer.from(Buffer.from(s, 'utf8').map((b) => b ^ 0x5a)),
    decryptString: (b: Buffer) => Buffer.from(b.map((x) => x ^ 0x5a)).toString('utf8'),
  };

  it('stores keys, signs in the main process and only talks to the configured base URL', async () => {
    const { createVendorNet, SCHEMA } = require('../electron/vendorNet.cjs');
    expect(SCHEMA['binance-usdm'].secrets).toEqual(['apiKey', 'apiSecret']);
    expect(SCHEMA.bybit.fields.recvWindow).toBe(5000);
    const seen: Array<{ url: string; method: string; headers: IncomingMessage['headers']; body: string }> = [];
    const srv = createServer((req, res) => {
      let body = '';
      req.on('data', (d) => (body += d));
      req.on('end', () => {
        seen.push({ url: req.url ?? '', method: req.method ?? '', headers: req.headers, body });
        res.setHeader('Content-Type', 'application/json');
        res.end(JSON.stringify({ retCode: 0, retMsg: 'OK', result: {} }));
      });
    });
    await new Promise<void>((r) => srv.listen(0, '127.0.0.1', r));
    const base = `http://127.0.0.1:${(srv.address() as AddressInfo).port}`;
    const vn = createVendorNet({ file: join(dir, 'b.json'), safeStorage, send: () => undefined });
    expect(vn.save('bybit', { baseUrl: 'https://evil.example' }).ok).toBe(false);
    expect(vn.save('binance-usdm', { recvWindow: 999999 }).ok).toBe(false);
    expect(vn.save('bybit', { baseUrl: base, apiKey: KEY, apiSecret: SECRET }).ok).toBe(true);
    expect(vn.save('binance-usdm', { baseUrl: base, apiKey: KEY, apiSecret: SECRET }).ok).toBe(true);
    expect(JSON.stringify(vn.view())).not.toContain(SECRET);
    expect(vn.view().bybit).toMatchObject({ hasApiKey: true, hasApiSecret: true });

    const body = { category: 'linear', symbol: 'BTCUSDT', orderLinkId: 'L1' };
    const r = await vn.brokerRequest('bybit', { method: 'POST', path: '/v5/order/cancel', body });
    expect(r.status).toBe(200);
    const by = seen[0];
    expect(by.url).toBe('/v5/order/cancel');
    expect(by.body).toBe(JSON.stringify(body));
    expect(by.headers['x-bapi-sign']).toBe(hmac(SECRET, `${by.headers['x-bapi-timestamp']}${KEY}5000${by.body}`));

    await vn.brokerRequest('binance-usdm', { method: 'DELETE', path: '/fapi/v1/order', query: { symbol: 'BTCUSDT', origClientOrderId: 'L1' } });
    const bn = seen[1];
    expect(bn.method).toBe('DELETE');
    expect(bn.headers['x-mbx-apikey']).toBe(KEY);
    const [unsigned, sig] = bn.url.split('?')[1].split('&signature=');
    expect(sig).toBe(hmac(SECRET, unsigned));

    const refused = await vn.brokerRequest('binance-usdm', { method: 'POST', path: '/sapi/v1/capital/withdraw/apply' });
    expect(refused.status).toBe(0);
    expect(refused.body).not.toContain(SECRET);
    expect(seen).toHaveLength(2);
    vn.closeAll();
    srv.close();
  });
});

describe('review fixes: flatten never strips protection when positions cannot be read', () => {
  it('Binance: positionRisk failing → no cancels, no close, error status', async () => {
    const t = binanceTransport().on('GET', '/fapi/v3/positionRisk', () => [500, { code: -1001, msg: 'Internal error' }]);
    const { b, h } = await startBinance(t);
    live.push(b);
    const before = t.reqs.length;
    b.command({ t: 'flatten', account: 'x', symbol: 'BTCUSDT' });
    await b.idle();
    const after = t.reqs.slice(before);
    expect(after.filter((r) => r.method === 'DELETE')).toHaveLength(0);
    expect(after.filter((r) => r.method === 'POST')).toHaveLength(0);
    expect(h.statuses.at(-1)).toEqual(['error', expect.stringMatching(/cannot read positions .* stops are still in place/)]);
  }, 10_000);

  it('Bybit: position list failing → no cancel-all, no close, error status', async () => {
    const t = bybitTransport().on('GET', '/v5/position/list', () => [200, { retCode: 10002, retMsg: 'timestamp error', result: {} }]);
    const { b, h } = await startBybit(t);
    const before = t.reqs.length;
    b.command({ t: 'flatten', account: 'x' });
    await b.idle();
    expect(t.reqs.slice(before).filter((r) => r.method === 'POST')).toHaveLength(0);
    expect(h.statuses.at(-1)).toEqual(['error', expect.stringMatching(/cannot read positions/)]);
  }, 10_000);
});

describe('Bybit base URLs (bybit-exchange.github.io/docs/v5/guide, checked 2026-12-13)', () => {
  it('accepts the global, testnet, demo and regional mainnet hosts; refuses others', () => {
    for (const h of ['api.bybit.com', 'api.bytick.com', 'api-testnet.bybit.com', 'api-demo.bybit.com', 'api.bybit.eu', 'api.bybit.tr', 'api.bybit.kz', 'api.bybitgeorgia.ge', 'api.bybit.ae', 'api.bybit.id', 'api.manepa.jp', 'api.spark-fintech.com'])
      expect(bybitMod.validField('baseUrl', `https://${h}`)).toBe(true);
    for (const u of ['https://api.bybit.com.evil.example', 'http://api.bybit.eu', 'https://evil.example', 'https://api.bybit.eu/v5', 'https://u:p@api.bybit.ae'])
      expect(bybitMod.validField('baseUrl', u)).toBe(false);
    const spec = bybitMod.buildRequest({ method: 'GET', path: '/v5/position/list', query: { category: 'linear', symbol: 'BTCUSDT' } }, mctx({ baseUrl: 'https://api.bybit.eu', recvWindow: 5000 }));
    expect(spec.url.startsWith('https://api.bybit.eu/v5/position/list?')).toBe(true);
  });
});
