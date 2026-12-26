/** Regressions found by the December 2026 code audit: orders, feeds, options, indicators, scanners. */
import { describe, expect, it } from 'vitest';
import { IcebergDetector } from '../src/core/stopsIcebergs';
import { BookDiffer } from '../src/core/tape';
import { PriceGrid } from '../src/core/types';
import { BinanceUsdmBroker } from '../src/exec/brokers/binance';
import { LiveBroker } from '../src/exec/liveBroker';
import { calcCfgOf, calcFutRoot, calcQuoteRate } from '../src/exec/sizeCalc';
import { parseOkx } from '../src/feeds/symbols';
import { pbDecode, pbEncode } from '../src/feeds/vendors/protobuf';
import { RF, RithmicFeed, RT } from '../src/feeds/vendors/rithmic';
import { BsBar, runBsTrading } from '../src/indicators/bsTrading';
import { eiSimulate } from '../src/indicators/erlIrl';
import { runGunner24 } from '../src/indicators/gunner24';
import { planLine, sig6 } from '../src/indicators/scanPlanLine';
import { analyzeSolo } from '../src/indicators/statSolo';
import { importCsv, parseDate } from '../src/journal/journalIo';
import { planFromText } from '../src/notify/rules';
import { bsm } from '../src/options/pricing';
import { analyze, erf } from '../src/options/strategies';
import { PROP_PRESETS, PropTracker } from '../src/setups/money';
import { newScanMemory, scanAlertsDue } from '../src/ui/scanRuntime';


// ── Binance: the stop is never lost silently ─────────────────────────────────
function binance() {
  const reqs: any[] = [];
  const algos = new Map<string, any>();
  const o: any = { rejectAlgo: undefined, trades: [], pos: [], dup: false };
  const ok = (b: any, s = 200) => ({ status: s, body: JSON.stringify(b) });
  const transport: any = {
    settings: async () => ({ baseUrl: 'https://demo-fapi.binance.com', hasApiKey: true, hasApiSecret: true }),
    open() {
      throw new Error('no socket');
    },
    async request(_b: string, r: any) {
      reqs.push(r);
      const k = `${r.method} ${r.path}`, q = r.query ?? {};
      switch (k) {
        case 'GET /fapi/v1/exchangeInfo':
          return ok({ symbols: [{ symbol: 'BTCUSDT', status: 'TRADING', filters: [{ filterType: 'PRICE_FILTER', tickSize: '0.10' }, { filterType: 'LOT_SIZE', minQty: '0.001', stepSize: '0.001' }, { filterType: 'MARKET_LOT_SIZE', minQty: '0.001', stepSize: '0.001' }] }] });
        case 'GET /fapi/v3/account':
          return ok({ totalWalletBalance: '1', totalMarginBalance: '1', totalUnrealizedProfit: '0' });
        case 'GET /fapi/v1/userTrades':
          return ok(q.limit === 1 ? [{ id: 100 }] : o.trades.filter((x: any) => x.id >= (q.fromId ?? 0)));
        case 'GET /fapi/v3/positionRisk':
          return ok(o.pos);
        case 'POST /fapi/v1/order':
          return ok({ orderId: q.reduceOnly ? 7777 : 5001, status: q.type === 'MARKET' ? 'FILLED' : 'NEW' });
        case 'POST /fapi/v1/algoOrder': {
          const why = o.rejectAlgo?.(q);
          if (why) return ok(why, 400);
          if (o.dup && q.closePosition && [...algos.values()].some((a) => a.type === q.type && a.side === q.side)) return ok({ code: -4130, msg: 'An open stop or take profit order with closePosition in the direction is existing.' }, 400);
          algos.set(q.clientAlgoId, q);
          return ok({ algoId: 1, algoStatus: 'NEW' });
        }
        case 'GET /fapi/v1/algoOrder':
          return ok({ algoStatus: 'NEW', actualOrderId: '' });
        case 'DELETE /fapi/v1/algoOrder':
          algos.delete(q.clientAlgoId);
          return ok({ code: '200' });
        case 'DELETE /fapi/v1/order':
          return ok({ orderId: 5001, status: 'CANCELED', executedQty: '0.004' });
        case 'DELETE /fapi/v1/algoOpenOrders':
          algos.clear();
          return ok({ code: 200 });
      }
      return ok({ code: 200 });
    },
  };
  return { transport, reqs, algos, o };
}
async function startBinance(m: ReturnType<typeof binance>) {
  const ev: any[] = [];
  const b: any = new BinanceUsdmBroker(1e9);
  b.start({ symbol: 'BTCUSDT', transport: m.transport, emit: (e: any) => ev.push(e), status: () => undefined, lastPrice: () => 65000, now: () => 1.76e12 });
  await b.idle();
  return { b, ev };
}
const order = (o: any = {}) => ({ t: 'order', id: 'A', account: 'binance-usdm', symbol: 'BTCUSDT', side: 'buy', qty: 0.01, type: 'market', sl: 64000, tif: 'day', tag: 'x', ...o });

