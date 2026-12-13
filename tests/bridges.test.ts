import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { AppConfig, OrderflowApp } from '../src/app';
import { FootprintAggregator } from '../src/core/footprint';
import { PriceGrid, Trade } from '../src/core/types';
import { FeedBase } from '../src/feeds/feed';
import {
  BridgeLink,
  bridgeCandlesToBars,
  bridgeNeedsRestart,
  BridgeSession,
  isBridgeFeed,
  parseHello,
  pointValueFromHello,
  rowSizeFromHello,
} from '../src/feeds/bridgeProtocol';
import { ApexBridgeFeed, NinjaTraderBridgeFeed } from '../src/feeds/ninjaBridge';
import { Mt5BridgeFeed } from '../src/feeds/mt5Bridge';
import { DEFAULT_CREAMER } from '../src/strategy/creamer';
import { DEFAULT_RISK } from '../src/strategy/risk';

const require = createRequire(import.meta.url);
const setup = require('../electron/bridgeSetup.cjs') as {
  parseOriginTxt(b: Buffer): string;
  detectMt5Terminals(o: { appData: string; fsImpl: unknown; running?: string[] }): Array<Record<string, unknown>>;
  parseMetaEditorLog(t: string): { ok: boolean; errors: Array<{ line?: number; code: number; text: string }>; warnings: Array<{ line?: number; code: number }>; errorCount: number; warningCount: number; summary: string };
  decodeLog(b: Buffer): string;
};
const FIX = join(__dirname, 'fixtures', 'bridges');
const TF = 60_000;

const NT8_HELLO = { t: 'hello', v: 2, src: 'nt8', symbol: 'NQ 12-26', root: 'NQ', tickSize: 0.25, pointValue: 20, hbMs: 5000, orders: { allowed: false }, accounts: ['Sim101'] };
const MT5_HELLO = { t: 'hello', v: 2, src: 'mt5', symbol: 'EURUSD', digits: 5, point: 0.00001, tickSize: 0.00001, contractSize: 100000, tickValue: 1, mode: 'quote', hbMs: 5000, orders: { allowed: true } };

describe('bridge protocol v2: hello', () => {
  it('NT8 hello → tick size, point value and row size', () => {
    const h = parseHello(NT8_HELLO)!;
    expect(h.symbol).toBe('NQ 12-26');
    expect(rowSizeFromHello(h)).toBe(0.25);
    expect(pointValueFromHello(h)).toBe(20);
    expect(h.ordersAllowed).toBe(false);
    expect(h.accounts).toEqual(['Sim101']);
  });

  it('MT5 hello → point value from tickValue ÷ tickSize, row from tickSize', () => {
    const h = parseHello(MT5_HELLO)!;
    expect(rowSizeFromHello(h)).toBe(0.00001);
    expect(pointValueFromHello(h)).toBe(100000); // 1 $/tick ÷ 0.00001 = 100 000 $ per 1.0 per lot
    expect(h.mode).toBe('quote');
    expect(h.ordersAllowed).toBe(true);
    const es = parseHello({ t: 'hello', v: 2, symbol: 'ES', tickValue: 12.5, tickSize: 0.25 })!;
    expect(pointValueFromHello(es)).toBe(50);
  });

  it('falls back to the CME tick table / MT5 point when the bridge sends no tick size', () => {
    expect(rowSizeFromHello(parseHello({ t: 'hello', symbol: 'CL 01-27' })!)).toBe(0.01);
    expect(rowSizeFromHello(parseHello({ t: 'hello', symbol: 'XAUUSD', point: 0.01 })!)).toBe(0.01);
    expect(parseHello({ t: 'hello' })).toBeUndefined();
    expect(parseHello({ t: 'trade' })).toBeUndefined();
  });

  it('decides when a hello needs a clean feed restart', () => {
    const h = parseHello(NT8_HELLO)!;
    expect(bridgeNeedsRestart({ symbol: 'NT8', rowSize: 0.25, autoRow: true }, h)).toEqual({ restart: true, reason: 'bridge instrument NQ 12-26' });
    expect(bridgeNeedsRestart({ symbol: 'ES 12-26', rowSize: 0.25, autoRow: true }, h).reason).toBe('instrument changed ES 12-26 → NQ 12-26');
    expect(bridgeNeedsRestart({ symbol: 'NQ 12-26', rowSize: 0.25, autoRow: true }, h).restart).toBe(false);
    expect(bridgeNeedsRestart({ symbol: 'NQ 12-26', rowSize: 1, autoRow: true }, h).restart).toBe(true);
    expect(bridgeNeedsRestart({ symbol: 'NQ 12-26', rowSize: 1, autoRow: false }, h).restart).toBe(false); // user row size wins
  });
});

