import { describe, expect, it, vi } from 'vitest';
import { AppConfig, OrderflowApp } from '../src/app';
import { FootprintAggregator } from '../src/core/footprint';
import { FootprintBar, Trade } from '../src/core/types';
import { FeedBase } from '../src/feeds/feed';
import { candleToBar } from '../src/feeds/history';
import { createFeed } from '../src/feeds/registry';
import {
  aggregateOkxFills,
  derivTicksToTrades,
  fetchTradeHistory,
  hasTradeHistory,
  HTrade,
  liveAfterHistory,
  normalizeTrades,
  parseBinanceAggTrades,
  parseBitstampTransactions,
  parseBybitRecent,
  parseCoinbaseTrades,
  parseDeribitTrades,
  parseKrakenExecutions,
  parseOkxTrades,
  planReplay,
  RpcClient,
  tradeTimeResolutionMs,
} from '../src/feeds/tradeHistory';
import { OrderflowSuite } from '../src/indicators/orderflowSuite';
import { DEFAULT_CREAMER } from '../src/strategy/creamer';
import { DEFAULT_RISK } from '../src/strategy/risk';

// ─────────────────────────────── venue parsers (recorded shapes, 2026-10-30) ───────────────────────────────

describe('trade history parsers: units and aggressor side match the live feeds', () => {
  it('Binance aggTrades: m = buyer is maker ⇒ sell aggressor; size in coins', () => {
    const t = parseBinanceAggTrades([
      { a: 3501407430, p: '77013.40', q: '0.002', f: 1, l: 1, T: 1793322391827, m: true },
      { a: 3501407431, p: '77013.50', q: '0.014', f: 2, l: 2, T: 1793322391947, m: false },
    ]);
    expect(t.map((x) => [x.ts, x.price, x.size, x.side])).toEqual([
      [1793322391827, 77013.4, 0.002, 'sell'],
      [1793322391947, 77013.5, 0.014, 'buy'],
    ]);
  });

  it('OKX: contracts × ctVal, side = taker', () => {
    const t = parseOkxTrades([{ instId: 'BTC-USDT-SWAP', tradeId: '3031631571', px: '77032.8', sz: '11.17', side: 'sell', ts: '1793322392678' }], 0.01);
    expect(t[0].size).toBeCloseTo(0.1117, 10);
    expect(t[0].side).toBe('sell');
    expect(t[0].ts).toBe(1793322392678);
  });

  it('OKX: per-fill REST rows merge into live-style prints (same ms, price, side)', () => {
    const base = { ts: 1, price: 100, side: 'buy' as const };
    const merged = aggregateOkxFills([
      { ...base, size: 0.02, id: '1', seq: 1 },
      { ...base, size: 0.02, id: '2', seq: 2 },
      { ...base, price: 100.1, size: 1, id: '3', seq: 3 },
      { ...base, side: 'sell', size: 1, id: '4', seq: 4 },
      { ...base, ts: 2, size: 3, id: '5', seq: 5 },
    ]);
    expect(merged.map((m) => [m.ts, m.price, m.side, m.size])).toEqual([
      [1, 100, 'buy', 0.04],
      [1, 100.1, 'buy', 1],
      [1, 100, 'sell', 1],
      [2, 100, 'buy', 3],
    ]);
  });

  it('Coinbase: side is the MAKER side ⇒ inverted (same as the Advanced Trade feed)', () => {
    const t = parseCoinbaseTrades([
      { trade_id: 1112387635, side: 'sell', size: '0.00185114', price: '76865.01000000', time: '2026-10-30T01:06:35.966458Z' },
      { trade_id: 1112387634, side: 'buy', size: '0.00000027', price: '76862.54000000', time: '2026-10-30T01:06:35.957097Z' },
    ]);
    expect(t.map((x) => x.side)).toEqual(['buy', 'sell']);
    expect(t[0].ts).toBe(Date.parse('2026-10-30T01:06:35.966Z'));
    expect(t[0].size).toBe(0.00185114);
  });

  it('Bitstamp: type 0 buy / 1 sell, seconds → ms', () => {
    const t = parseBitstampTransactions([
      { amount: '0.00200000', date: '1793322493', price: '76916.75', tid: '663732325', type: '0' },
      { amount: '0.5', date: '1793322490', price: '76910', tid: '663732320', type: '1' },
    ]);
    expect(t.map((x) => [x.ts, x.side, x.size])).toEqual([
      [1793322493000, 'buy', 0.002],
      [1793322490000, 'sell', 0.5],
    ]);
  });

  it('Bybit recent-trade: side = taker; newest-first rows sort oldest-first even within one ms', () => {
    const rows = [
      { execId: 'b', symbol: 'BTCUSDT', price: '77023.80', size: '0.001', side: 'Sell', time: '1793322394520' },
      { execId: 'a', symbol: 'BTCUSDT', price: '77025.60', size: '0.002', side: 'Buy', time: '1793322394520' },
    ];
    const t = normalizeTrades(parseBybitRecent(rows));
    expect(t.map((x) => [x.price, x.side])).toEqual([
      [77025.6, 'buy'],
      [77023.8, 'sell'],
    ]);
  });

  it('Kraken Futures executions: side = takerOrder.direction', () => {
    const el = (uid: string, dir: string, qty: string) => ({
      uid: `e${uid}`,
      timestamp: 1793322393244,
      event: { Execution: { execution: { uid, timestamp: 1793322393244, quantity: qty, price: '76918.0', takerOrder: { direction: dir }, makerOrder: { direction: dir === 'Buy' ? 'Sell' : 'Buy' } } } },
    });
    const t = parseKrakenExecutions([el('x1', 'Buy', '0.0195'), el('x2', 'Sell', '0.0065'), { uid: 'other', event: { Other: {} } }]);
    expect(t.map((x) => [x.side, x.size, x.price])).toEqual([
      ['buy', 0.0195, 76918],
      ['sell', 0.0065, 76918],
    ]);
    // Inverse PI_ contracts: qty is USD → coins, as the live feed sizes them.
    expect(parseKrakenExecutions([el('x3', 'Buy', '7691.8')], 'PI_XBTUSD')[0].size).toBeCloseTo(0.1, 12);
    expect(parseKrakenExecutions([el('x4', 'Buy', '0.0195')], 'PF_XBTUSD')[0].size).toBe(0.0195);
  });

  it('Deribit: inverse perps amount USD / price → coins; linear instruments unchanged', () => {
    const row = { timestamp: 1793322511235, price: 76961.5, direction: 'buy', amount: 2030.0, trade_id: '458113965', trade_seq: 311380403 };
    expect(parseDeribitTrades([row], 'BTC-PERPETUAL')[0].size).toBeCloseTo(2030 / 76961.5, 12);
    expect(parseDeribitTrades([{ ...row, direction: 'sell' }], 'ETH-PERPETUAL')[0].side).toBe('sell');
    expect(parseDeribitTrades([row], 'BTC_USDC-PERPETUAL')[0].size).toBe(2030);
  });

  it('Deriv ticks: size 1, tick-rule side, strictly increasing timestamps (as DerivFeed)', () => {
    const t = derivTicksToTrades([
      { ts: 3000, price: 10.2 },
      { ts: 1000, price: 10 },
      { ts: 2000, price: 10.1 },
      { ts: 2000, price: 10.1 },
      { ts: 4000, price: 10.2 },
      { ts: 5000, price: 10.0 },
    ]);
    expect(t.map((x) => [x.ts, x.side, x.size])).toEqual([
      [1000, 'buy', 1],
      [2000, 'buy', 1],
      [3000, 'buy', 1],
      [4000, 'buy', 1],
      [5000, 'sell', 1],
    ]);
  });

  it('normalizeTrades dedupes by venue id and orders by time then sequence', () => {
    const mk = (id: number, ts: number): HTrade => ({ ts, price: 1, size: 1, side: 'buy', id: String(id), seq: id });
    expect(normalizeTrades([mk(3, 10), mk(1, 10), mk(2, 5), mk(1, 10)]).map((t) => t.id)).toEqual(['2', '1', '3']);
  });

  it('venue routing: who has trade history and at which timestamp resolution', () => {
    for (const k of ['binance', 'okx', 'coinbase', 'bitstamp', 'bybit', 'kraken', 'deribit', 'deriv']) expect(hasTradeHistory(createFeed(k, '')!)).toBe(true);
    for (const k of ['hyperliquid', 'energy', 'synthetic', 'multi-open']) expect(hasTradeHistory(createFeed(k, '')!)).toBe(false);
    expect(hasTradeHistory(createFeed('tradingview', 'NYMEX:CL1!')!)).toBe(false); // → Hyperliquid xyz:CL
    expect(hasTradeHistory(createFeed('tradingview', 'OKX:SOLUSDT.P')!)).toBe(true); // → OKX
    expect(tradeTimeResolutionMs(createFeed('bitstamp', '')!)).toBe(1000);
    expect(tradeTimeResolutionMs(createFeed('deribit', '')!)).toBe(1);
  });
});

