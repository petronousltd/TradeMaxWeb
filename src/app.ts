import { AbsorptionSignal, BookAbsorptionDetector, BookAbsorptionOptions, footprintAbsorption } from './core/absorption';
import { cumulativeDelta, DeltaCandle, deltaDivergences, Divergence } from './core/delta';
import { DomState } from './core/dom';
import { BarSpec, FootprintAggregator, isEmptyBar, reconcileBars } from './core/footprint';
import { WallPullDetector } from './core/wallPull';
import { LiquidityHeatmap } from './core/heatmap';
import { HiResHeatmap } from './core/heatmapHiRes';
import { marketProfile, MarketProfile } from './core/marketProfile';
import { sessionKey } from './core/session';
import { BookSnapshot, FootprintBar, PriceGrid, Trade } from './core/types';
import { setLatestBook } from './indicators/liveBook';
import { valueArea, ValueArea, VolumeNode, volumeNodes, VolumeProfile } from './core/volumeProfile';
import { LargePrint, LargeTradeDetector, vwapSeries, VwapPoint } from './core/institutional';
import { PaperBroker } from './exec/paper';
import { Liquidation, LiquidationStream } from './positioning/liquidations';
import { IcebergDetector, PowerTradeDetector, StopRunDetector } from './core/stopsIcebergs';
import { AuctionVista, DepthSalesTracker, LiquidityTracker, TapeAggregator } from './core/tape';
import { PluginHost } from './plugins/host';
import { PythonBridgeClient } from './plugins/pythonBridge';
import { FeedStatus, MarketFeed } from './feeds/feed';
import { fetchHistoryBars, fetchHistoryBarsBefore, hasHistory, hasOlderPages, historyQuickFirst } from './feeds/history';
import { followsWallClock, gapFillMs } from './feeds/gapPolicy';
import { fetchTradeHistory, hasTradeHistory, liveFilter, planReplay, TRADE_HISTORY_DEFAULTS, tradeTimeResolutionMs } from './feeds/tradeHistory';
import { localTime } from './core/session';
import { CreamerConfig, CreamerEngine, StrategyEvent } from './strategy/creamer';
import { RiskConfig, RiskManager } from './strategy/risk';
import { DerivedClient } from './workers/derivedClient';
import { BridgeFeedLike, bridgeHistoryToBars, BridgeHello, clustersExactFor, isBridgeFeed } from './feeds/bridgeProtocol';
import { LiveTrading, OrderRouter } from './exec/routing';
import { flippedAlert } from './notify/dirAlert';
import { dirOf } from './ui/tradeDirStore';
import { tfBarsBetween, tfBucketStart, tfLabel } from './core/timeframes';
import { rawFp } from './replay/replayCore';
import { BookRecorder, replayBookChunks } from './core/bookRecorder';
import { bookRecEnabled, idbBookStore } from './feeds/bookRecStore';

export interface AppConfig {
  timeframeMs: number;
  /** 0 → use the feed's hint. */
  rowSize: number;
  strategy: CreamerConfig;
  risk: RiskConfig;
  /** Thresholds are in contracts/coins, so they are set per instrument. */
  bookAbsorption: BookAbsorptionOptions;
  /** Binance symbol for liquidation/positioning streams (crypto feeds only). */
  positioningSymbol?: string;
  /** Non-time bars (tick / volume / dollar / imbalance) instead of `timeframeMs` time bars. */
  bars?: BarSpec;
}

export interface Derived {
  sessionStartIdx: number;
  profile: VolumeProfile;
  va?: ValueArea;
  nodes: VolumeNode[];
  tpo?: MarketProfile;
  cvd: DeltaCandle[];
  divergences: Divergence[];
  vwap: Array<VwapPoint | undefined>;
}

export function fmtUsd(v: number): string {
  return v >= 1e9 ? `$${(v / 1e9).toFixed(2)}B` : v >= 1e6 ? `$${(v / 1e6).toFixed(2)}M` : v >= 1e3 ? `$${(v / 1e3).toFixed(0)}k` : `$${v.toFixed(0)}`;
}

/** What the last trade-history backfill delivered (status line / tests / dev handle). */
export interface HistorySummary {
  /** Real historical trades replayed. */
  trades: number;
  /** Buffered live trades replayed after them (boundary duplicates removed). */
  live: number;
  /** First exact bar start; undefined = candle-only fallback. */
  exactFrom?: number;
  /** Approximate (candle) bars kept before exactFrom. */
  approxBars: number;
  fetchMs: number;
  replayMs: number;
}

/** Trades per macrotask while replaying history (keeps the UI responsive)… */
const REPLAY_CHUNK = 20_000;
/** …or fewer, when a chunk has used this much main-thread time. */
const REPLAY_BUDGET_MS = 30;
/** Historical prints fed to the T&S tape (it only keeps the latest parent prints). */
const TAPE_TAIL = 20_000;
const yieldToUi = () => new Promise<void>((r) => setTimeout(r, 0));
/** Bars of venue history the chart asks for on connect (sources that serve fewer per request are paged). */
export const CHART_HISTORY_BARS = 1200;
/** After connect the chart keeps loading older candles in the background, back this far ... */
export const DEEP_HISTORY_MS = 183 * 24 * 3600_000;
/** ... up to this many bars (at least; see chartMaxBars) so memory and indicators stay fast. */
export const CHART_MAX_BARS = 20_000;
/**
 * The chart's bar limit for a timeframe. Measured (Weltrade 1 m, 3 months ≈ 94 000 bars): the chart frame and the
 * indicators work over every bar, so the page spent more time frozen than running (186 ms a frame, 500 MB) — the
 * limit stays at CHART_MAX_BARS for every timeframe until that work is limited to the visible / recent bars.
 */
export const chartMaxBars = (_tf: number): number => CHART_MAX_BARS;
/** While paging back, the chart shows the older candles collected so far at most this often (each swap recomputes). */
const DEEP_COMMIT_MS = 20_000;
/** Price rows per background-loaded candle bar (the detailed recent bars keep up to MAX_APPROX_LEVELS). */
const DEEP_LEVELS = 16;
/** Candle history retries (seconds) when the venue is busy or briefly unreachable. */
const HISTORY_RETRY_S = [5, 15, 45, 120];
/** Live bar clock period: a quiet market's next candle opens within this of the bar boundary. */
const BAR_CLOCK_MS = 250;
/** The bar clock only runs when trade timestamps track the wall clock (not for replays / sped-up demos). */
const MAX_CLOCK_SKEW_MS = 120_000;
/** Quiet market (print-less bars in the last QUIET_BARS, or no print for a whole bar): re-read the venue's candles this often. */
const CANDLE_SYNC_MS = 20_000;
const QUIET_BARS = 30;
/** Seconds charts: background trade pages that extend the history once the chart is live (no venue has sub-minute candles). */
const SECONDS_DEEPEN = { rounds: 8, deadlineMs: 30_000, tradeDeadlineMs: 90_000, maxTrades: 400_000 };

interface Backfill {
  feed: MarketFeed;
  /** Live trades that arrived while history was loading / replaying, in arrival order. */
  buffer: Trade[];
  /** Latest status reported by the feed (restored once the backfill is done). */
  feedStatus: { state: FeedStatus; detail?: string };
}

export interface AbsorptionMark extends AbsorptionSignal {
  /** Start time of the bar the signal belongs to. */
  barStart: number;
}

