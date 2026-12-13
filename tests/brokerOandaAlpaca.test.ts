import { mkdtempSync, rmSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, afterEach, describe, expect, it } from 'vitest';
import { BookSnapshot, Trade } from '../src/core/types';
import { BridgeHistory, OrderCommand } from '../src/feeds/bridgeProtocol';
import { OANDA_DEFAULT_SYMBOL, OANDA_SYMBOL_PRESETS, oandaCandles, OandaFeed, oandaInstrument, oandaQuote, oandaRowSize } from '../src/feeds/oanda';
import { ALPACA_BROKER, AlpacaBroker, alpacaPrice } from '../src/exec/brokers/alpaca';
import { OANDA_BROKER, OandaBroker } from '../src/exec/brokers/oanda';
import type { BrokerContext, BrokerRequest, BrokerResponse, BrokerTransport } from '../src/exec/brokers/types';

const require = createRequire(import.meta.url);
const NOW = Date.UTC(2026, 9, 30, 14, 0, 0);
const wait = (ms = 0) => new Promise((r) => setTimeout(r, ms));
const settle = async () => {
  for (let i = 0; i < 5; i++) await wait(0);
};

// ───────────────────────────── fake broker transport ─────────────────────────────

type Handler = (r: BrokerRequest) => { status: number; body: unknown } | undefined;
interface Call extends BrokerRequest {
  broker: string;
}

class FakeBrokerTransport implements BrokerTransport {
  calls: Call[] = [];
  routes: Array<[string, RegExp, Handler]> = [];
  constructor(private readonly cfg: Record<string, Record<string, string | number | boolean | undefined>>) {}
  on(method: string, path: RegExp, h: Handler | { status: number; body: unknown }): this {
    this.routes.unshift([method, path, typeof h === 'function' ? h : () => h]);
    return this;
  }
  async request(broker: string, req: BrokerRequest): Promise<BrokerResponse> {
    this.calls.push({ broker, ...JSON.parse(JSON.stringify(req)) });
    for (const [m, re, h] of this.routes)
      if (m === req.method && re.test(req.path)) {
        const out = h(req);
        if (out) return { status: out.status, body: typeof out.body === 'string' ? out.body : JSON.stringify(out.body) };
      }
    return { status: 404, body: JSON.stringify({ errorMessage: 'no fake route', message: 'no fake route' }) };
  }
  open(): never {
    throw new Error('no sockets in this test');
  }
  async settings(broker: string) {
    return this.cfg[broker] ?? {};
  }
  find(method: string, path: RegExp): Call[] {
    return this.calls.filter((c) => c.method === method && path.test(c.path));
  }
}

function ctxFor(symbol: string, transport: BrokerTransport) {
  const events: Array<Record<string, unknown>> = [];
  const statuses: Array<[string, string]> = [];
  const ctx: BrokerContext = { symbol, transport, emit: (m) => events.push(m), status: (l, t) => statuses.push([l, t]), lastPrice: () => undefined, now: () => NOW };
  return { ctx, events, statuses, of: (t: string) => events.filter((e) => e.t === t) };
}

const order = (o: Partial<OrderCommand>): OrderCommand => ({ t: 'order', id: 'TM1', account: 'A', symbol: 'EUR_USD', side: 'buy', qty: 1000, type: 'market', sl: 1.075, tp: 1.09, tif: 'day', tag: 'manual:test', ...o });

// ───────────────────────────── OANDA (doc-shaped JSON from developer.oanda.com/rest-live-v20) ─────────────────────────────

const ACC = '101-004-1234567-001';
const A = `/v3/accounts/${ACC}`;

function oandaFake() {
  return new FakeBrokerTransport({ oanda: { environment: 'practice', accountId: ACC, hasToken: true } })
    .on('GET', /\/summary$/, { status: 200, body: { account: { id: ACC, alias: 'Primary', currency: 'USD', balance: '100000.0000', NAV: '100012.5000', unrealizedPL: '12.5000', lastTransactionID: '6356' }, lastTransactionID: '6356' } })
    .on('GET', /\/instruments$/, (r) => ({
      status: 200,
      body: {
        instruments: [
          { name: 'EUR_USD', type: 'CURRENCY', displayName: 'EUR/USD', pipLocation: -4, displayPrecision: 5, tradeUnitsPrecision: 0, minimumTradeSize: '1' },
          { name: 'XAU_USD', type: 'METAL', displayName: 'Gold', pipLocation: -2, displayPrecision: 3, tradeUnitsPrecision: 0, minimumTradeSize: '1' },
        ].filter((i) => String(r.query?.instruments ?? '').split(',').includes(i.name)),
        lastTransactionID: '6356',
      },
    }))
    .on('GET', /\/openPositions$/, { status: 200, body: { positions: [{ instrument: 'XAU_USD', long: { units: '0', unrealizedPL: '0.0000' }, short: { units: '-2', averagePrice: '2410.115', tradeIDs: ['6300'], unrealizedPL: '-3.2000' }, unrealizedPL: '-3.2000', pl: '0' }], lastTransactionID: '6356' } });
}