// ─────────────────────────────── pagination (fake venues) ───────────────────────────────

const json = (body: unknown, status = 200, headers: Record<string, string> = {}) => new Response(JSON.stringify(body), { status, headers });

/** Sequential-id venue: ids 1..N, one trade every `stepMs`, newest at `now`. */
function idVenue(N: number, now: number, stepMs: number) {
  const tsOf = (id: number) => now - (N - id) * stepMs;
  return { tsOf, N };
}

describe('fetchTradeHistory pagination', () => {
  it('Binance: pages back by fromId, stops at sinceMs, contiguous, ascending, no duplicates', async () => {
    const now = 1_800_000_000_000;
    const v = idVenue(10_500, now, 100); // 10 500 trades over ~17.5 min
    const urls: string[] = [];
    const fetchFake = (async (input: string | URL) => {
      const u = new URL(String(input));
      urls.push(u.search);
      const from = Number(u.searchParams.get('fromId') ?? v.N - 999);
      const rows = [];
      for (let id = Math.max(1, from); id < Math.max(1, from) + 1000 && id <= v.N; id++) rows.push({ a: id, p: String(100 + (id % 7)), q: '0.5', T: v.tsOf(id), m: id % 2 === 0 });
      return json(rows, 200, { 'x-mbx-used-weight-1m': '40' });
    }) as typeof fetch;
    const since = now - 10 * 60_000; // 6000 trades
    const t = await fetchTradeHistory(createFeed('binance', 'BTCUSDT')!, since, now, { fetch: fetchFake, deadlineMs: 20_000 });
    expect(t.length).toBe(6001);
    expect(t[0].ts).toBeGreaterThanOrEqual(since);
    expect(t[t.length - 1].ts).toBe(now);
    for (let i = 1; i < t.length; i++) expect(t[i].ts - t[i - 1].ts).toBe(100);
    expect(t[1].side).toBe(v.N % 2 === 0 ? 'buy' : 'sell'); // m alternates
    expect(urls.length).toBeLessThanOrEqual(10);
  }, 20_000);

  it('OKX: ctVal lookup, retry on 50011, keeps the contiguous prefix when a later page fails', async () => {
    const now = 1_800_000_000_000;
    const v = idVenue(5000, now, 50);
    let limited = 0;
    const fetchFake = (async (input: string | URL) => {
      const u = new URL(String(input));
      if (u.pathname.endsWith('/instruments')) return json({ code: '0', data: [{ ctVal: '0.01' }] });
      const after = Number(u.searchParams.get('after') ?? v.N + 1);
      if (after === v.N + 1 - 200 && limited++ === 0) return json({ code: '50011', msg: 'Too Many Requests' }); // page 2, once
      if (after <= v.N + 1 - 400) return json({ code: '50001', msg: 'down' }, 503); // page ≥ 4 always fails
      const rows = [];
      for (let id = after - 1; id >= after - 100 && id >= 1; id--) rows.push({ tradeId: String(id), px: '100', sz: '2', side: id % 3 ? 'buy' : 'sell', ts: String(v.tsOf(id)) });
      return json({ code: '0', data: rows });
    }) as typeof fetch;
    const t = await fetchTradeHistory(createFeed('okx', 'BTC-USDT-SWAP')!, now - 3_600_000, now, { fetch: fetchFake, deadlineMs: 30_000 });
    expect(limited).toBe(2); // retried after the rate-limit answer
    expect(t.length).toBe(400); // pages 0..3; page 4 failed → nothing older (no hole)
    expect(t[0].size).toBeCloseTo(0.02, 12);
    for (let i = 1; i < t.length; i++) expect(t[i].ts).toBeGreaterThan(t[i - 1].ts);
  }, 40_000);

  it('Deribit: time slices fetched newest-first over JSON-RPC, deduped, complete', async () => {
    const now = 1_800_000_000_000;
    const all: Array<Record<string, unknown>> = [];
    for (let i = 0; i < 3000; i++) all.push({ timestamp: now - i * 1000 - (i % 3 === 0 ? 0 : 1), price: 50_000, amount: 100, direction: i % 2 ? 'buy' : 'sell', trade_id: `T${i}`, trade_seq: 10_000 - i });
    const rpc = (): RpcClient => ({
      async call(p) {
        const q = p.params as { start_timestamp: number; end_timestamp: number; count: number };
        const hits = all.filter((t) => (t.timestamp as number) >= q.start_timestamp && (t.timestamp as number) <= q.end_timestamp);
        return { result: { trades: hits.slice(0, q.count), has_more: hits.length > q.count } };
      },
      close() {},
    });
    const since = now - 40 * 60_000;
    const t = await fetchTradeHistory(createFeed('deribit', 'BTC-PERPETUAL')!, since, now, { rpc, deadlineMs: 20_000 });
    const expected = all.filter((x) => (x.timestamp as number) >= since);
    expect(t.length).toBe(expected.length);
    expect(t[0].size).toBeCloseTo(100 / 50_000, 12);
    for (let i = 1; i < t.length; i++) expect(t[i].ts).toBeGreaterThanOrEqual(t[i - 1].ts);
  });

  it('rejects when the venue never answers (silent fallback in the app) and honours abort', async () => {
    const hang = ((_: unknown, init?: RequestInit) =>
      new Promise<Response>((_r, reject) => {
        if (init?.signal?.aborted) return reject(new Error('aborted'));
        init?.signal?.addEventListener('abort', () => reject(new Error('aborted')));
      })) as typeof fetch;
    await expect(fetchTradeHistory(createFeed('coinbase', '')!, 0, Date.now(), { fetch: hang, firstResponseMs: 50 })).rejects.toThrow();
    const ac = new AbortController();
    const p = fetchTradeHistory(createFeed('coinbase', '')!, 0, Date.now(), { fetch: hang, signal: ac.signal });
    ac.abort();
    await expect(p).rejects.toThrow();
    expect(await fetchTradeHistory(createFeed('hyperliquid', 'BTC')!, 0, Date.now())).toEqual([]);
  });
});