/**
 * Wires one feed → analytics → strategy → paper broker. Rebuilt from scratch on every connect,
 * so changing feed, timeframe or row size never leaves stale state behind.
 */
export class OrderflowApp {
  feed?: MarketFeed;
  grid!: PriceGrid;
  fp!: FootprintAggregator;
  heatmap!: LiquidityHeatmap;
  /** Tick-by-tick heatmap: every book change, exact time-weighted rendering. */
  heatHi!: HiResHeatmap;
  /** Saves the live book so the heatmap keeps its history across restarts (see core/bookRecorder.ts). */
  private bookRec?: BookRecorder;
  /** Rows of recorded book history loaded into the heatmap on the last connect (0 = none yet). */
  bookRecLoaded = 0;
  dom!: DomState;
  broker!: PaperBroker;
  /**
   * Per-source order routing (paper by default). Order sources take their broker from here
   * (`router.for('creamer' | 'tm' | 'algo' | 'tv' | 'manual' | 'setups:<id>')`); LIVE only when `live` routes it.
   */
  router!: OrderRouter;
  /** LIVE trading safety controller; every app start is PAPER. Survives reconnects (disarmed on each connect). */
  readonly live = new LiveTrading();
  /**
   * Called on every v2 bridge hello for the running feed (before its history is replayed). Return true when
   * the handler restarts the feed (instrument / tick-size change); the app then ignores this connection's history.
   */
  bridgeHello?: (feed: MarketFeed & BridgeFeedLike, hello: BridgeHello, previous?: BridgeHello) => boolean;
  risk!: RiskManager;
  strategy!: CreamerEngine;
  private bookAbs!: BookAbsorptionDetector;

  absorptions: AbsorptionMark[] = [];
  largePrints: LargePrint[] = [];
  liquidations: Liquidation[] = [];
  events: StrategyEvent[] = [];
  private largeTrades = new LargeTradeDetector();
  private liqStream?: LiquidationStream;
  /** JS plugins + Python bridge; survives reconnects so loaded plugins stay loaded. */
  readonly plugins = new PluginHost();
  python?: PythonBridgeClient;
  /** Tape tools: reconstructed T&S, Depth & Sales, Liquidity Tracker, Auction Vista. */
  tape!: TapeAggregator;
  depthSales!: DepthSalesTracker;
  liquidity!: LiquidityTracker;
  vista!: AuctionVista;
  /** Optional live rule strategy (Builder tab → Run live), with its own paper broker. */
  ruleRun?: { engine: { onBarClose(bar: FootprintBar): void }; broker: PaperBroker; name: string };
  private icebergs?: IcebergDetector;
  private wallPulls?: WallPullDetector;
  private stopRuns?: StopRunDetector;
  private powerTrades?: PowerTradeDetector;
  /** Every print through the per-trade pipeline (live and history replay, `replay` = true), for tick-level mounts. */
  readonly tradeTaps = new Set<(t: Trade, replay: boolean) => void>();
  status: { state: FeedStatus; detail?: string } = { state: 'stopped' };
  tradeCount = 0;
  lastTrade?: Trade;
  /** Set whenever something visible changed (interaction, settings); the render loop redraws at once and clears it. */
  dirty = true;
  /** Set by market data (trades, book updates); the render loop redraws for it at most ~30 times a second. */
  dataDirty = false;

  private derivedCache?: { at: number; bars: number; value: Derived };
  /** Off-thread analytics for derived(); undefined in node (tests keep the sync path). */
  derivedClient?: DerivedClient = typeof window !== 'undefined' && typeof Worker !== 'undefined' ? new DerivedClient() : undefined;
  private readonly sessionKeys = new Map<number, string>();
  private historyAbort?: AbortController;
  /** Set while real trade history is loading/replaying: live trades are parked in its buffer. */
  private backfill?: Backfill;
  /**
   * True while historical (or buffered) trades are replayed through the pipeline. Nothing may ACT on them:
   * the Creamer strategy, the paper brokers, the rule runner and the Python bridge are skipped, detectors
   * that need the book at trade time are skipped, and pushEvent() drops every event (no log, toasts or
   * notifications). Status stays 'connecting', so live-only alert rules stay quiet too.
   */
  replaying = false;
  /** Aggregator a history replay is writing into; app.fp keeps the previous bars until the replay is done. */
  replayFp?: FootprintAggregator;
  /** The aggregator incoming trades are added to (the replay target while replaying, else app.fp). */
  get tradeFp(): FootprintAggregator {
    return this.replayFp ?? this.fp;
  }
  /** Result of the last trade-history backfill. */
  history?: HistorySummary;
  /** Trade-history backfill window / cap / deadline. */
  tradeHistory = { enabled: true, windowMs: TRADE_HISTORY_DEFAULTS.windowMs, maxTrades: TRADE_HISTORY_DEFAULTS.maxTrades, deadlineMs: TRADE_HISTORY_DEFAULTS.deadlineMs };
  private readonly eventCbs: Array<(e: StrategyEvent) => void> = [];

  /** Venue time − local time of live prints (smoothed): the bar clock rolls on the venue's clock. */
  private tsSkew?: number;
  private barClock?: ReturnType<typeof setInterval>;

  constructor(public cfg: AppConfig) {
    this.plugins.onAlert((a) => this.pushEvent({ ts: this.lastTrade?.ts ?? Date.now(), level: a.level, text: `[${a.source}] ${a.text}` }));
  }

  /** Starts/stops the Python API bridge client (ws://127.0.0.1:port). */
  setPythonBridge(on: boolean, port = 8770): void {
    this.python?.stop();
    this.python = on ? new PythonBridgeClient(this.plugins, port) : undefined;
    this.python?.start();
  }

  onEvent(cb: (e: StrategyEvent) => void): void {
    this.eventCbs.push(cb);
  }

