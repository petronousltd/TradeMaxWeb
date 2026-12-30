// Very first: is this a brand-new install (no TradeMax setting stored yet)? Read before anything writes one.
import { FRESH_INSTALL } from './ui/firstRun';
// First: a chart window (index.html?win=N) keeps its own settings — before any module reads one.
import './ui/winScope';
// Second: the user's indicator settings go into the tools' defaults before any tool module copies them.
import { mountIndicatorSettings } from './ui/indicatorSettings';
import { AppConfig, fmtUsd, OrderflowApp } from './app';
import { FEED_KEY_NAMES, feedKey, loadFeedKeys, setFeedKey } from './feeds/keyStore';
import { alpacaRthOnly, setAlpacaRthOnly } from './feeds/alpaca';
import { autoRowSize, createFeed, DEFAULT_SYMBOL, FeedKeys, normalizeSymbol } from './feeds/registry';
import { ensureWeltradeSpecs, onWeltradeWait, weltradeSpec, weltradeUnlisted, weltradeUnlistedNote } from './feeds/weltrade';
import { dexPoolName, primeDexPoolPrice } from './feeds/dexPool';
import { CCXT_VENUES } from './feeds/ccxtFeed';
import { parseBarSpec } from './core/footprint';
import { checkFeed, FEED_CATALOG, probeKind } from './feeds/health';
import { ApexBridgeFeed, NinjaTraderBridgeFeed } from './feeds/ninjaBridge';
import { BridgeHello, bridgeNeedsRestart, pointValueFromHello, rowSizeFromHello } from './feeds/bridgeProtocol';
import { Mt5BridgeFeed } from './feeds/mt5Bridge';
import { mt5KnownSymbol } from './feeds/mt5Data';
import { AtasBridgeFeed } from './feeds/atasBridge';
import { atasPreset, createAtasPresetFeed, isAtasPreset } from './feeds/atasPresets';
import { isVendorKind, VENDOR_DEFAULT_SYMBOL } from './feeds/vendors';
import { attachBrokerIfConfigured } from './exec/brokers';
import { AggregateFeed } from './feeds/aggregate';
import { Panels } from './ui/panels';
import { AnalysisPanels } from './ui/analysisPanels';
import { Layout, MultiChart } from './ui/multiChart';
import { cotMarkets, CotRow, GROUP_LABEL, parseCot, summarizeCot } from './positioning/cot';
import { CrowdSnapshot, fetchCrowd, toBinanceSymbol } from './positioning/crowd';
import { MarketFeed } from './feeds/feed';
import { parseTradesCsv, ReplayFeed } from './feeds/replay';
import { createVenueFeed, isVenueKind } from './feeds/venue';
import { parseVenueFile, VenueReplayFeed } from './feeds/venue/venueFile';
import { fxRowSize } from './feeds/venue/venueProfiles';
import { localTime } from './core/session';
import { CreamerConfig, DEFAULT_CREAMER } from './strategy/creamer';
import { DEFAULT_RISK, RiskConfig } from './strategy/risk';
import { chartTz, ChartView, fmt } from './ui/chart';
import { DomView } from './ui/domView';
import { DomSurfaceView } from './ui/domSurface';
import { DtcPublisher } from './feeds/dtcPublisher';
import { SymbolPicker } from './ui/symbolPicker';
import { CalendarPanel } from './ui/calendarPanel';
import { Ribbon } from './ui/ribbon';
import { ToolsExtra } from './ui/toolsExtra';
import { StrategyBuilderPanel } from './ui/builderPanel';
import { Extras } from './ui/extrasMount';
import { mountChartEngine } from './ui/chartEngineMount';
import { mountDrawing } from './ui/drawingMount';
import { mountIndicators } from './ui/indicatorsMount';
import { registerServiceWorker } from './pwa/register';
import { attachBottomSheet, attachTouch } from './ui/touch';
import { MultibookView } from './ui/multibookView';
import { RuleEngine } from './strategy/rules';
import { RiskManager } from './strategy/risk';
import { PaperBroker } from './exec/paper';
import { AuctionVistaView, DepthSalesView, LiquidityTrackerView, TimeAndSalesView } from './ui/tapePanels';

const $ = <T extends HTMLElement>(id: string) => document.getElementById(id) as T;
const val = (id: string) => $<HTMLInputElement>(id).value;
const num = (id: string) => Number(val(id));

// Declared before first use: makeConfig() runs during module initialisation.
let calendarRef: CalendarPanel | undefined;
/** Feed kinds whose hosts this network cannot reach (filled by markBlockedFeeds at startup). */
const blockedFeeds = new Set<string>();
const CRYPTO_DEFAULT_SYMBOL: Record<string, string> = {
  binance: 'BTCUSDT',
  bybit: 'BTCUSDT',
  okx: 'BTC-USDT-SWAP',
  bitget: 'BTCUSDT',
  coinbase: 'BTC-USD',
  kraken: 'PF_XBTUSD',
  deribit: 'BTC-PERPETUAL',
  hyperliquid: 'BTC',
  bitstamp: 'btcusd',
  bitfinex: DEFAULT_SYMBOL.bitfinex,
  bitmex: DEFAULT_SYMBOL.bitmex,
  phemex: DEFAULT_SYMBOL.phemex,
  whitebit: DEFAULT_SYMBOL.whitebit,
  ...Object.fromEntries(CCXT_VENUES.filter((v) => !v.fx).map((v) => [v.kind, v.symbol])),
};
/** Non-crypto feeds that still have a symbol picker (Deriv forex/indices/synthetics, keyed stock feeds). */
const OTHER_DEFAULT_SYMBOL: Record<string, string> = {
  deriv: DEFAULT_SYMBOL.deriv,
  finnhub: DEFAULT_SYMBOL.finnhub,
  alpaca: DEFAULT_SYMBOL.alpaca,
  lse: DEFAULT_SYMBOL.lse,
  oanda: DEFAULT_SYMBOL.oanda,
  energy: DEFAULT_SYMBOL.energy,
  // Vest Markets: stocks, indices (NQ / ES / YM / RTY), ETFs, commodities, forex and crypto perps.
  vest: DEFAULT_SYMBOL.vest,
  // Breakout Prop: 66 crypto pairs + XYZ100, S&P500, GOLD, SILVER, CL, BRENTOIL, NATGAS, COPPER (Hyperliquid prices).
  breakout: DEFAULT_SYMBOL.breakout,
  tradingview: DEFAULT_SYMBOL.tradingview,
  // On-chain DEX pool (GeckoTerminal): network:poolAddress — the Coin chart's "Open on main chart" fills it in.
  dexpool: DEFAULT_SYMBOL.dexpool,
  apex: DEFAULT_SYMBOL.apex,
  // Institutional FX venues (LMAX / Cboe FX / both): a currency pair, or a venue instrument id.
  'fx-lmax': DEFAULT_SYMBOL['fx-lmax'],
  'fx-cboefx': DEFAULT_SYMBOL['fx-cboefx'],
  'fx-multivenue': DEFAULT_SYMBOL['fx-multivenue'],
  // Forex pairs from a CCXT venue: forex session and sizing, no crypto positioning streams.
  ...Object.fromEntries(CCXT_VENUES.filter((v) => v.fx).map((v) => [v.kind, v.symbol])),
};
function isCrypto(kind: string): boolean {
  return kind in CRYPTO_DEFAULT_SYMBOL;
}
function hasSymbolPicker(kind: string): boolean {
  return isCrypto(kind) || kind in OTHER_DEFAULT_SYMBOL || isVendorKind(kind);
}
/** 24/7 markets: crypto and Deriv (synthetic indices trade around the clock). */
function isAroundTheClock(kind: string): boolean {
  return isCrypto(kind) || isCryptoComposite(kind) || kind === 'deriv' || kind === 'dexpool';
}

// API keys for the free keyed feeds: typed by the user, sent only to the vendor's own endpoint by the feed adapter,
// never logged. Desktop app: stored encrypted with the OS keychain (src/feeds/keyStore.ts → electron/secretVault.cjs);
// old plain-text localStorage copies are migrated once and wiped.
// Alpaca stocks: regular hours only (09:30–16:00 New York). A running Alpaca chart restarts to apply it.
{
  const rth = document.getElementById('alpacaRth') as HTMLInputElement | null;
  if (rth) {
    rth.checked = alpacaRthOnly();
    rth.addEventListener('change', () => {
      setAlpacaRthOnly(rth.checked);
      const stop = document.getElementById('stop') as HTMLButtonElement | null;
      if ((document.getElementById('feed') as HTMLSelectElement | null)?.value === 'alpaca' && stop && !stop.disabled) {
        stop.click();
        document.getElementById('start')?.click();
      }
    });
  }
}
function readKeys(): FeedKeys {
  const v = (id: string) => (document.getElementById(id) as HTMLInputElement | null)?.value.trim() ?? '';
  return { finnhubKey: v('finnhubKey'), alpacaKey: v('alpacaKey'), alpacaSecret: v('alpacaSecret') };
}
void loadFeedKeys().then(() => {
  for (const id of FEED_KEY_NAMES) {
    const el = document.getElementById(id) as HTMLInputElement | null;
    if (el && !el.value) el.value = feedKey(id);
  }
});
for (const id of FEED_KEY_NAMES) {
  const el = document.getElementById(id) as HTMLInputElement | null;
  if (el) el.addEventListener('change', () => void setFeedKey(id, el.value));
}
/** Crypto-like feeds that are not a single venue/symbol. */
function isCryptoComposite(kind: string): boolean {
  return kind === 'multi' || kind === 'multi-open' || kind === 'spread';
}

/** Rarely used windows / scanners load as separate chunks right after startup (smaller main bundle). */
const lazyMounts: Array<Promise<unknown>> = [];
/**
 * Panels and windows load after the first paint, in their own chunks: the page starts on a much smaller main chunk.
 * Their mount functions still run one after another in source order (ribbon buttons keep their places), and one
 * that fails to load is logged without stopping the rest.
 */
let mountChain: Promise<unknown> = Promise.resolve();
const lazyMount = <M>(load: () => Promise<M>, run: (m: M) => unknown): void => {
  const mod = load();
  mountChain = mountChain
    .then(() => mod)
    .then(run)
    .catch((e: unknown) => console.error('[TradeMax] a panel failed to load', e));
  lazyMounts.push(mountChain);
};
let coreReady: () => void = () => undefined;
const coreMounted = new Promise<void>((r) => (coreReady = r));
/** The other lazy windows mount after the ones above, as they did when those were in the main chunk. */
const afterCore = <M>(p: Promise<M>): Promise<M> => Promise.all([p, coreMounted]).then(([m]) => m);
const app = new OrderflowApp(makeConfig());
const chart = new ChartView($<HTMLCanvasElement>('chart'), readViewOpts());
const dom = new DomView($<HTMLCanvasElement>('dom'));
// The 3D depth surface (WebGL context + shader compile) is created on first use, not at startup.
let surface: DomSurfaceView | undefined;
let surfaceOn = false;
$('domMode').addEventListener('click', () => {
  surfaceOn = !surfaceOn;
  if (surfaceOn) surface ??= new DomSurfaceView($<HTMLCanvasElement>('domSurface'));
  $('dom').hidden = surfaceOn;
  $('domSurface').hidden = !surfaceOn;
  $('domMode').textContent = surfaceOn ? 'Ladder' : '3D surface';
  app.dirty = true;
});
let csvText: string | undefined;
let csvName = '';