describe('bridge protocol v2: history', () => {
  it('accumulates hticks/hbars chunks until history-end and returns them sorted', () => {
    const s = new BridgeSession();
    expect(s.handle(NT8_HELLO)[0]).toMatchObject({ k: 'hello' });
    expect(s.inHistory).toBe(true);
    s.handle({ t: 'hbars', tf: 60000, stamp: 'close', d: [[1_000_120_000, 10, 11, 9, 10.5, 100], [1_000_060_000, 9, 10, 8.75, 10, 50], ['bad']] });
    s.handle({ t: 'hticks', d: [[1_000_200_000, 10.5, 2, 1, 6], [1_000_100_000, 10.25, 1, -1], [1_000_150_000, 10, 0, 1], [1_000_160_000, 10, 3, 'x']] });
    s.handle({ t: 'hticks', d: [[1_000_300_000, 10.75, 4, 1]] });
    const out = s.handle({ t: 'history-end', ticks: 3, bars: 2 });
    expect(out).toHaveLength(1);
    const h = out[0].k === 'history-end' ? out[0].history : undefined;
    expect(h!.trades.map((t) => t.ts)).toEqual([1_000_100_000, 1_000_200_000, 1_000_300_000]); // sorted; size 0 / bad side dropped
    expect(h!.trades[0]).toEqual({ ts: 1_000_100_000, price: 10.25, size: 1, side: 'sell' });
    expect(h!.candles.map((c) => c.t)).toEqual([1_000_060_000, 1_000_120_000]);
    expect(h!.stamp).toBe('close');
    expect(h!.candleTfMs).toBe(60000);
    expect(s.inHistory).toBe(false);
  });

  it('close-stamped NT8 bars become open-stamped approx bars in the app timeframe (resampled)', () => {
    const grid = new PriceGrid(0.25);
    const T0 = Date.UTC(2026, 9, 30, 14, 0);
    const candles = [0, 1, 2, 3, 4].map((i) => ({ t: T0 + (i + 1) * 60_000, o: 100 + i, h: 101 + i, l: 99 + i, c: 100.5 + i, v: 10 }));
    const m1 = bridgeCandlesToBars({ candles, candleTfMs: 60_000, stamp: 'close' }, 60_000, grid);
    expect(m1.map((b) => b.start)).toEqual([0, 1, 2, 3, 4].map((i) => T0 + i * 60_000));
    expect(m1.every((b) => b.approx)).toBe(true);
    const m5 = bridgeCandlesToBars({ candles, candleTfMs: 60_000, stamp: 'close' }, 300_000, grid);
    expect(m5).toHaveLength(1);
    expect(m5[0]).toMatchObject({ start: T0, open: 100, high: 105, low: 99, close: 104.5, volume: 50 });
  });

  it('ignores history chunks without a hello (stale frames after a resync) and times out an unfinished history', async () => {
    vi.useFakeTimers();
    try {
      const got: number[] = [];
      const link = new BridgeLink('mt5', () => true, { historyTimeoutMs: 1000 });
      link.onHistory((h) => got.push(h.trades.length * (h.partial ? -1 : 1)));
      link.handle({ t: 'hticks', d: [[1, 1, 1, 1]] });
      link.handle({ t: 'history-end' });
      expect(got).toEqual([]);
      link.handle(MT5_HELLO);
      link.handle({ t: 'hticks', d: [[1, 1, 1, 1], [2, 1, 1, -1]] });
      vi.advanceTimersByTime(999);
      expect(got).toEqual([]);
      vi.advanceTimersByTime(2);
      expect(got).toEqual([-2]); // partial history delivered
    } finally {
      vi.useRealTimers();
    }
  });

  it('live frames during a history do not postpone the history timeout', () => {
    vi.useFakeTimers();
    try {
      const got: number[] = [];
      const link = new BridgeLink('mt5', () => true, { historyTimeoutMs: 1000 });
      link.onHistory((h) => got.push(h.trades.length));
      link.handle(MT5_HELLO);
      link.handle({ t: 'hticks', d: [[1, 1, 1, 1]] });
      for (let i = 0; i < 5; i++) {
        vi.advanceTimersByTime(400);
        link.handle({ t: 'ping' });
      }
      expect(got).toEqual([1]);
    } finally {
      vi.useRealTimers();
    }
  });
});

