import { afterEach, describe, expect, it, vi } from 'vitest';
import { helloVersion, Mt5DataClient, parseMt5Candle, parseMt5Symbol, parseMt5Tick } from '../src/feeds/mt5Data';
import { Mt5BridgeFeed } from '../src/feeds/mt5Bridge';
import { BridgeHistory } from '../src/feeds/bridgeProtocol';
import { Trade } from '../src/core/types';

/** In-memory stand-in for the desktop api + a scripted v3 EA. */
function fakeEa(o: { chart?: string; v?: number; connected?: boolean; ratesError?: boolean; ticksError?: boolean } = {}) {
  const chart = o.chart ?? 'XAUUSD';
  const v = o.v ?? 3;
  const listeners = new Set<(line: string) => void>();
  const sent: Array<Record<string, unknown>> = [];
  const hello = JSON.stringify({ t: 'hello', v, src: 'mt5', symbol: chart, digits: 2, point: 0.01, tickSize: 0.01, hbMs: 5000, orders: { allowed: true } });
  const now = Date.now();
  const emit = (m: unknown) => {
    const line = typeof m === 'string' ? m : JSON.stringify(m);
    for (const l of [...listeners]) l(line);
  };
  const api = {
    onMt5(cb: (line: string) => void) {
      listeners.add(cb);
      return () => listeners.delete(cb);
    },
    async mt5Send(line: string) {
      const m = JSON.parse(line) as Record<string, unknown>;
      sent.push(m);
      // Answer like the EA, chunked, asynchronously.
      setTimeout(() => {
        const id = m.id;
        if (m.t === 'symbols') {
          emit({ t: 'symbols-res', id, d: [['EURUSD', 'Euro vs US Dollar', 5, 0.00001, 0.00001, 1, 100000, true, 'EUR', 'USD', 'Forex\\EURUSD', 1.08]], done: false });
          emit({ t: 'symbols-res', id, d: [['XAUUSD', 'Gold', 2, 0.01, 0.01, 1, 100, true, 'XAU', 'USD', 'Metals\\XAUUSD', 2400]], done: true });
        } else if (m.t === 'rates') {
          if (m.symbol === 'NOPE' || m.symbol === 'ETHUSD' || o.ratesError) return emit({ t: 'rates-res', id, error: `unknown symbol ${String(m.symbol)}`, done: true });
          const t0 = Math.floor((now - 3 * 60_000) / 60_000) * 60_000;
          emit({ t: 'rates-res', id, d: [[t0, 1.08, 1.081, 1.079, 1.0805, 12]], done: false });
          emit({ t: 'rates-res', id, tf: 60000, d: [[t0 + 60_000, 1.0805, 1.082, 1.08, 1.0815, 9]], done: true });
        } else if (m.t === 'ticks') {
          if (o.ticksError) return emit({ t: 'ticks-res', id, error: 'no ticks for EURUSD yet', done: true });
          emit({ t: 'ticks-res', id, mode: 'quote', d: [[now - 2000, 1.0811, 1, 1], [now - 1000, 1.081, 1, -1]], done: true });
        }
      }, 1);
      return o.connected !== false;
    },
    async mt5Status() {
      return o.connected === false ? { listening: true, port: 8766, connections: 0 } : { listening: true, port: 8766, connections: 1, active: { id: 1, since: 0, lastMsgAt: 0, hello } };
    },
  };
  return { api, sent, emit, hello, now };
}

const flush = () => new Promise((r) => setTimeout(r, 20));

describe('MT5 data API parsing', () => {
  it('parses symbol, candle and tick rows and rejects bad ones', () => {
    expect(parseMt5Symbol(['EURUSD', 'Euro', 5, 0.00001, 0, 1, 100000, true, 'EUR', 'USD', 'Forex\\EURUSD', 1.08])).toMatchObject({ symbol: 'EURUSD', tickSize: 0.00001, quote: true, profit: 'USD' });
    expect(parseMt5Symbol([42])).toBeUndefined();
    expect(parseMt5Candle([1000, 1, 2, 0.5, 1.5, 10])).toEqual({ t: 1000, o: 1, h: 2, l: 0.5, c: 1.5, v: 10 });
    expect(parseMt5Candle([1000, 1, 0.5, 2, 1.5, 10])).toBeUndefined(); // high < low
    expect(parseMt5Tick([5, 1.1, 2, -1])).toEqual({ ts: 5, price: 1.1, size: 2, side: 'sell' });
    expect(parseMt5Tick([5, 0, 2, 1])).toBeUndefined();
    expect(helloVersion('{"t":"hello","v":3}')).toBe(3);
    expect(helloVersion('{"t":"hello"}')).toBe(2);
    expect(helloVersion(undefined)).toBe(0);
  });
});