  connect(feed: MarketFeed, cfg: AppConfig = this.cfg): void {
    // Validate before tearing down the running feed: a bad row size must not leave the app with no feed at all.
    const row = cfg.rowSize > 0 && Number.isFinite(cfg.rowSize) ? cfg.rowSize : feed.rowSizeHint;
    if (!(row > 0) || !Number.isFinite(row)) throw new Error(`Invalid row size for ${feed.symbol} — enter a positive row size.`);
    this.disconnect();
    this.flowSignals.length = 0; // icebergs and stop runs of the previous market
    this.cfg = cfg;
    this.feed = feed;
    this.grid = new PriceGrid(row);
    this.fp = this.newFp(this.grid, cfg.timeframeMs);
    this.tsSkew = undefined;
    this.startBarClock();
    this.heatmap = new LiquidityHeatmap(this.grid, 500, 3000);
    this.heatHi = new HiResHeatmap(this.grid);
    this.startBookRecorder(feed);
    this.dom = new DomState(this.grid);
    this.bookAbs = new BookAbsorptionDetector(this.grid, cfg.bookAbsorption);
    this.broker = new PaperBroker(this.grid.rowSize * 0.25);
    this.router?.dispose();
    this.router = new OrderRouter(this.broker, this.live);
    if (this.live.armed) this.live.disarm('feed (re)started');
    this.risk = new RiskManager(cfg.risk);
    this.strategy = new CreamerEngine(cfg.strategy, this.grid, this.risk, this.router.for('creamer'));
    this.strategy.onEvent((e) => this.pushEvent(e));
    this.absorptions = [];
    this.largePrints = [];
    this.liquidations = [];
    this.largeTrades = new LargeTradeDetector({ multiple: 8, windowMs: 50 });
    this.icebergs = new IcebergDetector(this.grid);
    this.wallPulls = new WallPullDetector(this.grid);
    this.stopRuns = new StopRunDetector(this.grid);
    this.powerTrades = new PowerTradeDetector();
    this.tape = new TapeAggregator({ grid: this.grid });
    this.depthSales = new DepthSalesTracker(this.grid, { halfLifeMs: 30_000 });
    this.liquidity = new LiquidityTracker(this.grid);
    this.vista = new AuctionVista(this.grid, { sliceMs: 5000, slices: 24 });
    this.ruleRun = undefined; // a live rule strategy is bound to the previous feed's grid
    this.plugins.markers.length = 0; // markers belong to the previous feed's timeline
    if (cfg.positioningSymbol) {
      this.liqStream = new LiquidationStream(cfg.positioningSymbol);
      this.liqStream.onLiquidation((l) => {
        this.liquidations.push(l);
        if (this.liquidations.length > 500) this.liquidations.shift();
        if (l.usd >= 100_000) this.pushEvent({ ts: l.ts, level: 'warn', text: `Liquidation${l.venue ? ` (${l.venue})` : ''}: ${l.liquidated} ${fmtUsd(l.usd)} @ ${l.price}` });
        this.dirty = true;
      });
      this.liqStream.start();
    }
    this.events = [];
    this.tradeCount = 0;
    this.lastTrade = undefined;
    this.derivedCache = undefined;
    this.sessionKeys.clear();

    this.history = undefined;
    this.status = { state: 'connecting' }; // the previous feed's status no longer applies
    const tradeHistory = this.tradeHistory.enabled && hasTradeHistory(feed);
    if (tradeHistory) this.beginBackfill(feed);

    // A replaced feed can still deliver a few queued events after stop(): they must not land in the new grid.
    const current = (): boolean => this.feed === feed || this.backfill?.feed === feed;
    feed.onTrade((t) => current() && this.onTrade(t));
    feed.onBook((b) => current() && this.onBook(b));
    feed.onStatus((state, detail) => {
      if (!current()) return;
      if (this.backfill?.feed === feed) this.backfill.feedStatus = { state, detail };
      else this.status = { state, detail };
      this.dirty = true;
    });
    if (isBridgeFeed(feed)) this.wireBridge(feed as MarketFeed & BridgeFeedLike);
    feed.start();
    // The MT5 bridge brings its own history (the EA's hello + history, or the data API for other symbols): its candle
    // source is for scanners / other timeframes, not a second backfill of the live chart.
    if (isBridgeFeed(feed) && feed.bridge.kind === 'mt5') return;
    if (tradeHistory) this.loadTradeHistory(feed);
    else this.loadHistory(feed);
  }

  /**
   * Bridge history (NT8 / Apex / MT5, protocol v2): the hello opens a backfill (live prints are parked), the
   * pushed candles become approximate bars and the pushed ticks are replayed exactly by finishBackfill — the
   * same pipeline, boundary dedupe and silence rules as the exchange trade-history path. v1 bridges send no
   * hello, so nothing changes for them.
   */
  private wireBridge(feed: MarketFeed & BridgeFeedLike): void {
    const link = feed.bridge;
    let helloAt = 0;
    link.onHello((h, prev) => {
      if (this.feed !== feed) return;
      if (this.bridgeHello?.(feed, h, prev)) return; // the feed is being restarted for the new instrument
      if (!this.tradeHistory.enabled) return;
      helloAt = Date.now();
      if (this.backfill?.feed === feed) this.backfill = undefined; // a resent history supersedes the open one
      this.beginBackfill(feed);
      this.status = { state: 'connecting', detail: `loading ${h.symbol} history from the ${link.kind === 'mt5' ? 'MT5 EA' : link.kind === 'atas' ? 'ATAS indicator' : link.kind === 'vendor' ? `${feed.name} connection` : 'NT8 indicator'}…` };
    });
    link.onHistory((hist) => {
      if (this.feed !== feed || this.backfill?.feed !== feed) return;
      // hclusters (ATAS) → exact footprint bars (+ the forming candle's ticks merged in); otherwise candles + ticks.
      const { bars, trades, clusterBars } = bridgeHistoryToBars(hist, this.cfg.timeframeMs, this.grid);
      if (clusterBars && !clustersExactFor(hist.clusterTfMs, this.cfg.timeframeMs))
        this.pushEvent({
          ts: Date.now(),
          level: 'warn',
          text: `Bridge chart candles (${hist.clusterTfMs ? `${hist.clusterTfMs / 1000}s` : 'tick/range/volume'}) do not divide the ${tfLabel(this.cfg.timeframeMs)} timeframe — history bars are marked ≈. Use a time chart in ATAS whose period divides this timeframe for exact bars.`,
        });
      void this.finishBackfill(bars, trades, { fetchMs: helloAt ? Date.now() - helloAt : 0 });
    });
    link.onConnection((c) => {
      // Lost the bridge mid-history: release the parked live prints instead of waiting forever.
      if (!c && this.feed === feed && this.backfill?.feed === feed && !this.replaying) void this.finishBackfill([], []);
    });
  }

  /** True while real trade history is being fetched or replayed. */
  get historyLoading(): boolean {
    return this.backfill !== undefined;
  }

  /**
   * Starts parking live trades (replayed after the history, deduplicated at the boundary).
   * Called by connect() for feeds with trade history; public for tests.
   */
  beginBackfill(feed: MarketFeed | undefined = this.feed): void {
    if (!feed) return;
    this.backfill = { feed, buffer: [], feedStatus: { ...this.status } };
    this.status = { state: 'connecting', detail: 'loading trade history…' };
    this.dirty = true;
  }

  /**
   * Candles + real trades in parallel. Candles are shown as soon as they arrive (approximate); when the
   * trades are in, finishBackfill() rebuilds the covered bars exactly. A failed / blocked trade fetch falls
   * back silently to the candle-only behaviour.
   */
  private loadTradeHistory(feed: MarketFeed): void {
    const ac = new AbortController();
    this.historyAbort = ac;
    const tf = this.cfg.timeframeMs;
    const grid = this.grid;
    const current = () => !ac.signal.aborted && this.feed === feed && this.backfill?.feed === feed;
    const until = Date.now();
    const { windowMs, maxTrades, deadlineMs } = this.tradeHistory;
    let candleError: string | undefined;
    const candles = hasHistory(feed) && !this.cfg.bars
      ? fetchHistoryBars(feed, tf, grid, CHART_HISTORY_BARS, ac.signal)
          .then((bars) => {
            if (current() && bars.length) {
              // Show the approximate history right away; live prints stay parked until the replay.
              const fp = this.newFp(grid, tf);
              fp.bars.push(...bars.slice(-chartMaxBars(tf)));
              fp.fillGaps();
              this.fp = fp;
              this.derivedCache = undefined;
              this.dirty = true;
            }
            return bars;
          })
          .catch((e: unknown) => {
            candleError = e instanceof Error ? e.message : String(e);
            return [] as FootprintBar[];
          })
      : Promise.resolve([] as FootprintBar[]);
    const trades = fetchTradeHistory(feed, until - windowMs, until, {
      maxTrades,
      deadlineMs,
      signal: ac.signal,
      onProgress: (frac) => {
        if (!current()) return;
        this.status = { state: 'connecting', detail: `loading trade history ${Math.round(frac * 100)}%…` };
        this.dirty = true;
      },
    }).catch(() => [] as Trade[]);
    void Promise.all([candles, trades]).then(async ([bars, hist]) => {
      if (!current()) return;
      const summary = await this.finishBackfill(bars, hist, { fetchMs: Date.now() - until, signal: ac.signal });
      // Seconds bars come from trades only: keep paging older trades in the background until the chart holds
      // CHART_HISTORY_BARS (the connect itself stays fast - the live chart is already running).
      if (summary && tf < 60_000 && !this.cfg.bars) void this.deepenSecondsHistory(feed, ac.signal);
      if (summary && tf >= 60_000 && !this.cfg.bars) void this.deepenCandleHistory(feed, ac.signal);
      // Candles failed but trades arrived: the chart would only hold the real-trade window. Try the candles
      // once more now (loadHistory fills everything older than the first bar and reports its own failure).
      if (summary && !bars.length && hasHistory(feed) && this.feed === feed) {
        if (candleError) this.pushEvent({ ts: Date.now(), level: 'info', text: `Candle history for ${feed.name} failed (${candleError}) — retrying…` });
        this.loadHistory(feed);
      }
    });
  }

