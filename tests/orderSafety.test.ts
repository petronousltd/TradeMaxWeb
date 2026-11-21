import { createRequire } from 'node:module';
import { describe, expect, it } from 'vitest';
import { BridgeCommand, BridgeLink, OrderCommand } from '../src/feeds/bridgeProtocol';
import { AlpacaBroker } from '../src/exec/brokers/alpaca';
import { BinanceUsdmBroker } from '../src/exec/brokers/binance';
import { BybitBroker } from '../src/exec/brokers/bybit';
import { OandaBroker } from '../src/exec/brokers/oanda';
import { lookupOrder, outcomeUnknown } from '../src/exec/brokers/outcome';
import type { BrokerContext, BrokerRequest, BrokerResponse, BrokerTransport } from '../src/exec/brokers/types';
import { LiveBroker } from '../src/exec/liveBroker';
import { DEFAULT_LIVE_LIMITS, LiveRiskGate, OrderIntent } from '../src/exec/liveRisk';
import { PaperBroker, Fill } from '../src/exec/paper';
import { brokerPointValue } from '../src/exec/pointValue';
import { LiveTrading, memoryKV } from '../src/exec/routing';
import { conversionProblem, metalOuncesPerLot, presetFor } from '../src/exec/tradeCalc';

// Order-safety fixes: unknown send outcomes, closePosition siblings, command serialisation, LIVE pending / risk /
// lock / point value, calculator metals + conversion, paper flatten slippage. Fake transports only — no network.

const require = createRequire(import.meta.url);
const NOON = Date.UTC(2026, 9, 27, 15, 0);
const tick = () => new Promise((r) => setTimeout(r, 0));
const settle = async (n = 10) => {
  for (let i = 0; i < n; i++) await tick();
};

type Reply = [number, unknown] | Promise<[number, unknown]>;
type Handler = (req: BrokerRequest) => Reply;

/** Fake main-process transport: per-route handlers (exact path or regex), may answer later (a pending request). */
class Fake implements BrokerTransport {
  readonly reqs: BrokerRequest[] = [];
  private readonly routes: Array<[string, string | RegExp, Handler]> = [];
  constructor(
    private readonly settingsV: Record<string, string | number | boolean | undefined>,
    private readonly fallback: [number, unknown] = [404, { message: 'no fake route' }],
  ) {}
  on(method: string, path: string | RegExp, h: Handler | unknown): this {
    this.routes.unshift([method, path, typeof h === 'function' ? (h as Handler) : () => [200, h]]);
    return this;
  }
  async request(_b: string, req: BrokerRequest): Promise<BrokerResponse> {
    this.reqs.push(JSON.parse(JSON.stringify(req)));
    const r = this.routes.find(([m, p]) => m === req.method && (typeof p === 'string' ? p === req.path : p.test(req.path)));
    const [status, body] = await (r ? r[2](req) : this.fallback);
    return { status, body: typeof body === 'string' ? body : JSON.stringify(body) };
  }
  open(): never {
    throw new Error('no sockets');
  }
  async settings() {
    return this.settingsV;
  }
  find(method: string, path: string | RegExp): BrokerRequest[] {
    return this.reqs.filter((r) => r.method === method && (typeof path === 'string' ? r.path === path : path.test(r.path)));
  }
}

function harness(transport: BrokerTransport, symbol: string, last?: number) {
  const events: Array<Record<string, unknown>> = [];
  const statuses: Array<[string, string]> = [];
  const ctx: BrokerContext = { symbol, transport, emit: (m) => events.push(m), status: (l, t) => statuses.push([l, t]), lastPrice: () => last, now: () => NOON };
  return { ctx, events, statuses, of: (t: string) => events.filter((e) => e.t === t) };
}

const NET_DOWN: [number, unknown] = [0, 'network error'];

// ───────────────────────────── outcome helpers ─────────────────────────────

describe('unknown ≠ rejected: classification', () => {
  it('timeouts / resets / 5xx are unknown; allow-list refusals and connection refused are not sent', () => {
    expect(outcomeUnknown({ status: 0, body: 'network error' })).toBe(true); // vendorNet timeout → destroy → 'network error'
    expect(outcomeUnknown({ status: 0, body: 'ECONNRESET' })).toBe(true);
    expect(outcomeUnknown({ status: 502, body: '' })).toBe(true);
    expect(outcomeUnknown({ status: 408, body: '' })).toBe(true);
    expect(outcomeUnknown({ status: 0, body: 'ECONNREFUSED' })).toBe(false);
    expect(outcomeUnknown({ status: 0, body: 'path not allowed: /x' })).toBe(false);
    expect(outcomeUnknown({ status: 400, body: '{}' })).toBe(false);
  });
  it('lookupOrder: found at once, absent only when every try says so, otherwise unknown', async () => {
    let n = 0;
    expect(await lookupOrder(async () => (++n < 2 ? { state: 'absent' } : { state: 'found', order: 1 }), 3, 0)).toEqual({ state: 'found', order: 1 });
    expect(await lookupOrder(async () => ({ state: 'absent' }), 3, 0)).toEqual({ state: 'absent' });
    expect(await lookupOrder(async () => ({ state: 'unknown', error: 'x' }), 3, 0)).toEqual({ state: 'unknown', error: 'x' });
  });
});