describe('Binance stops', () => {
  for (const seen of [true, false])
    it(`cancelling a partly filled entry keeps a stop on what filled (fill ${seen ? 'seen' : 'not seen yet'})`, async () => {
      const m = binance();
      const { b } = await startBinance(m);
      b.command(order({ type: 'limit', price: 64900 }));
      await b.idle();
      m.o.trades = [{ id: 101, orderId: 5001, side: 'BUY', price: '64900', qty: '0.004', realizedPnl: '0', time: 1 }];
      m.o.pos = [{ symbol: 'BTCUSDT', positionAmt: '0.004', entryPrice: '64900', unRealizedProfit: '0' }];
      if (seen) await b.pollNow();
      b.command({ t: 'cancel', id: 'A', account: 'binance-usdm' });
      await b.idle();
      await b.pollNow();
      expect([...m.algos.values()].filter((a) => /STOP/.test(a.type))).toHaveLength(1);
      b.stop();
    });

  it('a stop that cannot be moved nor put back closes the position and says so', async () => {
    const m = binance();
    const { b, ev } = await startBinance(m);
    b.command(order());
    await b.idle();
    m.o.pos = [{ symbol: 'BTCUSDT', positionAmt: '0.01', entryPrice: '65000', unRealizedProfit: '0' }];
    m.o.rejectAlgo = () => ({ code: -1003, msg: 'Too many requests' });
    b.command({ t: 'modify', id: 'A', account: 'binance-usdm', sl: 64500 });
    await b.idle();
    expect(ev.some((e) => e.t === 'order-ack' && e.status === 'stop-modify-rejected')).toBe(true);
    expect(m.reqs.some((r) => r.path === '/fapi/v1/order' && String(r.query?.reduceOnly) === 'true')).toBe(true);
    b.stop();
  });

  it('a second entry shares the position’s stop instead of being flattened by “already existing”', async () => {
    const m = binance();
    m.o.dup = true;
    const { b } = await startBinance(m);
    b.command(order());
    await b.idle();
    m.o.pos = [{ symbol: 'BTCUSDT', positionAmt: '0.02', entryPrice: '65000', unRealizedProfit: '0' }];
    b.command(order({ id: 'C2' }));
    await b.idle();
    expect(m.reqs.filter((r) => r.query?.reduceOnly)).toHaveLength(0);
    expect([...m.algos.values()].filter((a) => /STOP/.test(a.type))).toHaveLength(1);
    b.stop();
  });
});

describe('live broker', () => {
  it('a position snapshot that arrives before its fill is not counted twice', () => {
    const sent: any[] = [];
    const b: any = new LiveBroker({ send: (c: any) => (sent.push(c), true), account: 'x', symbol: 'S', approve: () => ({ ok: true, riskUsd: 1 }), sent: () => undefined, pointValue: () => 1, lastPrice: () => 100, tick: () => 1, algoStopTicks: () => 5, now: () => 1 } as any);
    b.enterFor('creamer', 'long', 1, 95, 110, 't');
    const id = sent[0].id;
    b.onExec({ t: 'position', account: 'x', symbol: 'S', qty: 1, avg: 100 });
    b.onExec({ t: 'fill', id, account: 'x', symbol: 'S', side: 'buy', qty: 1, price: 100, ts: 1, role: 'entry' });
    expect(b.netQty).toBe(1);
    expect(b.position).toMatchObject({ side: 'long', qty: 1, stop: 95 });
    expect(b.owner).toBe('creamer');
  });
});