describe('bridge protocol: backward compatibility with v1 bridges', () => {
  it('v1 trade/book frames pass straight through; no hello, no history', () => {
    const s = new BridgeSession();
    const t = s.handle({ t: 'trade', ts: 5, p: 100.25, s: 3, side: 'buy' });
    expect(t).toEqual([{ k: 'trade', trade: { ts: 5, price: 100.25, size: 3, side: 'buy' } }]);
    const b = s.handle({ t: 'book', ts: 6, bids: [[100, 5]], asks: [[100.25, 7], ['x', 1]] });
    expect(b).toEqual([{ k: 'book', book: { ts: 6, bids: [[100, 5]], asks: [[100.25, 7]] } }]);
    expect(s.hello).toBeUndefined();
    expect(s.handle({ t: 'whatever' })).toEqual([]);
    expect(s.handle('not json object')).toEqual([]);
  });

  it('NT8 / Apex / MT5 feeds still emit v1 trades and books', () => {
    const nt = new NinjaTraderBridgeFeed();
    const trades: Trade[] = [];
    nt.onTrade((t) => trades.push(t));
    (nt as unknown as { onMessage(m: unknown): void }).onMessage({ t: 'trade', ts: 1, p: 2, s: 3, side: 'sell' });
    expect(trades).toEqual([{ ts: 1, price: 2, size: 3, side: 'sell' }]);
    expect(nt.bridge.version).toBe(1);
    expect(isBridgeFeed(nt)).toBe(true);
    expect(isBridgeFeed(new ApexBridgeFeed())).toBe(true);
    expect(isBridgeFeed(new Mt5BridgeFeed())).toBe(true);
    expect(isBridgeFeed({ bridge: {} })).toBe(false);
  });
});

class FakeBridgeFeed extends FeedBase {
  readonly name = 'fake bridge';
  readonly hasDepth = false;
  readonly bridge = new BridgeLink('nt8', () => true, { historyTimeoutMs: 60_000 });
  constructor(
    readonly symbol = 'NQ 12-26',
    readonly rowSizeHint = 0.25,
  ) {
    super();
  }
  recv(m: unknown): void {
    for (const o of this.bridge.handle(m)) if (o.k === 'trade') this.emitTrade(o.trade);
  }
  start(): void {
    this.emitStatus('live');
  }
  stop(): void {}
}

function makeApp(): { app: OrderflowApp; feed: FakeBridgeFeed } {
  const cfg: AppConfig = { timeframeMs: TF, rowSize: 0.25, strategy: { ...DEFAULT_CREAMER, tz: 'UTC', sessionStart: '00:00' }, risk: { ...DEFAULT_RISK }, bookAbsorption: {} as AppConfig['bookAbsorption'] };
  const app = new OrderflowApp(cfg);
  app.derivedClient = undefined;
  const feed = new FakeBridgeFeed();
  app.connect(feed, cfg);
  return { app, feed };
}

const waitDone = async (app: OrderflowApp) => {
  for (let i = 0; i < 400 && app.historyLoading; i++) await new Promise((r) => setTimeout(r, 5));
};