/** Searchable, venue-populated symbol dropdown. Picking while a feed runs switches the chart at once. */
const picker = new SymbolPicker($<HTMLInputElement>('symbol'), $<HTMLButtonElement>('symDrop'), $<HTMLDivElement>('symList'), () => {
  if (!app.feed) return;
  const feed = makeFeed();
  if (feed) startFeed(feed);
});

/** Instrument presets: crypto perps vs. the NQ-like synthetic market. */
function applyFeedPreset(kind: string): void {
  const crypto = isCrypto(kind);
  const picks = hasSymbolPicker(kind);
  if (picks) {
    $<HTMLInputElement>('symbol').value = CRYPTO_DEFAULT_SYMBOL[kind] ?? OTHER_DEFAULT_SYMBOL[kind] ?? VENDOR_DEFAULT_SYMBOL;
    picker.setVenue(kind);
  }
  $('symbolWrap').hidden = !picks;
  $('speedWrap').hidden = kind !== 'synthetic';
  $('fileWrap').hidden = kind !== 'csv' && kind !== 'venue-file';
  const finnhubWrap = document.getElementById('finnhubKeyWrap');
  const alpacaWrap = document.getElementById('alpacaKeyWrap');
  if (finnhubWrap) finnhubWrap.hidden = kind !== 'finnhub';
  if (alpacaWrap) alpacaWrap.hidden = kind !== 'alpaca';
  // Minimum 5-min bar volume: coins for crypto, ticks for Deriv (tick volume), shares for IEX/Finnhub stocks.
  const participation = crypto ? '300' : kind === 'deriv' || kind === 'weltrade' ? '100' : kind === 'finnhub' || kind === 'alpaca' ? '1000' : '20000';
  $<HTMLInputElement>('participation').value = participation;
  $<HTMLInputElement>('pointValue').value = crypto || kind === 'dexpool' || kind === 'deriv' || kind === 'weltrade' || kind === 'finnhub' || kind === 'alpaca' ? '1' : '2';
  pointValueAuto = true; // a bridge hello may set the instrument's real point value until the user edits it
}

function makeConfig(): AppConfig {
  const kind = $<HTMLSelectElement>('feed').value;
  const crypto = isCrypto(kind) || isCryptoComposite(kind);
  const strategy: CreamerConfig = {
    ...DEFAULT_CREAMER,
    sessionStart: isAroundTheClock(kind) ? '00:00' : '18:00',
    gamma: val('gamma') as CreamerConfig['gamma'],
    bias: val('bias') as CreamerConfig['bias'],
    participationMin: num('participation'),
    tradeWindowStart: val('winStart'),
    tradeWindowMinutes: num('winMin'),
    requireOutsideValue: $<HTMLInputElement>('outsideVa').checked,
    newsBlackouts: calendarRef?.blackouts() ?? [],
  };
  const risk: RiskConfig = {
    ...DEFAULT_RISK,
    riskPerTrade: num('riskPer'),
    pointValue: num('pointValue'),
    qtyStep: crypto ? 0.001 : 1,
    maxQty: crypto ? 5 : 10,
  };
  const bookAbsorption = crypto ? { minVolume: 25, refillRatio: 3, minHoldMs: 5000 } : { minVolume: 300, refillRatio: 3, minHoldMs: 8000 };
  // Binance-sourced positioning/liquidations are skipped while Binance is unreachable on this network.
  const binanceOk = !blockedFeeds.has('binance');
  const positioningSymbol = !binanceOk ? undefined : isCrypto(kind) ? toBinanceSymbol(val('symbol')) : kind === 'multi' || kind === 'multi-open' ? 'BTCUSDT' : undefined;
  // Non-time bars (tf value "bars:…"): the nominal minutes stand in as the timeframe for time-based tools.
  const bars = parseBarSpec(val('tf'));
  return { timeframeMs: bars ? bars.minutes * 60_000 : num('tf'), bars, rowSize: num('row'), strategy, risk, bookAbsorption, positioningSymbol };
}

function makeFeed(): MarketFeed | undefined {
  return makeFeedFor($<HTMLSelectElement>('feed').value, val('symbol'));
}

// ── Bridge feeds (NT8 / Apex / MT5 / ATAS): the v2 hello names the instrument, tick size and point value ──
/** Point value input still holds the preset (not edited by the user) → a bridge hello may overwrite it. */
let pointValueAuto = true;
const BRIDGE_HELLO_KEY = (kind: string) => `trademax.bridgeHello.${kind}`;
function cachedHello(kind: string): BridgeHello | undefined {
  try {
    return JSON.parse(localStorage.getItem(BRIDGE_HELLO_KEY(kind)) ?? 'null') ?? undefined;
  } catch {
    return undefined;
  }
}
/** Bridge feed for a kind; with a hello (live or remembered) it starts on the right symbol and tick size. */
function makeBridgeFeed(kind: string, h: BridgeHello | undefined, rawSymbol = ''): MarketFeed {
  const row = num('row') > 0 ? num('row') : (h && rowSizeFromHello(h)) || 0;
  let feed: MarketFeed;
  // MT5: a symbol picked from your Market Watch list (v3 data API) wins; else the EA's chart symbol.
  if (kind === 'mt5') feed = new Mt5BridgeFeed(rawSymbol && mt5KnownSymbol(rawSymbol) ? rawSymbol : h?.symbol ?? 'MT5', row || 0.25, () => app.cfg.timeframeMs);
  else if (kind === 'atas') {
    // ATAS-routed presets (Rithmic / CQG … via ATAS) keep their label across hello restarts.
    const sel = $<HTMLSelectElement>('feed').value;
    feed = (atasPreset(sel) && createAtasPresetFeed(sel, h?.symbol ?? 'ATAS', row || 0.25)) || new AtasBridgeFeed(h?.symbol ?? 'ATAS', row || 0.25);
  } else if (isVenueKind(kind)) {
    // Institutional FX venue restarted by its hello: same instrument, the hello's row.
    feed = createVenueFeed(kind, h?.symbol ?? (rawSymbol || val('symbol')), row || 0) ?? new AtasBridgeFeed('ATAS', 0.25);
  } else if (isVendorKind(kind)) {
    // Native vendor connector restarted by its hello (tick size differs from the auto row): same symbol, vendor tick.
    feed = createFeed(kind, h?.symbol ?? (rawSymbol || val('symbol')), { rowSize: row || undefined, primary: true }) ?? new AtasBridgeFeed('ATAS', 0.25);
  }
  else if (kind === 'apex') {
    // Apex: the picker symbol until the NT8 chart says otherwise (a remembered hello for the same root wins).
    const sym = normalizeSymbol('apex', rawSymbol || val('symbol'));
    const useHello = h && (!rawSymbol || h.symbol.toUpperCase().startsWith(sym));
    feed = new ApexBridgeFeed(useHello ? h!.symbol : sym, row || rowFor(sym, 'apex'));
  } else feed = new NinjaTraderBridgeFeed(h?.symbol ?? 'NT8', row || 0.25);
  if (feed.feedKind === undefined) feed.feedKind = kind;
  return feed;
}
app.bridgeHello = (feed, h) => {
  const kind = feed.feedKind ?? $<HTMLSelectElement>('feed').value;
  try {
    localStorage.setItem(BRIDGE_HELLO_KEY(kind), JSON.stringify(h));
  } catch {
    /* storage unavailable */
  }
  const pv = pointValueFromHello(h);
  if (pv && pointValueAuto) {
    $<HTMLInputElement>('pointValue').value = String(pv);
    app.cfg.risk.pointValue = pv;
    if (app.risk) app.risk.cfg.pointValue = pv;
  }
  const d = bridgeNeedsRestart({ symbol: feed.symbol, rowSize: app.grid.rowSize, autoRow: !(num('row') > 0) }, h);
  if (!d.restart) {
    app.pushEvent({ ts: Date.now(), level: 'info', text: `Bridge v${h.v}: ${h.symbol} · tick ${rowSizeFromHello(h) ?? '?'} · point value ${pv ?? '?'}${h.ordersAllowed ? ' · orders allowed' : ''}` });
    return false;
  }
  app.status = { state: 'connecting', detail: `${d.reason} — restarting the feed…` };
  app.dirty = true;
  // After this message has been handled: the old feed is stopped and a fresh one asks for hello + history.
  setTimeout(() => {
    if (app.feed !== feed) return;
    const next = makeBridgeFeed(kind, h);
    startFeed(next);
    app.pushEvent({ ts: Date.now(), level: 'info', text: `Bridge instrument: ${h.symbol} (${d.reason}) — feed restarted` });
  }, 0);
  return true;
};

function makeFeedFor(kind: string, rawSymbol: string): MarketFeed | undefined {
  // Rithmic / CQG / … via ATAS: the ATAS bridge feed, labelled for the chosen connection.
  if (isAtasPreset(kind)) return makeBridgeFeed('atas', cachedHello('atas'));
  switch (kind) {
    case 'ninja':
    case 'atas':
      return makeBridgeFeed(kind, cachedHello(kind));
    case 'mt5':
      return makeBridgeFeed('mt5', cachedHello('mt5'), rawSymbol.trim());
    case 'apex':
      return makeBridgeFeed('apex', cachedHello('apex'), rawSymbol);
    case 'csv': {
      if (!csvText) {
        alert('Choose a CSV file first (columns: ts, price, size, side).');
        return undefined;
      }
      try {
        return new ReplayFeed(parseTradesCsv(csvText), 'CSV', num('row') || 1, 60);
      } catch (e) {
        alert(String(e));
        return undefined;
      }
    }
    case 'venue-file': {
      // Venue history files (Cboe DataShop ITCH / trades, CME DataMine EBS L2 / tick, LMAX or any CSV with named
      // columns): normalised into per-venue events and replayed with that venue's own book.
      if (!csvText) {
        alert('Choose a venue history file first (Cboe DataShop tks_ / trd_, CME DataMine EBS, LMAX or any CSV with a header).');
        return undefined;
      }
      try {
        const r = parseVenueFile(csvText, 'file', '', { fileName: csvName });
        const pair = r.instruments[0] ?? '';
        const imp = r.instruments.length > 1 ? parseVenueFile(csvText, 'file', pair, { fileName: csvName }) : r;
        if (!imp.events.length) {
          alert(`No usable rows in ${csvName || 'the file'} (${imp.skipped} skipped). Check that it has a header row with time / price / size columns.`);
          return undefined;
        }
        app.pushEvent({
          ts: Date.now(),
          level: 'info',
          text: `Venue file: ${imp.preset} · ${imp.venue} · ${pair || 'one instrument'}${r.instruments.length > 1 ? ` (first of ${r.instruments.length}: ${r.instruments.join(', ')})` : ''} · ${Object.entries(imp.kinds).map(([k, n]) => `${n.toLocaleString()} ${k}`).join(' · ')}${imp.skipped ? ` · ${imp.skipped} rows skipped` : ''}`,
        });
        return new VenueReplayFeed(imp.events, pair || csvName || 'VENUE', num('row') || fxRowSize(pair), imp.venue, 60);
      } catch (e) {
        alert(String(e));
        return undefined;
      }
    }
    default:
      // Every network venue, the composites and the synthetic demo come from the shared DOM-free registry
      // (also used by scripts/feedHealth.ts). Unknown kinds fall back to the synthetic demo.
      return (
        createFeed(kind, rawSymbol, { rowSize: rowFor(normalizeSymbol(kind, rawSymbol), kind), keys: readKeys(), speed: num('speed'), primary: true }) ??
        createFeed('synthetic', '', { speed: num('speed') })
      );
  }
}