describe('sizes, journal, prop rules', () => {
  it('a bare coin is the coin, not the CME future; metals in another currency have no dollar rate', () => {
    expect(calcFutRoot('BTC')).toBeUndefined();
    expect(calcFutRoot('/BTC')).toBe('BTC');
    expect(calcCfgOf({ market: 'auto' } as any, 'ETH', 3000).market).not.toBe('fut');
    expect(calcQuoteRate('XAU_JPY', 650000)).toBe(0);
    expect(calcQuoteRate('XAUUSD', 4000)).toBe(1);
  });

  it('CSV: net P&L gets its fees back, 12-hour clock, MetaTrader dates', () => {
    const r = importCsv('Date,Symbol,Side,Qty,Entry,Exit,Net P&L,Commission\n3/25/2026 2:30:00 PM,MNQ,Buy,1,100,150,95,5\n', [], {});
    expect(r.entries[0]).toMatchObject({ pnl: 100, fees: 5 });
    expect(new Date(r.entries[0].ts).getHours()).toBe(14);
    expect(parseDate('2026.03.25 10:00:05')).toBe(new Date(2026, 2, 25, 10, 0, 5).getTime());
  });

  it('prop rules: yesterday’s loss is not today’s', () => {
    const t = new PropTracker(Object.values(PROP_PRESETS)[0]);
    t.addTrade({ day: '2026-03-24', pnl: -100 } as any);
    expect(t.status('2026-03-24').todayPnl).toBe(-100);
    expect(t.status('2026-03-25').todayPnl).toBe(0);
  });
});

describe('feeds', () => {
  it('several prices in one row: eaten levels are not an iceberg, and bid / ask fills stay apart', () => {
    const d = new IcebergDetector(new PriceGrid(5));
    const lv: Array<[number, number]> = Array.from({ length: 60 }, (_, i) => [Number((102 - i * 0.1).toFixed(1)), 1 - (i % 10) * 0.05]);
    const bk = (ts: number): any => ({ ts, bids: lv.slice(0, 10).map((x) => [...x]), asks: [[110, 1]] });
    d.onBook(bk(0));
    let ts = 0;
    while (lv.length > 15) {
      const [price, size] = lv[0];
      expect(d.onTrade({ ts: ++ts, price, size, side: 'sell' } as any)).toBeUndefined();
      lv.shift();
      expect(d.onBook(bk(++ts))).toBeUndefined();
    }
    const x = new BookDiffer(new PriceGrid(5));
    const b = (t: number, ask: number): any => ({ ts: t, bids: [[101, 10], [94, 5]], asks: [[102, ask], [111, 5]] });
    x.onBook(b(0, 10));
    x.onTrade({ ts: 1, price: 102, size: 4, side: 'buy' } as any);
    expect(x.onBook(b(2, 6))).toEqual([]);
  });

  it('Rithmic history keeps trades that share a microsecond', () => {
    const f: any = new (RithmicFeed as any)('NQ', 0.25, undefined);
    f.sym = { symbol: 'NQZ6', exchange: 'CME' };
    f.tickCursor = { from: 0, to: 2000, pages: 0, lastKey: -1, pageFrom: -1, rows: 0 };
    for (const us of [5000, 5000, 5000, 5001])
      f.onHistory(f.gen, pbDecode(pbEncode([[RF.templateId, 'varint', RT.TICK_BARS_R], [RF.close, 'double', 21000], [RF.tbVolume, 'varint', 2], [RF.tbAskVolume, 'varint', 2], [RF.tbBidVolume, 'varint', 0], [RF.tbSsboe, 'varint', [1000]], [RF.tbUsecs, 'varint', [us]]] as any)));
    expect(f.histTicks).toHaveLength(4);
  });

  it('OKX coin-margined swaps are left out of the list', () => {
    const r = parseOkx({ data: [{ instId: 'BTC-USDT-SWAP', last: '1', volCcy24h: '1' }, { instId: 'BTC-USD-SWAP', last: '1', volCcy24h: '1' }] } as any);
    expect(r.map((x) => x.symbol)).toEqual(['BTC-USDT-SWAP']);
  });
});

describe('options', () => {
  const now = Date.UTC(2026, 9, 20, 15), D = 86_400_000;
  const leg = (kind: 'call' | 'put', qty: number, K: number, days: number, iv: number, q = 0.012): any => ({ kind, qty, strike: K, expiry: now + days * D, iv, price: bsm({ right: kind, S: 100, K, T: days / 365, sigma: iv, r: 0.04, q } as any).price });
  const run = (l: any[], q = 0.012) => analyze(l, 100, { now, r: 0.04, q } as any, { curve: false });

  it('probability of profit uses the real spread for calm / short trades', () => {
    for (const [iv, d] of [[0.15, 10], [0.1, 30], [0.12, 20]]) {
      const a = run([leg('put', -1, 98, d, iv), leg('put', 1, 95, d, iv)]);
      const T = d / 365;
      const z = (Math.log(a.breakevens[0] / 100) - (0.04 - 0.012 - (iv * iv) / 2) * T) / (iv * Math.sqrt(T));
      expect(Math.abs(a.pop - 0.5 * (1 - erf(z / Math.SQRT2)))).toBeLessThan(0.01);
    }
  });

  it('a bear put spread ties up what it can lose; a dividend does not make a calendar “unlimited”', () => {
    const a = run([leg('put', 1, 100, 30, 0.3), leg('put', -1, 95, 30, 0.3)]);
    expect(a.buyingPower).toBeCloseTo(-a.maxLoss, 0);
    for (const q of [0, 0.03]) expect(run([leg('call', -1, 100, 30, 0.3, q), leg('call', 1, 100, 60, 0.3, q)], q).unlimitedLoss).toBe(false);
    expect(run([leg('call', -1, 105, 30, 0.3)]).unlimitedLoss).toBe(true);
  });
});