describe('Mt5DataClient', () => {
  it('collects chunked replies by request id and ignores other windows', async () => {
    const ea = fakeEa();
    const c = new Mt5DataClient(ea.api);
    const p = c.symbols();
    await flush();
    c.onLine(JSON.stringify({ t: 'symbols-res', id: 'someone-else', d: [['X']], done: true }));
    const syms = await p;
    expect(syms.map((s) => s.symbol)).toEqual(['EURUSD', 'XAUUSD']);
    const bars = await c.rates('EURUSD', 60_000, { max: 10 });
    expect(bars).toHaveLength(2);
    expect(bars[0].t).toBeLessThan(bars[1].t);
    expect(ea.sent.find((m) => m.t === 'rates')).toMatchObject({ symbol: 'EURUSD', tf: 60, max: 10 });
    const ticks = await c.ticks('EURUSD', { from: 1 });
    expect(ticks.mode).toBe('quote');
    expect(ticks.trades.map((t) => t.side)).toEqual(['buy', 'sell']);
  });

  it('reports EA errors, unsupported timeframes, an old EA and no EA', async () => {
    await expect(new Mt5DataClient(fakeEa().api).rates('NOPE', 60_000)).rejects.toThrow(/unknown symbol NOPE/);
    await expect(new Mt5DataClient(fakeEa().api).rates('EURUSD', 7 * 60_000)).rejects.toThrow(/no 7-minute/);
    await expect(new Mt5DataClient(fakeEa({ v: 2 }).api).symbols()).rejects.toThrow(/Reinstall \+ compile/);
    await expect(new Mt5DataClient(fakeEa({ connected: false }).api).symbols()).rejects.toThrow(/not connected/);
  });

  it('times out when the EA goes quiet', async () => {
    vi.useFakeTimers();
    try {
      const api = { ...fakeEa().api, mt5Send: async () => true };
      const c = new Mt5DataClient(api, { idleTimeoutMs: 1000 });
      const p = c.symbols();
      const done = expect(p).rejects.toThrow(/did not answer/);
      await vi.advanceTimersByTimeAsync(1500);
      await done;
    } finally {
      vi.useRealTimers();
    }
  });
});