  /**
   * Rebuilds the chart from history: candle bars older than the first real trade stay approximate; every
   * later bar is rebuilt EXACTLY by replaying the historical trades (time order) through the normal
   * per-trade pipeline, then the buffered live trades (boundary duplicates removed). Runs in chunks of
   * REPLAY_CHUNK trades per macrotask. Strategy, brokers, rule runner, Python bridge and events are silent
   * throughout (see `replaying`); afterwards the strategy is warmed up on the final closed bars.
   * Public for tests (call beginBackfill() first). Resolves with the summary, or undefined if superseded.
   */
  async finishBackfill(
    candles: readonly FootprintBar[],
    trades: readonly Trade[],
    opts: { fetchMs?: number; signal?: AbortSignal; chunk?: number; yieldFn?: () => Promise<void> } = {},
  ): Promise<HistorySummary | undefined> {
    // Non-time bars come from trades only: time candles cannot be split by activity.
    if (this.cfg.bars) candles = [];
    const bf = this.backfill;
    const feed = this.feed;
    if (!bf || !feed || bf.feed !== feed) return undefined;
    const alive = () => !opts.signal?.aborted && this.feed === feed && this.backfill === bf;
    const chunk = Math.max(1, opts.chunk ?? REPLAY_CHUNK);
    const yieldFn = opts.yieldFn ?? yieldToUi;
    const tf = this.cfg.timeframeMs;
    const plan = planReplay(candles, trades, tf);
    const hist = plan.trades;
    const t0 = performance.now();

    // Candle-only fallback = the old behaviour: candles fill the time before the first live bar.
    const firstLive = bf.buffer.length ? tfBucketStart(bf.buffer[0].ts, tf) : undefined;
    // An exact history bar (bridge footprint clusters) for the live bar's period stays: live prints add to it.
    const approx =
      plan.exactFrom !== undefined ? plan.approx : plan.approx.filter((b) => firstLive === undefined || b.start < firstLive || (b.start === firstLive && !b.approx));
    const exactStart = plan.exactFrom ?? firstLive;
    const exactBars = exactStart !== undefined ? tfBarsBetween(exactStart, Date.now(), tf) + 1 : 1;
    const fp = this.newFp(this.grid, tf);
    fp.bars.push(...approx.slice(-Math.max(0, chartMaxBars(tf) - exactBars)));
    // Replay into a private aggregator; app.fp keeps the candle bars until the swap below, so pollers (chart,
    // derived worker, setups monitor, marketplace suite) see ONE identity change to the finished bar set.
    // Only per-trade consumers (plugins.onTrade → order-flow suite) see `tradeFp` while it is being built.
    this.replayFp = fp;
    this.replaying = true;
    const prevLast = this.lastTrade;
    let lastIngested: Trade | undefined;
    const progress = (done: number) => {
      const total = hist.length + bf.buffer.length;
      this.status = { state: 'connecting', detail: `replaying trade history ${Math.round((100 * done) / Math.max(1, total))}%…` };
      this.lastTrade = prevLast; // between chunks the outside world still sees the pre-replay state
      this.dirty = true;
    };
    let liveCount = 0;
    // The T&S tape only keeps the latest ~2000 parent prints and its rolling median costs ~20 µs per print,
    // so it gets just the newest TAPE_TAIL historical prints (identical tape contents, 5× faster replay).
    const tapeFrom = hist.length - TAPE_TAIL;
    try {
      for (let i = 0; i < hist.length; ) {
        // Chunk = at most `chunk` trades and about REPLAY_BUDGET_MS of work, then yield to the UI.
        const end = Math.min(hist.length, i + chunk);
        const t1 = performance.now();
        for (; i < end; i++) {
          this.ingest(hist[i], true, i >= tapeFrom);
          if ((i & 1023) === 1023 && performance.now() - t1 > REPLAY_BUDGET_MS) {
            i++;
            break;
          }
        }
        lastIngested = hist[i - 1];
        progress(i);
        await yieldFn();
        if (!alive()) return undefined;
      }
      // Buffered live prints (the buffer keeps growing while we replay): skip what the history already holds.
      const keep = liveFilter(hist, tradeTimeResolutionMs(feed));
      let done = hist.length;
      while (bf.buffer.length) {
        const batch = bf.buffer.splice(0, chunk);
        for (const t of batch)
          if (keep(t)) {
            this.ingest(t, true);
            lastIngested = t;
            liveCount++;
          }
        done += batch.length;
        if (bf.buffer.length) {
          progress(done);
          await yieldFn();
          if (!alive()) return undefined;
        }
      }
      if (plan.exactFrom === undefined && firstLive !== undefined) {
        // The first live bar started mid-candle: take the candle's true open and extremes.
        const same = candles.find((b) => b.start === firstLive);
        const bar = fp.bars.find((b) => b.start === firstLive && !b.approx);
        if (same && bar) {
          bar.open = same.open;
          bar.high = Math.max(bar.high, same.high);
          bar.low = Math.min(bar.low, same.low);
        }
      }
      // Quiet slots between the candles and the replayed prints (and between thin-market prints) -> flat bars.
      fp.fillGaps();
      // The venue's candles kept moving between the prints: print-less slots take the candle. In a thin market (the
      // rebuilt bars hold print-less slots) bars with prints also take its open / close and wider range, so the
      // chart has no jumps; a liquid market keeps its exact trade-built bars. The newest candle may still be forming.
      if (candles.length) {
        const from = plan.exactFrom ?? firstLive ?? Infinity;
        const thin = fp.bars.some((b) => b.start >= from && isEmptyBar(b));
        reconcileBars(fp.bars, candles, candles[candles.length - 1].start, thin);
        // A thin market's prints reach further back than the venue's candles (Vest 1m: ≈8 h of candles, a day of
        // prints): those older trade-built bars would be a flat run with jumps, so the chart starts at the candles.
        if (thin && from < candles[0].start) {
          const k = fp.bars.findIndex((b) => b.start >= candles[0].start);
          if (k > 0) fp.bars.splice(0, k);
        }
      }
      this.fp = fp;
      this.replayFp = undefined;
      this.derivedCache = undefined;
      this.lastTrade = lastIngested ?? prevLast;
      // Listeners (order-flow suite mount) resync while everything is still quiet.
      if (typeof window !== 'undefined' && typeof window.dispatchEvent === 'function' && typeof CustomEvent === 'function') {
        try {
          window.dispatchEvent(new CustomEvent('trademax:history-replayed', { detail: { exactFrom: plan.exactFrom, trades: hist.length } }));
        } catch (e) {
          console.error('[history replay]', e);
        }
      }
    } finally {
      // Only if this replay still owns the state (or just swapped it in): a newer replay that took over keeps its target.
      if (this.replayFp === fp || this.fp === fp) {
        this.replaying = false;
        this.replayFp = undefined;
      }
      if (this.backfill === bf) {
        // Synchronously after the last buffered print: the next live trade goes straight to the pipeline.
        this.backfill = undefined;
        this.status = bf.feedStatus;
      }
      this.dirty = true;
    }
    const summary: HistorySummary = {
      trades: hist.length,
      live: liveCount,
      exactFrom: plan.exactFrom,
      approxBars: approx.length,
      fetchMs: opts.fetchMs ?? 0,
      replayMs: performance.now() - t0,
    };
    this.history = summary;
    if (plan.exactFrom !== undefined) {
      const lt = localTime(plan.exactFrom, this.cfg.strategy.tz);
      const hhmm = `${String(Math.floor(lt.minutes / 60)).padStart(2, '0')}:${String(lt.minutes % 60).padStart(2, '0')}`;
      this.pushEvent({ ts: Date.now(), level: 'info', text: `History: ${hist.length} trades since ${hhmm}` });
    } else if (approx.length) {
      const exactHist = approx.reduce((n, b) => n + (b.approx ? 0 : 1), 0);
      this.pushEvent({
        ts: Date.now(),
        level: 'info',
        text: exactHist
          ? `Loaded ${exactHist} exact footprint bars from ${feed.name}${exactHist < approx.length ? ` (+${approx.length - exactHist} approximate)` : ''}`
          : `History: ${approx.length} bars`,
      });
    }
    this.warmupStrategy();
    return summary;
  }