/** Auto footprint row size (venue price / Deriv pip size / instrument heuristics). */
function rowFor(symbol: string, kind = $<HTMLSelectElement>('feed').value): number {
  return autoRowSize(kind, symbol);
}

function readViewOpts() {
  return {
    // 'positions' is candles + the Positions Profile layer (src/ui/positionsMount.ts).
    mode: ((document.querySelector('input[name="mode"]:checked') as HTMLInputElement).value === 'footprint' ? 'footprint' : 'candles') as 'footprint' | 'candles',
    heatmap: $<HTMLInputElement>('heatmap').checked,
    nodes: $<HTMLInputElement>('nodes').checked,
    cvd: $<HTMLInputElement>('cvd').checked,
    vwap: $<HTMLInputElement>('vwap').checked,
    prevVA: $<HTMLInputElement>('prevVA').checked,
    prints: $<HTMLInputElement>('prints').checked,
    liqs: $<HTMLInputElement>('liqs').checked,
    detMarks: $<HTMLInputElement>('detMarks').checked,
    markLabels: $<HTMLInputElement>('markLabels').checked,
    stratZone: $<HTMLInputElement>('stratZone').checked,
    profile: $<HTMLSelectElement>('profile').value as 'volume' | 'tpo' | 'off',
  };
}

// ── Controls ────────────────────────────────────────────────────────────────
$('feed').addEventListener('change', (e) => applyFeedPreset((e.target as HTMLSelectElement).value));
$('pointValue').addEventListener('input', () => (pointValueAuto = false));
$('file').addEventListener('change', async (e) => {
  const f = (e.target as HTMLInputElement).files?.[0];
  csvText = f ? await f.text() : undefined;
  csvName = f?.name ?? '';
});
// Weltrade's history is rate-limited: when it pauses requests, say so (the chart would otherwise sit without history).
onWeltradeWait((until) => {
  const s = Math.max(1, Math.round((until - Date.now()) / 1000));
  app.pushEvent({ ts: Date.now(), level: 'warn', text: `Weltrade is limiting history requests — candles resume in ${s} s (live prices keep coming)` });
});

function startFeed(feed: MarketFeed): void {
  $('log').innerHTML = '';
  chart.offset = 0;
  chart.vZoom = 1;
  chart.autoFit = true;
  // Bar replay belongs to the previous feed's bars: a new feed starts live.
  chart.replayIndex = undefined;
  const cfg = makeConfig();
  try {
    app.connect(feed, cfg);
  } catch (e) {
    feed.stop?.();
    alert(String((e as Error)?.message ?? e));
    return;
  }
  // Each panel hooks in on its own: one panel failing must not leave the rest unhooked from the new feed.
  const hook = (name: string, fn: () => void): void => {
    try {
      fn();
    } catch (e) {
      console.error(`${name} failed to attach to the feed`, e);
    }
  };
  hook('panels', () => panels.onConnect(feed));
  hook('analysis', () => analysis.onConnect(feed));
  hook('positioning', () => startPositioning(cfg.positioningSymbol));
  hook('multi-chart', () => multi.onPrimaryStart());
  hook('DTC', () => dtc.attach(feed, app.grid.rowSize));
  hook('tools', () => tools.onConnect(feed, app.grid.rowSize));
  hook('extras', () => extras.onConnect(feed.symbol));
}

const dtc = new DtcPublisher();
calendarRef = new CalendarPanel(app, chart);
const tools = new ToolsExtra({ makeFeed: makeFeedFor, startFeed });
new StrategyBuilderPanel($('builderRoot'), {
  getTrades: () => panels.backtestData(),
  rowSize: () => panels.backtestOptions().rowSize,
  timeframeMs: () => makeConfig().timeframeMs,
  onRunLive: (s) => {
    if (!app.feed) return alert('Start a feed first, then press Run live.');
    const broker = new PaperBroker(app.grid.rowSize * 0.25);
    const engine = new RuleEngine(s, app.grid, new RiskManager({ ...DEFAULT_RISK, ...s.risk }), broker);
    engine.onEvent((e) => app.pushEvent({ ...e, text: `[${s.name}] ${e.text}` }));
    app.ruleRun = { engine, broker, name: s.name };
    app.pushEvent({ ts: app.lastTrade?.ts ?? Date.now(), level: 'info', text: `Rule strategy "${s.name}" running live (paper) on ${app.feed.symbol}` });
  },
});
const extras = new Extras(app, chart);
const mbView = new MultibookView($<HTMLCanvasElement>('dom'));
attachTouch($<HTMLCanvasElement>('chart'), chart, () => (app.dirty = true));
attachBottomSheet(document.querySelector<HTMLElement>('.side')!, () => {
  app.dirty = true;
  multi.markDirty();
});
registerServiceWorker();
const tsView = new TimeAndSalesView($('tsRoot'));
const dsView = new DepthSalesView($<HTMLCanvasElement>('dsCanvas'));
const avView = new AuctionVistaView($<HTMLCanvasElement>('avCanvas'));
const ltView = new LiquidityTrackerView($<HTMLCanvasElement>('ltCanvas'));
new Ribbon(chart, () => {
  app.dirty = true;
  multi.markDirty();
});
mountChartEngine({
  app,
  chart,
  makeFeed: makeFeedFor,
  setTimeframe: () => {
    const f = app.feed && makeFeed();
    if (f) startFeed(f);
  },
});
// Chart → Display ▾ (countdown, PDC, visible hi/lo, session breaks, watermark) · Colours ▾ · Export CSV.
import { mountChartDisplay } from './ui/chartDisplayMount';
mountChartDisplay({ app, chart });
// Market / symbol / timeframe dropdown on the chart legend (click the symbol at the top-left).
lazyMount(() => import('./ui/legendPickerMount'), (m) => m.mountLegendPicker({ app, chart }));
if (dtc.available) setInterval(() => void dtc.clients().then((n) => ($('dtcClients').textContent = String(n))), 2000);
else $('dtcClients').textContent = 'desktop app only';

/** Desktop app: opens a full TradeMax chart window (its own feed, indicators, scanners, strategies; any monitor). */
const desktopWin = (window as unknown as { trademaxDesktop?: { openChartWindow?(o: { kind: string; symbol: string; tf: string }): Promise<{ ok?: boolean; error?: string }> } }).trademaxDesktop;
const openChartWindow = desktopWin?.openChartWindow
  ? async (o: { kind: string; symbol: string; tf: string }) => {
      const r = await desktopWin.openChartWindow!(o);
      if (r?.error) alert(r.error);
    }
  : undefined;
const multi = new MultiChart($('charts'), {
  makeFeed: makeFeedFor,
  popOut: openChartWindow ? (c) => void openChartWindow({ kind: c.kind, symbol: c.symbol, tf: String(c.tf) }) : undefined,
  config: makeConfig,
  primary: () => ({ kind: $<HTMLSelectElement>('feed').value, symbol: val('symbol') }),
  viewOpts: readViewOpts,
  kinds: [
    ['binance', 'Binance'],
    ['bybit', 'Bybit'],
    ['okx', 'OKX'],
    ['bitget', 'Bitget'],
    ['coinbase', 'Coinbase'],
    ['kraken', 'Kraken F'],
    ['deribit', 'Deribit'],
    ['hyperliquid', 'Hyperliquid'],
    ['bitstamp', 'Bitstamp'],
    ['bitfinex', 'Bitfinex'],
    ['phemex', 'Phemex'],
    ['whitebit', 'WhiteBIT'],
    ...CCXT_VENUES.map((v): [string, string] => [v.kind, v.label]),
    ['energy', 'Oil & Gas'],
    ['vest', 'Vest Markets'],
    ['breakout', 'Breakout Prop'],
    ['tradingview', 'TradingView sym'],
    ['deriv', 'Deriv (ticks)'],
    ['weltrade', 'Weltrade (ticks)'],
    ['synthetic', 'Synthetic'],
  ],
});
$<HTMLSelectElement>('layout').value = multi.layout;
// Multi-chart crosshair sync: hovering one chart marks the same time on the others.
multi.syncCrosshair(chart);
// Layout → New window: another full chart window, starting from this chart's feed (or empty when none runs).
[$('newChartWindow')].forEach((b) => {
  if (!openChartWindow) b.hidden = true;
  b.addEventListener('click', () => void openChartWindow?.(app.feed ? { kind: $<HTMLSelectElement>('feed').value, symbol: val('symbol'), tf: $<HTMLSelectElement>('tf').value } : { kind: '', symbol: '', tf: '' }));
});
$('layout').addEventListener('change', (e) => {
  multi.setLayout((e.target as HTMLSelectElement).value as Layout);
  if (app.feed) multi.onPrimaryStart();
  app.dirty = true;
  multi.markDirty();
});

// A double-click must not start two feeds (and attach the broker twice) while the first is still connecting.
let starting = false;
$('start').addEventListener('click', async () => {
  if (starting) return;
  // Weltrade: with its symbol list loaded another broker's name (a Deriv R_50 from a recent connection …) is
  // auto-picked to the closest one it does (FX-Vol-60), and the symbol box shows that pick.
  if ($<HTMLSelectElement>('feed').value === 'weltrade') {
    starting = true;
    await Promise.race([ensureWeltradeSpecs(), new Promise((r) => setTimeout(r, 5000))]);
    starting = false;
    const asked = val('symbol').trim();
    const picked = normalizeSymbol('weltrade', asked);
    if (weltradeSpec(picked) && picked !== asked) {
      $<HTMLInputElement>('symbol').value = picked;
      if (asked && `${asked.toUpperCase().replace(/_R$/, '')}_R` !== picked.toUpperCase())
        app.pushEvent({ ts: Date.now(), level: 'info', text: `Weltrade has no ${asked}: auto-picked ${picked}` });
    } else if (weltradeUnlisted(picked)) {
      $<HTMLInputElement>('symbol').value = picked;
      app.pushEvent({ ts: Date.now(), level: 'warn', text: weltradeUnlistedNote(picked) });
    }
  }
  // DEX pool: the pool's USD price first (≤ 5 s), so the auto row size fits a $0.00001 meme coin as well as SOL.
  if ($<HTMLSelectElement>('feed').value === 'dexpool') {
    starting = true;
    await Promise.race([primeDexPoolPrice(normalizeSymbol('dexpool', val('symbol'))), new Promise((r) => setTimeout(r, 5000))]);
    starting = false;
    $<HTMLInputElement>('symbol').value = normalizeSymbol('dexpool', val('symbol'));
  }
  const feed = makeFeed();
  if (!feed) return;
  starting = true;
  try {
    // A broker account saved in Tools → Connections for this feed's venue becomes its trading connection (Live panel).
    const kind = $<HTMLSelectElement>('feed').value;
    const broker = await attachBrokerIfConfigured(feed, kind, {
      onStatus: (level, text) => app.pushEvent({ ts: Date.now(), level: level === 'info' ? 'info' : 'warn', text: `[Broker] ${text}` }),
    }).catch(() => undefined);
    if (broker) app.pushEvent({ ts: Date.now(), level: 'info', text: `[Broker] ${broker} connected for trading on this feed — LIVE stays off until you arm it in the Trade panel.` });
    startFeed(feed);
  } finally {
    starting = false;
  }
});