describe('OANDA broker (src/exec/brokers/oanda.ts)', () => {
  const brokers: Array<{ stop(): void }> = [];
  afterEach(() => brokers.splice(0).forEach((b) => b.stop()));
  const startOanda = async (t: FakeBrokerTransport, symbol = 'EUR_USD') => {
    const b = new OandaBroker({ pollMs: 3_600_000 });
    brokers.push(b);
    const c = ctxFor(symbol, t);
    b.start(c.ctx);
    await b.ready$;
    return { b, ...c };
  };

  it('kind and account: summary → account (NAV as equity, practice = demo), open positions', async () => {
    expect(OANDA_BROKER).toMatchObject({ broker: 'oanda', feedKinds: ['oanda'] });
    expect(OANDA_BROKER.create().broker).toBe('oanda');
    const t = oandaFake();
    const { of } = await startOanda(t);
    expect(of('account')[0]).toMatchObject({ id: ACC, balance: 100000, equity: 100012.5, currency: 'USD', ordersAllowed: true, demo: true });
    expect(of('position')).toEqual(
      expect.arrayContaining([
        { t: 'position', account: ACC, symbol: 'XAU_USD', qty: -2, avg: 2410.115, upnl: -3.2 },
        { t: 'position', account: ACC, symbol: 'EUR_USD', qty: 0, avg: 0 },
      ]),
    );
    expect(t.calls.every((c) => c.broker === 'oanda' && c.path.startsWith(A))).toBe(true);
  });

  it('refuses to trade without an account id / token', async () => {
    const t = new FakeBrokerTransport({ oanda: { environment: 'practice', accountId: '', hasToken: false } });
    const { b, statuses } = await startOanda(t);
    expect(statuses[0][0]).toBe('error');
    expect(b.command(order({}))).toBe(false);
    expect(t.calls).toHaveLength(0);
  });

  it('market order with SL/TP: request body, ack + entry fill from the 201 response', async () => {
    const t = oandaFake().on('POST', /\/orders$/, (r) => {
      const o = (r.body as { order: Record<string, unknown> }).order;
      return {
        status: 201,
        body: {
          orderCreateTransaction: { id: '6357', type: 'MARKET_ORDER', instrument: 'EUR_USD', units: o.units, clientExtensions: o.clientExtensions, reason: 'CLIENT_ORDER' },
          orderFillTransaction: { id: '6358', type: 'ORDER_FILL', orderID: '6357', clientOrderID: 'TM1', instrument: 'EUR_USD', units: '1000', price: '1.08012', reason: 'MARKET_ORDER', time: '2026-10-30T14:00:01.123456789Z', tradeOpened: { tradeID: '6358', units: '1000', price: '1.08012', clientExtensions: { id: 'TM1' } } },
          relatedTransactionIDs: ['6357', '6358', '6359', '6360'],
          lastTransactionID: '6360',
        },
      };
    });
    const { b, of } = await startOanda(t);
    expect(b.command(order({}))).toBe(true);
    await settle();
    const post = t.find('POST', /\/orders$/)[0];
    expect(post.path).toBe(`${A}/orders`);
    expect(post.body).toEqual({
      order: {
        type: 'MARKET',
        instrument: 'EUR_USD',
        units: '1000',
        timeInForce: 'FOK',
        positionFill: 'DEFAULT',
        stopLossOnFill: { price: '1.07500', timeInForce: 'GTC' },
        takeProfitOnFill: { price: '1.09000', timeInForce: 'GTC' },
        clientExtensions: { id: 'TM1', tag: 'TradeMax', comment: 'manual:test' },
        tradeClientExtensions: { id: 'TM1', tag: 'TradeMax' },
      },
    });
    expect(of('order-ack')[0]).toMatchObject({ id: 'TM1', account: ACC, status: 'filled', brokerId: '6357' });
    expect(of('fill')).toEqual([{ t: 'fill', id: 'TM1', account: ACC, symbol: 'EUR_USD', side: 'buy', qty: 1000, price: 1.08012, ts: Date.UTC(2026, 9, 30, 14, 0, 1, 123), role: 'entry' }]);
    // The same fill arriving again through the transactions poll is not reported twice.
    b.onTransaction({ id: '6358', type: 'ORDER_FILL', instrument: 'EUR_USD', units: '1000', price: '1.08012' });
    expect(of('fill')).toHaveLength(1);
  });

  it('sell limit / stop: signed units, price, GFD / GTC', async () => {
    const t = oandaFake();
    const { b } = await startOanda(t);
    const lim = b.orderSpec(order({ side: 'sell', type: 'limit', price: 1.0825, sl: 1.085, tp: undefined, tif: 'day' })) as Record<string, unknown>;
    expect(lim).toMatchObject({ type: 'LIMIT', units: '-1000', price: '1.08250', timeInForce: 'GFD', stopLossOnFill: { price: '1.08500', timeInForce: 'GTC' } });
    expect(lim.takeProfitOnFill).toBeUndefined();
    expect(b.orderSpec(order({ type: 'stop', price: 1.081, tif: 'gtc' }))).toMatchObject({ type: 'STOP', price: '1.08100', timeInForce: 'GTC' });
    expect(b.orderSpec(order({ sl: undefined }))).toMatch(/stop-loss/);
    expect(b.orderSpec(order({ qty: 0.4 }))).toMatch(/precision/);
  });

  it('reject: 400 orderRejectTransaction, FOK cancel, no stop-loss', async () => {
    const t = oandaFake().on('POST', /\/orders$/, (r) =>
      (r.body as { order: { clientExtensions: { id: string } } }).order.clientExtensions.id === 'TM2'
        ? { status: 400, body: { orderRejectTransaction: { id: '6361', type: 'MARKET_ORDER_REJECT', rejectReason: 'INSUFFICIENT_MARGIN' }, errorCode: 'INSUFFICIENT_MARGIN', errorMessage: 'Insufficient margin', lastTransactionID: '6361' } }
        : { status: 201, body: { orderCreateTransaction: { id: '6362' }, orderCancelTransaction: { id: '6363', type: 'ORDER_CANCEL', orderID: '6362', reason: 'MARKET_HALTED' }, lastTransactionID: '6363' } },
    );
    const { b, of } = await startOanda(t);
    b.command(order({ id: 'TM2' }));
    b.command(order({ id: 'TM3' }));
    b.command(order({ id: 'TM4', sl: undefined }));
    await settle();
    const rej = Object.fromEntries(of('order-reject').map((e) => [e.id, e.reason]));
    expect(rej.TM2).toMatch(/INSUFFICIENT_MARGIN.*HTTP 400: Insufficient margin/);
    expect(rej.TM3).toMatch(/MARKET_HALTED/);
    expect(rej.TM4).toMatch(/stop-loss/);
    expect(t.find('POST', /\/orders$/)).toHaveLength(2);
    expect(of('order-ack')).toHaveLength(0);
  });

  it('transactions poll: SL / TP / closeout fills with roles, then positions', async () => {
    let sinceId = '';
    const t = oandaFake().on('GET', /\/transactions\/sinceid$/, (r) => {
      sinceId = String(r.query?.id);
      return {
        status: 200,
        body: {
          transactions: [
            { id: '6370', type: 'ORDER_FILL', orderID: '6369', clientOrderID: 'TM5', instrument: 'EUR_USD', units: '-2000', price: '1.08100', reason: 'LIMIT_ORDER', time: '2026-10-30T14:01:00.000000000Z', tradeOpened: { tradeID: '6370', units: '-2000' } },
            { id: '6371', type: 'ORDER_FILL', orderID: '6365', instrument: 'EUR_USD', units: '1000', price: '1.08300', reason: 'STOP_LOSS_ORDER', time: '2026-10-30T14:02:00Z', tradeReduced: { tradeID: '6370', units: '1000', realizedPL: '-2.0' } },
            { id: '6372', type: 'ORDER_FILL', orderID: '6366', instrument: 'EUR_USD', units: '1000', price: '1.07900', reason: 'TAKE_PROFIT_ORDER', time: '2026-10-30T14:03:00Z', tradesClosed: [{ tradeID: '6370', units: '1000' }] },
            { id: '6373', type: 'ORDER_FILL', orderID: '6367', instrument: 'XAU_USD', units: '2', price: '2405.100', reason: 'MARKET_ORDER_POSITION_CLOSEOUT', time: '2026-10-30T14:04:00Z', tradesClosed: [{ tradeID: '6300', clientTradeID: 'TMold', units: '2' }] },
            { id: '6374', type: 'DAILY_FINANCING' },
          ],
          lastTransactionID: '6374',
        },
      };
    });
    const { b, of } = await startOanda(t);
    const posBefore = t.find('GET', /\/openPositions$/).length;
    await b.poll();
    expect(sinceId).toBe('6356');
    expect(of('fill').map((f) => [f.id, f.side, f.qty, f.price, f.role, f.symbol])).toEqual([
      ['TM5', 'sell', 2000, 1.081, 'entry', 'EUR_USD'],
      ['TM5', 'buy', 1000, 1.083, 'sl', 'EUR_USD'],
      ['TM5', 'buy', 1000, 1.079, 'tp', 'EUR_USD'],
      ['TMold', 'buy', 2, 2405.1, 'exit', 'XAU_USD'],
    ]);
    expect(t.find('GET', /\/openPositions$/).length).toBe(posBefore + 1);
    await b.poll();
    expect(sinceId).toBe('6374');
    expect(of('fill')).toHaveLength(4);
  });

  it('modify (trade dependent orders / pending replace), cancel by client id', async () => {
    const t = oandaFake()
      .on('POST', /\/orders$/, { status: 201, body: { orderCreateTransaction: { id: '6380', type: 'LIMIT_ORDER' }, lastTransactionID: '6380' } })
      .on('PUT', /\/orders\/@TM7$/, { status: 201, body: { orderCancelTransaction: { id: '6381' }, orderCreateTransaction: { id: '6382' } } })
      .on('PUT', /\/trades\/.+\/orders$/, { status: 200, body: { stopLossOrderTransaction: { id: '6390', type: 'STOP_LOSS_ORDER', tradeID: '6358', price: '1.07700' }, lastTransactionID: '6390' } })
      .on('PUT', /\/orders\/@TM7\/cancel$/, { status: 200, body: { orderCancelTransaction: { id: '6391', type: 'ORDER_CANCEL', orderID: '6382', clientOrderID: 'TM7', reason: 'CLIENT_REQUEST' }, lastTransactionID: '6391' } });
    const { b, of } = await startOanda(t);
    // Filled trade: dependent orders of the trade (by trade id once known, else by @client trade id).
    b.onTransaction({ id: '6358', type: 'ORDER_FILL', clientOrderID: 'TM1', instrument: 'EUR_USD', units: '1000', price: '1.08012', reason: 'MARKET_ORDER', tradeOpened: { tradeID: '6358', units: '1000' } });
    b.command({ t: 'modify', id: 'TM1', account: ACC, sl: 1.077 });
    b.command({ t: 'modify', id: 'TMX', account: ACC, tp: 1.1 });
    await settle();
    const tr = t.find('PUT', /\/trades\/.+\/orders$/);
    expect(tr.map((c) => [c.path, c.body])).toEqual([
      [`${A}/trades/6358/orders`, { stopLoss: { price: '1.07700', timeInForce: 'GTC' } }],
      [`${A}/trades/@TMX/orders`, { takeProfit: { price: '1.10000', timeInForce: 'GTC' } }],
    ]);
    // Pending limit entry: replaced with the new price / stop.
    b.command(order({ id: 'TM7', type: 'limit', price: 1.07, sl: 1.065 }));
    await settle();
    b.command({ t: 'modify', id: 'TM7', account: ACC, price: 1.071, sl: 1.066 });
    await settle();
    const rep = t.find('PUT', /\/orders\/@TM7$/)[0];
    expect(rep.body).toMatchObject({ order: { type: 'LIMIT', price: '1.07100', stopLossOnFill: { price: '1.06600' }, clientExtensions: { id: 'TM7' } } });
    // The replace's own cancel transaction is not a reject.
    b.onTransaction({ id: '6381', type: 'ORDER_CANCEL', clientOrderID: 'TM7', reason: 'CLIENT_REQUEST_REPLACED' });
    b.command({ t: 'cancel', id: 'TM7', account: ACC });
    await settle();
    expect(t.find('PUT', /\/orders\/@TM7\/cancel$/)).toHaveLength(1);
    expect(of('order-ack').map((e) => [e.id, e.status])).toEqual([
      ['TM1', 'modified'],
      ['TMX', 'modified'],
      ['TM7', 'working'],
      ['TM7', 'modified'],
      ['TM7', 'cancelled'],
    ]);
    expect(of('order-reject')).toHaveLength(0);
  });

  it('flatten one instrument and kill switch (all positions + pending entries)', async () => {
    const t = oandaFake()
      .on('GET', /\/openPositions$/, { status: 200, body: { positions: [{ instrument: 'EUR_USD', long: { units: '3000', averagePrice: '1.08000' }, short: { units: '0' } }, { instrument: 'XAU_USD', long: { units: '0' }, short: { units: '-2', averagePrice: '2410.115' } }] } })
      .on('GET', /\/orders$/, (r) => ({
        status: 200,
        body: {
          orders: [
            { id: '7001', type: 'LIMIT', instrument: 'EUR_USD', state: 'PENDING', clientExtensions: { id: 'TM8' } },
            { id: '7002', type: 'STOP_LOSS', tradeID: '6358', state: 'PENDING' },
            { id: '7003', type: 'STOP', instrument: 'XAU_USD', state: 'PENDING' },
          ].filter((o) => !r.query?.instrument || o.instrument === r.query.instrument),
        },
      }))
      .on('PUT', /\/orders\/\d+\/cancel$/, { status: 200, body: { orderCancelTransaction: { id: '7010' } } })
      .on('PUT', /\/positions\/[A-Z0-9_]+\/close$/, (r) => ({ status: 200, body: { longOrderFillTransaction: { id: `9${r.path.length}`, type: 'ORDER_FILL', instrument: r.path.split('/')[5], units: '-3000', price: '1.07950', reason: 'MARKET_ORDER_POSITION_CLOSEOUT', tradesClosed: [{ tradeID: '6358' }] } } }));
    const { b, of } = await startOanda(t);
    b.command({ t: 'flatten', account: ACC, symbol: 'EUR_USD' });
    await settle();
    expect(t.find('GET', /\/orders$/)[0].query).toEqual({ state: 'PENDING', count: 500, instrument: 'EUR_USD' });
    expect(t.find('PUT', /\/cancel$/).map((c) => c.path)).toEqual([`${A}/orders/7001/cancel`]);
    expect(t.find('PUT', /\/close$/).map((c) => [c.path, c.body])).toEqual([[`${A}/positions/EUR_USD/close`, { longUnits: 'ALL', shortUnits: 'NONE' }]]);
    expect(of('fill').at(-1)).toMatchObject({ symbol: 'EUR_USD', side: 'sell', qty: 3000, role: 'exit' });

    t.calls = [];
    b.command({ t: 'flatten', account: ACC });
    await settle();
    expect(t.find('PUT', /\/cancel$/).map((c) => c.path)).toEqual([`${A}/orders/7001/cancel`, `${A}/orders/7003/cancel`]); // not the trade's stop
    expect(t.find('PUT', /\/close$/).map((c) => [c.path, c.body])).toEqual([
      [`${A}/positions/EUR_USD/close`, { longUnits: 'ALL', shortUnits: 'NONE' }],
      [`${A}/positions/XAU_USD/close`, { longUnits: 'NONE', shortUnits: 'ALL' }],
    ]);
  });
});