describe('bridge history → app backfill', () => {
  afterEach(() => vi.useRealTimers());
  const T0 = Date.UTC(2026, 9, 30, 14, 0);
  const tick = (ts: number, p: number, s: number, side: 1 | -1) => [ts, p, s, side];

  it('replays ticks exactly, keeps older candles approximate, dedupes live prints at the boundary', async () => {
    const { app, feed } = makeApp();
    feed.recv(NT8_HELLO);
    expect(app.historyLoading).toBe(true);
    // 30 one-minute candles (close-stamped), ticks from T0+20m to T0+30m.
    const bars = Array.from({ length: 30 }, (_, i) => [T0 + (i + 1) * TF, 100, 101, 99, 100.5, 40]);
    feed.recv({ t: 'hbars', tf: TF, stamp: 'close', d: bars });
    const hist: number[][] = [];
    for (let i = 0; i < 600; i++) hist.push(tick(T0 + 20 * TF + i * 1000, 100 + (i % 8) * 0.25, 1 + (i % 3), i % 2 ? 1 : -1));
    feed.recv({ t: 'hticks', d: hist.slice(0, 300) });
    // Live prints arrive while history is still streaming: the last 5 history prints again + 20 new ones.
    const lastHist = hist.slice(-5).map((r) => ({ t: 'trade', ts: r[0], p: r[1], s: r[2], side: r[3] === 1 ? 'buy' : 'sell' }));
    const fresh = Array.from({ length: 20 }, (_, i) => ({ t: 'trade', ts: T0 + 30 * TF + 500 + i * 1000, p: 101, s: 2, side: 'buy' }));
    for (const m of lastHist) feed.recv(m);
    feed.recv({ t: 'hticks', d: hist.slice(300) });
    expect(app.fp.bars.filter((b) => !b.approx)).toHaveLength(0); // live prints parked
    feed.recv({ t: 'history-end', ticks: 600, bars: 30 });
    for (const m of fresh) feed.recv(m); // during the replay → buffered as well
    await waitDone(app);
    expect(app.historyLoading).toBe(false);
    expect(app.history?.trades).toBe(600);
    expect(app.history?.exactFrom).toBe(T0 + 20 * TF);
    const approx = app.fp.bars.filter((b) => b.approx);
    expect(approx.map((b) => b.start)).toEqual(Array.from({ length: 20 }, (_, i) => T0 + i * TF));
    const ref = new FootprintAggregator(app.grid, TF, 3000);
    for (const r of hist) ref.add({ ts: r[0], price: r[1], size: r[2], side: r[3] === 1 ? 'buy' : 'sell' });
    for (const m of fresh) ref.add({ ts: m.ts, price: m.p, size: m.s, side: 'buy' });
    const exact = app.fp.bars.filter((b) => !b.approx);
    expect(exact.map((b) => b.volume)).toEqual(ref.bars.map((b) => b.volume)); // boundary duplicates removed exactly once
    expect(exact.reduce((a, b) => a + b.trades, 0)).toBe(620);
    // After the backfill, live prints go straight to the pipeline.
    feed.recv({ t: 'trade', ts: T0 + 31 * TF, p: 101, s: 1, side: 'sell' });
    expect(app.fp.bars[app.fp.bars.length - 1].start).toBe(T0 + 31 * TF);
  });

  it('strategy, broker and events stay quiet during the bridge replay', async () => {
    const { app, feed } = makeApp();
    const onBarClose = vi.spyOn(app.strategy, 'onBarClose');
    const fills = vi.spyOn(app.broker, 'onTrade');
    feed.recv(NT8_HELLO);
    const hist: number[][] = [];
    for (let i = 0; i < 300; i++) hist.push(tick(T0 + i * 1000, 100 + (i % 4) * 0.25, 1, i % 2 ? 1 : -1));
    feed.recv({ t: 'hticks', d: hist });
    feed.recv({ t: 'history-end' });
    await waitDone(app);
    expect(onBarClose).not.toHaveBeenCalled();
    expect(fills).not.toHaveBeenCalled();
    expect(app.events.some((e) => /^History: 300 trades since/.test(e.text))).toBe(true);
  });

  it('a lost bridge mid-history releases the parked live prints', async () => {
    const { app, feed } = makeApp();
    feed.recv(NT8_HELLO);
    feed.recv({ t: 'trade', ts: T0, p: 100, s: 1, side: 'buy' });
    expect(app.historyLoading).toBe(true);
    feed.bridge.setConnected(false, 'socket closed');
    await waitDone(app);
    expect(app.historyLoading).toBe(false);
    expect(app.fp.bars[0].volume).toBe(1);
  });

  it('a hello the app handler restarts on does not open a backfill', () => {
    const { app, feed } = makeApp();
    let seen = '';
    app.bridgeHello = (_f, h) => {
      seen = h.symbol;
      return true;
    };
    feed.recv({ ...NT8_HELLO, symbol: 'ES 12-26' });
    expect(seen).toBe('ES 12-26');
    expect(app.historyLoading).toBe(false);
  });

  it('v1 bridge (no hello): no backfill, trades go live immediately', () => {
    const { app, feed } = makeApp();
    feed.recv({ t: 'trade', ts: T0, p: 100, s: 2, side: 'buy' });
    expect(app.historyLoading).toBe(false);
    expect(app.fp.bars[0].volume).toBe(2);
  });
});