// 'trademax:main-chart-open' {kind, symbol} (Coin chart → "Open on main chart"): pick that feed and symbol, then connect
// through the Connect button's own handler (same broker / preset / row-size path as a manual connect).
document.addEventListener('trademax:main-chart-open', (e) => {
  const d = (e as CustomEvent<{ kind?: string; symbol?: string }>).detail;
  const feedSel = $<HTMLSelectElement>('feed');
  if (!d?.kind || ![...feedSel.options].some((o) => o.value === d.kind)) return;
  if (feedSel.value !== d.kind) {
    feedSel.value = d.kind;
    feedSel.dispatchEvent(new Event('change', { bubbles: true }));
  }
  if (d.symbol) $<HTMLInputElement>('symbol').value = d.symbol;
  $('start').click();
});

const panels = new Panels(app, chart, { config: makeConfig, startFeed });
// DOM ladder tags: working orders, entries, stops, targets (paper + live).
dom.marks = () => panels.domMarks();
const analysis = new AnalysisPanels(app, chart, {
  openSymbol: (binanceSymbol) => {
    // Binance-format symbol (BTCUSDT); open it on the first venue reachable from this network.
    const { kind, symbol } = venueForBinanceSymbol(binanceSymbol);
    $<HTMLSelectElement>('feed').value = kind;
    applyFeedPreset(kind);
    $<HTMLInputElement>('symbol').value = symbol;
    const feed = makeFeed();
    if (feed) startFeed(feed);
  },
  setGamma: (regime) => {
    $<HTMLSelectElement>('gamma').value = regime;
    if (app.strategy) app.strategy.cfg.gamma = regime;
    app.pushEvent({ ts: app.lastTrade?.ts ?? Date.now(), level: 'info', text: `Gamma regime set to ${regime} from GEX` });
  },
});
const drawingHandle = mountDrawing({ app, chart, gann: extras.gann, notify: (text) => app.pushEvent({ ts: app.lastTrade?.ts ?? Date.now(), level: 'signal', text }) });
$('stop').addEventListener('click', () => {
  app.disconnect();
  multi.stopAll();
  tools.onStop();
  startPositioning(undefined);
});

// ── Sidebar tabs ────────────────────────────────────────────────────────────
for (const t of document.querySelectorAll<HTMLButtonElement>('.tab'))
  t.addEventListener('click', () => {
    for (const o of document.querySelectorAll<HTMLButtonElement>('.tab')) {
      o.classList.toggle('active', o === t);
      $(o.dataset.tab!).hidden = o !== t;
    }
  });

// ── Positioning: crowd vs large traders (polled), liquidations, COT ─────────
let crowdTimer: ReturnType<typeof setInterval> | undefined;
let crowdRun = 0;
function startPositioning(symbol: string | undefined): void {
  clearInterval(crowdTimer);
  if (!symbol) {
    crowdRun++;
    $('crowd').textContent = 'Positioning data is available for crypto feeds.';
    $('crowdSym').textContent = '';
    return;
  }
  $('crowdSym').textContent = `${symbol} · Binance/Bybit`;
  $('crowd').textContent = 'Loading…';
  const run = ++crowdRun;
  const load = () =>
    fetchCrowd(symbol).then(
      (c) => {
        if (run === crowdRun) renderCrowd(c); // an answer for the previous symbol is dropped
      },
      (e) => {
        if (run === crowdRun) $('crowd').textContent = String(e);
      },
    );
  void load();
  crowdTimer = setInterval(load, 60_000);
}

function bar(label: string, pct: number | undefined, title = ''): string {
  if (pct === undefined || Number.isNaN(pct)) return `<div class="row"><span>${label}</span><span class="muted">n/a</span><span></span></div>`;
  return `<div class="row" title="${title}"><span>${label}</span><div class="bar"><i style="width:${pct.toFixed(1)}%"></i></div><span class="num">${pct.toFixed(1)}% L</span></div>`;
}
const pctTxt = (x?: number, digits = 2) => (x === undefined ? 'n/a' : `<span class="${x >= 0 ? 'pos' : 'neg'}">${x >= 0 ? '+' : ''}${(x * 100).toFixed(digits)}%</span>`);

function renderCrowd(s: CrowdSnapshot): void {
  const regime = s.regime1h ? s.regime1h.replace('-', ' ') : 'n/a';
  $('crowd').innerHTML =
    bar('Crowd (all accts)', s.crowdLongPct, 'Binance global long/short account ratio — retail-dominated') +
    bar('Bybit (all accts)', s.bybitLongPct, 'Bybit account ratio, 1h') +
    bar('Top traders (accts)', s.topAccountLongPct, 'Top 20% of accounts by margin balance') +
    bar('Top traders (size)', s.topPositionLongPct, 'Top traders weighted by position size — large-player proxy') +
    `<table>
      <tr><td>Large − crowd</td><td>${s.smartMinusCrowd === undefined ? 'n/a' : `<span class="${s.smartMinusCrowd >= 0 ? 'pos' : 'neg'}">${s.smartMinusCrowd.toFixed(1)} pts</span>`}</td></tr>
      <tr><td>Open interest</td><td>${s.openInterest?.toLocaleString(undefined, { maximumFractionDigits: 0 }) ?? 'n/a'} · 1h ${pctTxt(s.oiChange1h)} · 4h ${pctTxt(s.oiChange4h)}</td></tr>
      <tr><td>OI regime (1h)</td><td>${regime} (price ${pctTxt(s.priceChange1h)})</td></tr>
      <tr><td>Funding</td><td>${s.fundingRate === undefined ? 'n/a' : `${(s.fundingRate * 100).toFixed(4)}% · ${s.fundingAnnualPct!.toFixed(1)}%/yr`}</td></tr>
      <tr><td>Taker buy/sell 5m</td><td>${s.takerBuySell5m?.toFixed(2) ?? 'n/a'}</td></tr>
    </table>
    <ul>${s.notes.map((n) => `<li>${escapeHtml(n)}</li>`).join('')}</ul>` +
    (s.errors.length ? `<div class="muted">Unavailable: ${escapeHtml(s.errors.join('; '))}</div>` : '') +
    `<div class="muted">Updated ${new Date(s.at).toLocaleTimeString()} · refreshes every 60 s</div>`;
}

let cotRows: CotRow[] = [];
$('cotFile').addEventListener('change', async (e) => {
  const f = (e.target as HTMLInputElement).files?.[0];
  if (!f) return;
  try {
    cotRows = parseCot(await f.text());
    const markets = cotMarkets(cotRows);
    const sel = $<HTMLSelectElement>('cotMarket');
    sel.innerHTML = markets.map((m) => `<option>${escapeHtml(m)}</option>`).join('');
    sel.value = markets.find((m) => /NASDAQ.*MINI|NASDAQ-100/i.test(m)) ?? markets[0];
    renderCot();
  } catch (err) {
    $('cot').textContent = String(err);
  }
});
$('cotMarket').addEventListener('change', renderCot);

function renderCot(): void {
  const s = summarizeCot(cotRows, $<HTMLSelectElement>('cotMarket').value);
  if (!s) return;
  const num0 = (v: number) => `<span class="${v >= 0 ? 'pos' : 'neg'}">${Math.round(v).toLocaleString()}</span>`;
  $('cot').className = 'crowd';
  $('cot').innerHTML =
    `<div class="muted">${escapeHtml(String(s.report))} report · week of ${escapeHtml(String(s.date))}</div>
    <table><tr><th>Group</th><th>Net</th><th>Δ wk</th><th>%OI</th><th>COT idx</th></tr>
    ${s.stats
      .map((g) => `<tr><td>${GROUP_LABEL[g.group]}</td><td>${num0(g.net)}</td><td>${num0(g.weeklyChange)}</td><td>${g.netPctOi.toFixed(1)}</td><td>${Math.round(g.cotIndex)}</td></tr>`)
      .join('')}</table>
    <ul>${s.notes.map((n) => `<li>${escapeHtml(n)}</li>`).join('')}</ul>`;
}

function renderLiquidations(): void {
  if (!app.cfg.positioningSymbol) {
    $('liqSummary').textContent = 'Crypto feeds only.';
    return;
  }
  const t = app.liquidationTotals();
  const recent = app.liquidations.slice(-6).reverse();
  $('liqSummary').innerHTML =
    `<div>Longs flushed <b class="neg">${fmtUsd(t.longs)}</b> · Shorts squeezed <b class="pos">${fmtUsd(t.shorts)}</b></div>` +
    (recent.length
      ? `<table>${recent
          .map((l) => `<tr><td>${new Date(l.ts).toLocaleTimeString()}</td><td class="${l.liquidated === 'longs' ? 'neg' : 'pos'}">${l.liquidated}</td><td>${fmt(l.price)}</td><td>${fmtUsd(l.usd)}</td></tr>`)
          .join('')}</table>`
      : '<div class="muted">No liquidations yet for this symbol.</div>');
}
for (const el of document.querySelectorAll('.views input, .views select'))
  el.addEventListener('change', () => {
    chart.opts = readViewOpts();
    app.dirty = true;
  });

app.onEvent((e) => {
  const li = document.createElement('li');
  li.className = e.level;
  // The log's clock follows the chart's time zone (your computer's unless changed at the time axis).
  const lt = localTime(e.ts, chartTz(chart.displayTz));
  const t = document.createElement('time');
  t.textContent = `${String(Math.floor(lt.minutes / 60)).padStart(2, '0')}:${String(lt.minutes % 60).padStart(2, '0')}`;
  li.append(t, e.text);
  const log = $('log');
  log.prepend(li);
  while (log.childElementCount > 200) log.lastElementChild?.remove();
});

// ── Render loop: draw only when data changed, stats at 4 Hz ────────────────
let lastStats = 0;
let lastCount = 0;
let rate = 0;
let frameErrors = 0;
function frame(now: number): void {
  // Schedule the next frame first: one panel throwing must never freeze every view for the rest of the session.
  requestAnimationFrame(frame);
  try {
    drawFrame(now);
  } catch (e) {
    if (frameErrors++ < 5) console.error('render frame failed', e);
  }
}
/** Market-data redraws are capped (~30 fps); interaction and settings redraw on the next frame. */
const DATA_FRAME_MS = 33;
let lastDraw = 0;
function drawFrame(now: number): void {
  if (app.dirty || (app.dataDirty && now - lastDraw >= DATA_FRAME_MS)) {
    app.dirty = false;
    app.dataDirty = false;
    lastDraw = now;
    chart.render(app);
    if (surfaceOn) {
      if (app.heatmap && app.grid) surface?.render(app.heatmap, app.grid, { rowsEachSide: 60, columns: 240 });
    } else if (app.feed instanceof AggregateFeed) mbView.render(app.feed.multibook(), app.feed.venues());
    else dom.render(app);
  }
  multi.render(chart.opts);
  if (app.tape) {
    if (!$('tapeTab').hidden) {
      app.tape.flushIfIdle(app.lastTrade?.ts ?? now);
      tsView.render(app.tape);
      dsView.render(app.depthSales, app.lastTrade?.ts);
    }
    if (!$('vistaTab').hidden) {
      avView.render(app.vista, app.lastTrade?.ts);
      ltView.render(app.liquidity, app.lastTrade?.ts);
    }
  }
  if (now - lastStats > 250) {
    rate = ((app.tradeCount - lastCount) * 1000) / (now - lastStats || 1);
    lastCount = app.tradeCount;
    lastStats = now;
    renderStats();
  }
}