// ───────────────────────────── Binance ─────────────────────────────

const filters = (symbol: string) => ({
  symbol,
  filters: [
    { filterType: 'PRICE_FILTER', tickSize: '0.10' },
    { filterType: 'LOT_SIZE', minQty: '0.001', stepSize: '0.001' },
    { filterType: 'MARKET_LOT_SIZE', minQty: '0.001', stepSize: '0.001' },
    { filterType: 'MIN_NOTIONAL', notional: '100' },
  ],
});

function binance() {
  const t = new Fake({ baseUrl: 'https://demo-fapi.binance.com', hasApiKey: true, hasApiSecret: true }, [400, { code: -1000, msg: 'no route' }]);
  t.on('GET', '/fapi/v1/exchangeInfo', { symbols: [filters('BTCUSDT')] })
    .on('GET', '/fapi/v3/account', { totalWalletBalance: '1000', totalMarginBalance: '1000', totalUnrealizedProfit: '0' })
    .on('GET', '/fapi/v1/userTrades', (r: BrokerRequest) => [200, r.query?.limit === 1 ? [{ id: 100, orderId: 1, symbol: 'BTCUSDT', side: 'BUY', price: '1', qty: '1', realizedPnl: '0', time: 1 }] : []])
    .on('GET', '/fapi/v3/positionRisk', [])
    .on('POST', '/fapi/v1/algoOrder', (r: BrokerRequest) => [200, { algoId: 9000, clientAlgoId: r.query?.clientAlgoId, algoStatus: 'NEW' }])
    .on('DELETE', '/fapi/v1/algoOrder', (r: BrokerRequest) => [200, { clientAlgoId: r.query?.clientAlgoId, code: '200', msg: 'success' }]);
  return t;
}

async function startBinance(t: Fake) {
  const h = harness(t, 'BTCUSDT', 65_000);
  const b = new BinanceUsdmBroker(1e9, 1);
  b.start(h.ctx);
  await b.idle();
  return { b, h };
}

const bOrder = (o: Partial<OrderCommand> = {}): BridgeCommand => ({ t: 'order', id: 'TM1', account: 'x', symbol: 'BTCUSDT', side: 'buy', qty: 0.012, type: 'market', sl: 64_000, tp: 70_000, tif: 'day', tag: 't', ...o });

describe('Binance: unknown send outcome', () => {
  it('timeout, then the order is found FILLED by client id → ack + SL / TP, nothing re-sent', async () => {
    const t = binance()
      .on('POST', '/fapi/v1/order', () => NET_DOWN)
      .on('GET', '/fapi/v1/order', (r: BrokerRequest) => [200, { orderId: 5001, clientOrderId: r.query?.origClientOrderId, status: 'FILLED', executedQty: '0.012' }]);
    const { b, h } = await startBinance(t);
    b.command(bOrder());
    await b.idle();
    expect(t.find('POST', '/fapi/v1/order')).toHaveLength(1);
    expect(t.find('GET', '/fapi/v1/order')[0].query).toEqual({ symbol: 'BTCUSDT', origClientOrderId: 'TM1' });
    expect(h.of('order-reject')).toEqual([]);
    expect(h.of('order-ack')).toEqual([{ t: 'order-ack', id: 'TM1', account: 'binance-usdm', status: 'filled', brokerId: '5001' }]);
    expect(t.find('POST', '/fapi/v1/algoOrder').map((r) => r.query?.clientAlgoId)).toEqual(['TM1-sl', 'TM1-tp']);
    b.stop();
  });

  it('5xx and the order does not exist (-2013 on every lookup) → rejected, no protection', async () => {
    const t = binance()
      .on('POST', '/fapi/v1/order', () => [502, '<html>bad gateway</html>'])
      .on('GET', '/fapi/v1/order', () => [400, { code: -2013, msg: 'Order does not exist.' }]);
    const { b, h } = await startBinance(t);
    b.command(bOrder());
    await b.idle();
    expect(t.find('GET', '/fapi/v1/order')).toHaveLength(3);
    expect(h.of('order-reject')).toEqual([{ t: 'order-reject', id: 'TM1', account: 'binance-usdm', reason: expect.stringContaining('not found at Binance') }]);
    expect(t.find('POST', '/fapi/v1/algoOrder')).toHaveLength(0);
    b.stop();
  });

  it('lookups fail too → status error "outcome UNKNOWN", no reject, no re-send; resolved by a later poll', async () => {
    let lookupDown = true;
    const t = binance()
      .on('POST', '/fapi/v1/order', () => [0, 'ETIMEDOUT'])
      .on('GET', '/fapi/v1/order', () => (lookupDown ? NET_DOWN : [200, { orderId: 77, status: 'NEW', executedQty: '0' }]));
    const { b, h } = await startBinance(t);
    b.command(bOrder({ type: 'limit', price: 64_500 }));
    await b.idle();
    expect(h.of('order-reject')).toEqual([]);
    expect(h.of('order-ack')).toEqual([]);
    expect(h.statuses.some(([l, s]) => l === 'error' && /outcome UNKNOWN/.test(s) && /NOT re-sent/.test(s))).toBe(true);
    expect(t.find('POST', '/fapi/v1/order')).toHaveLength(1);
    lookupDown = false;
    await b.pollNow();
    expect(h.of('order-ack')).toEqual([{ t: 'order-ack', id: 'TM1', account: 'binance-usdm', status: 'new', brokerId: '77' }]);
    expect(t.find('POST', '/fapi/v1/algoOrder')).toHaveLength(0); // working limit: SL waits for the fill
    expect(t.find('POST', '/fapi/v1/order')).toHaveLength(1);
    b.stop();
  });

  it('a request refused before sending (status 0 with a reason) is a plain reject, no lookup', async () => {
    const t = binance().on('POST', '/fapi/v1/order', () => [0, 'Binance API key not set (Tools → Connections)']);
    const { b, h } = await startBinance(t);
    b.command(bOrder());
    await b.idle();
    expect(h.of('order-reject')[0]).toMatchObject({ id: 'TM1', reason: expect.stringContaining('API key not set') });
    expect(t.find('GET', '/fapi/v1/order')).toHaveLength(0);
    b.stop();
  });

  it('STOP_MARKET entry: the algo order is looked up by clientAlgoId', async () => {
    const t = binance()
      .on('POST', '/fapi/v1/algoOrder', (r: BrokerRequest) => (r.query?.clientAlgoId === 'TM1' ? NET_DOWN : [200, { algoId: 1 }]))
      .on('GET', '/fapi/v1/algoOrder', (r: BrokerRequest) => [200, { algoId: 4242, clientAlgoId: r.query?.clientAlgoId, algoStatus: 'NEW' }]);
    const { b, h } = await startBinance(t);
    b.command(bOrder({ type: 'stop', price: 66_000 }));
    await b.idle();
    expect(t.find('GET', '/fapi/v1/algoOrder')[0].query).toEqual({ clientAlgoId: 'TM1' });
    expect(h.of('order-ack')).toEqual([{ t: 'order-ack', id: 'TM1', account: 'binance-usdm', status: 'new', brokerId: '4242' }]);
    b.stop();
  });
});