/** Seeded walk with overnight gaps. */
function walk(n: number, seed: number, gapEvery = 80): BsBar[] {
  let x = seed * 7919;
  const R = () => (x = (x * 1103515245 + 12345) % 2147483648) / 2147483648;
  let p = 100;
  return Array.from({ length: n }, (_, i) => {
    const o = p + (i % gapEvery === 0 ? (R() - 0.5) * 3 : 0), c = o + (R() - 0.5) * 0.9;
    const b = { t: i * 300_000, o, h: Math.max(o, c) + R() * 0.2, l: Math.min(o, c) - R() * 0.2, c };
    p = c;
    return b;
  });
}

describe('indicators do not use what was not known yet', () => {
  it('supply & demand: a trade’s target and score at its entry are the ones shown later', () => {
    let n = 0;
    for (let s = 1; s <= 6; s++) {
      const b = walk(700, s);
      for (const t of runBsTrading(b).trades) {
        const then = runBsTrading(b.slice(0, t.i + 1)).trades.find((q) => q.i === t.i && q.side === t.side && Math.abs(q.entry - t.entry) < 1e-9);
        expect(then, `seed ${s} bar ${t.i}`).toMatchObject({ t1: t.t1, t2: t.t2, score: t.score });
        n++;
      }
    }
    expect(n).toBeGreaterThan(5);
  });

  it('time/price squares: signals on the current impulse are not moved by later candles', () => {
    let n = 0;
    for (let s = 1; s <= 60; s++) {
      const b = walk(300, s);
      const full = runGunner24(b);
      for (const g of full.signals) {
        const cut = runGunner24(b.slice(0, g.i + 1));
        if (cut.setup?.impulseTo !== full.setup?.impulseTo) continue;
        expect(cut.signals.find((q) => q.i === g.i && q.kind === g.kind)).toMatchObject({ entry: g.entry, stop: g.stop });
        n++;
      }
    }
    expect(n).toBeGreaterThan(3);
  });

  it('a stop jumped by a gap is a loss at the open, never a profit', () => {
    let n = 0;
    for (let s = 1; s <= 20; s++)
      for (const t of analyzeSolo(walk(2000, s).map((b) => ({ ...b, v: 100, delta: 0 })) as any)?.trades ?? [])
        if (t.kind === 'trap' && t.why === 'stop') {
          expect(t.netBps).toBeLessThanOrEqual(0);
          n++;
        }
    expect(n).toBeGreaterThan(20);
  });

  it('a candle that opens through a limit fills it', () => {
    const mk = (o: number, h: number, l: number, c: number, i: number) => ({ t: i, o, h, l, c });
    const bars = [mk(105, 106, 104, 105, 0), mk(98, 99, 97, 98.5, 1), mk(98.5, 111, 98, 110, 2)];
    expect(eiSimulate(bars as any, { i: 0, dir: 1, entry: 100, stop: 95, target: 110, limit: true } as any, 110, { entryBars: 5, maxHold: 50 })).toMatchObject({ status: 'closed', iFill: 1, how: 'tp' });
  });
});

describe('scanner alerts', () => {
  it('tiny prices are written in full and read back', () => {
    expect(sig6(1.25e-7)).toBe('0.000000125');
    const p = planFromText(`Key Levels · X · BUY · ${planLine({ dir: 1, entry: 1.25e-7, stop: 1.2e-7, target: 1.4e-7 })}`);
    expect(p).toMatchObject({ entry: 1.25e-7, stop: 1.2e-7, target: 1.4e-7 });
  });

  it('the first pass after a timeframe change is history, not news', () => {
    const mem = newScanMemory();
    const it5 = (key: string, tf: number): any => ({ market: 'okx|BTC', key, tf, live: true });
    scanAlertsDue(mem, [it5('a', 300_000)], false);
    expect(scanAlertsDue(mem, [it5('h', 3_600_000)], false)).toHaveLength(0);
    expect(scanAlertsDue(mem, [it5('b', 300_000)], false)).toHaveLength(1);
  });
});