describe('Mt5BridgeFeed symbol mode', () => {
  const g = globalThis as unknown as { window?: unknown };
  afterEach(() => {
    delete g.window;
  });

  it('loads another symbol through the data API as a view-only bridge history, then streams its tagged ticks', async () => {
    const ea = fakeEa({ chart: 'XAUUSD' });
    g.window = { trademaxDesktop: ea.api };
    const feed = new Mt5BridgeFeed('EURUSD', 0.00001);
    const hist: BridgeHistory[] = [];
    const trades: Trade[] = [];
    feed.bridge.onHistory((h) => hist.push(h));
    feed.onTrade((t) => trades.push(t));
    feed.start();
    await flush();
    await flush();
    expect(feed.mode).toBe('symbol');
    expect(hist).toHaveLength(1);
    expect(hist[0].candles).toHaveLength(2);
    expect(hist[0].trades).toHaveLength(2);
    expect(feed.bridge.hello).toMatchObject({ symbol: 'EURUSD', ordersAllowed: false, mode: 'quote', tickSize: 0.00001 });
    expect(ea.sent.find((m) => m.t === 'subscribe')).toMatchObject({ symbols: 'EURUSD' });
    expect(ea.sent.some((m) => m.t === 'resync')).toBe(false); // the chart symbol's history is not ours
    ea.emit({ t: 'trade', sym: 'EURUSD', ts: ea.now + 10, p: 1.0812, s: 1, side: 'buy' });
    ea.emit({ t: 'trade', ts: ea.now + 11, p: 2400.5, s: 1, side: 'buy' }); // chart symbol (untagged)
    ea.emit({ t: 'trade', sym: 'GBPUSD', ts: ea.now + 12, p: 1.27, s: 1, side: 'sell' });
    ea.emit({ t: 'position', account: '1', symbol: 'XAUUSD', qty: 1, avg: 2400, upnl: 0 });
    expect(trades.map((t) => t.price)).toEqual([1.0812]);
    feed.stop();
    expect(ea.sent.find((m) => m.t === 'unsubscribe')).toMatchObject({ symbols: 'EURUSD' });
  });

  it("the EA's own chart symbol stays in chart mode and ignores other symbols' tagged ticks", async () => {
    const ea = fakeEa({ chart: 'XAUUSD' });
    g.window = { trademaxDesktop: ea.api };
    const feed = new Mt5BridgeFeed('XAUUSD', 0.01);
    const trades: Trade[] = [];
    feed.onTrade((t) => trades.push(t));
    feed.start();
    await flush();
    expect(feed.mode).toBe('chart');
    expect(ea.sent.some((m) => m.t === 'resync')).toBe(true);
    ea.emit(ea.hello);
    ea.emit({ t: 'history-end', ticks: 0, bars: 0 });
    ea.emit({ t: 'trade', sym: 'EURUSD', ts: ea.now + 10, p: 1.0812, s: 1, side: 'buy' });
    ea.emit({ t: 'trade', ts: ea.now + 11, p: 2400.5, s: 1, side: 'buy' });
    expect(trades.map((t) => t.price)).toEqual([2400.5]);
    feed.stop();
  });

  it('loads candles at the chart timeframe; a tick failure still backfills with candles only', async () => {
    const ea = fakeEa({ chart: 'XAUUSD', ticksError: true });
    g.window = { trademaxDesktop: ea.api };
    const feed = new Mt5BridgeFeed('EURUSD', 0.00001, () => 300_000);
    const hist: BridgeHistory[] = [];
    const status: string[] = [];
    feed.bridge.onHistory((h) => hist.push(h));
    feed.onStatus((_s, d) => status.push(d ?? ''));
    feed.start();
    for (let i = 0; i < 5; i++) await flush();
    expect(ea.sent.find((m) => m.t === 'rates')).toMatchObject({ symbol: 'EURUSD', tf: 300 });
    expect(hist).toHaveLength(1);
    expect(hist[0].candles).toHaveLength(2);
    expect(hist[0].candleTfMs).toBe(300_000);
    expect(hist[0].trades).toHaveLength(0);
    expect(status.at(-1)).toMatch(/candles only/);
    feed.stop();
  });

  it('chart mode with a v3 EA replaces the EA history with the data API history, and falls back to it on failure', async () => {
    for (const ratesError of [false, true]) {
      const ea = fakeEa({ chart: 'XAUUSD', ratesError });
      g.window = { trademaxDesktop: ea.api };
      const feed = new Mt5BridgeFeed('XAUUSD', 0.01, () => 900_000);
      const hist: BridgeHistory[] = [];
      feed.bridge.onHistory((h) => hist.push(h));
      feed.start();
      await flush();
      // The EA answers the resync with its hello + its own (short) history.
      ea.emit(ea.hello);
      ea.emit({ t: 'hbars', tf: 60_000, stamp: 'open', d: [[ea.now - 120_000, 2400, 2401, 2399, 2400.5, 3]] });
      ea.emit({ t: 'history-end', ticks: 0, bars: 1 });
      for (let i = 0; i < 5; i++) await flush();
      expect(feed.mode).toBe('chart');
      expect(feed.bridge.hello?.ordersAllowed).toBe(true); // the real hello is kept in chart mode
      expect(hist).toHaveLength(1);
      if (!ratesError) {
        expect(ea.sent.find((m) => m.t === 'rates')).toMatchObject({ symbol: 'XAUUSD', tf: 900 });
        expect(hist[0].candles).toHaveLength(2); // the API's candles, not the EA's single M1 bar
        expect(hist[0].candleTfMs).toBe(900_000);
      } else {
        expect(hist[0].candles).toHaveLength(1); // fallback: the EA's own history
        expect(hist[0].candleTfMs).toBe(60_000);
      }
      feed.stop();
    }
  });

  it('a symbol this terminal does not have (ETHUSD from another broker) switches to the EA chart symbol', async () => {
    const ea = fakeEa({ chart: 'XAUUSD' });
    g.window = { trademaxDesktop: ea.api };
    const feed = new Mt5BridgeFeed('ETHUSD', 0.01, () => 300_000);
    const hist: BridgeHistory[] = [];
    const status: Array<[string, string]> = [];
    feed.bridge.onHistory((h) => hist.push(h));
    feed.onStatus((s, d) => status.push([s, d ?? '']));
    feed.start();
    for (let i = 0; i < 5; i++) await flush();
    expect(feed.mode).toBe('chart');
    expect(ea.sent.some((m) => m.t === 'resync')).toBe(true);
    expect(ea.sent.find((m) => m.t === 'unsubscribe') ?? { symbols: 'ETHUSD' }).toMatchObject({ symbols: 'ETHUSD' });
    expect(status.some(([s]) => s === 'error')).toBe(false);
    expect(status.at(-1)?.[1]).toMatch(/not in this MT5 terminal.*switching to the EA's chart symbol/);
    expect(hist).toHaveLength(0);
    // The EA's hello then names XAUUSD (the app restarts the feed on it).
    ea.emit(ea.hello);
    await flush();
    expect(feed.bridge.hello?.symbol).toBe('XAUUSD');
    feed.stop();
  });

  it('an old (v2) EA on another symbol falls back to chart mode', async () => {
    const ea = fakeEa({ chart: 'XAUUSD', v: 2 });
    g.window = { trademaxDesktop: ea.api };
    const feed = new Mt5BridgeFeed('EURUSD', 0.00001);
    feed.start();
    await flush();
    expect(feed.mode).toBe('chart');
    feed.stop();
  });
});