describe('Binance: closePosition siblings never outlive the position', () => {
  it('the SL fills → the TP is cancelled', async () => {
    const t = binance().on('POST', '/fapi/v1/order', () => [200, { orderId: 5001, status: 'FILLED', executedQty: '0.012' }]);
    const { b } = await startBinance(t);
    b.command(bOrder());
    await b.idle();
    t.on('GET', '/fapi/v1/userTrades', (r: BrokerRequest) => [200, r.query?.fromId === 101 ? [{ id: 101, orderId: 7777, symbol: 'BTCUSDT', side: 'SELL', price: '63990', qty: '0.012', realizedPnl: '-12', time: 5 }] : []]);
    t.on('GET', '/fapi/v1/algoOrder', (r: BrokerRequest) => [200, { clientAlgoId: r.query?.clientAlgoId, actualOrderId: r.query?.clientAlgoId === 'TM1-sl' ? '7777' : '' }]);
    await b.pollNow();
    expect(t.find('DELETE', '/fapi/v1/algoOrder').map((r) => r.query)).toEqual([{ clientAlgoId: 'TM1-tp' }]);
    b.stop();
  });

  it('the TP fills → the SL is cancelled; a failed cancel is reported', async () => {
    const t = binance()
      .on('POST', '/fapi/v1/order', () => [200, { orderId: 5001, status: 'FILLED', executedQty: '0.012' }])
      .on('DELETE', '/fapi/v1/algoOrder', () => [400, { code: -1021, msg: 'Timestamp outside recvWindow' }]);
    const { b, h } = await startBinance(t);
    b.command(bOrder());
    await b.idle();
    t.on('GET', '/fapi/v1/userTrades', (r: BrokerRequest) => [200, r.query?.fromId === 101 ? [{ id: 101, orderId: 8888, symbol: 'BTCUSDT', side: 'SELL', price: '70000', qty: '0.012', realizedPnl: '60', time: 5 }] : []]);
    t.on('GET', '/fapi/v1/algoOrder', (r: BrokerRequest) => [200, { clientAlgoId: r.query?.clientAlgoId, actualOrderId: r.query?.clientAlgoId === 'TM1-tp' ? '8888' : '' }]);
    await b.pollNow();
    expect(t.find('DELETE', '/fapi/v1/algoOrder').map((r) => r.query)).toEqual([{ clientAlgoId: 'TM1-sl' }]);
    expect(h.statuses.some(([l, s]) => l === 'warn' && s.includes('TM1-sl') && s.includes('later position'))).toBe(true);
    b.stop();
  });

  it('the position goes flat without an attributed fill → both are cancelled', async () => {
    const t = binance().on('POST', '/fapi/v1/order', () => [200, { orderId: 5001, status: 'FILLED', executedQty: '0.012' }]);
    t.on('GET', '/fapi/v3/positionRisk', [{ symbol: 'BTCUSDT', positionAmt: '0.012', entryPrice: '65000', unRealizedProfit: '1' }]);
    const { b } = await startBinance(t);
    b.command(bOrder());
    await b.idle();
    await b.pollNow();
    expect(t.find('DELETE', '/fapi/v1/algoOrder')).toHaveLength(0);
    t.on('GET', '/fapi/v3/positionRisk', []); // closed in the Binance app
    await b.pollNow();
    expect(t.find('DELETE', '/fapi/v1/algoOrder').map((r) => r.query?.clientAlgoId).sort()).toEqual(['TM1-sl', 'TM1-tp']);
    b.stop();
  });

  it('a limit entry moved before it fills keeps the new SL level for when it fills', async () => {
    const t = binance().on('POST', '/fapi/v1/order', () => [200, { orderId: 5001, status: 'NEW', executedQty: '0' }]);
    const { b } = await startBinance(t);
    b.command(bOrder({ type: 'limit', price: 64_500 }));
    b.command({ t: 'modify', id: 'TM1', account: 'x', sl: 63_500 });
    await b.idle();
    expect(t.find('POST', '/fapi/v1/algoOrder')).toHaveLength(0);
    t.on('GET', '/fapi/v1/userTrades', (r: BrokerRequest) => [200, r.query?.fromId === 101 ? [{ id: 101, orderId: 5001, symbol: 'BTCUSDT', side: 'BUY', price: '64500', qty: '0.012', realizedPnl: '0', time: 5 }] : []]);
    await b.pollNow();
    expect(t.find('POST', '/fapi/v1/algoOrder').map((r) => [r.query?.clientAlgoId, r.query?.triggerPrice])).toEqual([
      ['TM1-sl', '63500.0'],
      ['TM1-tp', '70000.0'],
    ]);
    b.stop();
  });
});