// ─────────────────────────────── boundary / plan ───────────────────────────────

describe('history ↔ live boundary', () => {
  const tr = (ts: number, price = 100, size = 1, side: 'buy' | 'sell' = 'buy'): Trade => ({ ts, price, size, side });

  it('drops live prints already in the history (ms timestamps), keeps the rest', () => {
    const hist = [tr(1), tr(2), tr(5, 101), tr(5, 102)];
    const live = [tr(2), tr(5, 101), tr(5, 103), tr(6), tr(7)];
    expect(liveAfterHistory(hist, live)).toEqual([tr(5, 103), tr(6), tr(7)]);
  });

  it('second-resolution history (Bitstamp): live 12:00:00.731 matches history 12:00:00.000', () => {
    const hist = [tr(9000), tr(10_000, 100, 0.5), tr(10_000, 100, 0.25, 'sell')];
    const live = [tr(9_400), tr(10_120, 100, 0.5), tr(10_731, 100, 0.25, 'sell'), tr(10_900, 100, 2), tr(11_050)];
    expect(liveAfterHistory(hist, live, 1000)).toEqual([tr(10_900, 100, 2), tr(11_050)]);
  });

  it('identical prints in the last bucket are matched one-for-one', () => {
    const hist = [tr(5), tr(5)];
    expect(liveAfterHistory(hist, [tr(5), tr(5), tr(5)])).toEqual([tr(5)]);
  });

  it('planReplay: exact bars from the first full bar after the first trade; candles before', () => {
    const TF = 60_000;
    const candles = [0, 1, 2, 3, 4].map((i) => ({ start: i * TF, approx: true }) as FootprintBar);
    const trades = [tr(90_000), tr(119_999), tr(120_000), tr(250_000)];
    const p = planReplay(candles, trades, TF);
    expect(p.exactFrom).toBe(120_000);
    expect(p.approx.map((b) => b.start)).toEqual([0, 60_000]);
    expect(p.trades.map((t) => t.ts)).toEqual([120_000, 250_000]);
    expect(planReplay(candles, [tr(60_000)], TF).exactFrom).toBe(60_000); // on a boundary: that bar is complete
    expect(planReplay(candles, [], TF)).toEqual({ approx: candles, trades: [] });
  });
});