// ───────────────────────────── OANDA feed ─────────────────────────────

describe('OANDA feed (src/feeds/oanda.ts)', () => {
  it('symbols, row sizes and parsers', () => {
    expect(OANDA_DEFAULT_SYMBOL).toBe('EUR_USD');
    expect(OANDA_SYMBOL_PRESETS.map((p) => p.symbol)).toEqual(expect.arrayContaining(['EUR_USD', 'XAU_USD', 'NAS100_USD']));
    expect(oandaInstrument('eur/usd')).toBe('EUR_USD');
    expect(oandaInstrument('OANDA:GBPJPY')).toBe('GBP_JPY');
    expect(oandaRowSize('USD_JPY')).toBe(0.01);
    expect(oandaRowSize('NAS100_USD')).toBe(1);
    expect(oandaRowSize('EUR_USD')).toBe(0.0001);
    expect(oandaCandles({ candles: [{ time: '2026-10-30T13:59:00.000000000Z', volume: 42, complete: true, mid: { o: '1.08000', h: '1.08020', l: '1.07990', c: '1.08010' } }, { time: 'x', mid: { o: '0' } }] })).toEqual([
      { t: Date.UTC(2026, 9, 30, 13, 59), o: 1.08, h: 1.0802, l: 1.0799, c: 1.0801, v: 42 },
    ]);
    expect(oandaQuote({ prices: [{ instrument: 'EUR_USD', time: '1793368800.500000000', bids: [{ price: '1.08000', liquidity: 1000000 }], asks: [{ price: '1.08010', liquidity: 500000 }], status: 'tradeable' }] }, 'EUR_USD')).toEqual({
      ts: 1793368800500,
      bid: 1.08,
      ask: 1.0801,
      bidSize: 1000000,
      askSize: 500000,
      tradeable: true,
    });
  });

  it('candles → history bars, pricing polls → top-of-book books and estimated size-1 prints', async () => {
    const quotes = [
      ['2026-10-30T14:00:00.100000000Z', '1.08000', '1.08010'],
      ['2026-10-30T14:00:00.100000000Z', '1.08000', '1.08010'], // unchanged → nothing
      ['2026-10-30T14:00:01.000000000Z', '1.08012', '1.08022'], // mid 1.08017 ≥ previous ask → buy
      ['2026-10-30T14:00:02.000000000Z', '1.07990', '1.08000'], // mid 1.07995 ≤ previous bid → sell
    ];
    let qi = 0;
    const t = new FakeBrokerTransport({ oanda: { environment: 'practice', accountId: ACC, hasToken: true } })
      .on('GET', /\/instruments$/, { status: 200, body: { instruments: [{ name: 'EUR_USD', displayName: 'EUR/USD', pipLocation: -4, displayPrecision: 5, tradeUnitsPrecision: 0 }] } })
      .on('GET', /\/candles$/, {
        status: 200,
        body: {
          instrument: 'EUR_USD',
          granularity: 'M1',
          candles: [
            { complete: true, volume: 120, time: '2026-10-30T13:58:00.000000000Z', mid: { o: '1.07990', h: '1.08010', l: '1.07980', c: '1.08000' } },
            { complete: false, volume: 33, time: '2026-10-30T13:59:00.000000000Z', mid: { o: '1.08000', h: '1.08015', l: '1.07995', c: '1.08005' } },
          ],
        },
      })
      .on('GET', /\/pricing$/, () => {
        const [time, bid, ask] = quotes[Math.min(qi++, quotes.length - 1)];
        return { status: 200, body: { prices: [{ type: 'PRICE', instrument: 'EUR_USD', time, bids: [{ price: bid, liquidity: 1000000 }], asks: [{ price: ask, liquidity: 1000000 }], closeoutBid: bid, closeoutAsk: ask, status: 'tradeable' }], time } };
      });
    const feed = new OandaFeed('EUR_USD', 0.0001, t, { pollMs: 3_600_000, historyCount: 2 });
    expect(feed.feedKind).toBe('oanda');
    const trades: Trade[] = [];
    const books: BookSnapshot[] = [];
    const hist: BridgeHistory[] = [];
    const statuses: string[] = [];
    feed.onTrade((x) => trades.push(x));
    feed.onBook((x) => books.push(x));
    feed.onStatus((s, d) => statuses.push(`${s} ${d ?? ''}`));
    feed.bridge.onHistory((h) => hist.push(h));
    feed.start();
    await settle(); // hello, history, first pricing poll
    for (let i = 0; i < 3; i++) await feed.pollPricing();
    feed.stop();

    expect(feed.bridge.hello).toMatchObject({ symbol: 'EUR_USD', tickSize: 0.0001, src: 'oanda' });
    expect(hist[0].candles.map((c) => [c.t, c.o, c.c, c.v])).toEqual([
      [Date.UTC(2026, 9, 30, 13, 58), 1.0799, 1.08, 120],
      [Date.UTC(2026, 9, 30, 13, 59), 1.08, 1.08005, 33],
    ]);
    expect(hist[0].candleTfMs).toBe(60_000);
    expect(t.find('GET', /\/candles$/)[0]).toMatchObject({ path: `${A}/instruments/EUR_USD/candles`, query: { price: 'M', granularity: 'M1', count: 2 } });
    expect(t.find('GET', /\/pricing$/)[0].query).toEqual({ instruments: 'EUR_USD' });
    expect(books.map((b) => [b.bids[0][0], b.asks[0][0]])).toEqual([
      [1.08, 1.0801],
      [1.08012, 1.08022],
      [1.0799, 1.08],
    ]);
    expect(trades.map((x) => [x.price, x.size, x.side])).toEqual([
      [1.08005, 1, 'buy'],
      [1.08017, 1, 'buy'],
      [1.07995, 1, 'sell'],
    ]);
    expect(statuses.some((s) => /ESTIMATED/.test(s))).toBe(true);
    expect(t.calls.every((c) => c.method === 'GET')).toBe(true);
  });

  it('fails clearly without the desktop transport / settings', async () => {
    const f1 = new OandaFeed('EUR_USD', 0.0001, undefined);
    const s1: string[] = [];
    f1.onStatus((s, d) => s1.push(`${s} ${d}`));
    f1.start();
    expect(s1[0]).toMatch(/^error .*desktop app/);
    const t = new FakeBrokerTransport({ oanda: { environment: 'practice', accountId: '', hasToken: false } });
    const f2 = new OandaFeed('EUR_USD', 0.0001, t);
    const s2: string[] = [];
    f2.onStatus((s, d) => s2.push(`${s} ${d}`));
    f2.start();
    await settle();
    expect(s2.at(-1)).toMatch(/^error OANDA: account id \/ access token not set/);
    expect(t.calls).toHaveLength(0);
  });
});