// ───────────────────────────── Bybit ─────────────────────────────

function bybit() {
  const ok = (result: unknown) => [200, { retCode: 0, retMsg: 'OK', result }];
  return new Fake({ baseUrl: 'https://api-testnet.bybit.com', hasApiKey: true, hasApiSecret: true }, [200, { retCode: 10001, retMsg: 'no route' }])
    .on('GET', '/v5/market/instruments-info', { retCode: 0, result: { list: [{ symbol: 'BTCUSDT', priceFilter: { tickSize: '0.10' }, lotSizeFilter: { qtyStep: '0.001', minOrderQty: '0.001', minNotionalValue: '5' } }] } })
    .on('GET', '/v5/account/wallet-balance', () => ok({ list: [{ totalWalletBalance: '1000', totalEquity: '1000', totalPerpUPL: '0' }] }))
    .on('GET', '/v5/position/list', () => ok({ list: [] }))
    .on('GET', '/v5/execution/list', () => ok({ list: [] }));
}

async function startBybit(t: Fake) {
  const h = harness(t, 'BTCUSDT', 65_000);
  const b = new BybitBroker(1e9, 1);
  b.start(h.ctx);
  await b.idle();
  return { b, h };
}

describe('Bybit: unknown send outcome', () => {
  it('504 on create → found in the order history by orderLinkId → ack, not rejected', async () => {
    const t = bybit()
      .on('POST', '/v5/order/create', () => [504, 'gateway timeout'])
      .on('GET', '/v5/order/realtime', { retCode: 0, result: { list: [] } })
      .on('GET', '/v5/order/history', (r: BrokerRequest) => [200, { retCode: 0, result: { list: [{ orderId: 'b-1', orderLinkId: r.query?.orderLinkId, orderStatus: 'Filled', cumExecQty: '0.012' }] } }]);
    const { b, h } = await startBybit(t);
    b.command(bOrder());
    await b.idle();
    expect(t.find('GET', '/v5/order/realtime')[0].query).toEqual({ category: 'linear', symbol: 'BTCUSDT', orderLinkId: 'TM1' });
    expect(h.of('order-reject')).toEqual([]);
    expect(h.of('order-ack')).toEqual([{ t: 'order-ack', id: 'TM1', account: 'bybit', status: 'filled', brokerId: 'b-1' }]);
    expect(t.find('POST', '/v5/order/create')).toHaveLength(1);
    b.stop();
  });

  it('retCode 10000 (server timeout) and nowhere to be found → rejected; lookups down → unknown, no reject', async () => {
    const t = bybit()
      .on('POST', '/v5/order/create', () => [200, { retCode: 10000, retMsg: 'Server Timeout' }])
      .on('GET', /^\/v5\/order\/(realtime|history)$/, { retCode: 0, result: { list: [] } });
    const { b, h } = await startBybit(t);
    b.command(bOrder());
    await b.idle();
    expect(h.of('order-reject')[0]).toMatchObject({ id: 'TM1', reason: expect.stringContaining('not found at Bybit') });

    t.on('GET', /^\/v5\/order\/(realtime|history)$/, () => NET_DOWN);
    b.command(bOrder({ id: 'TM2' }));
    await b.idle();
    expect(h.of('order-reject')).toHaveLength(1);
    expect(h.statuses.some(([l, s]) => l === 'error' && s.includes('TM2') && /UNKNOWN/.test(s))).toBe(true);
    b.stop();
  });
});

// ───────────────────────────── OANDA / Alpaca ─────────────────────────────

