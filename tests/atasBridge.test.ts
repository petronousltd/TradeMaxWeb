import { existsSync, readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { AppConfig, OrderflowApp } from '../src/app';
import { FootprintAggregator } from '../src/core/footprint';
import { BookSnapshot, PriceGrid, Trade } from '../src/core/types';
import { FeedBase, FeedStatus } from '../src/feeds/feed';
import {
  BridgeLink,
  bridgeClustersToBars,
  bridgeHistoryToBars,
  bridgeNeedsRestart,
  BridgeSession,
  isBridgeFeed,
  parseHello,
  parseHistCluster,
  pointValueFromHello,
  rowSizeFromHello,
} from '../src/feeds/bridgeProtocol';
import { ATAS_PORT, AtasBridgeFeed } from '../src/feeds/atasBridge';
import { autoRowSize, createFeed } from '../src/feeds/registry';
import { catalogEntry } from '../src/feeds/health';
import { feedTradeQuality, qualityFor } from '../src/ui/dataQuality';
import { DEFAULT_CREAMER } from '../src/strategy/creamer';
import { DEFAULT_RISK } from '../src/strategy/risk';

const require = createRequire(import.meta.url);
const setup = require('../electron/bridgeSetup.cjs') as {
  detectAtas(o: { programFilesX86?: string; programFiles?: string; appData?: string; fsImpl?: unknown; running?: boolean }): Record<string, unknown> & { indicators: string; found: boolean; installed: boolean };
  installAtas(det: unknown, root: string, fsImpl?: unknown): string;
  ATAS_STEPS: string[];
  ATAS_DLL: string;
};
const ROOT = join(__dirname, '..');

const TF = 60_000;
const T0 = Date.UTC(2026, 9, 30, 14, 0);
const ATAS_HELLO = {
  t: 'hello',
  v: 2,
  src: 'atas',
  symbol: 'NQZ6',
  exchange: 'CME',
  tickSize: 0.25,
  tickValue: 5,
  pointValue: 20,
  mode: 'trade',
  hbMs: 5000,
  orders: { allowed: false },
  clusters: true,
  chartType: 'TimeFrame',
  timeFrame: 'M1',
};

/** One ATAS cluster row: [t,o,h,l,c,v,[[price,bid,ask,between?]],maxDelta,minDelta,ticks]. */
const row = (t: number, levels: number[][], extra: number[] = []) => {
  const ps = levels.map((l) => l[0]);
  const v = levels.reduce((a, l) => a + l[1] + l[2] + (l[3] ?? 0), 0);
  return [t, ps[0], Math.max(...ps), Math.min(...ps), ps[ps.length - 1], v, levels, ...extra];
};

describe('ATAS bridge: hello', () => {
  it('parses the ATAS hello: instrument, exchange, tick size, point value, clusters flag, orders off', () => {
    const h = parseHello(ATAS_HELLO)!;
    expect(h.src).toBe('atas');
    expect(h.symbol).toBe('NQZ6');
    expect(h.exchange).toBe('CME');
    expect(h.clusters).toBe(true);
    expect(h.mode).toBe('trade');
    expect(h.ordersAllowed).toBe(false);
    expect(rowSizeFromHello(h)).toBe(0.25);
    expect(pointValueFromHello(h)).toBe(20);
    // Without a tick cost (no trading connector) the CME table still gives the row; tickValue alone gives the point value.
    const bare = parseHello({ t: 'hello', v: 2, src: 'atas', symbol: 'ESZ6', tickSize: 0.25, tickValue: 12.5 })!;
    expect(pointValueFromHello(bare)).toBe(50);
    expect(bridgeNeedsRestart({ symbol: 'ATAS', rowSize: 0.25, autoRow: true }, h)).toEqual({ restart: true, reason: 'bridge instrument NQZ6' });
    expect(bridgeNeedsRestart({ symbol: 'NQZ6', rowSize: 0.25, autoRow: true }, h).restart).toBe(false);
  });
});

describe('ATAS bridge: hclusters → exact footprint bars', () => {
  const grid = new PriceGrid(0.25);

  it('parses cluster rows and drops malformed ones / empty levels', () => {
    const c = parseHistCluster(row(T0, [[100, 3, 5], [100.25, 2, 0, 4], [100.5, 0, 0]], [6, -2, 9]))!;
    expect(c.levels).toEqual([
      [100, 3, 5, 0],
      [100.25, 2, 0, 4],
    ]);
    expect(c).toMatchObject({ t: T0, maxDelta: 6, minDelta: -2, trades: 9 });
    expect(parseHistCluster([T0, 1, 2, 0.5, 1, 10])).toBeUndefined(); // no levels array
    expect(parseHistCluster([T0, 1, 0.5, 2, 1, 10, []])).toBeUndefined(); // high < low
  });

  it('session accumulates hclusters chunks until history-end (sorted, tf + stamp kept)', () => {
    const s = new BridgeSession();
    s.handle(ATAS_HELLO);
    s.handle({ t: 'hclusters', tf: TF, stamp: 'open', d: [row(T0 + TF, [[101, 1, 1]])] });
    s.handle({ t: 'hclusters', tf: TF, stamp: 'open', d: [row(T0, [[100, 1, 2]]), ['junk']] });
    const out = s.handle({ t: 'history-end', ticks: 0, bars: 0, clusters: 2 });
    const h = out[0].k === 'history-end' ? out[0].history : undefined;
    expect(h!.clusters.map((c) => c.t)).toEqual([T0, T0 + TF]);
    expect(h!.clusterTfMs).toBe(TF);
    expect(h!.clusterStamp).toBe('open');
    // A bridge without clusters still yields an empty list.
    const s2 = new BridgeSession();
    s2.handle({ ...ATAS_HELLO, clusters: undefined });
    const o2 = s2.handle({ t: 'history-end' });
    expect(o2[0].k === 'history-end' && o2[0].history.clusters).toEqual([]);
  });

  it('builds exact levels, delta and delta extremes; "between" volume is split half/half', () => {
    const clusters = [parseHistCluster(row(T0, [[100, 3, 5], [100.25, 2, 1, 4]], [4, -1, 7]))!];
    const [b] = bridgeClustersToBars({ clusters, clusterTfMs: TF, clusterStamp: 'open' }, TF, grid);
    expect(b.approx).toBeUndefined();
    expect(b.deltaRangeEstimated).toBeUndefined();
    expect(b.start).toBe(T0);
    expect(b.levels.get(grid.row(100))).toEqual({ bid: 3, ask: 5 });
    expect(b.levels.get(grid.row(100.25))).toEqual({ bid: 4, ask: 3 }); // 2 + 4/2, 1 + 4/2
    expect(b.delta).toBe(5 - 3 + 1 - 2); // between does not move delta
    expect(b.volume).toBe(15);
    expect(b.maxDelta).toBe(4);
    expect(b.minDelta).toBe(-1);
    expect(b.trades).toBe(7);
  });

  it('merges 1-minute clusters into 5-minute bars exactly (prefix delta + per-candle extremes)', () => {
    const clusters = [
      parseHistCluster(row(T0, [[100, 0, 4]], [4, 0, 2]))!, // delta +4 → running 4, max 4
      parseHistCluster(row(T0 + TF, [[100.25, 6, 0]], [0, -6, 3]))!, // delta −6 → running −2, min 4 − 6 = −2
      parseHistCluster(row(T0 + 2 * TF, [[100.5, 1, 10]], [9, -1, 4]))!, // delta +9 → running 7; max −2 + 9 = 7, min −2 − 1 = −3
      parseHistCluster(row(T0 + 5 * TF, [[101, 2, 2]], [1, -1, 1]))!, // next 5-minute bar
    ];
    const bars = bridgeClustersToBars({ clusters, clusterTfMs: TF, clusterStamp: 'open' }, 5 * TF, grid);
    expect(bars.map((b) => b.start)).toEqual([T0, T0 + 5 * TF]);
    expect(bars[0]).toMatchObject({ open: 100, high: 100.5, low: 100, close: 100.5, volume: 21, delta: 7, maxDelta: 7, minDelta: -3, trades: 9 });
    expect(bars.every((b) => !b.approx)).toBe(true);
    // Same as building the bars from the equivalent trades in the right order.
    const fp = new FootprintAggregator(grid, 5 * TF, 100);
    for (const [ts, p, s, side] of [
      [T0, 100, 4, 'buy'],
      [T0 + TF, 100.25, 6, 'sell'],
      [T0 + 2 * TF, 100.5, 1, 'sell'],
      [T0 + 2 * TF + 1, 100.5, 10, 'buy'],
    ] as Array<[number, number, number, 'buy' | 'sell']>)
      fp.add({ ts, price: p, size: s, side });
    expect([...bars[0].levels.entries()].sort()).toEqual([...fp.bars[0].levels.entries()].sort());
    expect(bars[0].delta).toBe(fp.bars[0].delta);
  });

  it('flags estimated delta extremes, approx bars on an incompatible chart timeframe, and clusters without levels', () => {
    const noRange = [parseHistCluster(row(T0, [[100, 1, 3]]))!];
    const [a] = bridgeClustersToBars({ clusters: noRange, clusterTfMs: TF, clusterStamp: 'open' }, TF, grid);
    expect(a.deltaRangeEstimated).toBe(true);
    expect(a.approx).toBeUndefined();
    expect([a.maxDelta, a.minDelta]).toEqual([2, 0]);
    // ATAS tick chart (tf 0) or 5-minute chart into a 1-minute app timeframe: real levels, but ≈ bar boundaries.
    const irregular = bridgeClustersToBars({ clusters: noRange, clusterTfMs: 0, clusterStamp: 'open' }, TF, grid);
    expect(irregular[0].approx).toBe(true);
    const bigger = bridgeClustersToBars({ clusters: noRange, clusterTfMs: 5 * TF, clusterStamp: 'open' }, TF, grid);
    expect(bigger[0].approx).toBe(true);
    // No cluster data at all → candle estimate, flagged.
    const empty = bridgeClustersToBars({ clusters: [{ t: T0, o: 100, h: 101, l: 100, c: 101, v: 8, levels: [] }], clusterTfMs: TF, clusterStamp: 'open' }, TF, grid);
    expect(empty[0].approx).toBe(true);
    expect(empty[0].volume).toBe(8);
    // Close-stamped clusters are shifted to their open.
    const closed = bridgeClustersToBars({ clusters: [{ ...noRange[0], t: T0 + TF }], clusterTfMs: TF, clusterStamp: 'close' }, TF, grid);
    expect(closed[0].start).toBe(T0);
  });

  it('history: older hbars stay approximate, clusters exact, forming-candle ticks added on top (older ticks ignored)', () => {
    const s = new BridgeSession();
    s.handle(ATAS_HELLO);
    s.handle({ t: 'hbars', tf: TF, stamp: 'open', d: [[T0 - 2 * TF, 99, 100, 99, 100, 10], [T0 - TF, 100, 100, 99, 99.5, 10], [T0, 1, 1, 1, 1, 1]] });
    s.handle({ t: 'hclusters', tf: TF, stamp: 'open', d: [row(T0, [[100, 1, 2]], [2, -1, 3]), row(T0 + TF, [[100.25, 0, 5]], [5, 0, 1])] });
    s.handle({
      t: 'hticks',
      d: [
        [T0 + TF + 30_000, 100.25, 9, 1], // before the forming candle: already in the cluster → ignored
        [T0 + 2 * TF + 1_000, 100.5, 2, 1],
        [T0 + 2 * TF + 2_000, 100.25, 3, -1],
      ],
    });
    const out = s.handle({ t: 'history-end' });
    const hist = out[0].k === 'history-end' ? out[0].history : undefined;
    const r = bridgeHistoryToBars(hist!, TF, grid);
    expect(r.trades).toEqual([]);
    expect(r.clusterBars).toBe(2);
    expect(r.bars.map((b) => [b.start, !!b.approx])).toEqual([
      [T0 - 2 * TF, true],
      [T0 - TF, true],
      [T0, false],
      [T0 + TF, false],
      [T0 + 2 * TF, false],
    ]);
    expect(r.bars[3].volume).toBe(5);
    expect(r.bars[4]).toMatchObject({ volume: 5, delta: -1, open: 100.5, close: 100.25, trades: 2 });
  });
});

class FakeAtasFeed extends FeedBase {
  readonly name = 'fake ATAS';
  readonly hasDepth = true;
  readonly bridge = new BridgeLink('atas', () => true, { historyTimeoutMs: 60_000 });
  constructor(
    readonly symbol = 'NQZ6',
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

const waitDone = async (app: OrderflowApp) => {
  for (let i = 0; i < 400 && app.historyLoading; i++) await new Promise((r) => setTimeout(r, 5));
};

describe('ATAS bridge history → app backfill', () => {
  it('cluster history becomes exact bars; live prints parked during history add to the forming bar', async () => {
    const cfg: AppConfig = { timeframeMs: TF, rowSize: 0.25, strategy: { ...DEFAULT_CREAMER, tz: 'UTC', sessionStart: '00:00' }, risk: { ...DEFAULT_RISK }, bookAbsorption: {} as AppConfig['bookAbsorption'] };
    const app = new OrderflowApp(cfg);
    app.derivedClient = undefined;
    const feed = new FakeAtasFeed();
    app.connect(feed, cfg);
    feed.recv(ATAS_HELLO);
    expect(app.historyLoading).toBe(true);
    expect(app.status.detail).toMatch(/ATAS indicator/);
    // 30 closed one-minute candles; the forming candle (T0+30m) as a cluster too (bridge did not see all its trades).
    const rows = Array.from({ length: 31 }, (_, i) => row(T0 + i * TF, [[100 + (i % 4) * 0.25, 2 + (i % 3), 3], [101, 1, 0]], [3, -1, 5]));
    feed.recv({ t: 'hclusters', tf: TF, stamp: 'open', d: rows.slice(0, 20) });
    feed.recv({ t: 'trade', ts: T0 + 30 * TF + 40_000, p: 101, s: 4, side: 'buy' }); // live, parked
    feed.recv({ t: 'hclusters', tf: TF, stamp: 'open', d: rows.slice(20) });
    feed.recv({ t: 'history-end', ticks: 0, bars: 0, clusters: 31 });
    feed.recv({ t: 'trade', ts: T0 + 31 * TF + 1_000, p: 101.25, s: 1, side: 'sell' }); // during replay → parked
    await waitDone(app);
    expect(app.historyLoading).toBe(false);
    const bars = app.fp.bars;
    expect(bars.map((b) => b.start)).toEqual(Array.from({ length: 32 }, (_, i) => T0 + i * TF));
    expect(bars.every((b) => !b.approx)).toBe(true);
    // The forming candle keeps its cluster volume and gets the parked live print on top.
    const forming = bars[30];
    expect(forming.volume).toBe(2 + (30 % 3) + 3 + 1 + 4);
    expect(forming.levels.get(app.grid.row(101))).toEqual({ bid: 1, ask: 4 });
    expect(bars[31].volume).toBe(1);
    expect(app.events.some((e) => /^Loaded 31 exact footprint bars from fake ATAS$/.test(e.text))).toBe(true);
    // Badges: real trade data on all closed bars.
    const closed = bars.slice(0, -1);
    expect(qualityFor('trades', { kind: 'atas', hasDepth: true, exactBars: closed.filter((b) => !b.approx).length, totalBars: closed.length }).level).toBe('real');
    // After the backfill, live prints go straight to the pipeline.
    feed.recv({ t: 'trade', ts: T0 + 31 * TF + 2_000, p: 101.25, s: 2, side: 'buy' });
    expect(app.fp.bars[31].volume).toBe(3);
  });

  it('warns and marks bars ≈ when the ATAS chart timeframe does not divide the app timeframe', async () => {
    const cfg: AppConfig = { timeframeMs: TF, rowSize: 0.25, strategy: { ...DEFAULT_CREAMER, tz: 'UTC', sessionStart: '00:00' }, risk: { ...DEFAULT_RISK }, bookAbsorption: {} as AppConfig['bookAbsorption'] };
    const app = new OrderflowApp(cfg);
    app.derivedClient = undefined;
    const feed = new FakeAtasFeed();
    app.connect(feed, cfg);
    feed.recv(ATAS_HELLO);
    feed.recv({ t: 'hclusters', tf: 0, stamp: 'open', d: [row(T0, [[100, 1, 1]]), row(T0 + 7_000, [[100, 1, 1]])] });
    feed.recv({ t: 'history-end' });
    await waitDone(app);
    expect(app.fp.bars.every((b) => b.approx)).toBe(true);
    expect(app.events.some((e) => e.level === 'warn' && /do not divide/.test(e.text))).toBe(true);
  });
});

describe('ATAS bridge feed, registry, catalog and badges', () => {
  it('AtasBridgeFeed: ws://127.0.0.1:8768, atas link, emits live trades and books, setup steps in the status', () => {
    const f = new AtasBridgeFeed();
    expect(ATAS_PORT).toBe(8768);
    expect((f as unknown as { url(): string }).url()).toBe('ws://127.0.0.1:8768');
    expect(f.bridge.kind).toBe('atas');
    expect(f.feedKind).toBe('atas');
    expect(f.symbol).toBe('ATAS');
    expect(isBridgeFeed(f)).toBe(true);
    const trades: Trade[] = [];
    const books: BookSnapshot[] = [];
    const st: Array<[FeedStatus, string | undefined]> = [];
    f.onTrade((t) => trades.push(t));
    f.onBook((b) => books.push(b));
    f.onStatus((s, d) => st.push([s, d]));
    const recv = (m: unknown) => (f as unknown as { onMessage(m: unknown): void }).onMessage(m);
    recv({ t: 'trade', ts: 1, p: 100.25, s: 2, side: 'sell' });
    recv({ t: 'book', ts: 2, bids: [[100, 5]], asks: [[100.25, 7]] });
    expect(trades).toEqual([{ ts: 1, price: 100.25, size: 2, side: 'sell' }]);
    expect(books).toEqual([{ ts: 2, bids: [[100, 5]], asks: [[100.25, 7]] }]);
    (f as unknown as { emitStatus(s: FeedStatus, d?: string): void }).emitStatus('connecting');
    expect(st[st.length - 1][1]).toMatch(/TradeMax Bridge.*8768/);
    // Data only: order commands are never encoded as allowed by the hello.
    recv(ATAS_HELLO);
    expect(f.bridge.hello?.ordersAllowed).toBe(false);
    (f as unknown as { emitStatus(s: FeedStatus, d?: string): void }).emitStatus('live');
    expect(st[st.length - 1][1]).toBe('ATAS bridge · chart NQZ6 (CME)');
    f.stop();
  });

  it('registry, catalog (group local), Feed menu option and futures row sizes', () => {
    const f = createFeed('atas', '');
    expect(f).toBeInstanceOf(AtasBridgeFeed);
    expect(f!.feedKind).toBe('atas');
    expect(f!.symbol).toBe('ATAS');
    expect(createFeed('atas', 'ES')!.rowSizeHint).toBe(0.25);
    expect(autoRowSize('atas', 'NQZ6')).toBe(0.25);
    expect(autoRowSize('atas', 'CL')).toBe(0.01);
    expect(catalogEntry('atas')).toMatchObject({ group: 'local', depth: true, checkable: false });
    expect(catalogEntry('atas')!.label).toMatch(/^ATAS bridge/);
    const html = readFileSync(join(ROOT, 'index.html'), 'utf8');
    const opt = /<optgroup label="Your licensed data">([\s\S]*?)<\/optgroup>/.exec(html)![1];
    expect(opt).toMatch(/<option value="atas">ATAS bridge — Rithmic\/CQG\/crypto data from your ATAS<\/option>/);
  });

  it('data-quality badges count ATAS as real trade data', () => {
    expect(feedTradeQuality('atas')).toBe('real');
    expect(qualityFor('trades', { kind: 'atas', hasDepth: true, exactBars: 100, totalBars: 100 }).level).toBe('real');
    expect(qualityFor('book', { kind: 'atas', hasDepth: true, exactBars: 0, totalBars: 0 }).level).toBe('partial');
  });
});

describe('ATAS bridge setup (desktop)', () => {
  type FakeFs = { files: Map<string, string>; statSync(p: string): void; existsSync(p: string): boolean; mkdirSync(): void; copyFileSync(a: string, b: string): void };
  const fakeFs = (paths: string[], busy = false): FakeFs => {
    const files = new Map(paths.map((p) => [p, 'x']));
    return {
      files,
      statSync(p: string) {
        if (![...files.keys()].some((k) => k === p || k.startsWith(p + '\\') || k.startsWith(p + '/'))) throw new Error('ENOENT');
      },
      existsSync(p: string) {
        return files.has(p);
      },
      mkdirSync() {},
      copyFileSync(a: string, b: string) {
        if (busy) throw Object.assign(new Error('busy'), { code: 'EBUSY' });
        files.set(b, files.get(a) ?? '');
      },
    };
  };
  const PF = 'C:\\Program Files (x86)';
  const AD = 'C:\\Users\\u\\AppData\\Roaming';
  const IND = join(AD, 'ATAS', 'Indicators');

  it('detects the ATAS install and the Indicators folder', () => {
    const fs = fakeFs([join(PF, 'ATAS Platform', 'ATAS.Indicators.dll'), join(IND, 'TradeHub.Indicators.dll')]);
    const d = setup.detectAtas({ programFilesX86: PF, programFiles: 'C:\\Program Files', appData: AD, fsImpl: fs, running: true });
    expect(d).toMatchObject({ found: true, installDir: join(PF, 'ATAS Platform'), dataFound: true, indicators: IND, indicatorsFound: true, installed: false, running: true });
    expect(setup.detectAtas({ programFilesX86: PF, appData: AD, fsImpl: fakeFs([]) })).toMatchObject({ found: false, dataFound: false, installed: false });
  });

  it('installs only TradeMax.AtasBridge.dll from the packaged bridges/atas/bin and explains a locked file', () => {
    const root = 'R';
    const src = join(root, 'atas', 'bin', 'TradeMax.AtasBridge.dll');
    const other = join(IND, 'TradeHub.Indicators.dll');
    const fs = fakeFs([join(PF, 'ATAS Platform', 'ATAS.Indicators.dll'), other, src]);
    const det = setup.detectAtas({ programFilesX86: PF, appData: AD, fsImpl: fs });
    const dest = setup.installAtas(det, root, fs);
    expect(dest).toBe(join(IND, 'TradeMax.AtasBridge.dll'));
    expect([...fs.files.keys()].sort()).toEqual([join(PF, 'ATAS Platform', 'ATAS.Indicators.dll'), dest, other, src].sort());
    expect(() => setup.installAtas(det, root, fakeFs([src], true))).toThrow(/in use — close ATAS/);
    expect(() => setup.installAtas(det, 'missing', fakeFs([]))).toThrow(/prebuilt TradeMax.AtasBridge.dll missing/);
    expect(setup.ATAS_STEPS[0]).toMatch(/Restart ATAS/);
    expect(setup.ATAS_STEPS.join(' ')).toMatch(/TradeMax Bridge/);
  });

  it('electron-builder packages the bridge sources and the prebuilt DLL', () => {
    const pkg = JSON.parse(readFileSync(join(ROOT, 'package.json'), 'utf8')) as { build: { extraResources: Array<{ from: string; filter: string[] }> } };
    const br = pkg.build.extraResources.find((r) => r.from === 'bridges')!;
    expect(br.filter).toEqual(expect.arrayContaining(['atas/*.cs', 'atas/*.csproj', 'atas/bin/*.dll']));
    expect(existsSync(join(ROOT, 'bridges', 'atas', 'TradeMaxBridge.cs'))).toBe(true);
    expect(existsSync(join(ROOT, 'bridges', 'atas', 'bin', setup.ATAS_DLL))).toBe(true);
  });
});