  /** Gives the strategy the prior bars, so it can trade now instead of after the next session start. */
  private warmupStrategy(): void {
    const bars = rawFp(this.fp).bars;
    if (bars.length < 2 || !this.strategy.warmup(bars.slice(0, -1))) return;
    this.pushEvent({
      ts: Date.now(),
      level: 'info',
      text: `Ready · ${bars.length - 1} bars · bias ${this.strategy.bias}`,
    });
  }

  /**
   * Backfills the chart with the venue's recent candles (approximate footprints) so a fresh connection
   * shows history instead of a single forming bar. Live bars always win: only time before the first
   * live bar is filled.
   */
  private loadHistory(feed: MarketFeed, attempt = 0): void {
    if (!hasHistory(feed) || this.cfg.bars) return;
    const ac = new AbortController();
    this.historyAbort = ac;
    const tf = this.cfg.timeframeMs;
    // A busy or briefly unreachable venue (many scanner sockets at once, a network blip) must not leave the chart with
    // only the live bar: retry with backoff while this feed and timeframe are still on the chart.
    const retry = (why: string): boolean => {
      if (attempt >= HISTORY_RETRY_S.length) return false;
      const s = HISTORY_RETRY_S[attempt];
      this.pushEvent({ ts: Date.now(), level: 'info', text: `History for ${feed.name} not loaded (${why}) — retrying in ${s} s…` });
      setTimeout(() => {
        if (!ac.signal.aborted && this.feed === feed && this.cfg.timeframeMs === tf && this.historyAbort === ac) this.loadHistory(feed, attempt + 1);
      }, s * 1000);
      return true;
    };
    // Rate-limited venues (Weltrade): paint from the first answer; deepenCandleHistory pages the older candles behind.
    fetchHistoryBars(feed, tf, this.grid, CHART_HISTORY_BARS, ac.signal, historyQuickFirst(feed) ? 0 : undefined)
      .then((hist) => {
        // Empty = the venue has no candles for this timeframe (not a failure): nothing to retry.
        if (ac.signal.aborted || this.feed !== feed || !hist.length) return;
        // The real store, also while bar replay shows only part of it (a replay view must never cut history).
        const live = rawFp(this.fp).bars;
        const first = live[0];
        if (first) {
          const same = hist.find((b) => b.start === first.start);
          if (same) {
            // The live bar started mid-candle: take the candle's true open and extremes.
            first.open = same.open;
            first.high = Math.max(first.high, same.high);
            first.low = Math.min(first.low, same.low);
          }
        }
        const older = hist.filter((b) => !first || b.start < first.start);
        if (!older.length) return;
        const fp = this.newFp(this.grid, tf);
        fp.bars.push(...older.slice(-Math.max(0, chartMaxBars(tf) - live.length)), ...live);
        fp.fillGaps();
        this.fp = fp;
        this.derivedCache = undefined;
        this.dirty = true;
        this.pushEvent({ ts: Date.now(), level: 'info', text: `History: ${older.length} bars` });
        this.warmupStrategy();
        if (tf < 60_000) void this.deepenSecondsHistory(feed, ac.signal);
        else if (!this.cfg.bars) void this.deepenCandleHistory(feed, ac.signal);
      })
      .catch((e: unknown) => {
        if (ac.signal.aborted || this.feed !== feed) return;
        const why = e instanceof Error ? e.message : String(e);
        if (!retry(why)) this.pushEvent({ ts: Date.now(), level: 'warn', text: `History backfill failed for ${feed.name}: ${why}` });
      });
  }

  /**
   * Seconds charts: older history in front of the chart, round after round, until it holds CHART_HISTORY_BARS or the
   * venue has nothing older. Each round: the venue's 1-second candles when it pages them (OKX / Bybit / WhiteBIT,
   * approximate bars), else older trade pages (exact bars; Bybit / Vest only publish their latest prints).
   * Returns the bars added.
   */
  async deepenSecondsHistory(feed: MarketFeed, signal: AbortSignal, opts: Partial<typeof SECONDS_DEEPEN> = {}): Promise<number> {
    const o = { ...SECONDS_DEEPEN, ...opts };
    const tf = this.cfg.timeframeMs;
    let added = 0;
    for (let round = 0; round < o.rounds; round++) {
      const live = () => !signal.aborted && this.feed === feed && this.cfg.timeframeMs === tf && !this.cfg.bars;
      if (!live()) break;
      const real = rawFp(this.fp);
      const first = real.bars[0];
      if (!first || real.bars.length >= CHART_HISTORY_BARS) break;
      const before = first.start;
      const want = CHART_HISTORY_BARS - real.bars.length;
      let older = await fetchHistoryBarsBefore(feed, tf, this.grid, before, want, signal, o.deadlineMs).catch(() => [] as FootprintBar[]);
      if (!live()) break;
      let last = false;
      if (!older.length) {
        // Trades: most venues page back from their NEWEST print whatever the end time asked (Binance / Coinbase /
        // Bitget by id), so one long pass from now back replaces short rounds that would re-read the same pages.
        last = true;
        const trades = (await fetchTradeHistory(feed, before - (want + 2) * tf, Date.now(), { maxTrades: o.maxTrades, deadlineMs: o.tradeDeadlineMs, signal }).catch(() => [] as Trade[]))
          .filter((t) => t.ts < before)
          .sort((a, b) => a.ts - b.ts);
        if (!live() || !trades.length) break;
        const agg = new FootprintAggregator(this.grid, tf, 3000);
        for (const t of trades) agg.add(t);
        // The oldest bar may hold only part of its prints (the pass stopped inside it): drop it.
        older = agg.bars.filter((b) => b.start < before).slice(1);
      }
      // The chart was rebuilt meanwhile (reconnect / candle retry): stop; a new connect starts its own pass.
      if (!older.length || rawFp(this.fp).bars[0]?.start !== before) break;
      const fp = this.newFp(this.grid, tf);
      fp.bars.push(...older, ...rawFp(this.fp).bars);
      if (fp.bars.length > chartMaxBars(tf)) fp.bars.splice(0, fp.bars.length - chartMaxBars(tf));
      fp.fillGaps();
      this.fp = fp;
      this.derivedCache = undefined;
      this.dirty = true;
      added += older.length;
      if (last) break;
    }
    if (added) this.pushEvent({ ts: Date.now(), level: 'info', text: `History: ${added} older ${tf / 1000}s bars (${rawFp(this.fp).bars.length} bars)` });
    return added;
  }