const ACC = '101-004-1234567-001';
const oOrder = (o: Partial<OrderCommand> = {}): OrderCommand => ({ t: 'order', id: 'TM1', account: 'A', symbol: 'EUR_USD', side: 'buy', qty: 1000, type: 'market', sl: 1.075, tp: 1.09, tif: 'day', tag: 't', ...o });

function oanda() {
  return new Fake({ environment: 'practice', accountId: ACC, hasToken: true })
    .on('GET', /\/summary$/, { account: { id: ACC, currency: 'USD', balance: '1000', NAV: '1000', unrealizedPL: '0', lastTransactionID: '1' } })
    .on('GET', /\/instruments$/, { instruments: [{ name: 'EUR_USD', displayPrecision: 5, tradeUnitsPrecision: 0 }] })
    .on('GET', /\/openPositions$/, { positions: [] })
    .on('GET', /\/orders$/, { orders: [] });
}

async function startOanda(t: Fake) {
  const h = harness(t, 'EUR_USD');
  const b = new OandaBroker({ pollMs: 3_600_000, retryMs: 1 });
  b.start(h.ctx);
  await b.ready$;
  return { b, h };
}

describe('OANDA: unknown send outcome + serialised commands', () => {
  it('connection reset → GET /orders/@id FILLED → ack filled; 404 → reject; 503 lookups → unknown', async () => {
    const t = oanda()
      .on('POST', /\/orders$/, () => [0, 'ECONNRESET'])
      .on('GET', /\/orders\/@TM1$/, { order: { id: '6357', state: 'FILLED' } })
      .on('GET', /\/orders\/@TM2$/, () => [404, { errorMessage: 'The order specified does not exist' }])
      .on('GET', /\/orders\/@TM3$/, () => [503, { errorMessage: 'unavailable' }]);
    const { b, h } = await startOanda(t);
    b.command(oOrder());
    b.command(oOrder({ id: 'TM2' }));
    b.command(oOrder({ id: 'TM3' }));
    await b.idle();
    expect(h.of('order-ack')).toEqual([{ t: 'order-ack', id: 'TM1', account: ACC, status: 'filled', brokerId: '6357' }]);
    expect(h.of('order-reject')).toEqual([{ t: 'order-reject', id: 'TM2', account: ACC, reason: expect.stringContaining('not found at OANDA') }]);
    expect(h.statuses.some(([l, s]) => l === 'error' && s.includes('TM3') && /UNKNOWN/.test(s))).toBe(true);
    expect(t.find('POST', /\/orders$/)).toHaveLength(3);
    b.stop();
  });

  it('a kill-switch flatten waits for the in-flight order', async () => {
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    const t = oanda().on('POST', /\/orders$/, async () => {
      await gate;
      return [201, { orderCreateTransaction: { id: '7' }, orderFillTransaction: { id: '8', type: 'ORDER_FILL', clientOrderID: 'TM1', instrument: 'EUR_USD', units: '1000', price: '1.08', reason: 'MARKET_ORDER', tradeOpened: { tradeID: '8' } } }];
    });
    const { b } = await startOanda(t);
    t.reqs.length = 0;
    b.command(oOrder());
    b.command({ t: 'flatten', account: 'A' });
    await settle();
    expect(t.reqs.map((r) => `${r.method} ${r.path.replace(`/v3/accounts/${ACC}`, '')}`)).toEqual(['POST /orders']);
    release();
    await b.idle();
    const seq = t.reqs.map((r) => `${r.method} ${r.path.replace(`/v3/accounts/${ACC}`, '')}`);
    expect(seq.indexOf('GET /orders')).toBeGreaterThan(seq.indexOf('POST /orders'));
    b.stop();
  });
});

function alpaca() {
  return new Fake({ environment: 'paper', hasKeyId: true, hasSecretKey: true })
    .on('GET', '/v2/account', { id: 'u', account_number: 'PA1', status: 'ACTIVE', currency: 'USD', cash: '1000', equity: '1000' })
    .on('GET', '/v2/account/activities/FILL', [])
    .on('GET', '/v2/positions', [])
    .on('GET', '/v2/orders', [])
    .on('DELETE', '/v2/positions', () => [207, []]);
}

async function startAlpaca(t: Fake) {
  const h = harness(t, 'AAPL');
  const b = new AlpacaBroker({ pollMs: 3_600_000, retryMs: 1 });
  b.start(h.ctx);
  await b.ready$;
  return { b, h };
}