// ───────────────────────────── Alpaca (doc-shaped JSON from docs.alpaca.markets/reference) ─────────────────────────────

const PARENT = '61e69015-8549-4bfd-b9c3-01e75843f47d';
const SL_LEG = '0b2b3d5e-1111-4bfd-b9c3-01e75843f47d';
const TP_LEG = '0b2b3d5e-2222-4bfd-b9c3-01e75843f47d';

function alpacaFake(account: Record<string, unknown> = {}) {
  return new FakeBrokerTransport({ alpaca: { environment: 'paper', hasKeyId: true, hasSecretKey: true } })
    .on('GET', /^\/v2\/account$/, { status: 200, body: { id: 'e6fe16f3-64a4-4921-8928-cadf02f92f98', account_number: 'PA3XYZ123', status: 'ACTIVE', currency: 'USD', cash: '25000.50', equity: '25110.25', buying_power: '100000', trading_blocked: false, account_blocked: false, trade_suspended_by_user: false, ...account } })
    .on('GET', /^\/v2\/account\/activities\/FILL$/, { status: 200, body: [{ id: '20261029093000000::old', activity_type: 'FILL', symbol: 'AAPL', side: 'buy', qty: '1', price: '200', transaction_time: '2026-10-29T13:30:00Z', order_id: 'x' }] })
    .on('GET', /^\/v2\/positions$/, { status: 200, body: [{ asset_id: 'b0b6dd9d', symbol: 'MSFT', exchange: 'NASDAQ', asset_class: 'us_equity', qty: '-5', side: 'short', avg_entry_price: '410.10', unrealized_pl: '-2.5', current_price: '410.60' }] })
    .on('GET', /^\/v2\/orders$/, { status: 200, body: [] });
}