  /**
   * Minute charts and up: after the connect, older candles are paged in the background (5000 bars a round) until the
   * chart reaches back DEEP_HISTORY_MS or holds CHART_MAX_BARS, or the venue has nothing older. Returns the bars added.
   */
  async deepenCandleHistory(feed: MarketFeed, signal: AbortSignal, rounds = 12): Promise<number> {
    const tf = this.cfg.timeframeMs;
    const target = Date.now() - DEEP_HISTORY_MS;
    const max = chartMaxBars(tf);
    // Enough 5000-bar rounds to fill the timeframe's limit (3 months of 1 m candles is ~19 rounds).
    rounds = Math.max(rounds, Math.ceil(max / 5000) + 2);
    let added = 0;
    // Older bars collected but not on the chart yet: the chart is rebuilt once at the end (and at most every
    // DEEP_COMMIT_MS meanwhile), not after every page — each rebuild recomputes every indicator over all bars.
    let acc: FootprintBar[] = [];
    let base = rawFp(this.fp).bars[0]?.start;
    let lastCommit = Date.now();
    const live = () => !signal.aborted && this.feed === feed && this.cfg.timeframeMs === tf && !this.cfg.bars && !this.backfill && !this.replaying;
    const commit = (): boolean => {
      if (!acc.length) return true;
      // The chart was rebuilt meanwhile (reconnect / timeframe change / a newer page): drop what was collected.
      if (!live() || rawFp(this.fp).bars[0]?.start !== base) return false;
      const fp = this.newFp(this.grid, tf);
      fp.bars.push(...acc.filter((b) => b.start >= target), ...rawFp(this.fp).bars);
      if (fp.bars.length > max) fp.bars.splice(0, fp.bars.length - max);
      fp.fillGaps();
      const gained = fp.bars.length - rawFp(this.fp).bars.length;
      this.fp = fp;
      this.derivedCache = undefined;
      this.dirty = true;
      added += Math.max(0, gained);
      acc = [];
      base = fp.bars[0]?.start;
      lastCommit = Date.now();
      return true;
    };
    for (let round = 0; round < rounds; round++) {
      if (!live()) break;
      const real = rawFp(this.fp).bars;
      const first = acc[0] ?? real[0];
      const have = real.length + acc.length;
      if (!first || first.start <= target || have >= max) break;
      const want = Math.min(5000, max - have, Math.ceil((first.start - target) / tf));
      if (want <= 0) break;
      // Venues without older pages: one bigger request ending now (as many as the venue serves in one go).
      const older = hasOlderPages(feed)
        ? await fetchHistoryBarsBefore(feed, tf, this.grid, first.start, want, signal, 30_000, DEEP_LEVELS).catch(() => [] as FootprintBar[])
        : (await fetchHistoryBars(feed, tf, this.grid, have + want, signal, 30_000).catch(() => [] as FootprintBar[])).filter((b) => b.start < first.start);
      if (!live() || rawFp(this.fp).bars[0]?.start !== base) {
        acc = [];
        break;
      }
      const fresh = older.filter((b) => b.start < first.start);
      if (!fresh.length) break;
      acc = fresh.concat(acc);
      if (!hasOlderPages(feed)) break;
      if (Date.now() - lastCommit >= DEEP_COMMIT_MS && !commit()) break;
    }
    commit();
    if (added) {
      const days = (Date.now() - (rawFp(this.fp).bars[0]?.start ?? Date.now())) / 86_400_000;
      this.pushEvent({ ts: Date.now(), level: 'info', text: `History: +${added} older bars · chart now reaches back ${days >= 2 ? `${Math.round(days)} days` : `${(days * 24).toFixed(1)} h`}` });
    }
    return added;
  }

  /** A chart aggregator for the current feed: quiet slots fill with flat bars (gapPolicy). */
  private newFp(grid: PriceGrid, tf: number): FootprintAggregator {
    const fp = new FootprintAggregator(grid, tf, chartMaxBars(tf), this.cfg.bars);
    fp.fillGapMs = gapFillMs(this.feed);
    return fp;
  }

  /**
   * The live bar clock: at each bar boundary a quiet market gets its new (flat) candle on time instead of when
   * the next print arrives, and the bar that just ended closes on time (strategy / plugins see it immediately).
   */
  private startBarClock(): void {
    if (this.barClock !== undefined || typeof setInterval !== 'function' || typeof window === 'undefined') return;
    this.barClock = setInterval(() => {
      this.tickBarClock();
      void this.syncQuietCandles();
    }, BAR_CLOCK_MS);
  }

  private candleSyncAt = 0;
  private candleSyncing = false;

  /**
   * Quiet markets (FX / stock perps with a few prints an hour): live bars come from prints, so without prints the chart
   * shows flat bars while the venue's own candles keep moving, then jumps at the next print. Every CANDLE_SYNC_MS,
   * while the recent bars hold print-less slots or no print came for a whole bar, the venue's latest candles repair
   * the recent bars (reconcileBars; the forming candle only fills a print-less bar). Liquid markets never trigger it.
   * Public for tests; resolves with the number of bars changed.
   */
  async syncQuietCandles(now = Date.now(), fetchBars: typeof fetchHistoryBars = fetchHistoryBars): Promise<number> {
    const feed = this.feed;
    const tf = this.cfg.timeframeMs;
    if (!feed || this.backfill || this.replaying || this.cfg.bars || tf < 60_000 || this.status.state !== 'live' || !hasHistory(feed)) return 0;
    if (this.candleSyncing || now - this.candleSyncAt < CANDLE_SYNC_MS) return 0;
    const fp = rawFp(this.fp);
    const recent = fp.bars.slice(-QUIET_BARS);
    const quiet = recent.some(isEmptyBar) || !this.lastTrade || now - this.lastTrade.ts > tf;
    if (!quiet || !recent.length) return 0;
    this.candleSyncAt = now;
    this.candleSyncing = true;
    const ac = new AbortController();
    const timer = setTimeout(() => ac.abort(), 15_000);
    try {
      const candles = await fetchBars(feed, tf, this.grid, QUIET_BARS * 2, ac.signal);
      if (this.feed !== feed || rawFp(this.fp) !== fp || this.backfill || this.cfg.timeframeMs !== tf || !candles.length) return 0;
      const changed = reconcileBars(fp.bars, candles, tfBucketStart(now, tf));
      if (changed) {
        this.derivedCache = undefined;
        this.dirty = true;
      }
      return changed;
    } catch {
      return 0; // the next window retries
    } finally {
      clearTimeout(timer);
      this.candleSyncing = false;
    }
  }