describe('Alpaca: unknown send outcome + serialised commands', () => {
  it('500 on POST → found by client_order_id → ack; 404 → reject', async () => {
    const t = alpaca()
      .on('POST', '/v2/orders', () => [500, { message: 'internal error' }])
      .on('GET', '/v2/orders:by_client_order_id', (r: BrokerRequest) =>
        r.query?.client_order_id === 'TM1' ? [200, { id: '61e69015-8549-4bfd-b9c3-01e75843f47d', client_order_id: 'TM1', status: 'accepted', legs: [] }] : [404, { message: 'order not found' }],
      );
    const { b, h } = await startAlpaca(t);
    b.command(oOrder({ symbol: 'AAPL', qty: 10, sl: 200, tp: 220 }));
    b.command(oOrder({ id: 'TM2', symbol: 'AAPL', qty: 10, sl: 200, tp: 220 }));
    await b.idle();
    expect(h.of('order-ack')).toEqual([{ t: 'order-ack', id: 'TM1', account: 'PA1', status: 'accepted', brokerId: '61e69015-8549-4bfd-b9c3-01e75843f47d' }]);
    expect(h.of('order-reject')).toEqual([{ t: 'order-reject', id: 'TM2', account: 'PA1', reason: expect.stringContaining('not found at Alpaca') }]);
    expect(t.find('POST', '/v2/orders')).toHaveLength(2);
    b.stop();
  });

  it('a kill-switch flatten waits for the in-flight order', async () => {
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    const t = alpaca().on('POST', '/v2/orders', async () => {
      await gate;
      return [200, { id: '61e69015-8549-4bfd-b9c3-01e75843f47d', client_order_id: 'TM1', status: 'accepted' }];
    });
    const { b } = await startAlpaca(t);
    t.reqs.length = 0;
    b.command(oOrder({ symbol: 'AAPL', qty: 10, sl: 200, tp: 220 }));
    b.command({ t: 'flatten', account: 'A' });
    await settle();
    expect(t.find('DELETE', '/v2/positions')).toHaveLength(0);
    release();
    await b.idle();
    expect(t.reqs.map((r) => `${r.method} ${r.path}`).slice(0, 2)).toEqual(['POST /v2/orders', 'DELETE /v2/positions']);
    b.stop();
  });
});

describe('broker modules: read-only lookup paths are allowed', () => {
  const ctx = (fields: Record<string, unknown>, secrets: Record<string, string>) => ({ fields, secret: (n: string) => secrets[n], now: () => 1 });
  it('Bybit GET /v5/order/history (signed), Binance / OANDA / Alpaca lookups', () => {
    const by = require('../electron/brokers/bybit.cjs');
    expect(by.buildRequest({ method: 'GET', path: '/v5/order/history', query: { category: 'linear', orderLinkId: 'TM1' } }, ctx({ baseUrl: 'https://api-testnet.bybit.com' }, { apiKey: 'k', apiSecret: 's' })).url).toContain('/v5/order/history?category=linear&orderLinkId=TM1');
    expect(() => by.buildRequest({ method: 'POST', path: '/v5/order/history' }, ctx({}, { apiKey: 'k', apiSecret: 's' }))).toThrow(/not allowed/);
    const bn = require('../electron/brokers/binance-usdm.cjs');
    expect(bn.buildRequest({ method: 'GET', path: '/fapi/v1/order', query: { symbol: 'BTCUSDT', origClientOrderId: 'TM1' } }, ctx({}, { apiKey: 'k', apiSecret: 's' })).method).toBe('GET');
    const oa = require('../electron/brokers/oanda.cjs');
    expect(oa.buildRequest({ method: 'GET', path: `/v3/accounts/${ACC}/orders/@TM1` }, ctx({ accountId: ACC }, { token: 't' })).method).toBe('GET');
    const al = require('../electron/brokers/alpaca.cjs');
    expect(al.buildRequest({ method: 'GET', path: '/v2/orders:by_client_order_id', query: { client_order_id: 'TM1' } }, ctx({}, { keyId: 'k', secretKey: 's' })).method).toBe('GET');
  });
});

// ───────────────────────────── LIVE controller / risk ─────────────────────────────

const intent = (o: Partial<OrderIntent> = {}): OrderIntent => ({ source: 'manual', symbol: 'NQ', side: 'buy', qty: 1, stop: 19_990, target: 20_020, refPrice: 20_000, pointValue: 2, positionQty: 0, ...o });
const gateOf = (l = {}) => {
  const g = new LiveRiskGate({ ...DEFAULT_LIVE_LIMITS, maxRiskPerTrade: 1000, ...l });
  g.chartSymbol = 'NQ';
  return g;
};

describe('live risk gate fixes', () => {
  it('consecutive losses count trades, not fills: a 3-fill stop is one loss (audit fix)', () => {
    const g = gateOf({ maxConsecLosses: 3, maxDailyLoss: 0 });
    expect(g.onExit(-50, 1, NOON, false)).toBeUndefined();
    expect(g.onExit(-50, 1, NOON, false)).toBeUndefined();
    expect(g.onExit(-50, 1, NOON, true)).toBeUndefined();
    expect(g.consecLosses).toBe(1);
    expect(g.check(intent(), NOON).ok).toBe(true);
    // A winning partial then a losing close: the trade's net P&L decides (+30 − 10 = win → streak resets).
    g.onExit(30, 1, NOON, false);
    g.onExit(-10, 1, NOON, true);
    expect(g.consecLosses).toBe(0);
  });
  it('maxDailyLoss 0 = no daily-loss limit (at 0 P&L and in a loss)', () => {
    const g = gateOf({ maxDailyLoss: 0 });
    expect(g.check(intent(), NOON).ok).toBe(true);
    expect(g.setUnrealized(-5000, NOON)).toBeUndefined();
    expect(g.check(intent(), NOON).ok).toBe(true);
  });
  it('take-profit must be on the profit side of the entry', () => {
    const g = gateOf();
    expect(g.check(intent({ target: 19_995 }), NOON)).toMatchObject({ ok: false, reason: expect.stringMatching(/take-profit 19995 is not on the profit side of 20000/) });
    expect(g.check(intent({ target: 20_000 }), NOON).ok).toBe(false);
    expect(g.check(intent({ side: 'sell', stop: 20_010, target: 20_005 }), NOON)).toMatchObject({ ok: false, reason: expect.stringMatching(/below it for a sell/) });
    expect(g.check(intent({ side: 'sell', stop: 20_010, target: 19_980 }), NOON).ok).toBe(true);
    expect(g.check(intent({ target: undefined }), NOON).ok).toBe(true);
  });
});