describe('Alpaca broker (src/exec/brokers/alpaca.ts)', () => {
  const brokers: Array<{ stop(): void }> = [];
  afterEach(() => brokers.splice(0).forEach((b) => b.stop()));
  const startAlpaca = async (t: FakeBrokerTransport, symbol = 'AAPL') => {
    const b = new AlpacaBroker({ pollMs: 3_600_000, retryMs: 1 });
    brokers.push(b);
    const c = ctxFor(symbol, t);
    b.start(c.ctx);
    await b.ready$;
    return { b, ...c };
  };
  const aorder = (o: Partial<OrderCommand>) => order({ symbol: 'AAPL', qty: 10, sl: 227.5, tp: 235, ...o });

  it('kind and account: paper = demo, blocked accounts refuse orders, positions signed', async () => {
    expect(ALPACA_BROKER).toMatchObject({ broker: 'alpaca', feedKinds: ['alpaca'] });
    const { of } = await startAlpaca(alpacaFake());
    expect(of('account')[0]).toMatchObject({ id: 'PA3XYZ123', balance: 25000.5, equity: 25110.25, currency: 'USD', ordersAllowed: true, demo: true });
    expect(of('position')).toEqual(
      expect.arrayContaining([
        { t: 'position', account: 'PA3XYZ123', symbol: 'MSFT', qty: -5, avg: 410.1, upnl: -2.5 },
        { t: 'position', account: 'PA3XYZ123', symbol: 'AAPL', qty: 0, avg: 0 },
      ]),
    );
    const blocked = await startAlpaca(alpacaFake({ trading_blocked: true }));
    expect(blocked.of('account')[0]).toMatchObject({ ordersAllowed: false, reason: 'trading blocked' });
  });

  it('bracket / OTO request bodies, ack, 403 reject, refusals', async () => {
    const t = alpacaFake().on('POST', /^\/v2\/orders$/, (r) => {
      const b = r.body as Record<string, unknown>;
      if (b.client_order_id === 'TM3') return { status: 403, body: { code: 40310000, message: 'insufficient buying power' } };
      return { status: 200, body: { id: PARENT, client_order_id: b.client_order_id, status: 'accepted', symbol: 'AAPL', order_class: b.order_class, legs: [{ id: SL_LEG, type: 'stop', status: 'held' }] } };
    });
    const { b, of } = await startAlpaca(t);
    b.command(aorder({ id: 'TM1' }));
    b.command(aorder({ id: 'TM2', side: 'sell', type: 'limit', price: 230.123, tp: undefined, tif: 'gtc' }));
    b.command(aorder({ id: 'TM3' }));
    b.command(aorder({ id: 'TM4', qty: 1.5 }));
    b.command(aorder({ id: 'TM5', symbol: 'BTC/USD' }));
    b.command(aorder({ id: 'TM6', sl: undefined }));
    await settle();
    const posts = t.find('POST', /^\/v2\/orders$/).map((c) => c.body);
    expect(posts[0]).toEqual({ symbol: 'AAPL', qty: '10', side: 'buy', type: 'market', time_in_force: 'day', client_order_id: 'TM1', order_class: 'bracket', stop_loss: { stop_price: '227.50' }, take_profit: { limit_price: '235.00' } });
    expect(posts[1]).toEqual({ symbol: 'AAPL', qty: '10', side: 'sell', type: 'limit', limit_price: '230.12', time_in_force: 'gtc', client_order_id: 'TM2', order_class: 'oto', stop_loss: { stop_price: '227.50' } });
    expect(posts).toHaveLength(3);
    expect(of('order-ack').map((e) => [e.id, e.status, e.brokerId])).toEqual([
      ['TM1', 'accepted', PARENT],
      ['TM2', 'accepted', PARENT],
    ]);
    const rej = Object.fromEntries(of('order-reject').map((e) => [e.id, e.reason]));
    expect(rej.TM3).toBe('HTTP 403: insufficient buying power');
    expect(rej.TM4).toMatch(/whole shares/);
    expect(rej.TM5).toMatch(/crypto/);
    expect(rej.TM6).toMatch(/stop-loss/);
    expect(alpacaPrice(0.51234)).toBe('0.5123');
  });

  it('poll: legs learned from nested orders → fills with entry / sl roles; cursor advances', async () => {
    const actQueries: Array<Record<string, unknown>> = [];
    const t = alpacaFake()
      .on('GET', /^\/v2\/orders$/, {
        status: 200,
        body: [
          { id: PARENT, client_order_id: 'TM1', status: 'filled', symbol: 'AAPL', order_class: 'bracket', type: 'market', filled_qty: '10', legs: [{ id: TP_LEG, type: 'limit', status: 'canceled' }, { id: SL_LEG, type: 'stop', status: 'filled' }] },
          { id: '99999999-9999-4bfd-b9c3-01e75843f47d', client_order_id: 'TM9', status: 'rejected', symbol: 'AAPL', filled_qty: '0' },
        ],
      })
      .on('GET', /^\/v2\/account\/activities\/FILL$/, (r) => {
        if (r.query?.direction === 'desc') return undefined; // the start-up cursor lookup (default route)
        actQueries.push({ ...r.query });
        if (actQueries.length > 1) return { status: 200, body: [] };
        return {
          status: 200,
          body: [
            { id: '20261030100000000::a', activity_type: 'FILL', transaction_time: '2026-10-30T14:00:00.250Z', type: 'fill', price: '230.05', qty: '10', side: 'buy', symbol: 'AAPL', leaves_qty: '0', order_id: PARENT, cum_qty: '10', order_status: 'filled' },
            { id: '20261030100500000::b', activity_type: 'FILL', transaction_time: '2026-10-30T14:05:00Z', type: 'fill', price: '227.48', qty: '10', side: 'sell', symbol: 'AAPL', leaves_qty: '0', order_id: SL_LEG, cum_qty: '10', order_status: 'filled' },
          ],
        };
      });
    const { b, of } = await startAlpaca(t);
    b.command(aorder({ id: 'TM1' })); // registers TM1 / TM9 as ours (the fake has no POST route → rejected here)
    b.command(aorder({ id: 'TM9' }));
    await settle();
    const before = of('order-reject').length; // TM9's later 'rejected' status must not be reported twice
    await b.poll();
    await b.poll();
    expect(actQueries[0]).toEqual({ direction: 'asc', page_size: 100, page_token: '20261029093000000::old' });
    expect(actQueries[1].page_token).toBe('20261030100500000::b');
    expect(of('fill').map((f) => [f.id, f.side, f.qty, f.price, f.role, f.ts])).toEqual([
      ['TM1', 'buy', 10, 230.05, 'entry', Date.UTC(2026, 9, 30, 14, 0, 0, 250)],
      ['TM1', 'sell', 10, 227.48, 'sl', Date.UTC(2026, 9, 30, 14, 5)],
    ]);
    expect(of('order-reject').length).toBe(before);
  });

  it('modify (PATCH legs, OTO stop replace), cancel, flatten and kill switch', async () => {
    const OTO = '77777777-7777-4bfd-b9c3-01e75843f47d';
    const OTO_SL = '77777777-8888-4bfd-b9c3-01e75843f47d';
    const t = alpacaFake()
      .on('GET', /^\/v2\/orders$/, (r) =>
        r.query?.status === 'open'
          ? { status: 200, body: [{ id: SL_LEG, client_order_id: 'leg', status: 'held', symbol: 'AAPL' }] }
          : {
              status: 200,
              body: [
                { id: PARENT, client_order_id: 'TM1', status: 'filled', symbol: 'AAPL', order_class: 'bracket', type: 'market', filled_qty: '10', legs: [{ id: TP_LEG, type: 'limit', status: 'new', qty: '10', side: 'sell' }, { id: SL_LEG, type: 'stop', status: 'held', qty: '10', side: 'sell' }] },
                { id: OTO, client_order_id: 'TM2', status: 'filled', symbol: 'AAPL', order_class: 'oto', type: 'market', filled_qty: '5', legs: [{ id: OTO_SL, type: 'stop', status: 'new', qty: '5', side: 'sell' }] },
              ],
            },
      )
      .on('PATCH', /^\/v2\/orders\/[0-9a-f-]+$/, (r) => ({ status: 200, body: { id: 'aaaaaaaa-0000-4bfd-b9c3-01e75843f47d', replaces: r.path.slice(11), status: 'accepted' } }))
      .on('DELETE', /^\/v2\/orders\/[0-9a-f-]+$/, { status: 204, body: '' })
      .on('POST', /^\/v2\/orders$/, { status: 200, body: { id: 'bbbbbbbb-0000-4bfd-b9c3-01e75843f47d', status: 'accepted' } })
      .on('DELETE', /^\/v2\/positions\/AAPL$/, { status: 200, body: { id: 'cccccccc-0000-4bfd-b9c3-01e75843f47d', symbol: 'AAPL', side: 'sell', qty: '10', status: 'accepted' } })
      .on('DELETE', /^\/v2\/positions$/, { status: 207, body: [{ symbol: 'AAPL', status: 200, body: { id: 'dddddddd-0000-4bfd-b9c3-01e75843f47d', symbol: 'AAPL' } }] });
    const { b, of } = await startAlpaca(t);
    b.command({ t: 'modify', id: 'TM1', account: 'PA3XYZ123', sl: 228.1, tp: 236 });
    await settle();
    expect(t.find('PATCH', /.*/).map((c) => [c.path, c.body])).toEqual([
      [`/v2/orders/${SL_LEG}`, { stop_price: '228.10' }],
      [`/v2/orders/${TP_LEG}`, { limit_price: '236.00' }],
    ]);
    // OTO cannot be replaced: cancel the stop leg, place a new stop for the filled quantity.
    b.command({ t: 'modify', id: 'TM2', account: 'PA3XYZ123', sl: 228.5 });
    await settle();
    expect(t.find('DELETE', /^\/v2\/orders\//).map((c) => c.path)).toEqual([`/v2/orders/${OTO_SL}`]);
    expect(t.find('POST', /^\/v2\/orders$/).at(-1)?.body).toEqual({ symbol: 'AAPL', qty: '5', side: 'sell', type: 'stop', stop_price: '228.50', time_in_force: 'gtc', client_order_id: 'TM2-sl1' });
    expect(t.find('PATCH', /.*/)).toHaveLength(2);

    b.command({ t: 'cancel', id: 'TM1', account: 'PA3XYZ123' });
    await settle();
    expect(t.find('DELETE', /^\/v2\/orders\//).at(-1)?.path).toBe(`/v2/orders/${PARENT}`);
    expect(of('order-ack').map((e) => [e.id, e.status])).toEqual([
      ['TM1', 'modified'],
      ['TM2', 'modified'],
      ['TM1', 'cancelled'],
    ]);

    t.calls = [];
    b.command({ t: 'flatten', account: 'PA3XYZ123', symbol: 'AAPL' });
    await settle();
    expect(t.calls.map((c) => `${c.method} ${c.path}`)).toEqual(['GET /v2/orders', `DELETE /v2/orders/${SL_LEG}`, 'DELETE /v2/positions/AAPL', 'GET /v2/positions']);
    expect(t.calls[0].query).toMatchObject({ status: 'open', symbols: 'AAPL' });

    t.calls = [];
    b.command({ t: 'flatten', account: 'PA3XYZ123' });
    await settle();
    expect(t.calls[0]).toMatchObject({ method: 'DELETE', path: '/v2/positions', query: { cancel_orders: true } });
  });

  it('OTO: later stop moves replace the standalone stop; a refused move is reported (stop-modify-rejected)', async () => {
    const OTO = '77777777-7777-4bfd-b9c3-01e75843f47d';
    const OTO_SL = '77777777-8888-4bfd-b9c3-01e75843f47d';
    const NEW_SL = 'bbbbbbbb-0000-4bfd-b9c3-01e75843f47d';
    let patchOk = true;
    const t = alpacaFake()
      .on('GET', /^\/v2\/orders$/, {
        status: 200,
        // after the first move Alpaca shows the leg cancelled
        body: [{ id: OTO, client_order_id: 'TM2', status: 'filled', symbol: 'AAPL', order_class: 'oto', type: 'market', filled_qty: '5', legs: [{ id: OTO_SL, type: 'stop', status: 'new', qty: '5', side: 'sell' }] }],
      })
      .on('DELETE', /^\/v2\/orders\/[0-9a-f-]+$/, { status: 204, body: '' })
      .on('POST', /^\/v2\/orders$/, { status: 200, body: { id: NEW_SL, status: 'accepted' } })
      .on('PATCH', /^\/v2\/orders\/[0-9a-f-]+$/, () => (patchOk ? { status: 200, body: { id: 'eeeeeeee-0000-4bfd-b9c3-01e75843f47d', status: 'accepted' } } : { status: 422, body: { code: 42210000, message: 'order is not replaceable' } }));
    const { b, of } = await startAlpaca(t);
    b.command({ t: 'modify', id: 'TM2', account: 'PA3XYZ123', sl: 228.5 });
    await settle();
    b.command({ t: 'modify', id: 'TM2', account: 'PA3XYZ123', sl: 229 });
    await settle();
    // the second move replaces the standalone stop (not the cancelled leg, not a second DELETE + POST)
    expect(t.find('DELETE', /^\/v2\/orders\//).map((c) => c.path)).toEqual([`/v2/orders/${OTO_SL}`]);
    expect(t.find('PATCH', /.*/).map((c) => [c.path, c.body])).toEqual([[`/v2/orders/${NEW_SL}`, { stop_price: '229.00' }]]);
    patchOk = false;
    b.command({ t: 'modify', id: 'TM2', account: 'PA3XYZ123', sl: 229.5 });
    await settle();
    expect(t.find('PATCH', /.*/).at(-1)?.path).toBe('/v2/orders/eeeeeeee-0000-4bfd-b9c3-01e75843f47d');
    expect(of('order-ack').map((e) => [e.id, e.status])).toEqual([
      ['TM2', 'modified'],
      ['TM2', 'modified'],
      ['TM2', 'stop-modify-rejected'],
    ]);
  });
});

// ───────────────────────────── main-process modules (electron/brokers/*.cjs) ─────────────────────────────

describe('broker modules (electron/brokers/oanda.cjs, alpaca.cjs)', () => {
  const oanda = require('../electron/brokers/oanda.cjs');
  const alpaca = require('../electron/brokers/alpaca.cjs');
  const dirs: string[] = [];
  afterAll(() => dirs.forEach((d) => rmSync(d, { recursive: true, force: true })));
  const TOKEN = 'oanda-SECRET-token-123';
  const KEY = 'PK-SECRET-KEY-ID';
  const SEC = 'sk-SECRET-secret-key';
  const octx = (fields: Record<string, string>, secrets: Record<string, string | undefined> = { token: TOKEN }) => ({ fields: { environment: 'practice', accountId: ACC, ...fields }, secret: (n: string) => secrets[n] });
  const actx = (fields: Record<string, string>, secrets: Record<string, string | undefined> = { keyId: KEY, secretKey: SEC }) => ({ fields: { environment: 'paper', ...fields }, secret: (n: string) => secrets[n] });
  const errOf = (f: () => unknown): string => {
    try {
      f();
    } catch (e) {
      return String((e as Error).message);
    }
    return '';
  };

  it('OANDA: schema, Bearer header, environment → base URL, query encoding', () => {
    expect(oanda.id).toBe('oanda');
    expect(oanda.schema).toEqual({ fields: { environment: 'practice', accountId: '' }, secrets: ['token'] });
    expect(oanda.validField('environment', 'live')).toBe(true);
    expect(oanda.validField('environment', 'demo')).toBe(false);
    expect(oanda.validField('accountId', '101-004-1234567-001')).toBe(true);
    expect(oanda.validField('accountId', '../x')).toBe(false);
    const r = oanda.buildRequest({ method: 'GET', path: `${A}/transactions/sinceid`, query: { id: 6356 } }, octx({}));
    expect(r).toEqual({ url: `https://api-fxpractice.oanda.com${A}/transactions/sinceid?id=6356`, method: 'GET', headers: { Authorization: `Bearer ${TOKEN}`, Accept: 'application/json', 'Accept-Datetime-Format': 'RFC3339' } });
    const live = oanda.buildRequest({ method: 'POST', path: `${A}/orders`, body: { order: { type: 'MARKET' } } }, octx({ environment: 'live' }));
    expect(live.url).toBe(`https://api-fxtrade.oanda.com${A}/orders`);
    expect(live.headers['Content-Type']).toBe('application/json');
    expect(JSON.parse(live.body)).toEqual({ order: { type: 'MARKET' } });
    for (const [m, p] of [
      ['PUT', `${A}/orders/@TM1/cancel`],
      ['PUT', `${A}/trades/6358/orders`],
      ['PUT', `${A}/trades/@TM1/close`],
      ['PUT', `${A}/positions/EUR_USD/close`],
      ['GET', `${A}/openPositions`],
      ['GET', `${A}/instruments/NAS100_USD/candles`],
      ['GET', '/v3/instruments/EUR_USD/candles'],
      ['GET', `${A}/pricing`],
    ])
      expect(() => oanda.buildRequest({ method: m, path: p }, octx({}))).not.toThrow();
  });

  it('OANDA: allow-list refusals, other accounts, missing secrets — errors never contain the token', () => {
    const msgs = [
      errOf(() => oanda.buildRequest({ method: 'GET', path: '/v3/accounts' }, octx({}))),
      errOf(() => oanda.buildRequest({ method: 'GET', path: '/v3/accounts/101-004-9999999-001/summary' }, octx({}))),
      errOf(() => oanda.buildRequest({ method: 'DELETE', path: `${A}/orders` }, octx({}))),
      errOf(() => oanda.buildRequest({ method: 'GET', path: `${A}/summary/../../users` }, octx({}))),
      errOf(() => oanda.buildRequest({ method: 'GET', path: `${A}/summary?x=1` }, octx({}))),
      errOf(() => oanda.buildRequest({ method: 'GET', path: `${A}/summary`, query: { 'a b': 1 } }, octx({}))),
      errOf(() => oanda.buildRequest({ method: 'GET', path: `${A}/summary`, body: { x: 1 } }, octx({}))),
    ];
    expect(msgs.every((m) => m.length > 0)).toBe(true);
    expect(msgs[1]).toMatch(/different account/);
    expect(errOf(() => oanda.buildRequest({ method: 'GET', path: `${A}/summary` }, octx({}, {})))).toMatch(/token not set/);
    expect(errOf(() => oanda.buildRequest({ method: 'GET', path: `${A}/summary` }, octx({ accountId: '' })))).toMatch(/account id not set/);
    for (const m of msgs) expect(m).not.toContain(TOKEN);
  });

  it('Alpaca: schema, key headers, environment → base URL, allow-list, missing secrets', () => {
    expect(alpaca.id).toBe('alpaca');
    expect(alpaca.schema).toEqual({ fields: { environment: 'paper' }, secrets: ['keyId', 'secretKey'] });
    expect(alpaca.validField('environment', 'paper')).toBe(true);
    expect(alpaca.validField('environment', 'prod')).toBe(false);
    const r = alpaca.buildRequest({ method: 'GET', path: '/v2/orders:by_client_order_id', query: { client_order_id: 'TM1' } }, actx({}));
    expect(r).toEqual({ url: 'https://paper-api.alpaca.markets/v2/orders:by_client_order_id?client_order_id=TM1', method: 'GET', headers: { 'APCA-API-KEY-ID': KEY, 'APCA-API-SECRET-KEY': SEC, Accept: 'application/json' } });
    expect(alpaca.buildRequest({ method: 'DELETE', path: '/v2/positions', query: { cancel_orders: true } }, actx({ environment: 'live' })).url).toBe('https://api.alpaca.markets/v2/positions?cancel_orders=true');
    for (const [m, p] of [
      ['GET', '/v2/account'],
      ['POST', '/v2/orders'],
      ['PATCH', `/v2/orders/${PARENT}`],
      ['DELETE', `/v2/orders/${PARENT}`],
      ['DELETE', '/v2/positions/BRK.B'],
      ['GET', '/v2/account/activities/FILL'],
    ])
      expect(() => alpaca.buildRequest({ method: m, path: p }, actx({}))).not.toThrow();
    const msgs = [
      errOf(() => alpaca.buildRequest({ method: 'GET', path: '/v2/account/configurations' }, actx({}))),
      errOf(() => alpaca.buildRequest({ method: 'POST', path: '/v2/positions' }, actx({}))),
      errOf(() => alpaca.buildRequest({ method: 'PATCH', path: '/v2/orders/not-a-uuid' }, actx({}))),
      errOf(() => alpaca.buildRequest({ method: 'GET', path: '/v1/watchlists' }, actx({}))),
      errOf(() => alpaca.buildRequest({ method: 'GET', path: '/v2/account' }, actx({}, { keyId: KEY }))),
    ];
    expect(msgs.every((m) => m.length > 0)).toBe(true);
    expect(msgs[4]).toMatch(/not set/);
    for (const m of msgs) {
      expect(m).not.toContain(KEY);
      expect(m).not.toContain(SEC);
    }
  });

  it('vendorNet loads both modules: settings validation, secrets hidden, refusal without network', async () => {
    const { createVendorNet } = require('../electron/vendorNet.cjs');
    const dir = mkdtempSync(join(tmpdir(), 'tmbroker-'));
    dirs.push(dir);
    const vn = createVendorNet({ file: join(dir, 'vc.json'), send: () => undefined });
    expect(vn.view().oanda).toMatchObject({ environment: 'practice', accountId: '', hasToken: false });
    expect(vn.view().alpaca).toMatchObject({ environment: 'paper', hasKeyId: false, hasSecretKey: false });
    // No token yet: refused in the main process, nothing sent.
    expect(await vn.brokerRequest('oanda', { method: 'GET', path: `${A}/summary` })).toEqual({ status: 0, body: 'OANDA access token not set (Tools → Connections → OANDA)' });
    expect(vn.save('oanda', { environment: 'prod' }).ok).toBe(false);
    expect(vn.save('oanda', { accountId: 'nope' }).ok).toBe(false);
    expect(vn.save('oanda', { environment: 'live', accountId: ACC, token: TOKEN }).ok).toBe(true);
    expect(vn.save('alpaca', { keyId: KEY, secretKey: SEC }).ok).toBe(true);
    const view = JSON.stringify(vn.view());
    expect(view).not.toContain(TOKEN);
    expect(view).not.toContain(SEC);
    expect(vn.view().oanda).toMatchObject({ environment: 'live', accountId: ACC, hasToken: true });
    // Allow-list refusal happens before any network call.
    const refused = await vn.brokerRequest('alpaca', { method: 'GET', path: '/v2/account/configurations' });
    expect(refused.status).toBe(0);
    expect(refused.body).not.toContain(SEC);
    vn.closeAll();
  });
});