  /** One clock step (public for tests): rolls app.fp to the venue's `now` when the feed is live. */
  tickBarClock(now = Date.now()): boolean {
    // Before the first live print: a real-time feed's venue clock ≈ ours (replays / the demo wait for prints).
    const skew = this.tsSkew ?? (followsWallClock(this.feed) ? 0 : undefined);
    if (!this.feed || this.backfill || this.replaying || this.status.state !== 'live' || skew === undefined || Math.abs(skew) > MAX_CLOCK_SKEW_MS) return false;
    // Roll on our clock (a venue ahead of it moves the boundary earlier): delivery delay must not hold the new
    // candle back, and a late print for the previous minute is still credited to that bar.
    const r = this.fp.rollTo(now + Math.max(0, skew));
    if (!r.rolled) return false;
    if (r.closed) this.onBarClosed(r.closed, false);
    this.dirty = true;
    return true;
  }

  disconnect(): void {
    this.bookRec?.flush();
    this.bookRec = undefined;
    if (this.barClock !== undefined) clearInterval(this.barClock);
    this.barClock = undefined;
    if (this.live.armed) this.live.disarm('feed stopped');
    this.historyAbort?.abort();
    this.historyAbort = undefined;
    this.backfill = undefined;
    this.replaying = false;
    this.replayFp = undefined;
    this.feed?.stop();
    this.feed = undefined;
    this.liqStream?.stop();
    this.liqStream = undefined;
  }

  private onTrade(t: Trade): void {
    if (this.backfill) {
      // History is loading/replaying: park live prints; they are replayed (deduplicated) right after it.
      this.backfill.buffer.push(t);
      return;
    }
    // Venue clock vs ours, smoothed (delivery delay included): tells a real-time feed from a replay / sped-up clock.
    const sk = t.ts - Date.now();
    if (Number.isFinite(sk)) this.tsSkew = this.tsSkew === undefined || Math.abs(sk - this.tsSkew) > MAX_CLOCK_SKEW_MS ? sk : this.tsSkew * 0.9 + sk * 0.1;
    this.ingest(t, false);
  }

  /**
   * The per-trade pipeline. `replay` = historical or buffered print: footprint, absorption marks, plugins
   * (order-flow suite, drawing hooks see `app.replaying`), tape, vista, DOM traded volume and trade-only
   * detectors run as usual (chart markers are kept); the strategy, paper brokers, rule runner and Python
   * bridge are skipped, as are detectors that pair a trade with the CURRENT book (book absorption, icebergs,
   * depth & sales / liquidity tracker, hi-res heatmap trade dots).
   */
  /** A bar completed (on its next print, or on time by the bar clock). */
  private onBarClosed(bar: FootprintBar, replay: boolean): void {
    const abs = footprintAbsorption(bar, this.grid, this.cfg.strategy.absorption);
    if (abs) this.absorptions.push({ ...abs, barStart: bar.start });
    if (!replay) {
      this.strategy.onBarClose(bar);
      this.ruleRun?.engine.onBarClose(bar);
    }
    this.plugins.onBar(bar);
    if (!replay) this.python?.onBar(bar, (r) => this.grid.price(r));
  }

  private ingest(t: Trade, replay: boolean, tape = true): void {
    if (!replay) this.tradeCount++;
    this.lastTrade = t;
    const u = this.tradeFp.add(t);
    if (u.closed) this.onBarClosed(u.closed, replay);
    this.plugins.onTrade(t);
    if (!replay) this.python?.onTrade(t);
    this.runDetectors(t, replay);
    for (const tap of this.tradeTaps) {
      try {
        tap(t, replay);
      } catch (e) {
        console.error('trade tap failed', e);
      }
    }
    if (tape) this.tape.add(t);
    // History prints too (Tape Bubbles / heatmap trade dots on the earlier candles); the book is live-only.
    this.heatHi.onTrade(t);
    if (!replay) this.liquidity.ingest([this.depthSales.onTrade(t)]);
    this.vista.onTrade(t);
    if (!replay) {
      // After the strategy saw the closed bar, so a market entry fills on this trade.
      this.broker.onTrade(t);
      this.ruleRun?.broker.onTrade(t);
    }
    const big = this.largeTrades.add(t);
    if (big) {
      this.largePrints.push(big);
      if (this.largePrints.length > 1000) this.largePrints.shift();
      if (big.sweep && big.multiple >= 20)
        this.pushEvent({ ts: big.ts, level: 'signal', text: `${big.side === 'buy' ? 'Buy' : 'Sell'} sweep ${big.size.toFixed(3)} through ${big.levels} levels (${Math.round(big.multiple)}× normal)` });
    }
    this.dom.onTrade(t);
    const bookSignal = replay ? undefined : this.bookAbs.onTrade(t);
    if (bookSignal) {
      this.absorptions.push({ ...bookSignal, barStart: u.bar.start });
      this.pushEvent({ ts: t.ts, level: 'signal', text: `Book absorption (${bookSignal.kind}) ${bookSignal.volume} @ ${t.price}` });
    }
    if (this.absorptions.length > 500) this.absorptions.splice(0, this.absorptions.length - 500);
    this.dataDirty = true;
  }

  /**
   * Records the live book (IndexedDB) and, once the earlier recording for this venue and symbol has loaded,
   * rebuilds the heatmap from it so it reaches back as far as TradeMax has been recording (up to 6 h).
   */
  private startBookRecorder(feed: MarketFeed): void {
    this.bookRec?.flush();
    this.bookRec = undefined;
    this.bookRecLoaded = 0;
    if (!feed.hasDepth || feed.feedKind === 'synthetic' || typeof indexedDB === 'undefined' || !bookRecEnabled()) return;
    const rec = new BookRecorder(idbBookStore, `${feed.feedKind ?? feed.name}|${feed.symbol}`);
    this.bookRec = rec;
    if (typeof addEventListener === 'function' && !this.bookRecHide) {
      this.bookRecHide = () => this.bookRec?.flush();
      addEventListener('pagehide', this.bookRecHide);
    }
    const grid = this.grid;
    rec
      .load()
      .then((chunks) => {
        if (this.bookRec !== rec || this.grid !== grid) return;
        const p = rec.pending();
        const all = p ? [...chunks, p] : chunks;
        if (!all.length) return;
        const old = this.heatHi;
        const m = new HiResHeatmap(grid);
        const lh = new LiquidityHeatmap(grid, 500, 3000);
        const n = replayBookChunks({ onBook: (b) => (m.onBook(b), lh.onBook(b)) }, all);
        if (!n) return;
        // Live book columns that arrived while loading come after the recording.
        for (const c of this.heatmap.columns) if (c.ts > (lh.columns[lh.columns.length - 1]?.ts ?? -Infinity)) lh.columns.push(c);
        while (lh.columns.length > 3000) lh.columns.shift();
        this.heatmap = lh;
        old.forEachTrade(-Infinity, Infinity, (ts, price, size, isBuy) => m.onTrade({ ts, price, size, side: isBuy ? 'buy' : 'sell' }));
        this.heatHi = m;
        this.bookRecLoaded = n;
        this.dataDirty = true;
        this.dirty = true;
        // Other book indicators (Resting Liquidity …) rebuild their history from the same recording.
        if (typeof document !== 'undefined') document.dispatchEvent(new CustomEvent('trademax:book-history', { detail: { key: rec.key, chunks: all } }));
      })
      .catch(() => undefined);
  }
  private bookRecHide?: () => void;