function liveBroker() {
  const sent: BridgeCommand[] = [];
  const lb = new LiveBroker({
    send: (c) => (sent.push(c), true),
    account: 'A',
    symbol: 'NQ',
    approve: () => ({ ok: true, riskUsd: 1 }),
    sent: () => undefined,
    pointValue: () => 2,
    lastPrice: () => 20_000,
    tick: () => 0.25,
    algoStopTicks: () => 0,
    now: () => NOON,
  });
  return { lb, sent };
}

describe('LiveBroker: terminal acks clear the working entry', () => {
  for (const status of ['expired', 'cancelled', 'canceled', 'rejected']) {
    it(`ack "${status}" → a new entry is allowed again`, () => {
      const { lb, sent } = liveBroker();
      expect(lb.enterFor('manual', 'long', 1, 19_990, 20_020, 't', 19_995)).toBeUndefined();
      const id = (sent[0] as OrderCommand).id;
      lb.onExec({ t: 'order-ack', id: 'other', status });
      expect(lb.hasPending).toBe(true);
      lb.onExec({ t: 'order-ack', id, status: 'working' });
      expect(lb.hasPending).toBe(true);
      lb.onExec({ t: 'order-ack', id, status: status.toUpperCase() });
      expect(lb.hasPending).toBe(false);
      expect(lb.enterFor('manual', 'long', 1, 19_990, 20_020, 't')).toBeUndefined();
    });
  }
  it('keeps the broker-reported open P&L until a fill changes the position', () => {
    const { lb } = liveBroker();
    lb.onExec({ t: 'position', account: 'A', symbol: 'NQ', qty: 1, avg: 19_000, upnl: 123.45 });
    expect(lb.upnl).toBe(123.45);
    lb.onExec({ t: 'fill', id: 'x', account: 'A', symbol: 'NQ', side: 'buy', qty: 1, price: 19_100, ts: NOON, role: 'entry' });
    expect(lb.upnl).toBeUndefined();
  });
});

function link(connected = true) {
  const sent: BridgeCommand[] = [];
  const l = new BridgeLink('broker', (line) => (sent.push(JSON.parse(line)), true));
  l.handle({ t: 'account', id: 'A', name: 'A', currency: 'USD', allowOrders: true, demo: true });
  l.lastDataAt = NOON;
  if (!connected) l.setConnected(false, 'blip');
  return { l, sent };
}

const arm = (live: LiveTrading, l: BridgeLink, o: Record<string, unknown> = {}) =>
  live.arm({ mode: 'live-manual', link: l, account: 'A', typed: 'A', symbol: 'EUR_USD', feedKind: 'oanda', pointValue: 1, tick: 0.00001, lastPrice: () => 1.08, ...o });

describe('LIVE controller: daily risk lock = account-wide flatten', () => {
  it('trips → flatten ALL on the account (no symbol), alert, PAPER — sent even while the link reads disconnected', () => {
    const live = new LiveTrading(memoryKV(), () => NOON);
    live.setLimits({ maxDailyLoss: 100, maxQtyPerOrder: 100_000, maxPosition: 100_000 });
    const { l, sent } = link();
    // Registered before arm → runs before the controller sees the event: the link momentarily reads disconnected.
    l.onExec(() => void (l.connected = false));
    expect(arm(live, l)).toEqual({ ok: true });
    const alerts: string[] = [];
    live.onAlert((_lvl, text) => alerts.push(text));
    l.handle({ t: 'position', account: 'A', symbol: 'EUR_USD', qty: 1000, avg: 1.1, upnl: -150 });
    expect(sent.at(-1)).toEqual({ t: 'flatten', account: 'A' });
    expect(live.mode).toBe('paper');
    expect(alerts.some((a) => /locked for today/.test(a) && /FLATTEN ALL/.test(a) && /sent/.test(a))).toBe(true);
    expect(live.audit.entries.some((e) => e.kind === 'kill' && /risk lock/.test(e.text))).toBe(true);
  });

  it('tick() prefers the broker-reported open P&L over the point-value estimate', () => {
    const live = new LiveTrading(memoryKV(), () => NOON);
    live.setLimits({ maxDailyLoss: 100 });
    const { l } = link();
    arm(live, l, { pointValue: 2 }); // a wrong futures-style point value would give −0.2 × 1000 × 2 = −400
    l.handle({ t: 'position', account: 'A', symbol: 'EUR_USD', qty: 1000, avg: 1.28, upnl: -20 });
    live.tick();
    expect(live.gate.unrealized).toBe(-20);
    expect(live.mode).toBe('live-manual');
  });

  it('price-dependent point value (USD_JPY on a USD account) feeds the gate and realised P&L', () => {
    const live = new LiveTrading(memoryKV(), () => NOON);
    let pvCalls = 0;
    const { l } = link();
    arm(live, l, { symbol: 'USD_JPY', pointValue: 99, pointValueAt: (p: number) => (pvCalls++, 1 / p), lastPrice: () => 150 });
    expect(live.pointValue(150)).toBeCloseTo(1 / 150);
    expect(live.pointValue(undefined)).toBe(99);
    expect(pvCalls).toBe(1);
  });
});