describe('MT5 terminal detection', () => {
  const originBuf = readFileSync(join(FIX, 'origin.txt'));

  it('reads origin.txt (UTF-16LE with BOM) and UTF-8 variants', () => {
    expect(originBuf[0]).toBe(0xff);
    expect(setup.parseOriginTxt(originBuf)).toBe('C:\\Program Files\\Pepperstone MetaTrader 5');
    expect(setup.parseOriginTxt(Buffer.from('C:\\MT5\r\n', 'utf8'))).toBe('C:\\MT5');
    expect(setup.parseOriginTxt(Buffer.alloc(0))).toBe('');
  });

  it('lists MT5 data folders with install path, running flag and bridge state (MT4 / non-hash folders skipped)', () => {
    const appData = 'C:\\Users\\u\\AppData\\Roaming';
    const base = join(appData, 'MetaQuotes', 'Terminal');
    const H1 = '73B7A2420D6397DFF9014A20F1201F97';
    const H4 = '3294B546D50FEEDA6BF3CFC7CF858DB7';
    const files = new Map<string, Buffer | 'dir'>([
      [join(base, H1, 'origin.txt'), originBuf],
      [join(base, H1, 'MQL5'), 'dir'],
      [join(base, H1, 'MQL5', 'Experts', 'TradeMax', 'TradeMaxBridge.mq5'), Buffer.from('x')],
      ['C:\\Program Files\\Pepperstone MetaTrader 5\\terminal64.exe', Buffer.from('x')],
      ['C:\\Program Files\\Pepperstone MetaTrader 5\\MetaEditor64.exe', Buffer.from('x')],
      [join(base, H4, 'origin.txt'), Buffer.from('C:\\Program Files (x86)\\Pepperstone MetaTrader 4')],
    ]);
    const fsImpl = {
      readdirSync: (p: string) => (p === base ? [H1, H4, 'Common', 'Community', 'Help'] : []),
      readFileSync: (p: string) => {
        const v = files.get(p);
        if (!v || v === 'dir') throw new Error('ENOENT');
        return v;
      },
      statSync: (p: string) => {
        if (!files.has(p)) throw new Error('ENOENT');
        return {};
      },
    };
    const list = setup.detectMt5Terminals({ appData, fsImpl, running: ['c:\\program files\\pepperstone metatrader 5\\terminal64.exe'] });
    expect(list).toHaveLength(1);
    expect(list[0]).toMatchObject({
      id: H1,
      label: 'Pepperstone MetaTrader 5',
      installDir: 'C:\\Program Files\\Pepperstone MetaTrader 5',
      running: true,
      installed: true,
      compiled: false,
      metaeditor: 'C:\\Program Files\\Pepperstone MetaTrader 5\\MetaEditor64.exe',
    });
    expect(setup.detectMt5Terminals({ appData: 'C:\\nowhere', fsImpl: { readdirSync: () => { throw new Error('ENOENT'); } } })).toEqual([]);
  });
});

describe('MetaEditor log parser', () => {
  it('real MetaEditor log of the v2 EA: 0 errors, 0 warnings → ok', () => {
    const r = setup.parseMetaEditorLog(setup.decodeLog(readFileSync(join(FIX, 'metaeditor-ok.log'))));
    expect(r.ok).toBe(true);
    expect(r.errorCount).toBe(0);
    expect(r.warningCount).toBe(0);
    expect(r.errors).toEqual([]);
  });

  it('errors and warnings with line/column → failed result', () => {
    const r = setup.parseMetaEditorLog(setup.decodeLog(readFileSync(join(FIX, 'metaeditor-errors.log'))));
    expect(r.ok).toBe(false);
    expect(r.errorCount).toBe(1);
    expect(r.warningCount).toBe(1);
    expect(r.errors[0]).toMatchObject({ line: 120, code: 256, text: "'foo' - undeclared identifier" });
    expect(r.warnings[0]).toMatchObject({ line: 350, code: 45 });
    expect(r.summary).toBe('Result: 1 errors, 1 warnings');
  });

  it('a log without a Result line is not ok', () => {
    expect(setup.parseMetaEditorLog('').ok).toBe(false);
    expect(setup.parseMetaEditorLog('garbage').summary).toMatch(/no "Result:" line/);
  });
});