  private onBook(b: BookSnapshot): void {
    setLatestBook(b);
    this.bookRec?.onBook(b);
    this.heatmap.onBook(b);
    this.heatHi.onBook(b);
    this.dom.onBook(b);
    this.bookAbs.onBook(b);
    this.plugins.onBook(b);
    this.python?.onBook(b);
    this.liquidity.ingest(this.depthSales.onBook(b));
    this.liquidity.onBook(b, false); // persistence only; the diff above already counted add/pull
    const ice = this.icebergs?.onBook(b);
    if (ice) this.flowSignal({ ts: ice.ts, kind: 'ice', v: (ice.side === 'bid' ? 1 : -1) * ice.executed, price: ice.price });
    if (ice) this.detectorMark(ice.ts, ice.price, '#80deea', `iceberg ~${ice.hiddenEstimate.toFixed(2)} hidden`, 'signal');
    for (const w of this.wallPulls?.onBook(b) ?? []) {
      // Spoof = a wall pulled as price came near it; a far-away pull is only marked, never logged.
      const what = w.side === 'bid' ? 'bid wall' : 'ask wall';
      if (w.kind === 'spoof') this.detectorMark(w.ts, w.price, w.side === 'bid' ? '#ff8a80' : '#69f0ae', `spoof? ${what} ${+w.peak.toPrecision(3)} pulled ${w.distanceRows} rows away (${Math.round(w.ageMs / 1000)}s)`, 'warn');
      else this.detectorMark(w.ts, w.price, '#9e9e9e', `${what} ${+w.peak.toPrecision(3)} pulled`, undefined);
    }
    this.dataDirty = true;
  }

  pushEvent(e: StrategyEvent): void {
    if (this.replaying) return; // history replay is silent: no log lines, toasts or notifications
    if (!e.market) {
      const text = flippedAlert(e.text, dirOf);
      if (text !== e.text) e = { ...e, text };
    }
    this.events.push(e);
    if (this.events.length > 300) this.events.shift();
    for (const cb of this.eventCbs) cb(e);
  }

  /** Iceberg (trade side), stop-run and power-trade detectors → chart markers + events. */
  private runDetectors(t: Trade, replay = false): void {
    const ice = replay ? undefined : this.icebergs?.onTrade(t); // pairs the print with the book at trade time
    if (!replay) this.wallPulls?.onTrade(t);
    if (ice) this.detectorMark(ice.ts, ice.price, '#80deea', `iceberg ${ice.side} ×${ice.refills} refills`, 'signal');
    const run = this.stopRuns?.onTrade(t);
    if (run) this.flowSignal({ ts: run.ts, kind: 'stop', v: (run.direction === 'up' ? 1 : -1) * run.volume, price: run.extreme });
    if (run) this.detectorMark(run.ts, run.extreme, '#ffab40', `stop run ${run.direction} (${run.levels} lvls)`, 'warn');
    const pt = this.powerTrades?.onTrade(t);
    if (pt) this.detectorMark(pt.end, pt.vwap, pt.side === 'buy' ? '#69f0ae' : '#ff8a80', `power ${pt.side} ${Math.round(pt.multiple)}×`, undefined);
  }

  /**
   * Signed iceberg / stop-run flow for the Icebergs & Stops pane: ice v = +executed into a bid iceberg (hidden buyer),
   * − into an ask iceberg; stop v = +volume of a buy-stop run (up), − of a sell-stop run (down). Last 5000 kept.
   */
  readonly flowSignals: Array<{ ts: number; kind: 'ice' | 'stop'; v: number; price: number }> = [];

  private readonly lastDetectorLog = new Map<string, number>();

  private flowSignal(x: { ts: number; kind: 'ice' | 'stop'; v: number; price: number }): void {
    this.flowSignals.push(x);
    if (this.flowSignals.length > 5000) this.flowSignals.splice(0, this.flowSignals.length - 5000);
  }

  /** Marker every time; log entry at most once per 30 s per detector kind (keeps the log readable). */
  private detectorMark(ts: number, price: number, color: string, label: string, level: StrategyEvent['level'] | undefined): void {
    this.plugins.addMarker({ kind: 'marker', ts, price, color, label, source: 'detectors' });
    if (!level) return;
    const kind = label.startsWith('stop run') ? 'stop run' : label.split(' ')[0];
    if (ts - (this.lastDetectorLog.get(kind) ?? -Infinity) < 30_000) return;
    this.lastDetectorLog.set(kind, ts);
    this.pushEvent({ ts, level, text: `${label} @ ${price}` });
  }

  /** Liquidated notional over the last `ms` by side. */
  liquidationTotals(ms = 3_600_000): { longs: number; shorts: number } {
    const since = (this.lastTrade?.ts ?? Date.now()) - ms;
    let longs = 0;
    let shorts = 0;
    for (const l of this.liquidations) if (l.ts >= since) l.liquidated === 'longs' ? (longs += l.usd) : (shorts += l.usd);
    return { longs, shorts };
  }

  sessionOf(bar: FootprintBar): string {
    let k = this.sessionKeys.get(bar.start);
    if (!k) {
      k = sessionKey(bar.start, { tz: this.cfg.strategy.tz, sessionStart: this.cfg.strategy.sessionStart });
      this.sessionKeys.set(bar.start, k);
    }
    return k;
  }

  /** Heavier analytics, recomputed at most every `maxAgeMs` (profiles don't need per-trade refresh). */
  derived(maxAgeMs = 250): Derived {
    if (this.derivedClient && this.fp) {
      this.derivedClient.request(this, maxAgeMs);
      const off = this.derivedClient.current(this);
      if (off) return off;
    }
    const now = performance.now();
    const bars = this.fp?.bars ?? [];
    const c = this.derivedCache;
    if (c && now - c.at < maxAgeMs && c.bars === bars.length) return c.value;

    let sessionStartIdx = bars.length - 1;
    if (bars.length) {
      const key = this.sessionOf(bars[bars.length - 1]);
      while (sessionStartIdx > 0 && this.sessionOf(bars[sessionStartIdx - 1]) === key) sessionStartIdx--;
    }
    const sessionBars = bars.slice(Math.max(0, sessionStartIdx));
    const profile = VolumeProfile.fromBars(sessionBars);
    const cvd = cumulativeDelta(bars);
    const value: Derived = {
      sessionStartIdx: Math.max(0, sessionStartIdx),
      profile,
      va: valueArea(profile, this.cfg.strategy.vaPct),
      // Smoothing scales with the profile height so fine row sizes don't produce dozens of micro-nodes.
      nodes: volumeNodes(profile, { smoothing: Math.max(2, Math.round(profile.rows.size / 40)), minProminence: 0.3 }),
      tpo: marketProfile(sessionBars, this.grid),
      cvd,
      divergences: deltaDivergences(bars, cvd, 3),
      vwap: vwapSeries(bars, this.grid, (i) => this.sessionOf(bars[i]) !== this.sessionOf(bars[i - 1])),
    };
    this.derivedCache = { at: now, bars: bars.length, value };
    return value;
  }
}