describe('point value for direct broker links', () => {
  const pv = (symbol: string, accountCurrency: string | undefined, price: number | undefined, feedKind = 'oanda', broker?: number) => brokerPointValue({ symbol, feedKind, accountCurrency, price, broker, setting: 2 });
  it('FX quote → account from the instrument price; perps 1; stocks 1; broker value wins', () => {
    expect(pv('EUR_USD', 'USD', 1.08)).toEqual({ value: 1, source: 'instrument' });
    expect(pv('USD_JPY', 'USD', 150).value).toBeCloseTo(1 / 150);
    expect(pv('XAU_USD', 'USD', 2400)).toEqual({ value: 1, source: 'instrument' });
    expect(pv('BTCUSDT', 'USDT', 65_000, 'binance')).toEqual({ value: 1, source: 'instrument' });
    expect(pv('BTCUSDT', 'USD', 65_000, 'bybit')).toEqual({ value: 1, source: 'instrument' });
    expect(pv('AAPL', 'USD', 200, 'alpaca')).toEqual({ value: 1, source: 'instrument' });
    expect(pv('R_75', 'USD', 1000, 'deriv', 0.05)).toEqual({ value: 0.05, source: 'broker' });
  });
  it('unknown conversion → the setting, with a visible warning', () => {
    const r = pv('EUR_GBP', 'USD', 0.85);
    expect(r).toMatchObject({ value: 2, source: 'setting', warning: expect.stringMatching(/EUR_GBP.*GBP → USD/) });
    expect(pv('USD_JPY', 'USD', undefined).source).toBe('setting');
    expect(pv('EUR_USD', undefined, 1.08).warning).toMatch(/account currency/);
  });
});

// ───────────────────────────── calculator / paper ─────────────────────────────

describe('trade calculator: metals and unknown conversion', () => {
  it('gold is 100 oz per lot, silver 5,000 oz (MT5 standard); index CFDs stay 1', () => {
    expect(presetFor('cfd', 'XAU/USD', 0.01).contractSize).toBe(100);
    expect(presetFor('cfd', 'XAU_USD', 0.01).contractSize).toBe(100);
    expect(presetFor('cfd', 'XAGUSD', 0.001).contractSize).toBe(5000);
    expect(presetFor('cfd', 'NAS100_USD', 1).contractSize).toBe(1);
    expect(metalOuncesPerLot('EUR/USD')).toBeUndefined();
  });
  it('EUR/GBP on a USD account without a rate → asks for it instead of silently using 1', () => {
    expect(conversionProblem('EUR/GBP', 0.85, 'USD', 1)).toMatch(/GBP → USD rate is unknown.*enter it/);
    expect(conversionProblem('EUR/GBP', 0.85, 'USD', 1.27)).toBeUndefined();
    expect(conversionProblem('EUR/USD', 1.08, 'USD', 1)).toBeUndefined();
  });
});

describe('paper broker: flatten pays market slippage, targets keep their price', () => {
  const run = (exit: 'flatten' | 'target' | 'stop', side: 'long' | 'short') => {
    const b = new PaperBroker(0.25);
    const fills: Fill[] = [];
    b.onFill((f) => fills.push(f));
    b.enter(side, 1, side === 'long' ? 90 : 110, side === 'long' ? 105 : 95, 't');
    b.onTrade({ ts: 1, price: 100, size: 1, side: 'buy' } as never);
    if (exit === 'flatten') {
      b.flatten('x');
      b.onTrade({ ts: 2, price: 101, size: 1, side: 'buy' } as never);
    } else if (exit === 'target') b.onTrade({ ts: 2, price: side === 'long' ? 106 : 94, size: 1, side: 'buy' } as never);
    else b.onTrade({ ts: 2, price: side === 'long' ? 89 : 111, size: 1, side: 'buy' } as never);
    return fills[1];
  };
  it('long / short flatten, target, stop', () => {
    expect(run('flatten', 'long')).toMatchObject({ kind: 'flatten', price: 100.75 });
    expect(run('flatten', 'short')).toMatchObject({ kind: 'flatten', price: 101.25 });
    expect(run('target', 'long')).toMatchObject({ kind: 'target', price: 105 });
    expect(run('target', 'short')).toMatchObject({ kind: 'target', price: 95 });
    expect(run('stop', 'long')).toMatchObject({ kind: 'stop', price: 88.75 });
  });
});