// ─────────────────────────────── app replay ───────────────────────────────

const TF = 60_000;

class FakeFeed extends FeedBase {
  readonly name = 'Fake';
  readonly symbol = 'FAKE';
  readonly rowSizeHint = 0.5;
  readonly hasDepth = false;
  push(t: Trade): void {
    this.emitTrade(t);
  }
  status(s: 'live' | 'connecting'): void {
    this.emitStatus(s);
  }
  start(): void {}
  stop(): void {}
}

function rng(seed: number): () => number {
  let s = seed >>> 0;
  return () => {
    s = (s * 1664525 + 1013904223) >>> 0;
    return s / 2 ** 32;
  };
}

function walk(t0: number, t1: number, perMin: number, seed = 1): Trade[] {
  const r = rng(seed);
  const out: Trade[] = [];
  let p = 60_000;
  const step = TF / perMin;
  for (let ts = t0; ts < t1; ts += step) {
    p += (r() - 0.5) * 4;
    out.push({ ts: Math.floor(ts), price: Math.round(p * 2) / 2, size: Math.round(r() * 300) / 100 + 0.01, side: r() < 0.5 ? 'buy' : 'sell' });
  }
  return out;
}

function makeApp(): { app: OrderflowApp; feed: FakeFeed } {
  const cfg: AppConfig = { timeframeMs: TF, rowSize: 0.5, strategy: { ...DEFAULT_CREAMER, tz: 'UTC', sessionStart: '00:00' }, risk: DEFAULT_RISK, bookAbsorption: {} as AppConfig['bookAbsorption'] };
  const app = new OrderflowApp(cfg);
  app.derivedClient = undefined;
  const feed = new FakeFeed();
  app.connect(feed, cfg);
  feed.status('live');
  return { app, feed };
}