function renderStats(): void {
  const st = $('status');
  // Badge: ● SYMBOL STATE — one short word per state; hover shows the full detail.
  const state = String(app.status.state);
  const word = ({ live: 'LIVE', connecting: 'CONNECTING', reconnecting: 'RECONNECTING', stopped: 'OFFLINE', idle: 'OFFLINE', error: 'ERROR', closed: 'CLOSED', replay: 'REPLAY' } as Record<string, string>)[state] ?? state.toUpperCase();
  const raw = app.feed?.symbol ?? '';
  // DEX pool: the coin name ("BONK / SOL"), not the pool address.
  const sym = (raw && app.feed?.name.startsWith('DEX pool') && dexPoolName(raw)) || raw;
  const html = `<i class="sb-dot"></i>${sym ? `<b class="sb-sym">${sym.replace(/[&<>"']/g, '')}</b>` : ''}<span class="sb-state">${word}</span>`;
  const full = `${app.feed?.name ?? '—'} · ${state}${app.status.detail ? ` (${app.status.detail})` : ''}`;
  if (st.innerHTML !== html) st.innerHTML = html;
  if (st.title !== full) st.title = full;
  st.className = `status sbadge ${state === 'live' ? 'live' : state === 'error' ? 'error' : state === 'closed' ? 'closed' : state === 'connecting' || state === 'reconnecting' ? 'pending' : 'off'}`;
  if (!app.strategy) return;
  if (!$('positioningTab').hidden) renderLiquidations();
  const s = app.strategy;
  const pos = app.broker.position;
  const leg = s.leg;
  const rows: Array<[string, string]> = [
    ['Trades', `${app.tradeCount.toLocaleString()} (${Math.round(rate).toLocaleString()}/s)`],
    ['Last', app.lastTrade ? fmt(app.lastTrade.price) : '—'],
    ['Render', `${chart.lastRenderMs.toFixed(1)} ms`],
    ['Bias / phase', `${s.bias} / ${s.phase}`],
    ['Leg', leg ? `${leg.dir} ${fmt(leg.low)}→${fmt(leg.high)} ${leg.invalidated ? '✖' : leg.valid ? '✔' : '⛔ ' + leg.reasons[0]}` : '—'],
    ['Prior value', s.prevVA ? `${fmt(s.prevVA.val)}–${fmt(s.prevVA.vah)}` : '—'],
    ['Position', pos ? `${pos.side} ${pos.qty} @ ${fmt(pos.entry)} SL ${fmt(pos.stop)}` : 'flat'],
    ['Session P&L', app.risk.sessionPnl.toFixed(2)],
    ['Risk gate', app.risk.blocked() ?? 'open'],
  ];
  $('stats').innerHTML = rows.map(([k, v]) => `<dt>${escapeHtml(String(k))}</dt><dd title="${escapeHtml(v)}">${escapeHtml(v)}</dd>`).join('');
}

function escapeHtml(s: string): string {
  return s.replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' })[c]!);
}

window.addEventListener('resize', () => {
  app.dirty = true;
  multi.markDirty();
});
applyFeedPreset('synthetic');
requestAnimationFrame(frame);

// ── Tools → "Test all feeds": run every checkable feed in parallel and tabulate the verdicts ──
let feedTestRunning = false;
$('feedTest').addEventListener('click', async () => {
  // One run opens a socket per feed: a second click while it runs would double every connection.
  if (feedTestRunning) return;
  feedTestRunning = true;
  try {
    await runFeedTest();
  } finally {
    feedTestRunning = false;
  }
});
async function runFeedTest(): Promise<void> {
  const out = $('feedHealth');
  out.className = 'crowd';
  out.textContent = 'Testing…';
  const entries = FEED_CATALOG.filter((e) => e.checkable);
  const results = await Promise.all(
    entries.map(async (e) => {
      const feed = makeFeedFor(e.kind, '');
      if (!feed) return { e, verdict: 'NEEDS KEY', rate: '', note: e.needsKey ? 'enter the API key in Home → Data feed' : '' };
      const h = await checkFeed(feed, 10_000, { hosts: e.hosts, anyHost: e.anyHost });
      return { e, verdict: h.verdict, rate: `${h.tradesPerSec.toFixed(1)}/s`, note: h.errors[0] ?? h.note ?? '' };
    }),
  );
  const cls = (v: string) => (v === 'OK' ? 'pos' : v === 'NEEDS KEY' ? 'muted' : 'neg');
  out.innerHTML = `<table><tr><th>Feed</th><th>Status</th><th>Trades</th></tr>${results
    .map((r) => `<tr title="${r.note.replace(/&/g, '&amp;').replace(/"/g, '&quot;').replace(/</g, '&lt;')}"><td>${escapeHtml(String(r.e.label))}</td><td class="${cls(r.verdict)}">${r.verdict}</td><td>${r.rate}</td></tr>`)
    .join('')}</table><div class="muted">Hover a row for details. Blocked = this network cannot reach the exchange.</div>`;
}

// ── Feed reachability: flag venues this network cannot reach (DNS/ISP blocks) ──
const BLOCKED_SUFFIX = ' — blocked on this network';
/** Preference order when the selected feed turns out to be unreachable. */
const REACHABLE_PREFERENCE = ['bybit', 'okx', 'deribit', 'hyperliquid', 'bitstamp', 'coinbase', 'bitget', 'kraken', 'binance', 'bitfinex', 'phemex', 'whitebit', 'deriv', 'weltrade'];

async function markBlockedFeeds(): Promise<void> {
  const sel = $<HTMLSelectElement>('feed');
  const results = await Promise.all(FEED_CATALOG.filter((e) => e.hosts.length).map((e) => probeKind(e.kind, 6000)));
  for (const r of results) if (!r.reachable) blockedFeeds.add(r.kind);
  for (const opt of Array.from(sel.options)) {
    const r = results.find((x) => x.kind === opt.value);
    if (!r) continue;
    const base = opt.text.replace(BLOCKED_SUFFIX, '');
    opt.text = blockedFeeds.has(opt.value) ? base + BLOCKED_SUFFIX : base;
    opt.title = blockedFeeds.has(opt.value)
      ? `Unreachable from this network: ${r.probes.filter((p) => !p.ok).map((p) => p.host).join(', ')}`
      : '';
  }
  // Default to a reachable feed if the current choice is blocked and nothing is running yet.
  if (blockedFeeds.has(sel.value) && !app.feed) {
    const next = REACHABLE_PREFERENCE.find((k) => !blockedFeeds.has(k) && sel.querySelector(`option[value="${k}"]`)) ?? 'synthetic';
    sel.value = next;
    applyFeedPreset(next);
  }
  window.dispatchEvent(new Event('trademax:feeds-checked'));
}

/** Maps a Binance-format symbol (BTCUSDT) onto the first reachable venue's own format. */
function venueForBinanceSymbol(sym: string): { kind: string; symbol: string } {
  const base = sym.toUpperCase().replace(/(USDT|USDC)$/, '');
  const options: Array<[string, string]> = [
    ['binance', sym],
    ['bybit', sym],
    ['bitget', sym],
    ['okx', `${base}-USDT-SWAP`],
    ['hyperliquid', base],
    ['bitstamp', `${base.toLowerCase()}usd`],
  ];
  const hit = options.find(([k]) => !blockedFeeds.has(k));
  return hit ? { kind: hit[0], symbol: hit[1] } : { kind: 'binance', symbol: sym };
}
void markBlockedFeeds();
// Tools → Network (Secure DNS) asks for a fresh check after the DNS setting changes.
window.addEventListener('trademax:recheck-feeds', () => {
  blockedFeeds.clear();
  void markBlockedFeeds();
});

// Indicator library, dialog, sub-panes and custom uploads (last, so its overlay chains after everything else).
// TradeSaber indicator pack (registers into the indicator library before the indicators UI reads it).
import './indicators/tradeSaber';
// ICT / SMC indicators (OTE zone).
import './indicators/ictPack';
import './indicators/bayesSession';
import './indicators/reversalPack';
import './indicators/reversalTrade';
import './indicators/platformPack';
import './indicators/communityPack';
import './indicators/flowCast';
import './indicators/positionsProfile';
import './indicators/communityStrategies';
const indicatorsHandle = mountIndicators({ app, chart });
import { mountSidePanelLayout } from './ui/sidePanelLayout';
mountSidePanelLayout({ markDirty: () => (app.dirty = true) });

import { mountOrderflowSuite } from './ui/orderflowSuiteMount';
mountOrderflowSuite({ app, chart });
import { mountMarketplaceSuite } from './ui/marketplaceSuiteMount';
mountMarketplaceSuite({ app, chart });
import { mountRibbonDropdowns } from './ui/ribbonDropdowns';
lazyMounts.push(afterCore(import('./ui/quantLabMount')).then((m) => m.mountQuantLab({ app })));
lazyMounts.push(afterCore(import('./ui/arbDeskMount')).then((m) => m.mountArbDesk({ app })));
import { mountMiniScreens } from './ui/miniScreens';
mountMiniScreens({ app });
// Home → Connection (status light, Connections mini screen, Recent ▾, Auto-connect) + Panels.
lazyMounts.push(afterCore(import('./ui/connectionsHubMount')).then((m) => m.mountConnectionsHub({ app, indicators: indicatorsHandle.manager })));
lazyMount(() => import('./ui/feedBridgesMount'), (m) => m.mountFeedBridges({ app, feedKind: () => $<HTMLSelectElement>('feed').value, symbol: () => val('symbol') }));
lazyMount(() => import('./ui/bridgeSetupMount'), (m) => m.mountBridgeSetup({ app, feedKind: () => $<HTMLSelectElement>('feed').value }));
lazyMounts.push(afterCore(import('./ui/vendorConnectionsMount')).then((m) => m.mountVendorConnections()));
lazyMount(() => import('./ui/tvSignalsMount'), (m) => m.mountTvSignals({ app }));
lazyMount(() => import('./ui/liveTradingMount'), (m) => m.mountLiveTrading({ app }));
// Trade ribbon → Send orders to (Paper / MetaTrader 5 / Deriv) + Go LIVE mini screen.
lazyMount(() => import('./ui/tradeRouteMount'), (m) => m.mountTradeRoute({ app }));
// Indicators & Strategies → Reversal scan (after mountMiniScreens: it registers a mini window).
lazyMounts.push(afterCore(import('./ui/reversalScanMount')).then((m) => m.mountReversalScan({ app })));
// Indicators & Strategies → 🎛 Optimizer: statistical / ML parameter search for one strategy, with overfitting checks.
lazyMounts.push(afterCore(import('./ui/paramOptimizerMount')).then((m) => m.mountParamOptimizer({ app })));
// File → Account: Petronous SSO user + Sign out (desktop app).
import { mountSsoAccount } from './ui/ssoAccountMount';
mountSsoAccount();
import { mountNetwork } from './ui/networkMount';
mountNetwork();
import { mountSetupMonitor } from './ui/setupMonitorMount';
const setupsHandle = mountSetupMonitor({ app, chart });
// Tools → Notifications: Telegram / WhatsApp with the chart image and trade plan (strategy + feed multi-select).
import { mountNotify } from './ui/notifyMount';
mountNotify({ app, chart, setups: setupsHandle });
// Tools → Strategies: every setup strategy in one dropdown, drawn on the chart when enabled.
lazyMount(() => import('./ui/strategiesToolsMount'), (m) => m.mountStrategiesTools({ setups: setupsHandle }));
// Trade → Verified strategies (70 %+ in the backtest study) + 'Verified only' gate for signals, trades and LIVE AUTO.
lazyMount(() => import('./ui/verifiedStrategiesMount'), (m) => m.mountVerifiedStrategies({ app, setups: setupsHandle }));
// Trade → Forex / Crypto / Gold / Stocks / Indices / Synthetics / Commodities & Metals: setups that passed the 70 % study on each class's real data.
lazyMount(() => import('./ui/quantCategoriesMount'), (m) => m.mountQuantCategories({ app, setups: setupsHandle }));
lazyMount(() => import('./ui/liveStrategyMount'), (m) => m.mountLiveStrategy({ app }));
lazyMount(() => import('./ui/creamerMount'), (m) => m.mountCreamer({ app, chart }));
// Development-only handle for driving the app from the console (stripped from production builds).
if (import.meta.env.DEV) (window as unknown as { __tm?: unknown }).__tm = { app, chart, indicators: indicatorsHandle, drawings: drawingHandle.tools };

import { mountHvnProfile } from './ui/hvnProfileMount';
import { mountFlowCast } from './ui/flowCastMount';
import { mountPositionsChartType } from './ui/positionsMount';
import { mountPanelDrag } from './ui/panelDrag';
mountHvnProfile({ app, chart });
import { mountPulseV2 } from './ui/pulseV2Mount';
mountPulseV2({ app, chart });
lazyMount(() => import('./ui/xrayMount'), (m) => m.mountXRay({ app, chart }));
lazyMount(() => import('./ui/printProMount'), (m) => m.mountPrintPro({ app, chart }));
lazyMount(() => import('./ui/vpSuiteMount'), (m) => m.mountVpSuite({ app, chart }));

// Indicators → Reversal engines → Pressure flip (Candle Pressure Flip engine on the chart).
lazyMount(() => import('./ui/pressureFlipMount'), (m) => m.mountPressureFlip({ app, chart }));
lazyMount(() => import('./ui/tmStructureMount'), (m) => m.mountTmStructure({ app, chart }));
lazyMount(() => import('./ui/stopsTrackerMount'), (m) => m.mountStopsTracker({ app, chart, startFeed }));

import { mountProfilePack } from './ui/profilePackMount';
mountProfilePack({ app, chart });

import { mountFlowPack } from './ui/flowPackMount';
mountFlowPack({ app, chart });
// Indicators → Trade manager ▾ (and Trade → Trade manager): the professional trade calculator. Before the dropdowns fold the group.
lazyMount(() => import('./ui/tradeCalcMount'), (m) => m.mountTradeCalc({ app, chart }));
lazyMounts.push(afterCore(import('./ui/propCalcMount')).then((m) => m.mountPropCalc({ app })));
// Sim trades ribbon tab: quick-scalp simulator ($ SL / $ TP → prices, auto-closes at TP / SL; paper only).
lazyMounts.push(afterCore(import('./ui/simTradesMount')).then((m) => m.mountSimTrades({ app, chart })));
// Indicators → Institutional ▾: ⚛ Quantum Flow (tape-as-signal microstructure suite + self-learning forecasts).
import { mountQuantumFlow } from './ui/quantumFlowMount';
const quantumFlow = mountQuantumFlow({ app, chart });
// Indicators → Institutional ▾ → ⚛ Cross-exchange lead-lag window.
lazyMounts.push(afterCore(import('./ui/leadLagMount')).then((m) => m.mountLeadLag({ app })));
lazyMounts.push(afterCore(import('./ui/fxVenuesMount')).then((m) => m.mountFxVenues({ app })));
lazyMount(() => import('./ui/liquidityMapMount'), (m) => m.mountLiquidityMap({ app, chart }));
lazyMount(() => import('./ui/restingLiquidityMount'), (m) => m.mountRestingLiquidity({ app, chart }));
lazyMount(() => import('./ui/tapeBubblesMount'), (m) => m.mountTapeBubbles({ app, chart }));
lazyMount(() => import('./ui/trendCloudMount'), (m) => m.mountTrendCloud({ app, chart }));
lazyMount(() => import('./ui/stopsIcebergsPaneMount'), (m) => m.mountStopsIcebergsPane({ app, chart }));
lazyMount(() => import('./ui/rangeDetectorMount'), (m) => m.mountRangeDetector({ app, chart }));
lazyMount(() => import('./ui/reversalRadarMount'), (m) => m.mountReversalRadar({ app, chart }));
lazyMount(() => import('./ui/stopTrackerProMount'), (m) => m.mountStopTrackerPro({ app, chart }));
lazyMount(() => import('./ui/fairLiquidityMount'), (m) => m.mountFairLiquidity({ app, chart }));
lazyMount(() => import('./ui/heatmapSettingsMount'), (m) => m.mountHeatmapSettings({ app, chart }));
lazyMount(() => import('./ui/bookmapViewMount'), (m) => m.mountBookmapView({ app, chart }));
lazyMount(() => import('./ui/patternTraderMount'), (m) => m.mountPatternTrader({ app, chart }));
lazyMounts.push(afterCore(import('./ui/liquidityScanMount')).then((m) => m.mountLiquidityScan({ app })));
lazyMount(() => import('./ui/tmScannerMount'), (m) => m.mountTmScanners({ app, chart }));
lazyMount(() => import('./ui/drtMount'), (m) => m.mountDrt({ app, chart }));
lazyMount(() => import('./ui/drtHhLlMount'), (m) => m.mountDrtHhLl({ app, chart }));
lazyMount(() => import('./ui/drtPredictorMount'), (m) => m.mountDrtPredictor({ app, chart }));
import { mountRocSignalsButton } from './ui/rocSignalsButton';
mountRocSignalsButton({ app, indicators: indicatorsHandle.manager });
mountFlowCast({ app, chart, indicators: indicatorsHandle.manager });
mountPositionsChartType({ app, chart, indicators: indicatorsHandle.manager });
// Every dashboard / rule-checker panel drawn on the chart can be dragged (double-click puts it back).
mountPanelDrag($<HTMLCanvasElement>('chart'), () => {
  app.dirty = true;
});
// Double RSI (Pack 13): yellow RSI 14 = direction, red RSI 8 = timing — the pane + BUY / SELL with Entry / SL / TP.
lazyMount(() => import('./ui/doubleRsiMount'), (m) => m.mountDoubleRsi({ app, chart, indicators: indicatorsHandle.manager }));
lazyMount(() => import('./ui/optionTacticsMount'), (m) => m.mountOptionTactics({ app, chart }));
lazyMount(() => import('./ui/bookPatternsMount'), (m) => m.mountBookPatterns({ app, chart }));
lazyMounts.push(afterCore(import('./ui/toolScanMount')).then((m) => m.mountToolScan({ app })));
// RESEARCH: Global FX vol (CTVOL), HAR vol forecast, 151 Strategies + factor scan.
lazyMounts.push(afterCore(import('./ui/researchMount')).then((m) => m.mountResearch({ app, chart, indicators: indicatorsHandle.manager })));
// ALCHEMY: Trading Alchemy strategies manual + the Alchemist SMC e-book.
lazyMounts.push(afterCore(import('./ui/alchemyMount')).then((m) => m.mountAlchemy({ app, chart })));
// ICC (Trades By Sci): Indication → Correction → Continuation.
lazyMount(() => import('./ui/iccMount'), (m) => m.mountIcc({ app, chart }));
// Trading journal dashboard (Home / Trade → Journal, Ctrl+J): calendar, analytics, PDF / Excel export.
import { mountJournalDashboard } from './ui/journalDashboard';
mountJournalDashboard({ app, drawings: drawingHandle.tools });
// Built-in web browser (Home / Tools → Browser): docked over the chart area, ⧉ Pop out into its own window.
lazyMount(() => import('./ui/browserMount'), (m) => m.mountBrowser());
// Webcam for livestreaming (Home / Tools → Webcam): camera overlay, pop-out, recording. Off until turned on.
lazyMount(() => import('./ui/webcamMount'), (m) => m.mountWebcam());
// Live Studio (Home / Tools → Studio): scenes, layers, transitions, program output and recording.
lazyMount(() => import('./ui/studioMount'), (m) => m.mountStudio({ app }));
lazyMount(() => import('./ui/cdxMount'), (m) => m.mountCdx({ app, chart }));
lazyMount(() => import('./ui/cdxMageMount'), (m) => m.mountCdxMage({ app, chart }));
lazyMount(() => import('./ui/ofSniperHvnMount'), (m) => m.mountOfSniperHvn({ app, chart }));
lazyMount(() => import('./ui/atsSniperMount'), (m) => m.mountAtsSniper({ app, chart }));
lazyMount(() => import('./ui/qfScannerMount'), (m) => m.mountQfScanner({ app, chart }));
lazyMount(() => import('./ui/heavyAbsorptionMount'), (m) => m.mountHeavyAbsorption({ app, chart }));
lazyMount(() => import('./ui/orochiMount'), (m) => m.mountOrochi({ app, chart }));
lazyMount(() => import('./ui/crtBlueprintMount'), (m) => m.mountCrtBlueprint({ app, chart }));
lazyMount(() => import('./ui/crtCoreMount'), (m) => m.mountCrtCore({ app, chart }));
lazyMount(() => import('./ui/neuralKernelMount'), (m) => m.mountNeuralKernel({ app, chart }));
lazyMount(() => import('./ui/primeIndicatorMount'), (m) => m.mountPrimeIndicator({ app, chart }));
lazyMount(() => import('./ui/proScalperMount'), (m) => m.mountProScalper({ app, chart }));
lazyMount(() => import('./ui/structureOsMount'), (m) => m.mountStructureOs({ app, chart }));
lazyMount(() => import('./ui/structureEdgeMount'), (m) => m.mountStructureEdge({ app, chart }));
lazyMount(() => import('./ui/volumeDriftMount'), (m) => m.mountVolumeDrift({ app, chart }));
lazyMount(() => import('./ui/ifvgUltimateMount'), (m) => m.mountIfvgUltimate({ app, chart }));
lazyMount(() => import('./ui/quantOrbMount'), (m) => m.mountQuantOrb({ app, chart }));
lazyMount(() => import('./ui/orbBreakMount'), (m) => m.mountOrbBreaks({ app, chart }));
lazyMount(() => import('./ui/inflectionLadderMount'), (m) => m.mountInflectionLadder({ app, chart }));
lazyMount(() => import('./ui/orProfileMount'), (m) => m.mountOrProfile({ app, chart }));
lazyMount(() => import('./ui/flowProxyMount'), (m) => m.mountFlowProxy({ app, chart }));
lazyMount(() => import('./ui/auctionModelMount'), (m) => m.mountAuctionModel({ app, chart }));
lazyMount(() => import('./ui/profileMapMount'), (m) => m.mountProfileMap({ app, chart }));
lazyMount(() => import('./ui/amdModelMount'), (m) => m.mountAmdModel({ app, chart }));
lazyMount(() => import('./ui/unicornModelMount'), (m) => m.mountUnicornModel({ app, chart }));
lazyMount(() => import('./ui/smartBreakoutMount'), (m) => m.mountSmartBreakout({ app, chart }));
lazyMount(() => import('./ui/squeezeGateMount'), (m) => m.mountSqueezeGate({ app, chart }));
lazyMount(() => import('./ui/crtConfluenceMount'), (m) => m.mountCrtConfluence({ app, chart }));
lazyMount(() => import('./ui/crtGoldMount'), (m) => m.mountCrtGold({ app, chart }));
lazyMount(() => import('./ui/volRegimeMount'), (m) => m.mountVolRegime({ app, chart }));
lazyMount(() => import('./ui/wyckoffMount'), (m) => m.mountWyckoff({ app, chart }));
lazyMount(() => import('./ui/liquidityZonesMount'), (m) => m.mountLiquidityZones({ app, chart }));
lazyMount(() => import('./ui/obRetestMount'), (m) => m.mountObRetest({ app, chart }));
lazyMount(() => import('./ui/smartMoneyTrapMount'), (m) => m.mountSmartMoneyTrap({ app, chart }));
lazyMount(() => import('./ui/auctionPocMount'), (m) => m.mountAuctionPoc({ app, chart }));
lazyMount(() => import('./ui/absorptionZonesMount'), (m) => m.mountAbsorptionZones({ app, chart }));
lazyMount(() => import('./ui/ifvgScoreMount'), (m) => m.mountIfvgScore({ app, chart }));
lazyMount(() => import('./ui/trendCompassMount'), (m) => m.mountTrendCompass({ app, chart }));
lazyMount(() => import('./ui/oteStdDevMount'), (m) => m.mountOteStdDev({ app, chart }));
lazyMount(() => import('./ui/pctTradesMount'), (m) => m.mountPctTrades({ app, chart }));
lazyMount(() => import('./ui/swingStopMount'), (m) => m.mountSwingStops({ app, chart }));
lazyMount(() => import('./ui/vwapDeviationMount'), (m) => m.mountVwapDeviation({ app, chart }));
lazyMount(() => import('./ui/tradeAxisDolMount'), (m) => m.mountTradeAxisDol({ app, chart }));
lazyMount(() => import('./ui/dolScoringMount'), (m) => m.mountDolScoring({ app, chart }));
lazyMount(() => import('./ui/confluenceSuiteMount'), (m) => m.mountConfluenceSuite({ app, chart }));
lazyMount(() => import('./ui/precisionPulseMount'), (m) => m.mountPrecisionPulse({ app, chart }));
lazyMount(() => import('./ui/directionalDotsMount'), (m) => m.mountDirectionalDots({ app, chart }));
lazyMount(() => import('./ui/recoilMount'), (m) => m.mountRecoil({ app, chart }));
lazyMount(() => import('./ui/smcSuiteMount'), (m) => m.mountSmcSuite({ app, chart }));
lazyMount(() => import('./ui/smcSniperMount'), (m) => m.mountSmcSniper({ app, chart }));
lazyMount(() => import('./ui/forcesSignalsMount'), (m) => m.mountForcesSignals({ app, chart }));
lazyMount(() => import('./ui/forcesPanelMount'), (m) => m.mountForcesPanel({ app, chart }));
lazyMount(() => import('./ui/ibQuarterMount'), (m) => m.mountIbQuarter({ app, chart }));
lazyMount(() => import('./ui/supplyDemandMount'), (m) => m.mountSupplyDemand({ app, chart }));
lazyMount(() => import('./ui/oteSweepMount'), (m) => m.mountOteSweep({ app, chart }));
lazyMounts.push(afterCore(import('./ui/drtCdxScanMount')).then((m) => m.mountDrtCdxScan({ app })));
lazyMount(() => import('./ui/crtMount'), (m) => m.mountCrt({ app, chart }));
lazyMounts.push(afterCore(import('./ui/crtScanMount')).then((m) => m.mountCrtScan({ app })));
lazyMount(() => import('./ui/msnrMount'), (m) => m.mountMsnr({ app, chart }));
lazyMounts.push(afterCore(import('./ui/msnrScanMount')).then((m) => m.mountMsnrScan({ app })));
lazyMount(() => import('./ui/flipCalcMount'), (m) => m.mountFlipCalc({ app, chart }));
lazyMount(() => import('./ui/confEntryMount'), (m) => m.mountConfEntry({ app, chart }));
lazyMounts.push(afterCore(import('./ui/confEntryScanMount')).then((m) => m.mountConfEntryScan({ app })));
lazyMount(() => import('./ui/casperMount'), (m) => m.mountNyOrbFvg({ app, chart }));
import { mountOrb930 } from './ui/orb930Mount';
mountOrb930({ app, chart });
lazyMount(() => import('./ui/fiveStepOteMount'), (m) => m.mountFiveStepOte({ app, chart }));
lazyMount(() => import('./ui/sessionIfvgMount'), (m) => m.mountSessionIfvg({ app, chart }));
lazyMount(() => import('./ui/haDojiMount'), (m) => m.mountHaDoji({ app, chart }));
lazyMount(() => import('./ui/mtfMount'), (m) => m.mountMtf({ app, chart }));
lazyMount(() => import('./ui/kumoAiMount'), (m) => m.mountKumoAi({ app, chart, flow: () => quantumFlow.history() }));
lazyMount(() => import('./ui/kumoPlanMount'), (m) => m.mountKumoPlan({ app, chart }));
lazyMounts.push(afterCore(import('./ui/iccScanMount')).then((m) => m.mountIccScan({ app })));
lazyMount(() => import('./ui/sniperDemandMount'), (m) => m.mountSniperDemand({ app, chart }));
lazyMounts.push(afterCore(import('./ui/sniperDemandScanMount')).then((m) => m.mountSniperDemandScan({ app })));
lazyMount(() => import('./ui/spikeSniperMount'), (m) => m.mountSpikeSniper({ app, chart }));
lazyMounts.push(afterCore(import('./ui/spikeSniperScanMount')).then((m) => m.mountSpikeSniperScan({ app })));
lazyMount(() => import('./ui/engulfingBarMount'), (m) => m.mountEngulfingBar({ app, chart }));
lazyMount(() => import('./ui/ebpSuiteMount'), (m) => m.mountEbpSuite({ app, chart }));
lazyMounts.push(afterCore(import('./ui/engulfingBarScanMount')).then((m) => m.mountEngulfingBarScan({ app })));
lazyMount(() => import('./ui/sweepsIfvgMount'), (m) => m.mountSweepsIfvg({ app, chart }));
lazyMounts.push(afterCore(import('./ui/sweepsIfvgScanMount')).then((m) => m.mountSweepsIfvgScan({ app })));
lazyMount(() => import('./ui/keyLevelsMount'), (m) => m.mountKeyLevels({ app, chart }));
lazyMount(() => import('./ui/vwapProfileMount'), (m) => m.mountVwapProfile({ app, chart }));
lazyMount(() => import('./ui/ofModelsMount'), (m) => m.mountOfModels({ app, chart }));
lazyMounts.push(afterCore(import('./ui/ofModelsScanMount')).then((m) => m.mountOfModelsScan({ app })));
lazyMount(() => import('./ui/dolModelMount'), (m) => m.mountDolModel({ app, chart }));
// Indicators & Strategies → Gold XAG·DXY: gold from silver and the dollar index (intermarket composite + SMT).
lazyMounts.push(afterCore(import('./ui/goldIntermarketMount')).then((m) => m.mountGoldIntermarket({ app, chart })));
// Indicators / Option / Coin → Stat Arb: residual-reversion pairs (NQ ~ ES + ZN, Gold ~ DXY, Gold ~ Silver, crypto…).
lazyMounts.push(afterCore(import('./ui/statArbMount')).then((m) => m.mountStatArb({ app, chart })));
lazyMounts.push(afterCore(import('./ui/statSoloMount')).then((m) => m.mountStatSolo({ app, chart })));
// Stat Arb* / Stat Solo*: copies of the two with the extra models (regime switch, lead-lag, bands, ML filter, …).
lazyMounts.push(afterCore(import('./ui/statArbMount')).then((m) => m.mountStatArb({ app, chart }, { star: true })));
lazyMounts.push(afterCore(import('./ui/statSoloMount')).then((m) => m.mountStatSolo({ app, chart }, { star: true })));
// 🔎 Stat Scanner: Stat Arb (Pairs) and Stat Solo (Single asset) on many markets at once.
lazyMounts.push(afterCore(import('./ui/statScanMount')).then((m) => m.mountStatScan({ app })));
lazyMounts.push(afterCore(import('./ui/statScanMount')).then((m) => m.mountStatScan({ app }, { star: true })));
// Trade tab → Rally Plan: Stat Arb's Gold 30m BREAKOUT traded on 1m with a staged pyramid (simulated, with backtest).
lazyMounts.push(afterCore(import('./ui/rallyPlanMount')).then((m) => m.mountRallyPlan({ app, chart })));
// Trade tab → Vest Pass: Vest Capital evaluation planner, live rule guard and one signal sized for all accounts (same side).
lazyMounts.push(afterCore(import('./ui/vestPassMount')).then((m) => m.mountVestPass({ app })));
lazyMounts.push(afterCore(import('./ui/brokerHedgeMount')).then((m) => m.mountBrokerHedge({ app })));
lazyMount(() => import('./ui/szsModelMount'), (m) => m.mountSzsModel({ app, chart }));
lazyMount(() => import('./ui/clcModelMount'), (m) => m.mountClcModel({ app, chart }));
lazyMount(() => import('./ui/driftVwapMount'), (m) => m.mountDriftVwap({ app, chart }));
lazyMount(() => import('./ui/amtGradeMount'), (m) => m.mountAmtGrade({ app, chart }));
lazyMount(() => import('./ui/hurstRotationMount'), (m) => m.mountHurstRotation({ app, chart }));
lazyMount(() => import('./ui/pbdRangesMount'), (m) => m.mountPbdRanges({ app, chart }));
import { mountStepNr4 } from './ui/stepNr4Mount';
lazyMount(() => import('./ui/reopenScalpMount'), (m) => m.mountReopenScalp({ app, chart }));
mountStepNr4({ app, chart });
lazyMount(() => import('./ui/ofFibEntryMount'), (m) => m.mountOfFib({ app, chart }));
lazyMount(() => import('./ui/dayCycleMount'), (m) => m.mountDayCycle({ app, chart }));
// Multi-asset alert scanners for Key Levels / VWAP + VP / AMD Cycle and the signal strategies (after their buttons exist).
lazyMount(() => import('./ui/moreScansMount'), (m) => m.mountKeyLevelsScan({ app }));
lazyMount(() => import('./ui/moreScansMount'), (m) => m.mountVwapProfileScan({ app }));
lazyMount(() => import('./ui/moreScansMount'), (m) => m.mountDayCycleScan({ app }));
lazyMount(() => import('./ui/moreScansMount'), (m) => m.mountSzsScan({ app }));
lazyMount(() => import('./ui/moreScansMount'), (m) => m.mountClcScan({ app }));
lazyMount(() => import('./ui/moreScansMount'), (m) => m.mountDriftVwapScan({ app }));
lazyMount(() => import('./ui/moreScansMount'), (m) => m.mountDolScan({ app }));
lazyMount(() => import('./ui/moreScansMount'), (m) => m.mountAmtGradeScan({ app }));
lazyMount(() => import('./ui/moreScansMount'), (m) => m.mountHurstRotationScan({ app }));
lazyMount(() => import('./ui/moreScansMount'), (m) => m.mountPbdRangesScan({ app }));
lazyMount(() => import('./ui/moreScansMount'), (m) => m.mountReopenScalpScan({ app }));
lazyMount(() => import('./ui/moreScansMount'), (m) => m.mountStepNr4Scan({ app }));
lazyMount(() => import('./ui/moreScansMount'), (m) => m.mountOfFibScan({ app }));
lazyMounts.push(Promise.allSettled([...lazyMounts]).then(() => import('./ui/signalScansMount')).then((m) => m.mountSignalScans({ app })));
lazyMounts.push(Promise.allSettled([...lazyMounts]).then(() => import('./ui/toolkitScansMount')).then((m) => m.mountToolkitScans({ app })));
lazyMounts.push(Promise.allSettled([...lazyMounts]).then(() => import('./ui/platformScanMount')).then((m) => m.mountPlatformScan({ app, manager: indicatorsHandle.manager })));
lazyMounts.push(Promise.allSettled([...lazyMounts]).then(() => import('./ui/communityScanMount')).then((m) => m.mountCommunityScan({ app, manager: indicatorsHandle.manager })));
lazyMount(() => import('./ui/crtIrlMount'), (m) => m.mountCrtIrl({ app, chart }));
lazyMount(() => import('./ui/poiCisdMount'), (m) => m.mountPoiCisd({ app, chart }));
lazyMount(() => import('./ui/boeMount'), (m) => m.mountBoe({ app, chart }));
lazyMount(() => import('./ui/crtLocMount'), (m) => m.mountCrtLoc({ app, chart }));
lazyMount(() => import('./ui/amdFractalMount'), (m) => m.mountAmdFractal({ app, chart }));
lazyMounts.push(
  afterCore(import('./ui/indicatorScanMount')).then((m) => {
    m.mountCrtIrlScan({ app });
    m.mountPoiCisdScan({ app });
    m.mountBoeScan({ app });
    m.mountCrtLocScan({ app });
    m.mountAmdFractalScan({ app });
  }),
);
// ERL/IRL versions of the indicators (loads every engine through its adapter, so it is lazy).
lazyMounts.push(afterCore(import('./ui/erlIrlMount')).then((m) => m.mountErlIrl({ app, chart })));
// Report ribbon tab: multi-market backtests with an account, KPIs, comparisons and drill-down.
lazyMounts.push(afterCore(import('./ui/reportMount')).then((m) => m.mountReport({ app })));
lazyMounts.push(afterCore(import('./ui/tradmaxMount')).then((m) => m.mountTradmax({ app, chart })));
lazyMounts.push(afterCore(import('./ui/newsMount')).then((m) => m.mountNews({ app, chart })));
lazyMounts.push(afterCore(import('./ui/statsMount')).then((m) => m.mountStats({ app, chart })));
lazyMounts.push(afterCore(import('./ui/flowGlobe')).then((m) => m.mountFlowGlobe()));
// Coin ribbon tab: DEX / meme-coin scanner with anti-honeypot deep scan, contract code review and screening scores.
lazyMounts.push(afterCore(import('./ui/coinMount')).then((m) => m.mountCoin()));
// Coin tab satellite windows: explorer scans, pump analysis + LP, paper wallet + sell test, whale tracker, real-wallet trading, journal.
lazyMounts.push(afterCore(import('./ui/coinExplorerMount')).then((m) => m.mountCoinExplorer()));
lazyMounts.push(afterCore(import('./ui/coinPumpMount')).then((m) => m.mountCoinPump()));
lazyMounts.push(afterCore(import('./ui/coinPaperMount')).then((m) => m.mountCoinPaper()));
lazyMounts.push(afterCore(import('./ui/coinWhaleMount')).then((m) => m.mountCoinWhales()));
lazyMounts.push(afterCore(import('./ui/coinTradeMount')).then((m) => m.mountCoinTrade()));
lazyMounts.push(afterCore(import('./ui/coinExtrasMount')).then((m) => m.mountCoinExtras()));
lazyMounts.push(afterCore(import('./ui/coinJournalMount')).then((m) => m.mountCoinJournal()));
lazyMounts.push(afterCore(import('./ui/coinAutoEntryMount')).then((m) => m.mountCoinAutoEntry()));
lazyMounts.push(afterCore(import('./ui/coinForensicsMount')).then((m) => m.mountCoinForensics()));
// Option tab: US listed options (chain, builder, finder, volatility, GEX, paper positions).
lazyMounts.push(afterCore(import('./ui/optionsMount')).then((m) => m.mountOptions({ app, chart })));
lazyMounts.push(afterCore(import('./ui/coinGlobeMount')).then((m) => m.mountCoinGlobe()));
// Coin → Chart: candlestick window for any token (EMA / VWAP / RSI, live swaps, entry + exit plan, open on the main chart).
lazyMounts.push(afterCore(import('./ui/coinChartMount')).then((m) => m.mountCoinChart()));
// Coin → Pipeline: auto pipeline (find → safety → analysis → trade → monitor); Coin → Radar: early pumps, P(≥2×) predictions, model accuracy.
lazyMounts.push(afterCore(import('./ui/coinPipelineMount')).then((m) => m.mountCoinPipeline()));
lazyMounts.push(afterCore(import('./ui/coinRadarMount')).then((m) => m.mountCoinRadar()));
// Coin → Risk desk: VaR / ES, component VaR, liquidity-adjusted VaR, stress and limits on the paper wallet.
lazyMounts.push(afterCore(import('./ui/coinRiskMount')).then((m) => m.mountCoinRisk()));
// Coin → Perps: Hyperliquid perp markets with eligibility checks + trading on the user's own account (testnet default).
lazyMounts.push(afterCore(import('./ui/coinPerpsMount')).then((m) => m.mountCoinPerps()));
void import('./ui/tabPopout').then((m) => m.mountTabPopout());
// Tools → Options levels: IV walls, gamma ceiling / floor, OI walls (Deribit BTC / ETH; stocks / ETFs via OpenBB).
lazyMounts.push(afterCore(import('./ui/ivWallsMount')).then((m) => m.mountIvWalls({ app, chart })));
// Tools → Risk: volatility, VaR, drawdown, beta, correlation and volatility sizing (GS Quant sidecar).
lazyMounts.push(afterCore(import('./ui/riskMount')).then((m) => m.mountRisk({ app })));
// IDE ribbon tab: code, test, debug and chart your own scripts; lessons, app tours and Kumo AI.
lazyMounts.push(afterCore(import('./ui/ideMount')).then((m) => m.mountIde({ app, chart })));

// Indicator templates (after every module that registers a template part; its ribbon group stays plain).
import { mountTemplates } from './ui/templatesMount';
const templatesHandle = mountTemplates({ app, chart, indicators: indicatorsHandle });

// View ribbon → Chart clarity: density, Clean chart, Hide overlays (H), Info panels.
import { clearChartAll, mountChartViewControls } from './ui/chartViewControls';
mountChartViewControls({ app, chart, templates: templatesHandle, drawings: drawingHandle.tools });

// Last: collapse every Indicators-ribbon group (including ones added by the mounts above) into dropdowns.
import { mountCommandIcons } from './ui/commandIcons';
import { mountRibbonOrganize } from './ui/ribbonOrganize';
import { mountRibbonCategories } from './ui/ribbonCategories';
import { mountTimeframeBadges } from './ui/timeframeBadges';
import { mountPopupDrag } from './ui/popupDrag';
import { bootProgress, endBoot, mountLoadingFx } from './ui/loadingFx';
import { installIcons } from './ui/icons';
import { mountRibbonFit } from './ui/ribbonFit';
import { mountRibbonDock } from './ui/ribbonDock';
// Animated boot screen (index.html #tmBoot): its bar follows these parts; the app shows once the ribbon is built.
void mountChain.then(coreReady);
bootProgress(lazyMounts);
mountLoadingFx();
void Promise.allSettled(lazyMounts).then(() => {
  mountRibbonDropdowns();
  // Chart ribbon: chart type, profile, zoom and snapshot stay as buttons; the settings groups become dropdowns.
  mountRibbonDropdowns('[data-rpane="chartR"]', { keep: ['Chart type', 'Profile', 'Navigate', 'Snapshot'], caption: 'Chart settings', plain: true });
  // Command icons — monochrome line icons (after the dropdowns so menu items are covered too).
  // One Indicators & Strategies tab: moves every indicator / level / signal / strategy group into named groups.
  mountRibbonOrganize();
  // Then arrange it by category: Analysis (order flow, liquidity, profile, structure, quant), Trading models, Risk.
  mountRibbonCategories();
  lazyMount(() => import('./ui/adminUsersMount'), (m) => m.mountAdminUsers());
  mountPopupDrag();
  // The hidden indicator values window; its Settings button joins the organised Indicators group.
  mountIndicatorSettings({ app });
  mountCommandIcons();
  // Monochrome line icons instead of colour emoji everywhere else (DOM and canvas text).
  installIcons();
  // Animated badges: the chart timeframe each indicator and strategy is meant for.
  mountTimeframeBadges();
  // Last: no horizontal scrolling — groups that do not fit move into a "⋯ More" panel at the end of each tab.
  // The ribbon moves like a side bar: dock it on any side or float it; drag tabs and groups to reorder them.
  mountRibbonDock();
  mountRibbonFit();
}).finally(endBoot);
// A brand-new install starts with a clean chart: candles only — no indicators, overlays, analysis layers or drawings.
// After every panel has mounted: one that loads later could otherwise switch its layer back on.
if (FRESH_INSTALL) void Promise.allSettled(lazyMounts).then(() => {
  // The calculators' levels only draw while their window is open: keep their "show on chart" default.
  clearChartAll({ app, chart, templates: templatesHandle, drawings: drawingHandle.tools }, { drawings: false, skipLayers: ['trade-calc', 'flip-calc'] });
  try {
    localStorage.setItem('trademax.firstRun.v1', String(Date.now()));
  } catch {
    /* storage unavailable */
  }
});
// Command palette (Ctrl+K or /): every command, panel, indicator, feed, timeframe, or a typed symbol.
import { mountCommandPalette } from './ui/commandPalette';
mountCommandPalette({ app, indicators: indicatorsHandle.manager });

// Data-quality badges on the indicator menus (real / estimated / not meaningful for the current feed).
import { mountDataQuality } from './ui/dataQuality';
mountDataQuality({ app });

// A chart window opened from a pane (⧉) or with this chart's feed: start that feed (before auto-connect, which only
// runs while no feed is set).
{
  const q = new URLSearchParams(location.search);
  const kind = q.get('kind') ?? '';
  const feedSel = $<HTMLSelectElement>('feed');
  if (kind && [...feedSel.options].some((o) => o.value === kind)) {
    feedSel.value = kind;
    feedSel.dispatchEvent(new Event('change', { bubbles: true }));
    const sym = q.get('symbol') ?? '';
    if (sym) {
      $<HTMLInputElement>('symbol').value = sym;
      $('symbol').dispatchEvent(new Event('change', { bubbles: true }));
    }
    const tfSel = $<HTMLSelectElement>('tf');
    const tf = q.get('tf') ?? '';
    if (tf && [...tfSel.options].some((o) => o.value === tf)) {
      tfSel.value = tf;
      tfSel.dispatchEvent(new Event('change', { bubbles: true }));
    }
    setTimeout(() => !app.feed && $('start').click(), 200);
  }
}