const sameBar = (a: FootprintBar, b: FootprintBar) => {
  expect(a.start).toBe(b.start);
  expect([a.open, a.high, a.low, a.close, a.trades]).toEqual([b.open, b.high, b.low, b.close, b.trades]);
  expect(a.volume).toBeCloseTo(b.volume, 9);
  expect(a.delta).toBeCloseTo(b.delta, 9);
  expect(a.approx).toBeFalsy();
  expect([...a.levels.keys()].sort()).toEqual([...b.levels.keys()].sort());
};

describe('OrderflowApp trade-history replay', () => {
  const T0 = Date.UTC(2026, 9, 30, 10, 0);

  function scenario() {
    const { app, feed } = makeApp();
    // Candles for 10:00–11:00, real trades from 10:20:30 to 10:59:59.9, live from 10:59:30 (overlap).
    const candles: FootprintBar[] = [];
    for (let i = 0; i < 60; i++) candles.push(candleToBar({ t: T0 + i * TF, o: 60_000, h: 60_010, l: 59_990, c: 60_005, v: 50 }, app.grid));
    const all = walk(T0 + 20.5 * TF, T0 + 62 * TF, 120, 7);
    const histEnd = T0 + 60 * TF;
    const hist = all.filter((t) => t.ts < histEnd);
    const live = all.filter((t) => t.ts >= T0 + 59.5 * TF); // 30 s overlap with the history
    return { app, feed, candles, hist, live, all, histEnd };
  }

  it('rebuilds covered bars EXACTLY, keeps older candles approx, no duplicates at the boundary', async () => {
    const { app, feed, candles, hist, live, all } = scenario();
    app.beginBackfill();
    for (const t of live.slice(0, 200)) feed.push(t); // arrived while loading
    expect(app.fp.bars.length).toBe(0); // parked, not processed
    let pushedDuringReplay = 0;
    const summary = await app.finishBackfill(candles, hist, {
      chunk: 500,
      yieldFn: async () => {
        // more live prints arrive between chunks
        const next = live.slice(200 + pushedDuringReplay, 200 + pushedDuringReplay + 50);
        pushedDuringReplay += next.length;
        for (const t of next) feed.push(t);
      },
    });
    for (const t of live.slice(200 + pushedDuringReplay)) feed.push(t); // after: straight to the pipeline
    expect(summary?.exactFrom).toBe(T0 + 21 * TF);

    const exactFrom = summary!.exactFrom!;
    const ref = new FootprintAggregator(app.grid, TF, 3000);
    for (const t of all) if (t.ts >= exactFrom) ref.add(t);
    const bars = app.fp.bars;
    const approx = bars.filter((b) => b.approx);
    expect(approx.map((b) => b.start)).toEqual(candles.filter((c) => c.start < exactFrom).map((c) => c.start));
    const exact = bars.filter((b) => !b.approx);
    expect(exact.length).toBe(ref.bars.length);
    exact.forEach((b, i) => sameBar(b, ref.bars[i]));
    // no duplicates: every unique print counted exactly once
    const vol = exact.reduce((s, b) => s + b.volume, 0);
    expect(vol).toBeCloseTo(all.filter((t) => t.ts >= exactFrom).reduce((s, t) => s + t.size, 0), 6);
    expect(app.status.state).toBe('live');
    expect(app.historyLoading).toBe(false);
    expect(app.events.some((e) => /^History: \d+ trades since 10:21$/.test(e.text))).toBe(true);
  });

  it('nothing acts during replay: no strategy bar closes, no broker fills, no rule runner, no events; warmup after', async () => {
    const { app, feed, candles, hist, live } = scenario();
    const onBarClose = vi.spyOn(app.strategy, 'onBarClose');
    const brokerTrade = vi.spyOn(app.broker, 'onTrade');
    const warmup = vi.spyOn(app.strategy, 'warmup');
    const rule = { engine: { onBarClose: vi.fn() }, broker: { onTrade: vi.fn() } };
    app.ruleRun = rule as unknown as OrderflowApp['ruleRun'];
    const seen: string[] = [];
    app.onEvent((e) => seen.push(e.text));
    // a plugin that alerts on every bar must stay silent during the replay
    const origOnBar = app.plugins.onBar.bind(app.plugins);
    app.plugins.onBar = (b) => {
      origOnBar(b);
      app.pushEvent({ ts: b.start, level: 'signal', text: 'plugin bar alert' });
    };
    app.beginBackfill();
    for (const t of live.slice(0, 100)) feed.push(t);
    let statusDuring = '';
    await app.finishBackfill(candles, hist, {
      chunk: 1000,
      yieldFn: async () => {
        statusDuring ||= `${app.status.state} ${app.status.detail}`;
        expect(app.replaying).toBe(true);
      },
    });
    expect(statusDuring).toMatch(/^connecting replaying trade history \d+%…$/);
    expect(onBarClose).not.toHaveBeenCalled();
    expect(brokerTrade).not.toHaveBeenCalled();
    expect(rule.engine.onBarClose).not.toHaveBeenCalled();
    expect(rule.broker.onTrade).not.toHaveBeenCalled();
    expect(seen.filter((s) => s === 'plugin bar alert')).toHaveLength(0);
    expect(seen.every((s) => /^History|^Ready/.test(s))).toBe(true);
    expect(warmup).toHaveBeenCalledTimes(1);
    expect(warmup.mock.calls[0][0]).toEqual(app.fp.bars.slice(0, -1));
    // back live: the next print that closes a bar reaches the strategy and the broker
    feed.push({ ts: live[live.length - 1].ts + TF, price: 60_000, size: 1, side: 'buy' });
    expect(onBarClose).toHaveBeenCalledTimes(1);
    expect(brokerTrade).toHaveBeenCalledTimes(1);
    expect(seen.filter((s) => s === 'plugin bar alert')).toHaveLength(1);
  });

  it('per-trade consumers (order-flow suite) get every real print via tradeFp; app.fp swaps once at the end', async () => {
    const { app, feed, candles, hist, live } = scenario();
    const suite = new OrderflowSuite(app.grid);
    let attached: FootprintAggregator | undefined;
    let resets = 0;
    const fpSeen = new Set<FootprintAggregator>();
    const orig = app.plugins.onTrade.bind(app.plugins);
    app.plugins.onTrade = (t) => {
      orig(t);
      if (app.tradeFp !== attached) {
        attached = app.tradeFp;
        resets++;
        suite.reset(app.grid);
        suite.seed(attached.bars.slice(0, -1));
      }
      suite.onTrade(t, attached.last!);
    };
    app.beginBackfill();
    for (const t of live.slice(0, 100)) feed.push(t);
    const before = app.fp;
    await app.finishBackfill(candles, hist, { chunk: 2000, yieldFn: async () => void fpSeen.add(app.fp) });
    expect([...fpSeen]).toEqual([before]); // pollers never saw the half-built aggregator
    expect(app.fp).toBe(attached);
    expect(resets).toBe(1);
    // big-print population now comes from real prints of the replayed bars, not just the newest candle
    expect(suite.bigPrints.stats.n).toBeGreaterThan(1000);
  });

  it('falls back to candle-only (old behaviour) when trade history is empty', async () => {
    const { app, feed, candles, live } = scenario();
    app.beginBackfill();
    for (const t of live) feed.push(t);
    const s = await app.finishBackfill(candles, [], { yieldFn: async () => {} });
    expect(s?.exactFrom).toBeUndefined();
    const firstLive = Math.floor(live[0].ts / TF) * TF;
    const bars = app.fp.bars;
    expect(bars.filter((b) => b.approx).every((b) => b.start < firstLive)).toBe(true);
    const first = bars.find((b) => !b.approx)!;
    expect(first.start).toBe(firstLive);
    const candle = candles.find((c) => c.start === firstLive)!;
    expect(first.open).toBe(candle.open); // true open from the candle
    expect(app.events.some((e) => /^History: \d+ bars$/.test(e.text))).toBe(true);
    expect(app.events.some((e) => / trades since /.test(e.text))).toBe(false);
  });

  it('a reconnect during the replay abandons it cleanly', async () => {
    const { app, candles, hist } = scenario();
    app.beginBackfill();
    const other = new FakeFeed();
    const p = app.finishBackfill(candles, hist, { chunk: 100, yieldFn: async () => app.connect(other) });
    expect(await p).toBeUndefined();
    expect(app.replaying).toBe(false);
    expect(app.feed).toBe(other);
  });

  it('performance: 150k trades replay in chunks, with the order-flow suite attached', async () => {
    const { app, feed } = makeApp();
    const suite = new OrderflowSuite(app.grid);
    let attached: FootprintAggregator | undefined;
    const orig = app.plugins.onTrade.bind(app.plugins);
    app.plugins.onTrade = (t) => {
      orig(t);
      if (app.tradeFp !== attached) {
        attached = app.tradeFp;
        suite.reset(app.grid);
      }
      suite.onTrade(t, attached.last!);
    };
    const hist = walk(T0, T0 + 180 * TF, 834, 3); // ≈150k prints over 3 h
    app.beginBackfill();
    feed.push(hist[hist.length - 1]);
    let maxChunkMs = 0;
    let last = performance.now();
    const t0 = performance.now();
    await app.finishBackfill([], hist, {
      yieldFn: async () => {
        const now = performance.now();
        maxChunkMs = Math.max(maxChunkMs, now - last);
        last = now;
      },
    });
    const ms = performance.now() - t0;
    const us = (ms * 1000) / hist.length;
    console.log(`[replay perf] ${hist.length} trades in ${ms.toFixed(0)} ms = ${us.toFixed(2)} µs/trade; longest main-thread block ${maxChunkMs.toFixed(0)} ms`);
    expect(hist.length).toBeGreaterThan(149_000);
    expect(app.fp.bars.length).toBe(180);
    expect(us).toBeLessThan(60); // generous bound for slow CI; typical is a few µs
  }, 60_000);
});
