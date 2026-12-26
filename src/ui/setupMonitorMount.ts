/**
 * Setup Monitor ("Setups" sidebar tab + "Setups" group on the Home ribbon): live setup cards with entry / stop /
 * targets / size / how-to / invalidation / management, strategy toggles + presets, multi-symbol watchlist,
 * batch backtest & ranking, money-management tools, options payoff builder, retail playbook catalogue, outcome
 * history and settings. Research + paper only: the "Paper trade" button talks to the app's PaperBroker.
 *
 * Usage (src/main.ts, `app` and `chart` in scope):
 *   import { mountSetupMonitor } from './ui/setupMonitorMount';
 *   mountSetupMonitor({ app, chart });
 */
import './setupMonitor.css';
import { FootprintBar, Trade } from '../core/types';
import type { ChartTransform } from './chart';
import { registerChartLayer } from './chartLayers';
import { perfStats } from '../indicators/perfStats';
import { dirFlipped, type DirSource, drawPerfPanel, perfPanelSettingsHtml, registerPerfPanel } from './perfPanel';
import { LP } from './labelBoard';
import { openSideTab } from './ribbon';
import { DETECTORS } from '../setups/registry';
import { createFeed } from '../feeds/registry';
import { loadArchiveHistory } from '../feeds/tradeArchive';
import { BarKind, barSpecLabel } from '../core/footprint';
import { repaintCheck } from '../setups/detectors/indicatorSystems';
import { Detector, Params, SBar } from '../setups/types';
import { BigPrintFeed, browserKV, EngineEvent, FINAL_STATES, fpToSBar, HistoryRecord, SetupEngine, Tracked } from '../setups/engine';
import { ABSORPTION_HVN_IDS } from '../setups/detectors/absorptionHvn';
import { backtestDetector, BacktestResult, baselineDetector, batchRankAsync, loadHistory, RankRow, vsBaseline } from '../setups/backtest';
import { decimalsFor, fmtPrice, Notifier, tfLabel } from '../setups/notify';
import { DEFAULT_PEERS, OTHER_VENUES, REACHABLE_VENUES, rowKey, TF_CHOICES, Watchlist } from '../setups/watchlist';
import { breakevenRule, claimCheck, equityCurveFilter, kelly, kellyFromR, PROP_PRESETS, PropRules, PropTracker, pyramidPlan, scaleOutPlan, simulateStaking, sizePosition, STAKING, StakingSystem } from '../setups/money';
import { analyzeStructure, STRUCTURES } from '../setups/optionsStructures';
import { matchAllDetectors, PLAYBOOK, PLAYBOOK_SECTIONS, playbookBlocked, playbookKillers, PRESETS, presetIds, RED_FLAGS, resolveItem, WHAT_HOLDS_UP, WORTH_TESTING } from '../setups/playbook';
import { RStats } from '../setups/sim';
import { applyAllRecommended, applyOptimized, coinTrades, loadOptimized, mergeBars, needsDelta, optimizeDetector, OptimizeResult, revertToDefaults, saveOptimized, staleness, StatsLite } from '../setups/optimize';
import { EvalPool } from '../setups/optimizePool';

/** The parts of OrderflowApp the monitor uses (structural, so a console stub works). */
export interface SetupRoutedBroker {
  readonly position?: { side: 'long' | 'short'; qty: number; entry: number; stop: number; tag: string };
  readonly isLive: boolean;
  enter(side: 'long' | 'short', qty: number, stop: number, target: number | undefined, tag: string): void;
  enterChecked(side: 'long' | 'short', qty: number, stop: number | undefined, target: number | undefined, tag: string): string | undefined;
  moveStop(price: number): void;
}

export interface SetupApp {
  fp: { bars: FootprintBar[] };
  cfg: { timeframeMs: number; strategy: { tz: string } };
  grid: { rowSize: number };
  feed?: { symbol: string; name: string; onTrade(cb: (t: Trade) => void): void };
  lastTrade?: Trade;
  status?: { state: string; detail?: string };
  broker?: {
    readonly position?: { side: 'long' | 'short'; qty: number; entry: number; stop: number; tag: string };
    enter(side: 'long' | 'short', qty: number, stop: number, target: number | undefined, tag: string): void;
    moveStop(price: number): void;
    onFill(cb: (f: { kind: string; side: 'long' | 'short'; price: number; qty: number; ts: number; points?: number; r?: number }) => void): void;
  };
  /** Per-source order routing (paper unless LIVE routes the source); optional so console stubs work. */
  router?: { for(source: string): SetupRoutedBroker };
  live?: { routesLive(source: string): boolean };
  pushEvent(e: { ts: number; level: 'signal'; text: string }): void;
  dirty: boolean;
}

export interface SetupChart {
  overlay?: (g: CanvasRenderingContext2D, t: ChartTransform) => void;
}

/** The part of window.__ofSuite (orderflowSuiteMount) the setup monitor reads. */
interface OfSuiteLike {
  suite: { bigPrints: { markers: ReadonlyArray<{ barStart: number; price: number; volume: number; side: 'buy' | 'sell'; maxPrint: number; threshold: number }> } };
  settings: { bigPrints: { enabled: boolean } };
  /** First bar start that received real trade prints since the suite's last reset (undefined = none). */
  realFrom?(): number | undefined;
}

/** BigPrintDetector marker cap (src/indicators/orderflowSuite.ts). */
const BIG_PRINT_CAP = 2000;
const TAB_ID = 'setupsTab';
const K_UI = 'trademax.setups.ui.v1';
const K_PROP = 'trademax.setups.prop.v1';

type Section = 'live' | 'strategies' | 'watch' | 'backtest' | 'optimize' | 'reality' | 'money' | 'options' | 'playbook' | 'history' | 'settings' | 'tools';
const SECTIONS: Array<[Section, string]> = [
  ['live', 'Live signals'],
  ['strategies', 'Strategies'],
  ['watch', 'Watchlist'],
  ['backtest', 'Backtest & rank'],
  ['optimize', 'Optimize'],
  ['reality', 'Reality check'],
  ['money', 'Money & risk'],
  ['options', 'Options builder'],
  ['playbook', 'Playbook'],
  ['history', 'History'],
  ['settings', 'Settings'],
  ['tools', 'Deriv digits'],
];

interface UiState {
  section: Section;
  bt: { source: 'chart' | 'history' | 'archive'; venue: string; symbol: string; tfMs: number; bars: number; days?: number; barKind?: 'time' | BarKind; costTicks: number; slipTicks: number; minTrades: number; enabledOnly: boolean };
  staking: { winProb: number; payoff: number; basePct: number; trades: number; runs: number };
  opt: { id: string; S: number; ivPct: number; days: number; width: number; qty: number; ratePct: number; farDays: number; ivAfterPct: number };
  paperTarget: 'tp1' | 'tp2' | 'last';
  claim: { winPct: number; risk: number; reward: number };
  histFilter: { detector: string; symbol: string; state: string };
  /** Parameter optimizer settings. */
  oz: { source: 'chartHist' | 'chart' | 'history'; venue: string; symbol: string; tfMs: number; bars: number; pick: string; budget: number; folds: number; mode: 'anchored' | 'rolling'; minIs: number; minOos: number; margin: number; seed: number; workers: boolean };
}

const DEFAULT_UI: UiState = {
  section: 'live',
  bt: { source: 'chart', venue: 'hyperliquid', symbol: 'BTC', tfMs: 300_000, bars: 1000, days: 7, costTicks: 2, slipTicks: 1, minTrades: 5, enabledOnly: false },
  staking: { winProb: 0.5, payoff: 1, basePct: 1, trades: 300, runs: 1000 },
  opt: { id: 'iron-condor', S: 0, ivPct: 50, days: 30, width: 0, qty: 1, ratePct: 0, farDays: 90, ivAfterPct: 50 },
  paperTarget: 'tp2',
  claim: { winPct: 90, risk: 10, reward: 1 },
  histFilter: { detector: '', symbol: '', state: '' },
  oz: { source: 'chartHist', venue: 'hyperliquid', symbol: 'BTC', tfMs: 300_000, bars: 2000, pick: 'enabled', budget: 100, folds: 4, mode: 'anchored', minIs: 20, minOos: 8, margin: 0.05, seed: 1, workers: true },
};

const esc = (x: unknown) => String(x ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]!);
const num = (x: number, d = 2) => (Number.isFinite(x) ? x.toFixed(d) : x === Infinity ? '∞' : '—');
const pct = (x: number, d = 0) => (Number.isFinite(x) ? `${(x * 100).toFixed(d)}%` : '—');
const usd = (x: number) => (Number.isFinite(x) ? `$${x.toLocaleString('en-US', { maximumFractionDigits: 2 })}` : x === Infinity ? 'unlimited' : '—');
const rStr = (x: number) => (Number.isFinite(x) ? `${x >= 0 ? '+' : '−'}${Math.abs(x).toFixed(2)}R` : '—');
const qtyStr = (q: number) => (q >= 100 ? q.toFixed(0) : String(Number(q.toPrecision(4))));

function loadUi(): UiState {
  try {
    const s = JSON.parse(localStorage.getItem(K_UI) ?? '{}') as Partial<UiState>;
    return { ...DEFAULT_UI, ...s, bt: { ...DEFAULT_UI.bt, ...(s.bt ?? {}) }, staking: { ...DEFAULT_UI.staking, ...(s.staking ?? {}) }, opt: { ...DEFAULT_UI.opt, ...(s.opt ?? {}) }, claim: { ...DEFAULT_UI.claim, ...(s.claim ?? {}) }, histFilter: { ...DEFAULT_UI.histFilter, ...(s.histFilter ?? {}) }, oz: { ...DEFAULT_UI.oz, ...(s.oz ?? {}) } };
  } catch {
    return structuredClone(DEFAULT_UI);
  }
}

function getPath(o: unknown, path: string): unknown {
  return path.split('.').reduce<unknown>((a, k) => (a && typeof a === 'object' ? (a as Record<string, unknown>)[k] : undefined), o);
}

function setPath(o: Record<string, unknown>, path: string, v: unknown): void {
  const ks = path.split('.');
  let cur = o;
  for (const k of ks.slice(0, -1)) cur = cur[k] as Record<string, unknown>;
  cur[ks[ks.length - 1]] = v;
}

function inputValue(el: HTMLInputElement | HTMLSelectElement, prev: unknown): unknown {
  if (el instanceof HTMLInputElement && el.type === 'checkbox') return el.checked;
  if (typeof prev === 'number' || (el instanceof HTMLInputElement && el.type === 'number')) {
    const v = Number(el.value);
    return Number.isFinite(v) ? v : prev;
  }
  return el.value;
}

/** Input bound to an object path: data-bind="<scope>:<path>". */
function field(scope: string, path: string, label: string, value: unknown, opts: { type?: string; step?: number; min?: number; max?: number; options?: Array<[string, string]>; title?: string; width?: string } = {}): string {
  const bind = `data-bind="${scope}:${path}"`;
  const t = opts.title ? ` title="${esc(opts.title)}"` : '';
  if (typeof value === 'boolean') return `<label class="smChk"${t}><input type="checkbox" ${bind} ${value ? 'checked' : ''}/>${esc(label)}</label>`;
  if (opts.options) return `<label${t}>${esc(label)}<select ${bind}>${opts.options.map(([v, l]) => `<option value="${esc(v)}" ${String(value) === v ? 'selected' : ''}>${esc(l)}</option>`).join('')}</select></label>`;
  const type = opts.type ?? (typeof value === 'number' ? 'number' : 'text');
  const extra = `${opts.step !== undefined ? ` step="${opts.step}"` : ''}${opts.min !== undefined ? ` min="${opts.min}"` : ''}${opts.max !== undefined ? ` max="${opts.max}"` : ''}`;
  return `<label${t}>${esc(label)}<input type="${type}" ${bind} value="${esc(value)}"${extra}/></label>`;
}

export function mountSetupMonitor({ app, chart, detectors = DETECTORS }: { app: SetupApp; chart: SetupChart; detectors?: Detector[] }): {
  engine: SetupEngine;
  notifier: Notifier;
  watchlist: Watchlist;
  /** Re-render the panel after strategies were toggled elsewhere (Tools → Strategies). */
  refresh(): void;
  /** Open the Setups side panel at a section. */
  open(section?: string): void;
  /** Draw every live setup of the enabled strategies on the chart automatically (else only the ones pinned with "chart"). */
  autoChart: { get(): boolean; set(on: boolean): void };
  destroy(): void;
} {
  const engine = new SetupEngine(detectors);
  /** Detectors the user's list calls account killers (in addition to risk === 'account-killer'). */
  const pbKillers = playbookKillers(detectors);
  for (const [id, why] of playbookBlocked(detectors)) engine.blocked.set(id, why);
  for (const id of engine.blocked.keys()) engine.enabled.delete(id);
  const killerText = (id: string): string | undefined => (engine.detector(id)?.risk === 'account-killer' ? 'This style has wiped out most retail accounts that used it.' : pbKillers.get(id));
  const notifier = new Notifier({ pushEvent: (e) => app.pushEvent(e) });
  const ui = loadUi();
  const saveUi = () => {
    try {
      localStorage.setItem(K_UI, JSON.stringify(ui));
    } catch {
      /* ignore */
    }
  };
  if (!engine.hasSavedEnabled && detectors.length) engine.applyPreset(presetIds('survival', detectors));

  const feedKind = () => (document.getElementById('feed') as HTMLSelectElement | null)?.value || 'live';
  const tz = () => app.cfg?.strategy?.tz || 'UTC';
  let liveKey = '';
  const watchlist = new Watchlist(engine, { tz, isLive: (k) => k === liveKey });

  // Real big prints from the order-flow suite (mounted earlier; read lazily, never imported into the engine).
  const ofBigPrints = (): BigPrintFeed | undefined => {
    const h = (window as unknown as { __ofSuite?: OfSuiteLike }).__ofSuite;
    if (!h?.settings.bigPrints.enabled) return undefined;
    let from = h.realFrom?.();
    if (from === undefined) return undefined; // no real trade prints seen (candle history / no trade feed): proxy instead
    const ms = h.suite.bigPrints.markers;
    // The suite keeps the last 2000 markers: once trimmed, bars older than the oldest kept marker have lost theirs.
    if (ms.length >= BIG_PRINT_CAP) from = Math.max(from, ms[0].barStart + 1);
    return { from, markers: ms.map((m) => ({ barTime: m.barStart, price: m.price, volume: m.volume, side: m.side, maxPrint: m.maxPrint, threshold: m.threshold })) };
  };
  engine.setBigPrintSource((s) => (s.key === liveKey ? ofBigPrints() : undefined));

  // Prop tracker (persisted).
  const prop = (() => {
    let rules: PropRules = { ...PROP_PRESETS['Apex-style'] };
    let trades: PropTracker['trades'] = [];
    let auto = false;
    try {
      const s = JSON.parse(localStorage.getItem(K_PROP) ?? '{}') as { rules?: PropRules; trades?: PropTracker['trades']; auto?: boolean };
      if (s.rules) rules = { ...rules, ...s.rules };
      trades = s.trades ?? [];
      auto = !!s.auto;
    } catch {
      /* ignore */
    }
    const tr = new PropTracker(rules);
    for (const t of trades) tr.addTrade(t);
    return { tr, auto };
  })();
  const saveProp = () => {
    try {
      localStorage.setItem(K_PROP, JSON.stringify({ rules: prop.tr.rules, trades: prop.tr.trades, auto: prop.auto }));
    } catch {
      /* ignore */
    }
  };

  // ── Sidebar tab + pane ────────────────────────────────────────────────────
  const nav = document.querySelector<HTMLElement>('nav.tabs');
  const btn = document.createElement('button');
  btn.className = 'tab';
  btn.dataset.tab = TAB_ID;
  btn.textContent = 'Setups';
  btn.title = 'Setup monitor: live entry / stop / target alerts for every strategy';
  nav?.appendChild(btn);
  const pane = document.createElement('div');
  pane.className = 'panel tabPane scroll';
  pane.id = TAB_ID;
  pane.hidden = true;
  const panes = document.querySelectorAll('.tabPane');
  const lastPane = panes[panes.length - 1];
  if (lastPane?.parentElement) lastPane.parentElement.insertBefore(pane, lastPane.nextSibling);
  else (nav?.parentElement ?? document.body).appendChild(pane);
  btn.addEventListener('click', () => {
    for (const o of document.querySelectorAll<HTMLButtonElement>('.tab')) {
      o.classList.toggle('active', o === btn);
      const p = document.getElementById(o.dataset.tab ?? '');
      if (p) p.hidden = o !== btn;
    }
    schedule(true);
  });

  // ── Ribbon group (Home) ───────────────────────────────────────────────────
  const rpane = document.querySelector<HTMLElement>('[data-rpane="home"]') ?? document.querySelector<HTMLElement>('[data-rpane="analysis"]');
  let ribbonGroup: HTMLElement | undefined;
  if (rpane) {
    ribbonGroup = document.createElement('div');
    ribbonGroup.className = 'rgroup';
    ribbonGroup.innerHTML = `<div class="rrow">
      <button class="rbig" data-sm-open="live" title="Live setups: what is forming / triggered, entry, stop, targets, size"><span>🎯</span>Setups<b class="smRibbonCount"></b></button>
      <button class="rbig" data-sm-open="backtest" title="Backtest and rank every strategy on the same bars"><span>🏁</span>Rank</button>
      <button class="rbig" data-sm-open="money" title="Position size, Kelly, scale-out, staking risk of ruin, prop rules"><span>⚖</span>Risk</button>
    </div><div class="rcap">Setups</div>`;
    rpane.appendChild(ribbonGroup);
    ribbonGroup.addEventListener('click', (e) => {
      const b = (e.target as HTMLElement).closest<HTMLElement>('[data-sm-open]');
      if (!b) return;
      ui.section = b.dataset.smOpen as Section;
      openSideTab(TAB_ID);
      renderAll();
    });
  }

  // ── Static skeleton ───────────────────────────────────────────────────────
  pane.innerHTML = `<div class="sm">
    <div class="smHead"><h3>🎯 Setup monitor</h3><span class="smStatus" data-r="status"></span></div>
    <div class="smNav">${SECTIONS.map(([id, l]) => `<button data-act="nav" data-id="${id}">${esc(l)}${id === 'live' ? '<span class="smCount" data-r="liveCount" hidden></span>' : ''}</button>`).join('')}</div>
    ${SECTIONS.map(([id]) => `<section data-sec="${id}" hidden></section>`).join('')}
  </div>`;
  const root = pane.querySelector<HTMLElement>('.sm')!;
  const sec = (id: Section) => root.querySelector<HTMLElement>(`section[data-sec="${id}"]`)!;
  const slot = (name: string) => root.querySelector<HTMLElement>(`[data-r="${name}"]`);

  // ── Live stream wiring ────────────────────────────────────────────────────
  let subscribedFeed: SetupApp['feed'];
  let subscribedBroker: SetupApp['broker'];
  const digits: number[] = [];
  const liveMeta = () => {
    const f = app.feed!;
    const tf = app.cfg.timeframeMs;
    return { key: rowKey(feedKind(), f.symbol, tf), symbol: f.symbol, venue: feedKind(), tfMs: tf, tick: app.grid?.rowSize || 0.01, tz: tz(), source: 'live' as const };
  };
  const feedLive = (now: number) => {
    const f = app.feed;
    const bars = app.fp?.bars;
    if (!f || !bars || !app.grid) return;
    const m = liveMeta();
    liveKey = m.key;
    engine.updateFootprint({ ...m, now, peer: watchlist.peerBars(m.venue, m.symbol, m.tfMs) }, bars, true);
  };
  const onTrade = (t: Trade) => {
    if (app.feed !== subscribedFeed) return;
    feedLive(t.ts);
    engine.onPrice(liveKey, t.price, t.ts);
    if (feedKind() === 'deriv') {
      const d = decimalsFor(app.grid?.rowSize ?? 0.01);
      const s = t.price.toFixed(d);
      digits.push(Number(s[s.length - 1]));
      if (digits.length > 1000) digits.shift();
    }
  };
  const ensureSubscriptions = () => {
    if (app.feed && app.feed !== subscribedFeed) {
      subscribedFeed = app.feed;
      digits.length = 0;
      app.feed.onTrade(onTrade);
    }
    if (app.broker && app.broker !== subscribedBroker) {
      subscribedBroker = app.broker;
      app.broker.onFill((f) => {
        if (!prop.auto || f.kind === 'entry' || f.points === undefined) return;
        const pv = engine.settings.tickValue > 0 && app.grid?.rowSize ? engine.settings.tickValue / app.grid.rowSize : engine.settings.pointValue;
        prop.tr.addTrade({ ts: f.ts, day: new Date(f.ts).toISOString().slice(0, 10), pnl: f.points * pv, contracts: f.qty, paper: true });
        saveProp();
        dirty.money = true;
      });
    }
  };

  // ── Paper trading + chart lines ───────────────────────────────────────────
  /** Setups armed with "Paper trade" before they filled → the route ('manual' source) they were armed on. */
  const armed = new Map<string, 'paper' | 'live'>();
  const manualRoute = (): 'paper' | 'live' => (app.router?.for('manual').isLive ? 'live' : 'paper');
  const papered = new Set<string>();
  const shown = new Set<string>();
  const K_AUTO_CHART = 'trademax.setups.autoChart.v1';
  let autoChart = (() => {
    try {
      return localStorage.getItem(K_AUTO_CHART) !== '0';
    } catch {
      return true;
    }
  })();
  /** Setups drawn on the chart: the pinned ones, plus (auto) the newest live forming / triggered setups of enabled strategies. */
  const chartIds = (): Set<string> => {
    if (!autoChart) return shown;
    const ids = new Set(shown);
    const live = [...engine.tracked.values()]
      .filter((t) => t.key === liveKey && engine.enabled.has(t.detector) && (t.state === 'forming' || t.state === 'triggered'))
      .sort((a, b) => b.signal.barTime - a.signal.barTime || b.signal.score - a.signal.score)
      .slice(0, 4);
    for (const t of live) ids.add(t.id);
    return ids;
  };
  const flash = new Set<string>();
  const paperTag = (id: string) => `setup:${id}`;
  const paperTarget = (t: Tracked) => {
    const ts = t.signal.targets;
    return ui.paperTarget === 'tp1' ? ts[0] : ui.paperTarget === 'tp2' ? ts[Math.min(1, ts.length - 1)] : ts[ts.length - 1];
  };
  /**
   * Places the setup's order: the "Trade" button uses the 'manual' source (PAPER, or a confirmed LIVE order in
   * LIVE MANUAL/AUTO); auto-placement uses the detector's own source 'setups:<detector>' (LIVE AUTO only).
   */
  const placePaper = (t: Tracked, source = 'manual'): string => {
    const b = app.router?.for(source) ?? app.broker;
    if (!b) return 'no paper broker';
    const kind = 'isLive' in b && b.isLive ? 'LIVE' : 'paper';
    if (b.position) return `${kind} broker already holds a ${b.position.side} position — flatten it first`;
    if (!(t.plan.qty > 0)) return `size is 0: ${t.plan.note ?? 'stop too wide for the risk budget'}`;
    if ('enterChecked' in b) {
      const err = b.enterChecked(t.signal.dir, t.plan.qty, t.trade?.stop ?? t.signal.stop, paperTarget(t), paperTag(t.id));
      if (err) return `${kind}: ${err}`;
    } else b.enter(t.signal.dir, t.plan.qty, t.trade?.stop ?? t.signal.stop, paperTarget(t), paperTag(t.id));
    papered.add(t.id);
    return '';
  };
  const paperTrade = (t: Tracked) => {
    if (t.key !== liveKey) return toast(`Paper trading works on the live chart symbol only (${t.symbol} ${tfLabel(t.tfMs)} is a watchlist row).`);
    if (t.filled || (t.signal.entry.type === 'market' && t.state === 'triggered')) {
      const err = placePaper(t);
      const lv = app.router?.for('manual').isLive ? 'LIVE' : 'Paper';
      toast(err ? `${lv} trade not placed: ${err}` : `${lv} ${t.signal.dir} ${qtyStr(t.plan.qty)} placed (market) with SL ${fmtPrice(t.signal.stop, t.tick)}`);
    } else {
      const route = manualRoute();
      armed.set(t.id, route);
      toast(`${route === 'live' ? 'LIVE' : 'Paper'} order armed: enters when the ${t.signal.entry.type} level ${fmtPrice(t.signal.entry.price, t.tick)} fills.`);
    }
    dirty.live = true;
  };

  const prevOverlay = chart.overlay;
  chart.overlay = (g, tr) => {
    prevOverlay?.(g, tr);
    drawLines(g, tr);
    // The absorption rings follow "On chart" too, so Clear chart / a fresh install leave nothing drawn.
    if (autoChart) drawAbsorptionRings(g, tr);
    // Performance panel: the resolved setups of the enabled strategies on this chart (shared; × hides it, the title folds it).
    if (autoChart && !tr.priceBased) {
      const done = [...engine.tracked.values()].filter((t) => t.key === liveKey && engine.enabled.has(t.detector) && (t.state === 'won' || t.state === 'lost' || t.state === 'closed') && t.resultR !== undefined);
      drawPerfPanel(g, tr, 'setupLines', 'SETUP MONITOR', perfStats(done.map((t) => ({ dir: t.signal.dir === 'long' ? 1 : -1, r: t.resultR, win: t.state === 'won' ? true : t.state === 'lost' ? false : undefined }))), {
        dir: setupDir(),
        visible: () => autoChart,
        empty: 'No resolved setups on this chart yet',
      });
    }
  };
  /** Gold ring around each absorption print of the absorption detectors' live setups (forming / triggered / in trade). */
  const ringIds = new Set<string>(ABSORPTION_HVN_IDS);
  const drawAbsorptionRings = (g: CanvasRenderingContext2D, tr: ChartTransform) => {
    const top = tr.priceTop ?? 0;
    let drew = false;
    for (const t of engine.tracked.values()) {
      if (t.key !== liveKey || !ringIds.has(t.detector) || !engine.enabled.has(t.detector) || t.state === 'expired' || t.state === 'invalidated') continue;
      const rings = String(t.signal.meta?.rings ?? '');
      if (!rings) continue;
      if (!drew) {
        g.save();
        g.beginPath();
        g.rect(0, top, tr.plotRight, tr.priceBottom - top);
        g.clip();
        g.strokeStyle = '#f2b705';
        g.lineWidth = 2;
        drew = true;
      }
      const r = Math.max(5, Math.min(12, (tr.barW ?? 8) * 0.6));
      for (const part of rings.split(',')) {
        const [ts, px] = part.split(':').map(Number);
        if (!Number.isFinite(ts) || !Number.isFinite(px)) continue;
        const x = tr.tsToX(ts) + (tr.barW ?? 0) / 2;
        const y = tr.pToY(px);
        if (!Number.isFinite(x) || !Number.isFinite(y) || x < 0 || x > tr.plotRight) continue;
        g.beginPath();
        g.arc(x, y, r, 0, Math.PI * 2);
        g.stroke();
      }
    }
    if (drew) g.restore();
  };
  /** The filled setups on this chart, for the Trade direction row (times instead of bar numbers). */
  const setupDir = (): DirSource => {
    const t: number[] = [];
    const list = [...engine.tracked.values()].filter((x) => x.key === liveKey && engine.enabled.has(x.detector) && x.filled && x.filledAt !== undefined);
    const trades = list.map((x) => {
      const s = x.signal;
      const i = t.push(x.filledAt!) - 1;
      const exitI = x.closedAt !== undefined ? t.push(x.closedAt) - 1 : undefined;
      return { dir: (s.dir === 'long' ? 1 : -1) as 1 | -1, i, entry: x.fillPrice ?? s.entry.price, stop: s.stop, target: s.targets[s.targets.length - 1], exitI };
    });
    return { bars: app.fp?.bars, t, trades: () => trades };
  };
  const drawLines = (g: CanvasRenderingContext2D, tr: ChartTransform) => {
    const ids = chartIds();
    if (!ids.size) return;
    const top = tr.priceTop ?? 0;
    const bottom = tr.priceBottom;
    g.save();
    g.beginPath();
    g.rect(0, top, tr.plotRight, bottom - top);
    g.clip();
    g.font = '11px system-ui, sans-serif';
    g.textBaseline = 'middle';
    let offTop = 0;
    let offBottom = 0;
    for (const id of ids) {
      const t = engine.tracked.get(id);
      if (!t || t.key !== liveKey) continue;
      const s = t.signal;
      const x0 = Math.max(0, Math.min(tr.plotRight - 40, tr.tsToX(s.barTime)));
      const x1 = tr.plotRight;
      const line = (p: number, color: string, label: string, dash: number[] = []) => {
        const raw = tr.pToY(p);
        if (!Number.isFinite(raw)) return;
        // Off-screen levels are pinned to the pane edge (stacked) with an arrow so they are never invisible.
        if (raw < top + 6 || raw > bottom - 6) {
          const up = raw < top + 6;
          const k = up ? offTop++ : offBottom++;
          const yy = up ? top + 10 + k * 17 : bottom - 10 - k * 17;
          const txt = `${up ? '↑' : '↓'} ${label}`;
          const w = g.measureText(txt).width + 8;
          // Pinned tags keep their place; the shared label board routes other labels around them.
          tr.labels?.reserve({ x: x1 - w - 2, y: yy - 8, w, h: 16 });
          g.fillStyle = 'rgba(14,10,9,0.9)';
          g.fillRect(x1 - w - 2, yy - 8, w, 16);
          g.strokeStyle = color;
          g.setLineDash([2, 2]);
          g.strokeRect(x1 - w - 2, yy - 8, w, 16);
          g.setLineDash([]);
          g.fillStyle = color;
          g.fillText(txt, x1 - w + 2, yy);
          return;
        }
        const y = Math.round(raw) + 0.5;
        g.strokeStyle = color;
        g.setLineDash(dash);
        g.lineWidth = 1;
        g.beginPath();
        g.moveTo(Math.round(x0), y);
        g.lineTo(x1, y);
        g.stroke();
        g.setLineDash([]);
        if (tr.labels) {
          // Setup entry / SL / TP: second only to the position in the shared right-hand label column.
          tr.labels.price({ price: p, text: label, color, priority: LP.setup, showPrice: false });
          return;
        }
        const w = g.measureText(label).width + 8;
        g.fillStyle = 'rgba(14,10,9,0.85)';
        g.fillRect(x1 - w - 2, y - 8, w, 16);
        g.fillStyle = color;
        g.fillText(label, x1 - w + 2, y);
      };
      if (s.entry.zone) {
        const ya = tr.pToY(s.entry.zone[0]);
        const yb = tr.pToY(s.entry.zone[1]);
        g.fillStyle = s.dir === 'long' ? 'rgba(76,175,80,0.12)' : 'rgba(211,47,47,0.12)';
        g.fillRect(x0, Math.min(ya, yb), x1 - x0, Math.abs(yb - ya));
      }
      if (dirFlipped('setupLines')) continue;
      // Risk / reward shading.
      const ye = tr.pToY(t.fillPrice ?? s.entry.price);
      g.fillStyle = 'rgba(211,47,47,0.08)';
      g.fillRect(x0, Math.min(ye, tr.pToY(s.stop)), x1 - x0, Math.abs(tr.pToY(s.stop) - ye));
      const far = s.targets[s.targets.length - 1];
      g.fillStyle = 'rgba(76,175,80,0.07)';
      g.fillRect(x0, Math.min(ye, tr.pToY(far)), x1 - x0, Math.abs(tr.pToY(far) - ye));
      const tag = `${t.name} ${s.dir.toUpperCase()}`;
      line(t.fillPrice ?? s.entry.price, '#f2b705', `${t.filled ? 'FILL' : 'ENTRY'} ${fmtPrice(t.fillPrice ?? s.entry.price, t.tick)} ${t.filled ? '' : s.entry.type} · ${tag}`, t.filled ? [] : [6, 4]);
      line(s.stop, '#ff5252', `SL ${fmtPrice(s.stop, t.tick)} (−1R${t.plan.qty > 0 ? ` $${t.plan.riskUsd.toFixed(0)}` : ''})`);
      if (t.trade && t.trade.stop !== s.stop) line(t.trade.stop, '#ffb300', `STOP → ${fmtPrice(t.trade.stop, t.tick)} (BE)`, [3, 3]);
      t.plan.targets.forEach((tp, i) => line(tp.price, '#69f0ae', `TP${i + 1} ${fmtPrice(tp.price, t.tick)} (${tp.r.toFixed(1)}R)${t.trade && t.trade.hits > i ? ' ✓' : ''}`, [2, 3]));
    }
    g.restore();
  };

  // ── Engine events → notifications, paper sync, UI ─────────────────────────
  engine.onEvent((e: EngineEvent) => {
    const t = e.setup;
    if (!engine.muted.has(t.detector)) notifier.handle(e);
    if (e.type === 'triggered' || e.type === 'forming') flash.add(t.id);
    // LIVE AUTO: detectors the user enabled as live sources place their own orders on the live chart symbol.
    const autoSrc = `setups:${t.detector}`;
    // Shadow setups (equity-curve pause, portfolio risk cap) never send orders.
    if (t.key === liveKey && !t.paused && !papered.has(t.id) && app.live?.routesLive(autoSrc) && (e.type === 'filled' || (e.type === 'triggered' && t.signal.entry.type === 'market'))) {
      const err = placePaper(t, autoSrc);
      app.pushEvent({ ts: Date.now(), level: 'signal', text: err ? `[LIVE AUTO ${t.detector}] not placed: ${err}` : `[LIVE AUTO ${t.detector}] ${t.signal.dir} ${t.plan.qty} sent with SL ${t.signal.stop}` });
    }
    if (e.type === 'filled' && armed.has(t.id)) {
      const route = armed.get(t.id);
      armed.delete(t.id);
      // Send only on the route it was armed on: a paper arm must never become a LIVE order because live was armed meanwhile.
      const now = manualRoute();
      if (t.paused) toast('Armed order skipped: the setup is a shadow trade (paused)');
      else if (now !== route) toast(`Armed ${route === 'live' ? 'LIVE' : 'paper'} order skipped: routing is now ${now === 'live' ? 'LIVE' : 'PAPER'} — place it again if you still want it`);
      else {
        const err = placePaper(t);
        if (err) toast(`Armed ${route === 'live' ? 'LIVE' : 'paper'} order skipped: ${err}`);
      }
    }
    if (e.type === 'be' && papered.has(t.id)) {
      for (const src of ['manual', `setups:${t.detector}`]) {
        const b = app.router?.for(src);
        if (b?.position?.tag === paperTag(t.id)) {
          b.moveStop(e.price ?? t.fillPrice ?? t.signal.stop);
          break;
        }
      }
      if (!app.router && app.broker?.position?.tag === paperTag(t.id)) app.broker.moveStop(e.price ?? t.fillPrice ?? t.signal.stop);
    }
    if (FINAL_STATES.has(t.state)) armed.delete(t.id);
    if (shown.has(t.id)) app.dirty = true;
    dirty.live = true;
    dirty.history = true;
  });
  notifier.onToastClick = (id) => {
    ui.section = 'live';
    openSideTab(TAB_ID);
    renderAll();
    requestAnimationFrame(() => root.querySelector(`[data-card="${CSS.escape(id)}"]`)?.scrollIntoView({ block: 'center', behavior: 'smooth' }));
  };

  const toast = (text: string) => {
    let box = document.querySelector<HTMLElement>('.smToasts');
    if (!box) {
      box = document.createElement('div');
      box.className = 'smToasts';
      document.body.appendChild(box);
    }
    const el = document.createElement('div');
    el.className = 'smToast sm-closed';
    el.textContent = text;
    el.addEventListener('click', () => el.remove());
    box.prepend(el);
    setTimeout(() => el.remove(), 6000);
  };

  // ── Backtested edge per card (cached, computed off the hot path) ─────────
  const edgeCache = new Map<string, { n: number; stats: RStats } | 'pending'>();
  const edgeQueue: Tracked[] = [];
  let edgeBusy = false;
  const barsFor = (key: string): { bars: SBar[]; tick: number; fp?: FootprintBar[] } | undefined => {
    if (key === liveKey && app.fp?.bars) {
      const all = app.fp.bars;
      // Last 1500 closed bars: enough for a per-symbol edge, cheap enough for the UI thread.
      const fp = all.slice(Math.max(0, all.length - 1501), -1);
      return { bars: fp.map(fpToSBar), tick: app.grid.rowSize, fp };
    }
    const w = watchlist.lastBars.get(key);
    return w ? { bars: w.bars.slice(-1500), tick: w.tick } : undefined;
  };
  const edgeOf = (t: Tracked): { n: number; stats: RStats } | 'pending' | undefined => {
    const k = `${t.key}|${t.detector}`;
    const c = edgeCache.get(k);
    const src = barsFor(t.key);
    if (c === 'pending') return c;
    if (c && src && src.bars.length - c.n < 50) return c;
    if (!src || src.bars.length < 50) return c;
    edgeCache.set(k, 'pending');
    edgeQueue.push(t);
    pumpEdge();
    return c ?? 'pending';
  };
  const pumpEdge = () => {
    if (edgeBusy || !edgeQueue.length) return;
    edgeBusy = true;
    setTimeout(() => {
      const t = edgeQueue.shift()!;
      const d = engine.detector(t.detector);
      const src = barsFor(t.key);
      const k = `${t.key}|${t.detector}`;
      if (d && src) {
        const r = backtestDetector(d, src.bars, { ...btOpts(t.tfMs, src.tick, t.venue, t.symbol, engine.paramsOf(d)), ...(src.fp ? replayFlow(src.fp) : {}) });
        edgeCache.set(k, { n: src.bars.length, stats: r.stats });
      } else edgeCache.delete(k);
      edgeBusy = false;
      dirty.live = true;
      pumpEdge();
    }, 30);
  };
  /** Footprint bars (+ the suite's real big prints when they belong to these chart bars) for a replay. */
  const replayFlow = (fp: readonly FootprintBar[]): { fp: readonly FootprintBar[]; bigPrints?: BigPrintFeed['markers']; bigPrintsFrom?: number } => {
    const chartBars = app.fp?.bars;
    const isChart = !!chartBars && fp.length > 0 && chartBars.includes(fp[fp.length - 1]);
    const bp = isChart ? ofBigPrints() : undefined;
    return bp ? { fp, bigPrints: bp.markers, bigPrintsFrom: bp.from } : { fp };
  };
  const btOpts = (tfMs: number, tick: number, venue: string, symbol: string, params?: Params) => ({
    tfMs,
    tick,
    venue,
    symbol,
    tz: tz(),
    params,
    costTicks: ui.bt.costTicks,
    slippageTicks: ui.bt.slipTicks,
    exit: engine.settings.exit,
    window: engine.settings.window,
    defaultExpiry: engine.settings.defaultExpiry,
    htfMult: engine.settings.htfMult,
  });

  // ── Rendering (batched with rAF) ──────────────────────────────────────────
  const dirty: Record<Section | 'status', boolean> = { live: true, strategies: true, watch: true, backtest: true, optimize: true, reality: true, money: true, options: true, playbook: true, history: true, settings: true, tools: true, status: true };
  let rafPending = false;
  const schedule = (all = false) => {
    if (all) for (const k of Object.keys(dirty)) dirty[k as Section] = true;
    if (rafPending) return;
    rafPending = true;
    requestAnimationFrame(() => {
      rafPending = false;
      render();
    });
  };
  const renderAll = () => schedule(true);
  let lastEngineV = -1;
  let lastWatchV = -1;

  const render = () => {
    for (const b of root.querySelectorAll<HTMLButtonElement>('.smNav button')) b.classList.toggle('active', b.dataset.id === ui.section);
    for (const [id] of SECTIONS) sec(id).hidden = id !== ui.section;
    const active = engine.active();
    const cnt = slot('liveCount');
    if (cnt) {
      cnt.hidden = !active.length;
      cnt.textContent = String(active.length);
    }
    const rc = ribbonGroup?.querySelector<HTMLElement>('.smRibbonCount');
    if (rc) rc.textContent = active.length ? ` (${active.length})` : '';
    if (pane.hidden) return; // keep the sidebar cheap while another tab is shown
    if (dirty.status) renderStatus();
    const s = ui.section;
    if (!dirty[s]) return;
    dirty[s] = false;
    // Do not rebuild a section while the user is typing in it.
    const focus = document.activeElement;
    if (focus && sec(s).contains(focus) && (focus.tagName === 'INPUT' || focus.tagName === 'SELECT') && s !== 'live') {
      dirty[s] = true;
      return;
    }
    switch (s) {
      case 'live':
        return renderLive(active);
      case 'strategies':
        return renderStrategies();
      case 'watch':
        return renderWatch();
      case 'backtest':
        return renderBacktest();
      case 'optimize':
        return renderOptimize();
      case 'reality':
        return renderReality();
      case 'money':
        return renderMoney();
      case 'options':
        return renderOptions();
      case 'playbook':
        return renderPlaybook();
      case 'history':
        return renderHistory();
      case 'settings':
        return renderSettings();
      case 'tools':
        return renderDigits();
    }
  };

  const renderStatus = () => {
    dirty.status = false;
    const el = slot('status');
    if (!el) return;
    const f = app.feed;
    const en = engine.enabled.size;
    const paused = engine.equityPaused();
    el.innerHTML = `${f ? `${esc(f.symbol)} ${tfLabel(app.cfg.timeframeMs)} · ${esc(feedKind())}` : 'no feed'} · ${en}/${detectors.length} strategies on · ${watchlist.rows.filter((r) => r.on).length} watch rows${paused ? ' · <b class="smWarn">PAUSED (equity &lt; MA)</b>' : ''}${detectors.length ? '' : ' · <span class="smWarn">no detectors loaded yet</span>'}`;
  };

  // ── Live signals ──────────────────────────────────────────────────────────
  const renderLive = (active: Tracked[]) => {
    const el = sec('live');
    const recent = engine.recent(8);
    const errs = [...engine.errors.entries()];
    const lastPx = app.lastTrade?.price;
    const cards = active.map((t) => card(t, t.key === liveKey ? lastPx : watchlist.status.get(watchlist.rows.find((r) => watchlist.keyOf(r) === t.key)?.id ?? '')?.lastClose)).join('');
    el.innerHTML = `
      ${perfPanelSettingsHtml('setupLines')}
      ${engine.equityPaused() ? '<div class="smKillerNote">Equity curve is below its moving average: new setups are tracked as shadow trades and alerts are paused (Money &amp; risk → Equity-curve trading).</div>' : ''}
      ${active.length ? `<div class="smCards">${cards}</div>` : `<div class="smNote">No forming or triggered setups right now. ${engine.enabled.size ? `Watching ${engine.enabled.size} strategies on the live chart${watchlist.rows.length ? ' and the watchlist' : ''}.` : 'Enable strategies in the Strategies section.'} Setups appear here the moment they start forming (≤ 1 s) and when they trigger on a bar close.</div>`}
      ${recent.length ? `<div class="smBox"><b>Recently resolved</b>${recent.map((t) => `<div class="smText">${stateBadge(t)} ${esc(t.symbol)} ${tfLabel(t.tfMs)} ${esc(t.name)} ${t.signal.dir.toUpperCase()} ${t.resultR !== undefined ? `<b class="${t.resultR >= 0 ? 'smPos' : 'smNeg'}">${rStr(t.resultR)}</b>` : ''} <i class="smNote">${esc(t.note ?? '')}</i></div>`).join('')}</div>` : ''}
      ${engine.filtered.length ? `<details class="smBox"><summary class="smNote">Filtered out (${engine.filtered.length}) — why a setup was not shown</summary>${engine.filtered.slice(-15).reverse().map((f) => `<div class="smNote">${new Date(f.ts).toLocaleTimeString()} ${esc(f.symbol)} ${esc(f.detector)} ${f.dir}: ${esc(f.reason)}</div>`).join('')}</details>` : ''}
      ${errs.length ? `<details class="smBox"><summary class="smErr">Detector errors (${errs.length})</summary>${errs.map(([id, m]) => `<div class="smNote">${esc(id)}: ${esc(m)}</div>`).join('')}</details>` : ''}`;
    for (const id of flash) root.querySelector(`[data-card="${CSS.escape(id)}"]`)?.classList.add('smFlash');
    flash.clear();
  };

  const stateBadge = (t: Tracked) => {
    const st = t.filled && !FINAL_STATES.has(t.state) ? 'FILLED' : t.state.toUpperCase();
    const cls = t.filled && !FINAL_STATES.has(t.state) ? 'smFilled' : t.state === 'forming' ? 'smForming' : t.state === 'triggered' ? 'smTriggered' : t.state === 'won' ? 'smNormal' : t.state === 'lost' ? 'smShort' : 'smMuted';
    return `<span class="smBadge ${cls}">${st}</span>`;
  };
  const riskBadge = (r: Detector['risk']) => (r === 'account-killer' ? '<span class="smBadge smKiller">⚠ ACCOUNT KILLER</span>' : r === 'elevated' ? '<span class="smBadge smElevated">elevated risk</span>' : '<span class="smBadge smNormal">normal risk</span>');

  const card = (t: Tracked, lastPx: number | undefined): string => {
    const s = t.signal;
    const px = (p: number) => fmtPrice(p, t.tick);
    const det = engine.detector(t.detector);
    const stLive = engine.stats(t.detector);
    const edge = edgeOf(t);
    const sgn = s.dir === 'long' ? 1 : -1;
    const risk = Math.abs((t.fillPrice ?? s.entry.price) - s.stop);
    const nowR = t.filled && lastPx !== undefined && risk > 0 ? ((lastPx - (t.fillPrice ?? 0)) * sgn) / risk : undefined;
    const tps = t.plan.targets.map((g, i) => `<span class="${t.trade && t.trade.hits > i ? 'hit' : ''}">TP${i + 1} ${px(g.price)} <b>${g.r.toFixed(1)}R</b>${t.plan.qty > 0 ? ` (+$${g.rewardUsd.toFixed(0)})` : ''}</span>`).join(' · ');
    const entryTxt = `${s.entry.type === 'market' ? 'Market' : s.entry.type === 'limit' ? 'Limit' : 'Stop'} @ ${px(s.entry.price)}${s.entry.zone ? ` (zone ${px(Math.min(...s.entry.zone))}–${px(Math.max(...s.entry.zone))})` : ''}${t.filled ? ` · filled ${px(t.fillPrice!)}` : ''}`;
    const sizeTxt = t.plan.qty > 0 ? `${qtyStr(t.plan.qty)} units · risk ${usd(t.plan.riskUsd)} (${engine.settings.riskPct}% of ${usd(engine.settings.account)})` : `<span class="smWarn">0 — ${esc(t.plan.note ?? 'stop too wide')}</span>`;
    let edgeTxt: string;
    if (edge === 'pending') edgeTxt = 'Backtested edge on this symbol: computing…';
    else if (edge && edge.stats.trades) edgeTxt = `Backtested edge on ${esc(t.symbol)} ${tfLabel(t.tfMs)} (${edge.n} bars${t.approx || t.key !== liveKey ? ', approx history' : ''}): ${edge.stats.trades} trades · win ${pct(edge.stats.winRate)} · exp <b class="${edge.stats.expectancyR >= 0 ? 'smPos' : 'smNeg'}">${rStr(edge.stats.expectancyR)}</b> · PF ${num(edge.stats.profitFactor)} · maxDD ${num(edge.stats.maxDrawdownR, 1)}R`;
    else if (edge) edgeTxt = `Backtested edge on ${esc(t.symbol)}: no trades in ${edge.n} bars`;
    else edgeTxt = 'Backtested edge: not enough bars yet';
    const liveTxt = stLive.trades ? ` · Live record: ${stLive.trades} trades, win ${pct(stLive.winRate)}, avg ${rStr(stLive.avgR)}` : '';
    const sel = (on: boolean) => (on ? ' on' : '');
    return `<div class="smCard st-${t.filled ? 'filled' : t.state}${t.paused ? ' smPaused' : ''}" data-card="${esc(t.id)}">
      <div class="smCardHead">
        <span class="smBadge ${s.dir === 'long' ? 'smLong' : 'smShort'}">${s.dir === 'long' ? '▲ LONG' : '▼ SHORT'}</span>
        ${stateBadge(t)}
        <span class="smName">${esc(t.name)}</span>
        <span class="smBadge smMuted" title="Quality / confluence score">score ${Math.round(s.score)}</span>
        <span class="smNote">${esc(t.symbol)} ${tfLabel(t.tfMs)} · ${esc(t.venue)}</span>
        ${t.approx ? '<span class="smBadge smApprox" title="Computed on approximate footprint bars built from venue candles (delta / volume split estimated)">≈ approx history bars</span>' : ''}
        ${t.paused ? '<span class="smBadge smMuted">shadow (paused)</span>' : ''}
        ${engine.muted.has(t.detector) ? '<span class="smBadge smMuted">muted</span>' : ''}
        ${det && (det.risk !== 'normal' || pbKillers.has(det.id)) ? riskBadge(pbKillers.has(det.id) ? 'account-killer' : det.risk) : ''}
        ${nowR !== undefined ? `<b class="${nowR >= 0 ? 'smPos' : 'smNeg'}">${rStr(nowR)} now</b>` : ''}
      </div>
      ${killerText(t.detector) ? `<div class="smKillerNote">⚠ ACCOUNT KILLER: ${esc(killerText(t.detector))} Paper trade only unless the backtest proves an edge.</div>` : ''}
      <div class="smLevels">
        <span>Entry</span><span>${entryTxt}</span>
        <span>Stop</span><span>${px(s.stop)}${t.trade && t.trade.stop !== s.stop ? ` → <b class="smWarn">${px(t.trade.stop)} (breakeven)</b>` : ''} · −1R</span>
        <span>Targets</span><span class="smTps">${tps}</span>
        <span>Size</span><span>${sizeTxt}</span>
      </div>
      <div class="smText"><i>How:</i> ${esc(s.how)}</div>
      <div class="smText"><i>Invalidation:</i> ${esc(s.invalidation)}</div>
      <div class="smText"><i>Manage:</i> ${esc(s.management)}${engine.settings.exit.breakevenAfterTp1 ? ' · engine: stop → BE after TP1' : ''}</div>
      <div class="smChecks">${s.reasons.map((r) => `<span class="ok">✓ ${esc(r)}</span>`).join('')}${(s.waitingFor ?? []).map((r) => `<span class="wait">☐ ${esc(r)}</span>`).join('')}</div>
      ${s.meta ? `<div class="smNote">${Object.entries(s.meta).map(([k, v]) => `${esc(k)} ${esc(typeof v === 'number' ? Number(v.toPrecision(5)) : v)}`).join(' · ')}</div>` : ''}
      <div class="smEdge">${edgeTxt}${liveTxt}</div>
      <div class="smBtns">
        <button class="smSmall${sel(shown.has(t.id))}" data-act="show" data-id="${esc(t.id)}" ${t.key !== liveKey ? 'title="Only for the live chart symbol" disabled' : ''}>📈 Show on chart</button>
        <button class="smSmall${sel(armed.has(t.id) || papered.has(t.id))}" data-act="paper" data-id="${esc(t.id)}" ${t.key !== liveKey ? 'disabled title="Only for the live chart symbol"' : ''}>${papered.has(t.id) ? '✓ Papered' : armed.has(t.id) ? '⏳ Armed' : '🧾 Paper trade'}</button>
        <button class="smSmall" data-act="dismiss" data-id="${esc(t.id)}">Dismiss</button>
        <button class="smSmall" data-act="mute" data-id="${esc(t.detector)}">${engine.muted.has(t.detector) ? 'Unmute' : 'Mute this detector'}</button>
        ${t.filled && t.key === liveKey && lastPx !== undefined ? `<button class="smSmall" data-act="closeNow" data-id="${esc(t.id)}">Close @ market</button>` : ''}
      </div>
    </div>`;
  };

  // ── Strategies ────────────────────────────────────────────────────────────
  const renderStrategies = () => {
    const el = sec('strategies');
    if (!detectors.length) {
      el.innerHTML = '<div class="smNote">No setup detectors are loaded yet (src/setups/detectors/*). They appear here automatically.</div>';
      return;
    }
    const fams = [...new Set(detectors.map((d) => d.family))];
    el.innerHTML = `
      <div class="smBox"><b>Presets</b><div class="smRow">${PRESETS.map((p) => `<button class="smSmall" data-act="preset" data-id="${p.id}" title="${esc(p.desc)}">${esc(p.name)} (${presetIds(p.id, detectors).length})</button>`).join('')}
        <button class="smSmall" data-act="enableAll">All (except account killers)</button><button class="smSmall" data-act="disableAll">None</button></div>
        <div class="smNote">${esc(WHAT_HOLDS_UP)}</div></div>
      ${fams
        .map((f) => {
          const ds = detectors.filter((d) => d.family === f);
          const on = ds.filter((d) => engine.enabled.has(d.id)).length;
          return `<details class="smFam" open><summary>${esc(f)} <span class="smNote">${on}/${ds.length} on</span></summary>${ds
            .map((d) => {
              const st = engine.stats(d.id);
              return `<div class="smDet">
                <input type="checkbox" data-act="toggle" data-id="${esc(d.id)}" ${engine.enabled.has(d.id) ? 'checked' : ''} ${engine.blocked.has(d.id) ? 'disabled title="Never a signal (account killer / scam pattern)"' : 'title="Enable / disable"'}/>
                <span><span class="smDetName">${esc(d.name)}</span> ${riskBadge(pbKillers.has(d.id) ? 'account-killer' : d.risk)}${pbKillers.has(d.id) && d.risk !== 'account-killer' ? `<div class="smKillerNote">${engine.blocked.has(d.id) ? 'NEVER A SIGNAL — ' : ''}${esc(pbKillers.get(d.id))}</div>` : ''} <span class="smNote">${d.style.join('/')}${d.venues ? ` · ${d.venues.join(', ')}` : ''}</span>${engine.muted.has(d.id) ? ' <span class="smBadge smMuted">muted</span>' : ''}${st.trades ? ` <span class="smNote">· live ${st.trades} tr, win ${pct(st.winRate)}, ${rStr(st.avgR)}</span>` : ''}${engine.errors.has(d.id) ? ` <span class="smErr" title="${esc(engine.errors.get(d.id))}">error</span>` : ''}</span>
                <button class="smSmall" data-act="params" data-id="${esc(d.id)}" title="Parameters">⚙</button>
                <span class="smDetSum">${esc(d.summary)}</span>
              </div>`;
            })
            .join('')}</details>`;
        })
        .join('')}`;
  };

  let pop: HTMLElement | undefined;
  const closePop = () => {
    pop?.remove();
    pop = undefined;
  };
  const openParams = (id: string, anchor: HTMLElement) => {
    closePop();
    const d = engine.detector(id);
    if (!d) return;
    const p = engine.paramsOf(d);
    pop = document.createElement('div');
    pop.className = 'smPop';
    pop.innerHTML = `<b>${esc(d.name)}</b><div class="smNote">${esc(d.summary)}</div>${d.params
      .map((pd) => {
        const v = p[pd.key];
        if (pd.type === 'boolean') return `<label>${esc(pd.label)}<input type="checkbox" data-pk="${esc(pd.key)}" ${v ? 'checked' : ''}/></label>`;
        if (pd.type === 'select') return `<label>${esc(pd.label)}<select data-pk="${esc(pd.key)}">${(pd.options ?? []).map((o) => `<option ${String(v) === o ? 'selected' : ''}>${esc(o)}</option>`).join('')}</select></label>`;
        return `<label>${esc(pd.label)}<input type="number" data-pk="${esc(pd.key)}" value="${esc(v)}" ${pd.min !== undefined ? `min="${pd.min}"` : ''} ${pd.max !== undefined ? `max="${pd.max}"` : ''} ${pd.step !== undefined ? `step="${pd.step}"` : ''}/></label>`;
      })
      .join('')}${d.params.length ? '' : '<div class="smNote">No parameters.</div>'}<div class="smRow"><button class="smSmall" data-pa="reset">Defaults</button>${d.params.length ? '<button class="smSmall" data-pa="optimize" title="Walk-forward optimise the parameters of this strategy (Optimize section)">Optimize</button>' : ''}<button class="smSmall smGold" data-pa="close">Close</button></div>`;
    root.appendChild(pop);
    const r = anchor.getBoundingClientRect();
    pop.style.left = `${Math.max(8, Math.min(window.innerWidth - 330, r.left - 240))}px`;
    pop.style.top = `${Math.min(window.innerHeight - pop.offsetHeight - 8, r.bottom + 4)}px`;
    pop.addEventListener('change', (e) => {
      const el = e.target as HTMLInputElement | HTMLSelectElement;
      const k = el.dataset.pk;
      const pd = d.params.find((x) => x.key === k);
      if (!pd) return;
      const cur = { ...(engine.params[d.id] ?? {}) };
      cur[pd.key] = pd.type === 'boolean' ? (el as HTMLInputElement).checked : pd.type === 'number' ? Number(el.value) : el.value;
      engine.params[d.id] = cur;
      engine.saveParams();
    });
    pop.addEventListener('click', (e) => {
      const a = (e.target as HTMLElement).dataset.pa;
      if (a === 'close') closePop();
      if (a === 'optimize') {
        closePop();
        ui.section = 'optimize';
        saveUi();
        void runOptimize([d.id]);
        return renderAll();
      }
      if (a === 'reset') {
        delete engine.params[d.id];
        engine.saveParams();
        openParams(id, anchor);
      }
    });
  };

  // ── Watchlist ─────────────────────────────────────────────────────────────
  const venueOptions = (v: string) =>
    `<optgroup label="Reachable here">${REACHABLE_VENUES.map((x) => `<option ${x === v ? 'selected' : ''}>${x}</option>`).join('')}</optgroup><optgroup label="Blocked on this network (DNS)">${OTHER_VENUES.map((x) => `<option ${x === v ? 'selected' : ''}>${x}</option>`).join('')}</optgroup>${[...REACHABLE_VENUES, ...OTHER_VENUES].includes(v) ? '' : `<option selected>${esc(v)}</option>`}`;
  const tfOptions = (ms: number) => TF_CHOICES.map(([l, v]) => `<option value="${v}" ${v === ms ? 'selected' : ''}>${l}</option>`).join('');
  const renderWatch = () => {
    const el = sec('watch');
    const f = app.feed;
    const rows = watchlist.rows
      .map((r) => {
        const st = watchlist.status.get(r.id);
        const n = engine.active().filter((t) => t.key === watchlist.keyOf(r)).length;
        const stTxt = !st ? '' : st.state === 'error' ? `<span class="smErr" title="${esc(st.msg)}">error: ${esc((st.msg ?? '').slice(0, 60))}</span>` : st.state === 'ok' ? `<span class="smOk">ok</span> ${st.bars} bars · ${st.lastPoll ? new Date(st.lastPoll).toLocaleTimeString() : ''}` : esc(st.msg ? `${st.state}: ${st.msg}` : st.state);
        return `<tr data-row="${r.id}"><td><input type="checkbox" data-wact="on" ${r.on ? 'checked' : ''}/></td><td><select data-wact="venue">${venueOptions(r.venue)}</select></td><td><input data-wact="symbol" value="${esc(r.symbol)}" style="width:90px"/></td><td><select data-wact="tf">${tfOptions(r.tfMs)}</select></td><td>${n ? `<b class="smWarn">${n}</b>` : '0'}</td><td>${stTxt}</td><td><button class="smSmall" data-wact="poll" title="Poll now">↻</button><button class="smSmall" data-wact="del" title="Remove">✕</button></td></tr>`;
      })
      .join('');
    el.innerHTML = `<div class="smBox"><b>Live chart</b><div class="smText">${f ? `${esc(feedKind())} · ${esc(f.symbol)} · ${tfLabel(app.cfg.timeframeMs)} — exact live bars, updates on every trade` : 'no feed connected'}</div></div>
      <div class="smBox"><b>Watchlist rows</b><div class="smNote">Each row polls the venue's candle history once per bar (just after the close) and runs the enabled strategies — no websocket per row. Signals from rows use approximate footprint bars. Reachable here: ${REACHABLE_VENUES.join(', ')}.</div>
        <div class="smScroll"><table class="smTable"><thead><tr><th>On</th><th>Venue</th><th>Symbol</th><th>TF</th><th>Setups</th><th>Status</th><th></th></tr></thead><tbody>${rows || '<tr><td colspan="7" class="smNote">No rows yet.</td></tr>'}</tbody></table></div>
        <div class="smRow"><select data-r="wVenue">${venueOptions('hyperliquid')}</select><input data-r="wSym" placeholder="symbol (BTC, ETH, xyz:CL, R_100…)" style="width:150px"/><select data-r="wTf">${tfOptions(900_000)}</select><button class="smSmall smGold" data-act="wAdd">Add row</button>
        <button class="smSmall" data-act="wAddSet" title="BTC, ETH, SOL on Hyperliquid 15m + WTI on energy 1h">Add starter set</button></div></div>
      <div class="smBox"><b>Peer pairs (SMT divergence)</b><div class="smNote">Detectors on either side receive the other market's closed bars (same timeframe) as ctx.peer — fetched once per bar like a watchlist row, for the live chart too.${f ? ` Live chart peer: ${(() => { const p = watchlist.peerOf(feedKind(), f.symbol); return p ? `${esc(p.symbol)} (${esc(watchlist.peerStatus(p.venue, p.symbol, app.cfg.timeframeMs))})` : 'none configured'; })()}` : ''}</div>
        <table class="smTable"><thead><tr><th>Venue</th><th>Market A</th><th>Market B</th><th></th></tr></thead><tbody>${watchlist.peers.map((p, i) => `<tr><td>${esc(p.venue)}</td><td>${esc(p.a)}</td><td>${esc(p.b)}</td><td><button class="smSmall" data-act="peerDel" data-id="${i}">✕</button></td></tr>`).join('')}</tbody></table>
        <div class="smRow"><select data-r="pVenue">${venueOptions('hyperliquid')}</select><input data-r="pA" placeholder="A (e.g. xyz:SP500)" style="width:110px"/><input data-r="pB" placeholder="B (e.g. BTC)" style="width:110px"/><button class="smSmall" data-act="peerAdd">Add pair</button><button class="smSmall" data-act="peerReset">Defaults</button></div></div>`;
  };

  // ── Backtest & ranking ────────────────────────────────────────────────────
  let rank: RankRow[] = [];
  let rankSel: string | undefined;
  let rankSort: { key: string; desc: boolean } = { key: 'rank', desc: false };
  let rankMsg = '';
  let rankAbort: AbortController | undefined;
  /** Coin-flip control on the same bars as the last ranking. */
  let rankBase: BacktestResult | undefined;
  /** Live-vs-replay repaint check per detector (indicator module's repaintCheck, last 300 bars), filled in the background. */
  const repaintById = new Map<string, { repaints: boolean; issues: number; note: string } | 'pending'>();
  const rankVal = (r: RankRow, k: string): number | string => {
    const s = r.stats;
    switch (k) {
      case 'name':
        return r.name;
      case 'trades':
        return s.trades;
      case 'win':
        return s.winRate;
      case 'avg':
        return s.avgR;
      case 'exp':
        return s.expectancyR;
      case 'pf':
        return Number.isFinite(s.profitFactor) ? s.profitFactor : 1e9;
      case 'dd':
        return s.maxDrawdownR;
      case 'sharpe':
        return s.sharpeR;
      case 'bars':
        return s.avgBarsHeld;
      case 'coin':
        return rankBase ? vsBaseline(r, rankBase).dExp : 0;
      case 'repaint': {
        const x = repaintById.get(r.detector);
        return r.repaint.late + r.repaint.changed + (x && x !== 'pending' ? x.issues : 0);
      }
      default:
        return r.rank;
    }
  };
  const renderBacktest = () => {
    const el = sec('backtest');
    const b = ui.bt;
    const sorted = [...rank].sort((x, y) => {
      const a = rankVal(x, rankSort.key);
      const c = rankVal(y, rankSort.key);
      const cmp = typeof a === 'string' ? a.localeCompare(String(c)) : a - (c as number);
      return rankSort.desc ? -cmp : cmp;
    });
    const th = (k: string, l: string) => `<th data-sort="${k}" class="${rankSort.key === k ? 'sorted' : ''}">${l}${rankSort.key === k ? (rankSort.desc ? ' ▼' : ' ▲') : ''}</th>`;
    const sel = rank.find((r) => r.detector === rankSel);
    el.innerHTML = `<div class="smBox"><b>Batch backtest &amp; ranking</b>
      <div class="smNote">Replays every strategy on the same bars without look-ahead (signal on bar close, market fills next open, limit/stop fills when touched; stop-first when stop and target share a bar), then ranks by expectancy, profit factor and drawdown.</div>
      <div class="smGrid">
        ${field('bt', 'source', 'Bars', b.source, { options: [['chart', 'Current chart bars'], ['history', 'History (venue below)'], ['archive', 'Real trades archive (Binance / Bybit)']], title: 'Real trades archive: every trade with its real buy / sell side from the free Binance Data Vision / Bybit daily files — exact footprint, delta and absorption (desktop app; venue binance or bybit)' })}
        ${field('bt', 'venue', 'Venue', b.venue, { options: [...REACHABLE_VENUES, ...OTHER_VENUES].map((v) => [v, v]) })}
        ${field('bt', 'symbol', 'Symbol', b.symbol)}
        ${field('bt', 'tfMs', 'TF', b.tfMs, { options: TF_CHOICES.map(([l, v]) => [String(v), l]) })}
        ${field('bt', 'bars', 'History bars', b.bars, { min: 100, max: 5000, step: 100 })}
        ${b.source === 'archive' ? field('bt', 'days', 'Archive days', b.days ?? 7, { min: 1, max: 30, step: 1, title: 'Full UTC days ending yesterday; each day is downloaded once and cached' }) : ''}
        ${b.source === 'archive' ? field('bt', 'barKind', 'Bar type', b.barKind ?? 'time', { options: [['time', 'Time (TF)'], ['tick', 'Tick'], ['volume', 'Volume'], ['dollar', 'Dollar'], ['imbalance', 'Imbalance (delta)']], title: 'Non-time bars close on activity; their size is set automatically so bars average about one TF' }) : ''}
        ${field('bt', 'costTicks', 'Costs (ticks RT)', b.costTicks, { min: 0, step: 0.5 })}
        ${field('bt', 'slipTicks', 'Slippage (ticks/side)', b.slipTicks, { min: 0, step: 0.5 })}
        ${field('bt', 'minTrades', 'Min trades to rank', b.minTrades, { min: 1, step: 1 })}
        ${field('bt', 'enabledOnly', 'Enabled only', b.enabledOnly)}
      </div>
      <div class="smRow"><button class="smSmall smGold" data-act="rank">▶ Run ranking</button>${rankAbort ? '<button class="smSmall" data-act="rankStop">Stop</button>' : ''}<span class="smNote">${esc(rankMsg)}</span></div></div>
      ${rankBase ? `<div class="smText">Coin-flip baseline (${esc(rankBase.name)}) on the same bars: ${rankBase.stats.trades} trades · win ${pct(rankBase.stats.winRate)} · exp <b>${rStr(rankBase.stats.expectancyR)}</b> · PF ${num(rankBase.stats.profitFactor)} — ${rank.filter((r) => !vsBaseline(r, rankBase!).beats).length} of ${rank.length} strategies do <b class="smNeg">not</b> beat it (✗).</div>` : ''}
      ${rank.length ? `<div class="smScroll"><table class="smTable"><thead><tr>${th('rank', '#')}${th('name', 'Strategy')}${th('trades', 'Trades')}${th('win', 'Win%')}${th('avg', 'Avg R')}${th('exp', 'Exp R')}${th('pf', 'PF')}${th('dd', 'MaxDD R')}${th('sharpe', 'Sharpe')}${th('bars', 'Bars held')}${th('coin', 'vs coin flip')}${th('repaint', 'Repaints?')}</tr></thead><tbody>${sorted
        .map((r) => `<tr data-act="rankSel" data-id="${esc(r.detector)}" class="${r.detector === rankSel ? 'sel' : ''} ${r.risk === 'account-killer' ? 'killer' : ''}"><td>${Number.isFinite(r.composite) ? r.rank : '–'}</td><td title="${esc(r.family)}">${esc(r.name)}${r.risk === 'account-killer' ? ' <span class="smBadge smKiller">KILLER</span>' : ''}${r.error ? ` <span class="smErr" title="${esc(r.error)}">error</span>` : ''}</td><td>${r.stats.trades}</td><td>${pct(r.stats.winRate)}</td><td class="${r.stats.avgR >= 0 ? 'smPos' : 'smNeg'}">${num(r.stats.avgR)}</td><td class="${r.stats.expectancyR >= 0 ? 'smPos' : 'smNeg'}">${num(r.stats.expectancyR)}</td><td>${num(r.stats.profitFactor)}</td><td>${num(r.stats.maxDrawdownR, 1)}</td><td>${num(r.stats.sharpeR)}</td><td>${num(r.stats.avgBarsHeld, 1)}</td>${coinCell(r)}${repaintCell(r)}</tr>`)
        .join('')}</tbody></table></div>` : ''}
      ${sel ? `<div class="smBox"><b>${esc(sel.name)} — equity in R</b><div class="smNote">${sel.stats.trades} trades · total ${rStr(sel.stats.totalR)} · signals ${sel.signals} · unfilled ${sel.unfilled} · skipped (in position) ${sel.skipped}${sel.approxShare > 0.5 ? ' · ≈ approximate history bars' : ''} · Kelly ${pct(kellyFromR(sel.trades.map((t) => t.resultR)).full, 1)} (half ${pct(kellyFromR(sel.trades.map((t) => t.resultR)).half, 1)})</div><canvas class="smCanvas" data-r="eq"></canvas></div>` : ''}`;
    if (sel) requestAnimationFrame(() => drawEquity(root.querySelector<HTMLCanvasElement>('[data-r="eq"]'), sel));
  };
  const repaintCell = (r: RankRow) => {
    const x = repaintById.get(r.detector);
    const own = r.repaint;
    const yes = own.repaints || (x !== undefined && x !== 'pending' && x.repaints);
    const tip = `${own.late} late-painted · ${own.changed} changed in the replay${x && x !== 'pending' ? ` · live-vs-replay: ${x.note}` : x === 'pending' ? ' · live-vs-replay check running…' : ''}`;
    return `<td title="${esc(tip)}">${yes ? '<b class="smNeg">YES</b>' : x === 'pending' ? '<span class="smNote">…</span>' : '<span class="smOk">no</span>'}</td>`;
  };
  const coinCell = (r: RankRow) => {
    if (!rankBase) return '<td>—</td>';
    const v = vsBaseline(r, rankBase);
    return `<td class="${v.beats ? 'smPos' : 'smNeg'}" title="Expectancy minus the coin-flip baseline's; ✗ = does not beat it on expectancy and profit factor">${v.beats ? '✓' : '✗'} ${rStr(v.dExp)}</td>`;
  };
  let repaintAbort: AbortController | undefined;
  const runRepaintChecks = async (list: Detector[], bars: SBar[], tf: number, tick: number, venue: string, symbol: string) => {
    repaintAbort?.abort();
    const ac = new AbortController();
    repaintAbort = ac;
    const signal = ac.signal;
    repaintById.clear();
    for (const d of list) repaintById.set(d.id, 'pending');
    const tail = bars.slice(-Math.min(bars.length, 300 + 250));
    for (const d of list) {
      if (signal.aborted) break;
      await new Promise((r) => setTimeout(r, 0));
      try {
        const rep = repaintCheck(d, tail, engine.paramsOf(d), { from: Math.max(d.minBars, tail.length - 300), tfMs: tf, tick, venue, symbol, tz: tz() });
        const kinds = rep.issues.reduce<Record<string, number>>((a, i) => ((a[i.kind] = (a[i.kind] ?? 0) + 1), a), {});
        repaintById.set(d.id, { repaints: rep.repaints, issues: rep.issues.length, note: rep.issues.length ? Object.entries(kinds).map(([k, n]) => `${n} ${k}`).join(', ') : `clean over ${rep.barsChecked} bars` });
      } catch (e) {
        repaintById.set(d.id, { repaints: false, issues: 0, note: `check failed: ${e instanceof Error ? e.message : String(e)}` });
      }
      dirty.backtest = true;
      schedule();
    }
  };
  const drawEquity = (cv: HTMLCanvasElement | null, r: BacktestResult) => {
    if (!cv) return;
    const dpr = window.devicePixelRatio || 1;
    const w = cv.clientWidth || 300;
    const h = cv.clientHeight || 150;
    cv.width = w * dpr;
    cv.height = h * dpr;
    const g = cv.getContext('2d')!;
    g.scale(dpr, dpr);
    g.clearRect(0, 0, w, h);
    const eq = r.equity;
    const lo = Math.min(0, ...eq);
    const hi = Math.max(0, ...eq);
    const y = (v: number) => h - 14 - ((v - lo) / (hi - lo || 1)) * (h - 24);
    const x = (i: number) => 30 + (i / Math.max(1, eq.length - 1)) * (w - 36);
    g.strokeStyle = '#3a2a20';
    g.beginPath();
    g.moveTo(30, y(0));
    g.lineTo(w - 6, y(0));
    g.stroke();
    g.fillStyle = '#a8957d';
    g.font = '10px system-ui';
    g.fillText(`${hi.toFixed(1)}R`, 2, y(hi) + 4);
    g.fillText(`${lo.toFixed(1)}R`, 2, y(lo));
    g.strokeStyle = eq[eq.length - 1] >= 0 ? '#f2b705' : '#ff5252';
    g.lineWidth = 1.5;
    g.beginPath();
    eq.forEach((v, i) => (i ? g.lineTo(x(i), y(v)) : g.moveTo(x(i), y(v))));
    g.stroke();
  };
  const runRank = async (onlyIds?: string[]) => {
    rankAbort?.abort();
    const ac = new AbortController();
    rankAbort = ac;
    const base = onlyIds ? detectors.filter((d) => onlyIds.includes(d.id)) : ui.bt.enabledOnly ? detectors.filter((d) => engine.enabled.has(d.id)) : detectors;
    const coin = baselineDetector(detectors);
    const list = base.filter((d) => d.id !== coin.id && !engine.blocked.has(d.id));
    if (!list.length) {
      rankMsg = 'no strategies to test';
      rankAbort = undefined;
      return renderAll();
    }
    try {
      let bars: SBar[];
      let tick: number;
      let venue: string;
      let symbol: string;
      let tf: number;
      let flowFp: FootprintBar[];
      let archiveNote = '';
      if (ui.bt.source === 'chart') {
        if (!app.fp?.bars?.length) throw new Error('no chart bars yet');
        flowFp = app.fp.bars.slice(0, -1);
        bars = flowFp.map(fpToSBar);
        tick = app.grid.rowSize;
        venue = feedKind();
        symbol = app.feed?.symbol ?? '';
        tf = app.cfg.timeframeMs;
      } else if (ui.bt.source === 'archive') {
        const feed = createFeed(ui.bt.venue, ui.bt.symbol);
        if (!feed) throw new Error(`unknown venue "${ui.bt.venue}"`);
        const kind = ui.bt.barKind && ui.bt.barKind !== 'time' ? ui.bt.barKind : undefined;
        const spec = kind ? { kind, size: 0, minutes: Math.max(1, Math.round(ui.bt.tfMs / 60_000)) } : undefined;
        const h = await loadArchiveHistory(
          ui.bt.venue,
          feed.symbol,
          ui.bt.tfMs,
          ui.bt.days ?? 7,
          feed.rowSizeHint,
          (p) => {
            rankMsg = `${p.step === 'download' ? 'downloading' : 'reading'} ${feed.symbol} trades ${p.date} (${p.k + 1}/${p.n})…`;
            dirty.backtest = true;
            schedule();
          },
          spec,
          ac.signal,
        );
        bars = h.bars;
        flowFp = h.fp;
        tick = h.tick;
        venue = ui.bt.venue;
        symbol = feed.symbol;
        tf = ui.bt.tfMs;
        archiveNote = `${spec ? ` · ${barSpecLabel({ ...spec, size: h.barSize ?? 0 })} bars` : ''} · ${h.trades.toLocaleString()} real trades${h.days.some((d) => d.error) ? ` (missing: ${h.days.filter((d) => d.error).map((d) => d.date).join(', ')})` : ''}`;
      } else {
        rankMsg = `loading ${ui.bt.symbol} history from ${ui.bt.venue}…`;
        dirty.backtest = true;
        schedule();
        const h = await loadHistory(ui.bt.venue, ui.bt.symbol, ui.bt.tfMs, ui.bt.bars, ac.signal);
        bars = h.bars;
        flowFp = h.fp;
        tick = h.tick;
        venue = ui.bt.venue;
        symbol = h.feed.symbol;
        tf = ui.bt.tfMs;
      }
      const t0 = performance.now();
      const paramsById: Record<string, Params> = {};
      for (const d of list) paramsById[d.id] = engine.paramsOf(d);
      rank = await batchRankAsync(list, bars, { ...btOpts(tf, tick, venue, symbol), ...replayFlow(flowFp), paramsById, minTrades: ui.bt.minTrades }, (k, n, name) => {
        rankMsg = `testing ${k}/${n} ${name}…`;
        dirty.backtest = true;
        schedule();
      }, ac.signal);
      rankBase = backtestDetector(coin, bars, { ...btOpts(tf, tick, venue, symbol), params: engine.paramsOf(coin) });
      rankMsg = `${list.length} strategies × ${bars.length} bars of ${symbol} ${tfLabel(tf)} in ${((performance.now() - t0) / 1000).toFixed(1)} s${archiveNote}${bars.some((b) => b.approx) ? ' · ≈ includes approximate history bars' : ''}`;
      rankSel = rank[0]?.detector;
      void runRepaintChecks(list, bars, tf, tick, venue, symbol);
      // Seed the per-card edge cache for the live chart.
      if (ui.bt.source === 'chart') for (const r of rank) edgeCache.set(`${liveKey}|${r.detector}`, { n: bars.length, stats: r.stats });
    } catch (e) {
      rankMsg = `failed: ${e instanceof Error ? e.message : String(e)}`;
    } finally {
      if (rankAbort === ac) rankAbort = undefined;
      dirty.backtest = true;
      dirty.money = true;
      schedule();
    }
  };

  // ── Parameter optimizer (walk-forward) ────────────────────────────────────
  const optKv = browserKV();
  let optStored: Record<string, OptimizeResult> = loadOptimized(optKv);
  /** Results of the current / last run (in run order). */
  let optRun: OptimizeResult[] = [];
  let optSel: string | undefined;
  let optMsg = '';
  let optAbort: AbortController | undefined;
  let optPool: EvalPool | undefined;
  /** Rows shown: the last run, else stored results for the chosen market. */
  const optMarket = () => {
    const z = ui.oz;
    return z.source === 'history' ? { venue: z.venue, symbol: z.symbol, tfMs: z.tfMs } : { venue: feedKind(), symbol: app.feed?.symbol ?? '', tfMs: app.cfg.timeframeMs };
  };
  const optRows = (): OptimizeResult[] => {
    if (optRun.length) return optRun;
    const m = optMarket();
    return Object.values(optStored)
      .filter((r) => r.tfMs === m.tfMs && r.venue === m.venue && r.symbol.toUpperCase() === m.symbol.toUpperCase())
      .sort((a, b) => a.name.localeCompare(b.name));
  };
  const optPick = (): Detector[] => {
    const z = ui.oz;
    const ids = z.pick === 'all' ? detectors.map((d) => d.id) : z.pick.startsWith('preset:') ? presetIds(z.pick.slice(7), detectors) : [...engine.enabled];
    return detectors.filter((d) => ids.includes(d.id));
  };
  const runOptimize = async (onlyIds?: string[]) => {
    optAbort?.abort();
    const ac = new AbortController();
    optAbort = ac;
    const z = ui.oz;
    const coin = baselineDetector(detectors);
    const skipped: string[] = [];
    const base = onlyIds ? detectors.filter((d) => onlyIds.includes(d.id)) : optPick();
    const list = base.filter((d) => {
      const bad = d.id === coin.id || engine.blocked.has(d.id) || d.risk === 'account-killer' || pbKillers.has(d.id);
      if (bad) skipped.push(d.name);
      return !bad;
    });
    // A single-strategy run (⚙ → Optimize) keeps the other rows of the same market; a full run starts a new table.
    const mk = (r: { venue: string; symbol: string; tfMs: number }) => `${r.venue}|${r.symbol.toUpperCase()}|${r.tfMs}`;
    const m0 = mk(optMarket());
    optRun = onlyIds ? optRun.filter((r) => !onlyIds.includes(r.detector) && mk(r) === m0) : [];
    optSel = undefined;
    const say = (m: string) => {
      optMsg = m;
      dirty.optimize = true;
      schedule();
    };
    if (!list.length) {
      optAbort = undefined;
      return say(skipped.length ? `${skipped.join(', ')}: account killers / never-a-signal strategies are not optimised.` : 'No strategies picked (enable some, or pick a preset / all).');
    }
    try {
      let bars: SBar[];
      let tick: number;
      let venue: string;
      let symbol: string;
      let tf: number;
      let note = '';
      let flowFp: FootprintBar[] = [];
      if (z.source === 'history') {
        say(`loading ${z.symbol} history from ${z.venue}…`);
        const h = await loadHistory(z.venue, z.symbol, z.tfMs, z.bars, ac.signal);
        bars = h.bars;
        flowFp = h.fp;
        tick = h.tick;
        venue = z.venue;
        symbol = h.feed.symbol;
        tf = z.tfMs;
      } else {
        if (!app.fp?.bars?.length || !app.feed) throw new Error('no chart bars yet');
        const chartFp = app.fp.bars.slice(0, -1);
        const chartBars = chartFp.map(fpToSBar);
        flowFp = chartFp;
        venue = feedKind();
        symbol = app.feed.symbol;
        tf = app.cfg.timeframeMs;
        tick = app.grid.rowSize;
        bars = chartBars;
        if (z.source === 'chartHist') {
          say(`loading ${symbol} ${tfLabel(tf)} history from ${venue}…`);
          try {
            const h = await loadHistory(venue, symbol, tf, z.bars, ac.signal);
            bars = mergeBars(h.bars, chartBars).slice(-Math.max(z.bars, chartBars.length));
            // Chart footprints (exact when replayed from trades) win over candle-derived history at the same times.
            flowFp = [...h.fp.filter((b) => b.start < (chartFp[0]?.start ?? Infinity)), ...chartFp];
          } catch (e) {
            if (ac.signal.aborted) throw e;
            note = ` · history unavailable (${e instanceof Error ? e.message : String(e)}), chart bars only`;
          }
        }
      }
      if (bars.length < 300) throw new Error(`only ${bars.length} bars — need ≥ 300 for walk-forward folds`);
      const bt = { ...btOpts(tf, tick, venue, symbol), ...replayFlow(flowFp) };
      const data = { bars, venue, symbol, bt, coin: coinTrades(coin, { bars, bt }) };
      if (z.workers && !optPool) optPool = EvalPool.create();
      if (z.workers && optPool) optPool.setData(bars, bt);
      const pool = z.workers ? optPool : undefined;
      const exact = bars.filter((b) => !b.approx).length;
      const dataNote = `${bars.length} bars of ${symbol} ${tfLabel(tf)} (${exact} exact chart bars, ${bars.length - exact} approx history) ${new Date(bars[0].t).toLocaleDateString()} → ${new Date(bars[bars.length - 1].t).toLocaleString()}${note}`;
      const t0 = performance.now();
      let evals = 0;
      for (let k = 0; k < list.length; k++) {
        if (ac.signal.aborted) break;
        const d = list[k];
        if (d.venues && !d.venues.includes(venue)) {
          skipped.push(`${d.name} (not for ${venue})`);
          continue;
        }
        const r = await optimizeDetector(d, data, { budget: z.budget, folds: z.folds, mode: z.mode, minIsTrades: z.minIs, minOosTrades: z.minOos, margin: z.margin, seed: z.seed }, {
          signal: ac.signal,
          evaluator: pool?.evaluator(10),
          parallel: pool?.size ?? 1,
          onProgress: (p) => {
            const el = (performance.now() - t0) / 1000;
            say(`${k + 1}/${list.length} ${d.name}: ${p.done}/${p.total} replays (${p.phase}) · ${((evals + p.done) / Math.max(0.001, el)).toFixed(1)} evals/s${pool ? ` · ${pool.size} workers` : ''}`);
          },
        });
        evals += r.evaluations;
        if (ac.signal.aborted) break; // a cancelled detector's partial search is not kept
        optRun = optRun.filter((x) => x.detector !== r.detector || mk(x) !== mk(r));
        optRun.push(r);
        optStored = saveOptimized(optKv, [r]);
        dirty.optimize = true;
        schedule();
      }
      const secs = (performance.now() - t0) / 1000;
      const done = optRun.filter((r) => list.some((d) => d.id === r.detector));
      const cnt = (v: OptimizeResult['verdict'][]) => done.filter((r) => v.includes(r.verdict)).length;
      optMsg = `${ac.signal.aborted ? 'Cancelled — ' : ''}${done.length} strateg${done.length === 1 ? 'y' : 'ies'} · ${evals} replays in ${secs.toFixed(1)} s (${(evals / Math.max(0.001, secs)).toFixed(1)} evals/s, ${pool ? `${pool.size} workers` : 'UI thread'}) · ${cnt(['apply'])} recommended, ${cnt(['keep'])} keep defaults, ${cnt(['insufficient', 'skipped'])} not enough data / not optimised · ${dataNote}${skipped.length ? ` · skipped: ${skipped.join(', ')}` : ''}`;
      if (onlyIds?.length === 1) optSel = onlyIds[0];
      else if (optRun.length === 1) optSel = optRun[0].detector;
    } catch (e) {
      optMsg = ac.signal.aborted ? 'cancelled' : `failed: ${e instanceof Error ? e.message : String(e)}`;
    } finally {
      if (optAbort === ac) optAbort = undefined;
      dirty.optimize = true;
      schedule();
    }
  };
  const VERDICT: Record<OptimizeResult['verdict'], [string, string]> = {
    apply: ['Apply recommended', 'smOptApply'],
    keep: ['Keep defaults', 'smOptKeep'],
    insufficient: ['Not enough trades', 'smOptNone'],
    skipped: ['Not optimised', 'smOptNone'],
  };
  const pair = (a: string, b: string, cls = '') => `<span class="smNote">${a}</span> → <b class="${cls}">${b}</b>`;
  const pfS = (x: number) => (x >= 999 ? '∞' : num(x));
  const coinMark = (x: StatsLite, r: OptimizeResult) => {
    const ok = x.trades > 0 && x.expectancyR > 0 && x.expectancyR > r.oosCoin.expectancyR && x.profitFactor > r.oosCoin.profitFactor;
    return `<b class="${ok ? 'smPos' : 'smNeg'}">${ok ? '✓' : '✗'}</b>`;
  };
  const sameParams = (a: Params | undefined, b: Params) => !!a && Object.keys(b).every((k) => a[k] === b[k]);
  const renderOptimize = () => {
    const el = sec('optimize');
    const z = ui.oz;
    // Start the workers early: they load their modules while the user picks settings.
    if (z.workers && !optPool) optPool = EvalPool.create();
    const rows = optRows();
    const sel = rows.find((r) => r.detector === optSel);
    const pickOpts: Array<[string, string]> = [['enabled', `Enabled strategies (${engine.enabled.size})`], ['all', `All (${detectors.length}, minus account killers)`], ...PRESETS.map((p) => [`preset:${p.id}`, `Preset: ${p.name} (${presetIds(p.id, detectors).length})`] as [string, string])];
    const statsRow = (r: OptimizeResult) => {
      const d = r.oosDefault;
      const o = r.oosOpt;
      const applied = r.changed.length > 0 && sameParams(engine.params[r.detector], r.best);
      const custom = !!engine.params[r.detector] && !applied;
      const st = staleness(r);
      const cls = (x: number) => (x >= 0 ? 'smPos' : 'smNeg');
      const [vl, vc] = VERDICT[r.verdict];
      return `<tr data-act="optSel" data-id="${esc(r.detector)}" class="${r.detector === optSel ? 'sel' : ''}">
        <td title="${esc(r.reason)}">${esc(r.name)}${st.stale ? ` <span class="smBadge smOptNone" title="${esc(st.note)}">stale</span>` : ''}${r.flags.length ? ` <span class="smWarn" title="${esc(r.flags.join('\n'))}">⚠</span>` : ''}${needsDelta(engine.detector(r.detector) ?? ({ id: r.detector, family: '', summary: '' } as Detector)) ? ' <span class="smNote">(order flow)</span>' : ''}</td>
        <td>${pair(String(d.trades), String(o.trades))}</td>
        <td>${pair(pct(d.winRate), pct(o.winRate))}</td>
        <td>${pair(num(d.avgR), num(o.avgR), cls(o.avgR))}</td>
        <td>${pair(rStr(d.expectancyR), rStr(o.expectancyR), cls(o.expectancyR))}</td>
        <td>${pair(pfS(d.profitFactor), pfS(o.profitFactor))}</td>
        <td>${pair(num(d.maxDrawdownR, 1), num(o.maxDrawdownR, 1))}</td>
        <td title="Robustness: neighbour parameters score alike. Stability: fold winners agree.">${r.verdict === 'skipped' ? '—' : `${num(r.robustness)} / ${num(r.stability)}`}</td>
        <td title="Coin flip on the same OOS bars: ${r.oosCoin.trades} trades, ${rStr(r.oosCoin.expectancyR)} per trade, PF ${pfS(r.oosCoin.profitFactor)}. ✓ = positive expectancy above the coin flip's and a higher profit factor.">${coinMark(d, r)} → ${coinMark(o, r)} <span class="smNote">(coin ${rStr(r.oosCoin.expectancyR)})</span></td>
        <td><span class="smBadge ${vc}" title="${esc(r.reason)}">${vl}</span>${applied ? ' <span class="smBadge smOptApply" title="These optimised parameters are live">live</span>' : custom ? ' <span class="smBadge smOptNone" title="Custom (non-default) parameters are live">custom</span>' : ''}</td>
        <td class="smNowrap">${r.verdict === 'apply' && !applied ? `<button class="smSmall smGold" data-act="optApply" data-id="${esc(r.detector)}">Apply</button>` : ''}${engine.params[r.detector] ? `<button class="smSmall" data-act="optRevert" data-id="${esc(r.detector)}" title="Back to the default parameters">Revert</button>` : ''}</td></tr>`;
    };
    const detail = (r: OptimizeResult) => {
      const st = staleness(r);
      const keys = Object.keys(r.defaults);
      const det = engine.detector(r.detector);
      const live = det ? engine.paramsOf(det) : r.defaults;
      const lt = (s: StatsLite) => `${s.trades} tr · win ${pct(s.winRate)} · ${rStr(s.expectancyR)} · PF ${pfS(s.profitFactor)}`;
      return `<div class="smBox"><b>${esc(r.name)}</b> <span class="smNote">${esc(r.venue)} · ${esc(r.symbol)} · ${tfLabel(r.tfMs)} · ${r.bars} bars ${new Date(r.from).toLocaleDateString()} → ${new Date(r.to).toLocaleString()}${r.approxShare > 0.5 ? ` · ${pct(r.approxShare)} approx bars` : ''}</span>
        <div class="smText">${esc(r.reason)}</div>
        ${r.flags.map((f) => `<div class="smKillerNote">⚠ ${esc(f)}</div>`).join('')}
        ${keys.length ? `<table class="smTable"><thead><tr><th>Parameter</th><th>Default</th><th>Optimised</th><th>Live now</th></tr></thead><tbody>${keys.map((k) => `<tr><td>${esc(det?.params.find((p) => p.key === k)?.label ?? k)}</td><td>${esc(r.defaults[k])}</td><td class="${r.changed.includes(k) ? 'smWarn' : ''}">${esc(r.best[k])}</td><td>${esc(live[k])}</td></tr>`).join('')}</tbody></table>` : ''}
        ${r.folds.length ? `<div class="smNote">Walk-forward (${r.mode}, ${r.folds.length} folds): each fold picks the best neighbourhood-smoothed robust score on its in-sample bars only, then trades the next unseen slice.</div>
        <div class="smScroll"><table class="smTable"><thead><tr><th>Fold</th><th>In-sample bars</th><th>OOS bars</th><th>Chosen</th><th>OOS optimised</th><th>OOS defaults</th></tr></thead><tbody>${r.folds
          .map((f, i) => `<tr><td>${i + 1}</td><td>${f.isFrom}–${f.isTo - 1}</td><td>${f.oosFrom}–${f.oosTo - 1}</td><td class="smNote">${esc(Object.entries(f.params).filter(([k]) => r.defaults[k] !== f.params[k]).map(([k, v]) => `${k}=${v}`).join(', ') || 'defaults')}</td><td>${lt(f.oosOpt)}</td><td>${lt(f.oosDef)}</td></tr>`)
          .join('')}</tbody></table></div>` : ''}
        <div class="smNote">Full sample (in-sample, optimistic): optimised ${lt(r.fullBest)} vs defaults ${lt(r.fullDefault)}. ${r.evaluations} replays of ${r.spaceSize >= 1e12 ? 'more than 10¹²' : r.spaceSize.toLocaleString()} combinations in ${(r.ms / 1000).toFixed(1)} s (${num(r.evalsPerSec, 1)} evals/s). ${esc(st.note)}</div></div>`;
    };
    const m = optMarket();
    el.innerHTML = `<div class="smBox"><b>Parameter optimizer (walk-forward)</b>
      <div class="smNote">Tunes each strategy's ⚙ parameters on past bars, then checks them on bars the optimiser never saw. The objective is <b>robust expectancy in R per trade</b> (lower confidence bound, minus drawdown and too-few-trades penalties), <b>not win rate</b>: a high win rate with a bad reward:risk still loses money. New parameters are only recommended when they beat the defaults out-of-sample by the margin <b>and</b> beat the coin flip; otherwise: keep defaults.</div>
      <div class="smGrid">
        ${field('oz', 'pick', 'Strategies', z.pick, { options: pickOpts })}
        ${field('oz', 'source', 'Bars', z.source, { options: [['chartHist', 'Chart symbol: history + chart bars'], ['chart', 'Chart bars only (exact)'], ['history', 'History (venue below)']] })}
        ${z.source === 'history' ? `${field('oz', 'venue', 'Venue', z.venue, { options: [...REACHABLE_VENUES, ...OTHER_VENUES].map((v) => [v, v]) })}${field('oz', 'symbol', 'Symbol', z.symbol)}${field('oz', 'tfMs', 'TF', z.tfMs, { options: TF_CHOICES.map(([l, v]) => [String(v), l]) })}` : ''}
        ${z.source !== 'chart' ? field('oz', 'bars', 'History bars', z.bars, { min: 300, max: 5000, step: 100 }) : ''}
        ${field('oz', 'budget', 'Budget (replays / strategy)', z.budget, { min: 10, max: 1000, step: 10, title: 'Evaluations per strategy (60–150 is a good range). Small grids are searched exhaustively.' })}
        ${field('oz', 'folds', 'Walk-forward folds', z.folds, { min: 2, max: 8, step: 1 })}
        ${field('oz', 'mode', 'Fold mode', z.mode, { options: [['anchored', 'Anchored (growing in-sample)'], ['rolling', 'Rolling (fixed window)']] })}
        ${field('oz', 'minIs', 'Min in-sample trades', z.minIs, { min: 1, step: 1 })}
        ${field('oz', 'minOos', 'Min OOS trades', z.minOos, { min: 1, step: 1 })}
        ${field('oz', 'margin', 'Required OOS gain (R/trade)', z.margin, { min: 0, step: 0.01 })}
        ${field('oz', 'seed', 'Seed', z.seed, { step: 1 })}
        ${field('oz', 'workers', 'Worker threads', z.workers, { title: 'Run replays in parallel Web Workers (falls back to the UI thread)' })}
      </div>
      <div class="smNote">Market: ${esc(m.venue)} · ${esc(m.symbol)} · ${tfLabel(m.tfMs)}. Costs, slippage, exit model, window and HTF multiple come from Backtest &amp; rank / Settings. Order-flow strategies that need real delta are not tuned on approximate (candle-derived) history. Account killers are never optimised.</div>
      <div class="smRow"><button class="smSmall smGold" data-act="optRun" ${optAbort ? 'disabled' : ''}>▶ Optimize</button>${optAbort ? '<button class="smSmall" data-act="optStop">Cancel</button>' : ''}
        <button class="smSmall" data-act="optApplyAll" ${rows.some((r) => r.verdict === 'apply') ? '' : 'disabled'}>Apply all recommended (${rows.filter((r) => r.verdict === 'apply').length})</button>
        <button class="smSmall" data-act="optRevertAll" ${rows.some((r) => engine.params[r.detector]) ? '' : 'disabled'}>Revert to defaults</button></div>
      <div class="smNote" data-r="optMsg">${esc(optMsg)}</div></div>
      <div class="smKillerNote">Optimised on past data — future results can differ. Re-optimise periodically; prefer strategies that beat the coin flip out-of-sample.</div>
      ${rows.length ? `<div class="smNote">${optRun.length ? 'This run' : 'Saved results for this market'}: out-of-sample, defaults → optimised. Click a row for folds and parameters.</div>
      <div class="smScroll"><table class="smTable smOptTable"><thead><tr><th>Strategy</th><th>Trades</th><th>Win%</th><th>Avg R</th><th>Expectancy</th><th>PF</th><th>MaxDD R</th><th>Robust / stable</th><th>Beats coin flip (def → opt)</th><th>Verdict</th><th></th></tr></thead><tbody>${rows.map(statsRow).join('')}</tbody></table></div>` : `<div class="smNote">No results yet for this market. Pick strategies and press Optimize (or use Optimize in a strategy's ⚙ popover).</div>`}
      ${sel ? detail(sel) : ''}`;
  };

  // ── Reality check / red flags ─────────────────────────────────────────────
  const renderReality = () => {
    const el = sec('reality');
    const c = ui.claim;
    const r = claimCheck(c.winPct, c.risk, c.reward);
    el.innerHTML = `<div class="smBox"><b>Red flags (social-media strategies)</b>${RED_FLAGS.map((f) => `<div class="smKillerNote">⚠ ${esc(f)}</div>`).join('')}</div>
      <div class="smBox"><b>Claim checker</b><div class="smNote">Enter a claimed win rate and its risk : reward. Expectancy per trade = win% × (reward ÷ risk) − loss%.</div>
        <div class="smGrid">${field('claim', 'winPct', 'Claimed win rate %', c.winPct, { min: 0, max: 100, step: 1 })}${field('claim', 'risk', 'Risk (R:R left side)', c.risk, { min: 0, step: 0.1 })}${field('claim', 'reward', 'Reward (R:R right side)', c.reward, { min: 0, step: 0.1 })}</div>
        <div class="smText">Reward:risk ${num(r.rr)} · expectancy <b class="${r.verdict === 'positive' ? 'smPos' : 'smNeg'}">${rStr(r.expectancyR)} per trade</b> · break-even win rate <b>${pct(r.breakEvenWinRate, 1)}</b> → ${r.verdict === 'positive' ? '<span class="smOk">positive on paper — now prove it with a costs-included backtest</span>' : r.verdict === 'zero' ? '<span class="smWarn">break-even before costs = a loser after costs</span>' : '<span class="smNeg">NEGATIVE: loses money even at the claimed win rate</span>'}</div>
        <div class="smNote">Example: 90% wins at 1:10 risk-to-reward (risk 10, reward 1) → 0.9 × 0.1 − 0.1 = −0.01R per trade, before costs.</div></div>
      <div class="smBox"><b>Worth testing</b><div class="smNote">${esc(WORTH_TESTING)}</div><div class="smRow"><button class="smSmall smGold" data-act="preset" data-id="social">Enable &amp; rank "Social: worth testing" (${presetIds('social', detectors).length})</button></div>
        <div class="smNote">Every ranking includes a deterministic coin-flip control (random entry, 1:2 R:R) on the same bars and a repaint check.</div></div>`;
  };

  // ── Money & risk ──────────────────────────────────────────────────────────
  const mm = { entry: 0, stop: 0, dir: 'long' as 'long' | 'short', adds: 3, stepR: 1, shrink: 0.5, beR: 1, beTicks: 1, kWin: 0.5, kAvgW: 2, kAvgL: 1, kDet: '' };
  let stakingRes: ReturnType<typeof simulateStaking>[] = [];
  const renderMoney = () => {
    const el = sec('money');
    const st = engine.settings;
    const last = app.lastTrade?.price ?? 0;
    if (!mm.entry && last) {
      mm.entry = last;
      mm.stop = Number((last * 0.99).toFixed(decimalsFor(app.grid?.rowSize ?? 0.01)));
    }
    const tick = app.grid?.rowSize ?? 0.01;
    const pv = st.tickValue > 0 ? st.tickValue / tick : st.pointValue;
    const sz = sizePosition({ account: st.account, riskPct: st.riskPct, entry: mm.entry, stop: mm.stop, pointValue: pv, lotStep: st.lotStep, minQty: st.minQty || undefined, maxQty: st.maxQty || undefined });
    const scale = scaleOutPlan(mm.dir, mm.entry, mm.stop, sz.qty, [1, 2, 3], st.exit.fractions, st.lotStep);
    const be = breakevenRule(mm.dir, mm.entry, mm.stop, mm.beR, mm.beTicks, tick);
    const pyr = pyramidPlan(mm.dir, mm.entry, mm.stop, sz.qty, mm.adds, mm.stepR, mm.shrink, pv);
    const k = kelly(mm.kWin, mm.kAvgW, mm.kAvgL);
    const detRs = mm.kDet === '__live' ? engine.resultSeries() : mm.kDet ? rank.find((r) => r.detector === mm.kDet)?.trades.map((t) => t.resultR) ?? engine.resultSeries(mm.kDet) : [];
    const kd = kellyFromR(detRs);
    const eqf = equityCurveFilter(engine.resultSeries(), st.equityMa);
    const ps = prop.tr.status(new Date().toISOString().slice(0, 10));
    const pr = prop.tr.rules;
    const pxs = (p: number) => fmtPrice(p, tick);
    el.innerHTML = `
      <div class="smBox"><b>Position size — fixed fractional</b>
        <div class="smGrid">${field('mm', 'dir', 'Direction', mm.dir, { options: [['long', 'Long'], ['short', 'Short']] })}${field('mm', 'entry', 'Entry', mm.entry, { step: tick })}${field('mm', 'stop', 'Stop', mm.stop, { step: tick })}${field('set', 'account', 'Account $', st.account)}${field('set', 'riskPct', 'Risk %', st.riskPct, { step: 0.1, min: 0 })}${field('set', 'pointValue', '$ per 1.0 move / unit', st.pointValue, { step: 0.01 })}${field('set', 'tickValue', '$ per tick / unit (0 = use point value)', st.tickValue, { step: 0.01 })}${field('set', 'lotStep', 'Lot step', st.lotStep, { step: 0.001 })}</div>
        <div class="smText">Size <b>${qtyStr(sz.qty)}</b> units · risk <b>${usd(sz.riskUsd)}</b> of ${usd(sz.budget)} budget · ${usd(sz.riskPerUnit)} per unit ${sz.note ? `<span class="smWarn">(${esc(sz.note)})</span>` : ''} <button class="smSmall" data-act="mmLast">Use last price</button></div></div>
      <div class="smBox"><b>Scale-out plan (1R / 2R / 3R) &amp; breakeven</b>
        <table class="smTable"><thead><tr><th>Level</th><th>Price</th><th>Qty</th><th>R locked if rest stops at BE</th></tr></thead><tbody>${scale.map((l) => `<tr><td>${l.r}R</td><td>${pxs(l.price)}</td><td>${qtyStr(l.qty)}</td><td>${rStr(l.lockedR)}</td></tr>`).join('')}</tbody></table>
        <div class="smGrid">${field('mm', 'beR', 'Breakeven after (R)', mm.beR, { step: 0.5 })}${field('mm', 'beTicks', 'BE offset (ticks)', mm.beTicks, { step: 1 })}${field('set', 'exit.breakevenAfterTp1', 'Engine: stop → BE after TP1', st.exit.breakevenAfterTp1)}</div>
        <div class="smText">At ${pxs(be.triggerPrice)} move the stop to <b>${pxs(be.newStop)}</b>. Engine exit split: ${st.exit.fractions.map((f) => pct(f)).join(' / ')} per target.</div></div>
      <div class="smBox"><b>Pyramiding plan (add to winners)</b>
        <div class="smGrid">${field('mm', 'adds', 'Adds', mm.adds, { min: 1, max: 6, step: 1 })}${field('mm', 'stepR', 'Every (R)', mm.stepR, { step: 0.5 })}${field('mm', 'shrink', 'Size × each add', mm.shrink, { step: 0.1, min: 0.1, max: 1 })}</div>
        <table class="smTable"><thead><tr><th>#</th><th>Add @</th><th>Qty</th><th>Stop (all)</th><th>Avg entry</th><th>Open risk</th></tr></thead><tbody>${pyr.map((p) => `<tr><td>${p.n || 'entry'}</td><td>${pxs(p.price)}</td><td>${qtyStr(p.qty)}</td><td>${pxs(p.stop)}</td><td>${pxs(p.avgEntry)}</td><td class="${p.openRiskUsd <= 0 ? 'smPos' : ''}">${p.openRiskUsd <= 0 ? `locked ${usd(-p.openRiskUsd)}` : usd(p.openRiskUsd)}</td></tr>`).join('')}</tbody></table></div>
      <div class="smBox"><b>Kelly / half-Kelly</b>
        <div class="smGrid">${field('mm', 'kWin', 'Win rate (0–1)', mm.kWin, { step: 0.01, min: 0, max: 1 })}${field('mm', 'kAvgW', 'Avg win (R)', mm.kAvgW, { step: 0.1 })}${field('mm', 'kAvgL', 'Avg loss (R)', mm.kAvgL, { step: 0.1 })}${field('mm', 'kDet', 'From stats', mm.kDet, { options: [['', '— manual —'], ['__live', 'Live journal (all)'], ...detectors.map((d) => [d.id, d.name] as [string, string])] })}</div>
        <div class="smText">Manual: Kelly <b>${pct(k.full, 1)}</b> · half <b>${pct(k.half, 1)}</b> risk per trade · edge ${rStr(k.edge)}</div>
        ${mm.kDet ? `<div class="smText">${esc(mm.kDet === '__live' ? 'Live journal' : engine.detector(mm.kDet)?.name ?? mm.kDet)} (${kd.n} trades${rank.some((r) => r.detector === mm.kDet) ? ', last ranking' : ', live history'}): Kelly <b>${pct(kd.full, 1)}</b> · half <b>${pct(kd.half, 1)}</b>${kd.n < 30 ? ' <span class="smWarn">(fewer than 30 trades — unreliable)</span>' : ''}</div>` : ''}
        <div class="smNote">Kelly maximises growth but has brutal drawdowns; most traders cap risk at ≤ half-Kelly and ≤ 1–2%.</div></div>
      <div class="smBox"><b>Staking systems — simulators only (risk of ruin, Monte Carlo)</b>
        <div class="smGrid">${field('stk', 'winProb', 'Win probability', ui.staking.winProb, { step: 0.01, min: 0, max: 1 })}${field('stk', 'payoff', 'Win payoff (× stake)', ui.staking.payoff, { step: 0.1 })}${field('stk', 'basePct', 'Base stake %', ui.staking.basePct, { step: 0.1 })}${field('stk', 'trades', 'Trades / run', ui.staking.trades, { step: 50 })}${field('stk', 'runs', 'Runs', ui.staking.runs, { step: 100 })}</div>
        <div class="smRow"><button class="smSmall smGold" data-act="stake">Simulate all systems</button><span class="smNote">Ruin = equity falls 50% or the system cannot fund its next stake.</span></div>
        ${stakingRes.length ? `<table class="smTable"><thead><tr><th>System</th><th>Risk of ruin</th><th>Median end</th><th>5%</th><th>95%</th><th>Median max DD</th></tr></thead><tbody>${stakingRes.map((r) => `<tr class="${r.killer ? 'killer' : ''}"><td>${esc(STAKING[r.system].name)} ${r.killer ? '<span class="smBadge smKiller">⚠ ACCOUNT KILLER</span>' : ''}</td><td class="${r.riskOfRuin > 0.05 ? 'smNeg' : 'smPos'}">${pct(r.riskOfRuin, 1)}</td><td>${usd(r.medianFinal)}</td><td>${usd(r.p5Final)}</td><td>${usd(r.p95Final)}</td><td>${pct(r.medianMaxDD)}</td></tr>`).join('')}</tbody></table>` : ''}
        <div class="smKillerNote">⚠ Martingale, D'Alembert, Labouchère and Fibonacci staking increase the stake after losses. With any losing streak long enough they ruin the account — they are simulators here and are never used to size signals.</div></div>
      <div class="smBox"><b>Equity-curve trading</b>
        <div class="smGrid">${field('set', 'equityPause', 'Pause alerts when equity < MA', st.equityPause)}${field('set', 'equityMa', 'MA period (trades)', st.equityMa, { min: 2, step: 1 })}</div>
        <div class="smText">Journal equity ${rStr(eqf.equity)} · MA ${Number.isFinite(eqf.ma) ? rStr(eqf.ma) : 'n/a (need more trades)'} → <b class="${eqf.pause ? 'smNeg' : 'smPos'}">${eqf.pause ? 'BELOW MA — pause' : 'trade'}</b>. While paused, setups are still tracked as shadow trades so the curve can recover.</div></div>
      <div class="smBox"><b>Prop-firm rules tracker</b>
        <div class="smRow">${Object.keys(PROP_PRESETS).map((k2) => `<button class="smSmall" data-act="propPreset" data-id="${esc(k2)}">${esc(k2)}</button>`).join('')}<label class="smNote"><input type="checkbox" data-act="propAuto" ${prop.auto ? 'checked' : ''}/> auto-add paper fills</label><button class="smSmall smDanger" data-act="propReset">Reset account</button></div>
        <div class="smNote">${esc(pr.name)} — presets are generic; enter your firm's exact values.</div>
        <div class="smGrid">${field('prop', 'startBalance', 'Start balance', pr.startBalance)}${field('prop', 'dailyLossLimit', 'Daily loss limit $ (0 = none)', pr.dailyLossLimit)}${field('prop', 'trailingDrawdown', 'Trailing drawdown $', pr.trailingDrawdown)}${field('prop', 'trailingMode', 'Trailing', pr.trailingMode, { options: [['intraday', 'Intraday (incl. open P&L)'], ['eod', 'End of day']] })}${field('prop', 'trailLockOffset', 'Stops trailing at start +$', pr.trailLockOffset)}${field('prop', 'consistencyPct', 'Consistency: best day ≤ % of profit', pr.consistencyPct)}${field('prop', 'maxContracts', 'Max contracts', pr.maxContracts)}${field('prop', 'profitTarget', 'Profit target $', pr.profitTarget)}</div>
        <div class="smRow"><input type="number" data-r="propPnl" placeholder="trade P&amp;L $" style="width:110px"/><input type="number" data-r="propQty" placeholder="contracts" value="1" style="width:80px"/><input type="date" data-r="propDay" value="${new Date().toISOString().slice(0, 10)}"/><button class="smSmall" data-act="propAdd">Add trade</button></div>
        <div class="smText">Balance <b>${usd(ps.balance)}</b> · threshold <b>${usd(ps.threshold)}</b>${ps.thresholdLocked ? ' (locked)' : ''} · room <b class="${ps.distanceToThreshold < (pr.trailingDrawdown || 1) * 0.25 ? 'smNeg' : ''}">${usd(ps.distanceToThreshold)}</b> · today ${usd(ps.todayPnl)}${Number.isFinite(ps.dailyRemaining) ? ` (daily room ${usd(ps.dailyRemaining)})` : ''} · profit ${usd(ps.totalProfit)}${pr.profitTarget ? ` / ${usd(pr.profitTarget)}` : ''} · best day ${pct(ps.bestDayShare / 100)} ${ps.consistencyOk ? '<span class="smOk">consistency ok</span>' : '<span class="smNeg">consistency rule broken</span>'}</div>
        ${ps.failed ? `<div class="smKillerNote">FAILED: ${ps.breaches.map(esc).join(' · ')}</div>` : ps.passed ? '<div class="smText smOk"><b>Target reached with rules respected.</b></div>' : ''}
        ${ps.days.length ? `<div class="smNote">${ps.days.slice(-10).map((d) => `${d.day}: <span class="${d.pnl >= 0 ? 'smPos' : 'smNeg'}">${usd(d.pnl)}</span>`).join(' · ')}</div>` : ''}</div>`;
  };

  // ── Options builder ───────────────────────────────────────────────────────
  const renderOptions = () => {
    const el = sec('options');
    const o = ui.opt;
    const S = o.S > 0 ? o.S : app.lastTrade?.price ?? 100;
    const width = o.width > 0 ? o.width : niceWidth(S);
    let html = `<div class="smBox"><b>Options structure builder (Black-Scholes, your IV)</b>
      <div class="smNote">Plan multi-leg structures from the playbook: legs are priced with Black-Scholes at the IV you enter (flat smile). For live Deribit IV and GEX open the <a href="#" data-act="openTab" data-id="optionsTab">Options tab</a>.</div>
      <div class="smGrid">${field('opt', 'id', 'Structure', o.id, { options: STRUCTURES.map((s) => [s.id, s.name]) })}${field('opt', 'S', 'Underlying (0 = last)', o.S, { step: 0.01 })}${field('opt', 'ivPct', 'IV %', o.ivPct, { step: 1 })}${field('opt', 'days', 'Days to expiry', o.days, { step: 1 })}${field('opt', 'width', 'Strike step (0 = auto)', o.width, { step: 0.5 })}${field('opt', 'qty', 'Units per leg', o.qty, { step: 1 })}${field('opt', 'ratePct', 'Rate %', o.ratePct, { step: 0.25 })}${field('opt', 'farDays', 'Far expiry days', o.farDays, { step: 1 })}${field('opt', 'ivAfterPct', 'IV after event % (T+1 curve)', o.ivAfterPct, { step: 1 })}</div></div>`;
    try {
      const def = STRUCTURES.find((s) => s.id === o.id) ?? STRUCTURES[0];
      const a = analyzeStructure(def.id, { S, iv: o.ivPct / 100, days: o.days, width, qty: o.qty, r: o.ratePct / 100, farDays: def.far ? o.farDays : undefined, ivAfter: o.ivAfterPct / 100 });
      const d = decimalsFor(width < 1 ? width / 10 : 0.01);
      const p = (x: number) => x.toFixed(d);
      html += `<div class="smBox"><b>${esc(def.name)}</b><div class="smNote">${esc(def.desc)}</div>
        <table class="smTable"><thead><tr><th>Leg</th><th>Strike</th><th>Qty</th><th>Price</th><th>Expiry</th></tr></thead><tbody>${a.legs.map((l) => `<tr><td>${l.qty > 0 ? 'Long' : 'Short'} ${l.kind}</td><td>${l.strike !== undefined ? p(l.strike) : '—'}</td><td>${l.qty}</td><td>${p(l.entry)}</td><td>${l.expiry ? `${Math.round((l.expiry - Date.now()) / 86_400_000)}d` : '—'}</td></tr>`).join('')}</tbody></table>
        <div class="smText">Net ${a.netPremium >= 0 ? 'credit' : 'debit'} <b>${usd(Math.abs(a.netPremium))}</b> · max profit <b class="smPos">${usd(a.maxProfit)}</b> · max loss <b class="smNeg">${usd(a.maxLoss)}</b> · breakevens <b>${a.breakevens.map(p).join(', ') || 'none'}</b> · POP <b>${pct(a.pop, 1)}</b></div>
        <div class="smText">Greeks: Δ ${num(a.greeks.delta, 3)} · Γ ${num(a.greeks.gamma, 5)} · vega ${num(a.greeks.vega)} per vol pt · θ ${num(a.greeks.theta)} per day</div>
        ${a.maxLoss === Infinity ? '<div class="smKillerNote">Unlimited risk: size by the loss of a 3-σ move, not by margin.</div>' : ''}
        <canvas class="smCanvas" data-r="opt" style="height:180px"></canvas><div class="smNote">Gold: P&amp;L at first expiry · dashed: tomorrow at the post-event IV · vertical line: spot.</div></div>`;
      el.innerHTML = html;
      requestAnimationFrame(() => drawPayoff(root.querySelector<HTMLCanvasElement>('[data-r="opt"]'), a.curve, S));
    } catch (e) {
      el.innerHTML = html + `<div class="smErr">${esc(e instanceof Error ? e.message : String(e))}</div>`;
    }
  };
  const niceWidth = (S: number) => {
    const raw = S * 0.025;
    const p = 10 ** Math.floor(Math.log10(raw));
    const m = raw / p;
    return (m < 1.5 ? 1 : m < 3.5 ? 2.5 : m < 7.5 ? 5 : 10) * p;
  };
  const drawPayoff = (cv: HTMLCanvasElement | null, curve: Array<{ price: number; atExpiry: number; tPlusN: number }>, S: number) => {
    if (!cv) return;
    const pts = curve.filter((c) => c.price >= S * 0.7 && c.price <= S * 1.3);
    if (pts.length < 2) return;
    const dpr = window.devicePixelRatio || 1;
    const w = cv.clientWidth || 300;
    const h = cv.clientHeight || 180;
    cv.width = w * dpr;
    cv.height = h * dpr;
    const g = cv.getContext('2d')!;
    g.scale(dpr, dpr);
    const lo = Math.min(...pts.map((p) => Math.min(p.atExpiry, p.tPlusN)));
    const hi = Math.max(...pts.map((p) => Math.max(p.atExpiry, p.tPlusN)));
    const x = (v: number) => 4 + ((v - pts[0].price) / (pts[pts.length - 1].price - pts[0].price)) * (w - 8);
    const y = (v: number) => h - 6 - ((v - lo) / (hi - lo || 1)) * (h - 12);
    g.strokeStyle = '#3a2a20';
    g.beginPath();
    g.moveTo(0, y(0));
    g.lineTo(w, y(0));
    g.moveTo(x(S), 0);
    g.lineTo(x(S), h);
    g.stroke();
    const path = (k: 'atExpiry' | 'tPlusN', color: string, dash: number[]) => {
      g.strokeStyle = color;
      g.setLineDash(dash);
      g.lineWidth = 1.6;
      g.beginPath();
      pts.forEach((p, i) => (i ? g.lineTo(x(p.price), y(p[k])) : g.moveTo(x(p.price), y(p[k]))));
      g.stroke();
      g.setLineDash([]);
    };
    path('tPlusN', '#a8957d', [4, 3]);
    path('atExpiry', '#f2b705', []);
  };

  // ── Playbook ──────────────────────────────────────────────────────────────
  let playFilter = '';
  const renderPlaybook = () => {
    const el = sec('playbook');
    const q = playFilter.toLowerCase();
    let nDet = 0;
    const items = PLAYBOOK.map((it) => ({ it, r: resolveItem(it, detectors) }));
    for (const x of items) if (x.r.kind === 'detector') nDet++;
    const chip = (r: ReturnType<typeof resolveItem>, it: (typeof PLAYBOOK)[number]) => {
      if (r.kind === 'detector') {
        const all = matchAllDetectors(it, detectors);
        return `<span class="smChip det" data-act="playDet" data-id="${esc(r.detector.id)}" title="${esc(all.map((d) => `${engine.enabled.has(d.id) ? '✓' : '○'} ${d.name}`).join(' · '))}">${engine.enabled.has(r.detector.id) ? '✓ ' : ''}${esc(r.detector.name)}${all.length > 1 ? ` +${all.length - 1}` : ''}</span>`;
      }
      if (r.kind === 'tool') return `<span class="smChip tool" data-act="playTool" data-id="${esc(r.tool)}" data-arg="${esc(r.arg ?? '')}" title="${esc(r.label)}">→ ${esc(r.label)}</span>`;
      return `<span class="smChip info" title="${esc(r.reason)}">ℹ ${esc(r.reason)}</span>`;
    };
    el.innerHTML = `<div class="smBox"><b>Playbook — every item of lists A, B and C (social media)</b><div class="smNote">${PLAYBOOK.length} items · ${nDet} mapped to a live detector · the rest to a tool or an explanation. ${esc(WHAT_HOLDS_UP)}</div><input data-r="playQ" placeholder="filter…" value="${esc(playFilter)}" style="width:100%;margin-top:4px"/></div>
      ${PLAYBOOK_SECTIONS.map((s) => {
        const rows = items.filter((x) => x.it.list === s.list && x.it.section === s.section && (!q || x.it.name.toLowerCase().includes(q) || x.it.sectionTitle.toLowerCase().includes(q)));
        if (!rows.length) return '';
        return `<details class="smFam" ${q ? 'open' : ''}><summary>List ${s.list} · ${s.section}. ${esc(s.title)} <span class="smNote">${rows.length}</span></summary><div style="padding:2px 6px">${rows
          .map(({ it, r }) => `<div class="smPlay"><div>${esc(it.name)}${it.survival ? ' <span class="smBadge smNormal" title="In the higher-survival list">holds up</span>' : ''}${it.killer ? ` <span class="smBadge smKiller" title="${esc(it.killer)}">⚠ ACCOUNT KILLER</span>` : ''}${it.killer ? `<div class="smKillerNote">${esc(it.killer)}</div>` : ''}${it.caution ? `<div class="smCautionNote">⚠ ${esc(it.caution)}</div>` : ''}</div>${chip(r, it)}</div>`)
          .join('')}</div></details>`;
      }).join('')}`;
  };
  const goTool = (tool: string, arg?: string) => {
    if (tool.startsWith('tab:')) return openSideTab(tool.slice(4));
    if (tool.startsWith('money:')) ui.section = 'money';
    else if (tool === 'options-builder') {
      ui.section = 'options';
      if (arg) ui.opt.id = arg;
    } else if (tool === 'deriv-digits') ui.section = 'tools';
    else if (tool === 'setups:watchlist' || tool === 'setups:peers') ui.section = 'watch';
    else if (tool === 'setups:backtest') ui.section = 'backtest';
    else if (tool.startsWith('setups:')) ui.section = 'settings';
    else if (tool.startsWith('preset:')) ui.section = 'strategies';
    saveUi();
    renderAll();
  };

  // ── History ───────────────────────────────────────────────────────────────
  const filteredHistory = (): HistoryRecord[] => {
    const f = ui.histFilter;
    return engine.history.filter((h) => (!f.detector || h.detector === f.detector) && (!f.symbol || h.symbol === f.symbol) && (!f.state || h.state === f.state));
  };
  const renderHistory = () => {
    const el = sec('history');
    const rows = filteredHistory().slice().reverse();
    const rs = rows.filter((h) => h.resultR !== undefined);
    const st = engine.stats();
    const f = ui.histFilter;
    const dets = [...new Set(engine.history.map((h) => h.detector))];
    const syms = [...new Set(engine.history.map((h) => h.symbol))];
    const byDet = dets.map((d) => ({ d, name: engine.history.find((h) => h.detector === d)?.name ?? d, s: engine.stats(d) })).filter((x) => x.s.trades).sort((a, b) => b.s.expectancyR - a.s.expectancyR);
    const fs = rs.reduce((a, h) => a + (h.resultR ?? 0), 0);
    el.innerHTML = `<div class="smBox"><b>Outcome log</b><div class="smNote">Every triggered setup with its result in R (after ${engine.settings.costTicks} ticks of costs). Kept in this browser (last 1000).</div>
      <div class="smText">All: ${st.trades} trades · win ${pct(st.winRate)} · avg ${rStr(st.avgR)} · PF ${num(st.profitFactor)} · maxDD ${num(st.maxDrawdownR, 1)}R · total ${rStr(st.totalR)}</div>
      <div class="smGrid">${field('hf', 'detector', 'Strategy', f.detector, { options: [['', 'all'], ...dets.map((d) => [d, engine.history.find((h) => h.detector === d)?.name ?? d] as [string, string])] })}${field('hf', 'symbol', 'Symbol', f.symbol, { options: [['', 'all'], ...syms.map((s) => [s, s] as [string, string])] })}${field('hf', 'state', 'Outcome', f.state, { options: [['', 'all'], ['won', 'won'], ['lost', 'lost'], ['closed', 'closed'], ['expired', 'expired'], ['invalidated', 'invalidated']] })}</div>
      <div class="smRow"><span class="smNote">${rows.length} rows · filtered total ${rStr(fs)}</span><button class="smSmall" data-act="csv">⬇ Export CSV</button><button class="smSmall smDanger" data-act="clearHist">Clear history</button></div></div>
      ${byDet.length ? `<div class="smBox"><b>Live stats per strategy</b><table class="smTable"><thead><tr><th>Strategy</th><th>Trades</th><th>Win%</th><th>Avg R</th><th>Exp R</th><th>PF</th><th>MaxDD R</th></tr></thead><tbody>${byDet.map((x) => `<tr><td>${esc(x.name)}</td><td>${x.s.trades}</td><td>${pct(x.s.winRate)}</td><td>${num(x.s.avgR)}</td><td class="${x.s.expectancyR >= 0 ? 'smPos' : 'smNeg'}">${num(x.s.expectancyR)}</td><td>${num(x.s.profitFactor)}</td><td>${num(x.s.maxDrawdownR, 1)}</td></tr>`).join('')}</tbody></table></div>` : ''}
      <div class="smScroll"><table class="smTable"><thead><tr><th>Closed</th><th>Symbol</th><th>TF</th><th>Strategy</th><th>Dir</th><th>Outcome</th><th>Entry</th><th>Fill</th><th>SL</th><th>R</th><th>MFE</th><th>MAE</th><th>Bars</th><th></th></tr></thead><tbody>${rows
        .slice(0, 300)
        .map((h) => `<tr><td>${new Date(h.closedAt).toLocaleString()}</td><td>${esc(h.symbol)}</td><td>${tfLabel(h.tfMs)}</td><td>${esc(h.name)}</td><td>${h.dir}</td><td>${h.state}</td><td>${h.entry}</td><td>${h.fill ?? '—'}</td><td>${h.stop}</td><td class="${(h.resultR ?? 0) >= 0 ? 'smPos' : 'smNeg'}">${h.resultR !== undefined ? num(h.resultR) : '—'}</td><td>${h.mfeR !== undefined ? num(h.mfeR) : '—'}</td><td>${h.maeR !== undefined ? num(h.maeR) : '—'}</td><td>${h.barsHeld ?? '—'}</td><td>${h.approx ? '≈' : ''}${h.paused ? ' shadow' : ''}</td></tr>`)
        .join('')}</tbody></table></div>`;
  };
  const exportCsv = () => {
    const cols: Array<keyof HistoryRecord> = ['closedAt', 'firstSeen', 'symbol', 'venue', 'tfMs', 'detector', 'name', 'dir', 'state', 'score', 'entryType', 'entry', 'fill', 'stop', 'targets', 'resultR', 'mfeR', 'maeR', 'barsHeld', 'qty', 'riskUsd', 'approx', 'paused', 'exitReason'];
    const q = (v: unknown) => {
      const s = Array.isArray(v) ? v.join(' ') : v === undefined ? '' : String(v);
      return /[",\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
    };
    const lines = [cols.join(','), ...filteredHistory().map((h) => cols.map((c) => (c === 'closedAt' || c === 'firstSeen' ? new Date(h[c] as number).toISOString() : q(h[c]))).join(','))];
    const blob = new Blob([lines.join('\n')], { type: 'text/csv' });
    const a = document.createElement('a');
    a.href = URL.createObjectURL(blob);
    a.download = `trademax-setups-${new Date().toISOString().slice(0, 10)}.csv`;
    a.click();
    setTimeout(() => URL.revokeObjectURL(a.href), 2000);
  };

  // ── Settings ──────────────────────────────────────────────────────────────
  const renderSettings = () => {
    const el = sec('settings');
    const s = engine.settings;
    const n = notifier.settings;
    const perm = typeof Notification === 'undefined' ? 'unsupported' : Notification.permission;
    el.innerHTML = `
      <div class="smBox"><b>Account &amp; sizing</b><div class="smGrid">
        ${field('set', 'account', 'Account $', s.account)}${field('set', 'riskPct', 'Risk per signal %', s.riskPct, { step: 0.1, min: 0 })}${field('set', 'pointValue', '$ per 1.0 move / unit', s.pointValue, { step: 0.01, title: 'Contract multiplier: 1 for BTC/ETH perps quoted in USD, 50 for ES, 20 for NQ, 1000 for CL' })}${field('set', 'tickValue', '$ per tick / unit (0 = off)', s.tickValue, { step: 0.01 })}${field('set', 'lotStep', 'Lot step', s.lotStep, { step: 0.001 })}${field('set', 'minQty', 'Min size', s.minQty, { step: 0.001 })}${field('set', 'maxQty', 'Max size (0 = none)', s.maxQty, { step: 0.001 })}${field('set', 'costTicks', 'Costs (ticks round trip)', s.costTicks, { step: 0.5 })}
      </div><div class="smRow"><label class="smNote">Paper trade target <select data-bind="ui:paperTarget"><option value="tp1" ${ui.paperTarget === 'tp1' ? 'selected' : ''}>TP1</option><option value="tp2" ${ui.paperTarget === 'tp2' ? 'selected' : ''}>TP2</option><option value="last" ${ui.paperTarget === 'last' ? 'selected' : ''}>last TP</option></select></label></div></div>
      <div class="smBox"><b>Filters</b><div class="smGrid">
        ${field('set', 'minScore', 'Min score', s.minScore, { min: 0, max: 100, step: 5 })}${field('set', 'minRR', 'Min R:R (furthest TP)', s.minRR, { step: 0.1 })}${field('set', 'maxPerHour', 'Max signals / hour', s.maxPerHour, { min: 0, step: 1 })}${field('set', 'expansionFilter', 'Expansion filter (skip before quiet bars)', s.expansionFilter, { title: 'Skip setups when the candle expansion forecast expects a quiet next bar. In the study every strategy family averaged 0.1–0.4 R better per trade before big bars (costs are fixed, big moves pay them more easily).' })}${field('set', 'maxOpen', 'Max open setups (all markets)', s.maxOpen, { min: 0, step: 1, title: 'Portfolio risk cap: more live setups than this are tracked as shadow trades (no alerts, no orders). 0 = no cap' })}${field('set', 'maxPerExposure', 'Max per correlated group', s.maxPerExposure, { min: 0, step: 1, title: 'Per currency (forex counts both legs), crypto, equities, gold, each commodity: more are shadow trades. 0 = off' })}${field('set', 'regime', 'Regime', s.regime, { options: [['any', 'Any'], ['trend', 'Trending only (ER ≥ 0.3)'], ['range', 'Ranging only (ER < 0.3)']] })}${field('set', 'htfFilter', 'HTF trend filter', s.htfFilter)}${field('set', 'htfMult', 'HTF = TF ×', s.htfMult, { min: 2, step: 1 })}${field('set', 'session.on', 'Session window only', s.session.on)}${field('set', 'session.start', 'Window start (strategy tz)', s.session.start, { type: 'time' })}${field('set', 'session.minutes', 'Window minutes', s.session.minutes, { step: 15 })}${field('set', 'formingAlerts', 'Show forming setups', s.formingAlerts)}${field('set', 'defaultExpiry', 'Expire after (bars)', s.defaultExpiry, { min: 1, step: 1 })}
      </div><div class="smNote">Time zone for sessions: ${esc(tz())} (Strategy settings).</div></div>
      <div class="smBox"><b>Exit management (engine + backtests)</b><div class="smGrid">
        ${field('set', 'exit.fractions', 'Exit split per TP (e.g. 0.5,0.3,0.2)', s.exit.fractions.join(','))}${field('set', 'exit.breakevenAfterTp1', 'Stop → breakeven after TP1', s.exit.breakevenAfterTp1)}${field('set', 'exit.maxBarsHeld', 'Time stop (bars, 0 = off)', s.exit.maxBarsHeld, { step: 1 })}
      </div></div>
      <div class="smBox"><b>Notifications</b><div class="smGrid">
        ${field('ntf', 'inApp', 'Event log', n.inApp)}${field('ntf', 'toasts', 'Toasts', n.toasts)}${field('ntf', 'sound', 'Sound', n.sound)}${field('ntf', 'volume', 'Volume', n.volume, { step: 0.05, min: 0, max: 1 })}${field('ntf', 'desktop', 'Desktop', n.desktop)}${field('ntf', 'perMinute', 'Max per minute', n.perMinute, { step: 1 })}${field('ntf', 'quiet.on', 'Quiet hours', n.quiet.on)}${field('ntf', 'quiet.start', 'Quiet from', n.quiet.start, { type: 'time' })}${field('ntf', 'quiet.end', 'Quiet until', n.quiet.end, { type: 'time' })}
      </div>
      <div class="smRow">${(['forming', 'triggered', 'filled', 'tp', 'be', 'won', 'lost', 'closed', 'invalidated', 'expired'] as const).map((k) => `<label class="smNote"><input type="checkbox" data-bind="ntf:events.${k}" ${n.events[k] ? 'checked' : ''}/>${k}</label>`).join('')}</div>
      <div class="smRow"><button class="smSmall" data-act="desktopPerm">Desktop permission: ${perm}</button><button class="smSmall" data-act="testSound">Test sounds</button></div></div>
      <div class="smBox"><b>Outbound (optional, off by default)</b><div class="smNote">Messages go ONLY to the URL / bot you type here. Credentials are stored in this browser's localStorage and sent only to that vendor.</div><div class="smGrid">
        ${field('ntf', 'discord.on', 'Discord', n.discord.on)}${field('ntf', 'discord.url', 'Discord webhook URL', n.discord.url, { type: 'url' })}${field('ntf', 'telegram.on', 'Telegram', n.telegram.on)}${field('ntf', 'telegram.token', 'Bot token', n.telegram.token, { type: 'password' })}${field('ntf', 'telegram.chatId', 'Chat id', n.telegram.chatId)}${field('ntf', 'webhook.on', 'Generic webhook', n.webhook.on)}${field('ntf', 'webhook.url', 'Webhook URL (POST JSON)', n.webhook.url, { type: 'url' })}
      </div><div class="smRow"><button class="smSmall" data-act="testOut">Send test message</button><span class="smNote" data-r="outMsg">${esc(notifier.lastError ? `last error: ${notifier.lastError}` : '')}</span></div></div>`;
  };

  // ── Deriv digits ──────────────────────────────────────────────────────────
  const renderDigits = () => {
    const el = sec('tools');
    const n = digits.length;
    const counts = Array.from({ length: 10 }, (_, d) => digits.filter((x) => x === d).length);
    const max = Math.max(1, ...counts);
    const even = digits.filter((x) => x % 2 === 0).length;
    const over = digits.filter((x) => x > 4).length;
    const exp = n / 10;
    const chi = n ? counts.reduce((a, c) => a + (c - exp) ** 2 / exp, 0) : 0;
    el.innerHTML = `<div class="smBox"><b>Deriv last-digit statistics</b>
      <div class="smNote">${feedKind() === 'deriv' ? `Live ${esc(app.feed?.symbol ?? '')} ticks, last ${n} (max 1000).` : 'Connect a Deriv feed (Home → Feed → Deriv) to collect last digits.'} Synthetic-index digits are generated to be uniform random; a χ² well below 16.9 (9 d.f., 5%) means "no detectable bias" — streaks are not predictive.</div>
      ${n ? `<div class="smDigits">${counts.map((c, d) => `<div style="height:${(c / max) * 100}%" title="${d}: ${c} (${pct(c / n, 1)})"><span>${d}</span></div>`).join('')}</div><div style="height:12px"></div>
      <div class="smText">Even ${pct(even / n, 1)} · Odd ${pct(1 - even / n, 1)} · Over 4 ${pct(over / n, 1)} · Under 5 ${pct(1 - over / n, 1)} · χ² ${chi.toFixed(1)} ${chi > 16.9 ? '<span class="smWarn">(above 5% critical — small samples fluctuate)</span>' : '<span class="smOk">(consistent with uniform)</span>'}</div>` : ''}
      <div class="smKillerNote">Digit contracts have a built-in house edge (payout &lt; fair odds). Without a verified edge they lose money over time; martingale recovery on them is an account killer.</div></div>`;
  };

  // ── Events ────────────────────────────────────────────────────────────────
  const applyBind = (el: HTMLInputElement | HTMLSelectElement) => {
    const [scope, path] = (el.dataset.bind ?? '').split(':');
    if (!scope || !path) return;
    const target: Record<string, unknown> | undefined =
      scope === 'set' ? (engine.settings as unknown as Record<string, unknown>) : scope === 'ntf' ? (notifier.settings as unknown as Record<string, unknown>) : scope === 'bt' ? (ui.bt as unknown as Record<string, unknown>) : scope === 'oz' ? (ui.oz as unknown as Record<string, unknown>) : scope === 'stk' ? (ui.staking as unknown as Record<string, unknown>) : scope === 'opt' ? (ui.opt as unknown as Record<string, unknown>) : scope === 'hf' ? (ui.histFilter as unknown as Record<string, unknown>) : scope === 'claim' ? (ui.claim as unknown as Record<string, unknown>) : scope === 'ui' ? (ui as unknown as Record<string, unknown>) : scope === 'mm' ? (mm as unknown as Record<string, unknown>) : scope === 'prop' ? (prop.tr.rules as unknown as Record<string, unknown>) : undefined;
    if (!target) return;
    const prev = getPath(target, path);
    let v = inputValue(el, prev);
    if (scope === 'set' && path === 'exit.fractions') v = String(el.value).split(/[,\s]+/).map(Number).filter((x) => Number.isFinite(x) && x >= 0);
    if ((scope === 'bt' || scope === 'oz') && path === 'tfMs') v = Number(el.value);
    setPath(target, path, v);
    if (scope === 'set') {
      engine.saveSettings();
      // Plans of live cards follow the new sizing.
      edgeCache.clear();
    } else if (scope === 'ntf') notifier.save();
    else if (scope === 'prop') {
      prop.tr.rules.name = `${prop.tr.rules.name.replace(/ \(edited\)$/, '')} (edited)`;
      saveProp();
    } else saveUi();
    dirty[ui.section] = true;
    dirty.status = true;
    // Re-render after the input lost focus (render() skips sections being typed in).
    setTimeout(() => schedule(), 0);
  };
  root.addEventListener('change', (e) => {
    const el = e.target as HTMLInputElement | HTMLSelectElement;
    if (el.dataset.bind) return applyBind(el);
    if (el.dataset.act === 'toggle') {
      const id = el.dataset.id!;
      const d = engine.detector(id);
      const on = (el as HTMLInputElement).checked;
      if (on && d && killerText(d.id)) {
        const ok = window.confirm(`⚠ ACCOUNT KILLER\n\n"${d.name}": ${killerText(d.id)}\n\nEnable it for alerts anyway? (It is never auto-enabled.)`);
        if (!ok) {
          (el as HTMLInputElement).checked = false;
          return;
        }
        engine.setEnabled(id, true, { confirmKiller: true });
      } else engine.setEnabled(id, on);
      dirty.strategies = true;
      dirty.status = true;
      schedule();
      return;
    }
    if (el.dataset.act === 'propAuto') {
      prop.auto = (el as HTMLInputElement).checked;
      saveProp();
      return;
    }
    const wact = el.dataset.wact;
    const tr = el.closest<HTMLElement>('tr[data-row]');
    if (wact && tr) {
      const id = tr.dataset.row!;
      if (wact === 'on') watchlist.patch(id, { on: (el as HTMLInputElement).checked });
      if (wact === 'venue') watchlist.patch(id, { venue: el.value });
      if (wact === 'symbol') watchlist.patch(id, { symbol: el.value });
      if (wact === 'tf') watchlist.patch(id, { tfMs: Number(el.value) });
      dirty.watch = true;
      setTimeout(() => schedule(), 0);
    }
  });
  root.addEventListener('input', (e) => {
    const el = e.target as HTMLInputElement;
    if (el.dataset.r === 'playQ') {
      playFilter = el.value;
      const pos = el.selectionStart;
      renderPlaybook();
      const ni = root.querySelector<HTMLInputElement>('[data-r="playQ"]');
      ni?.focus();
      if (ni && pos !== null) ni.setSelectionRange(pos, pos);
    }
  });
  root.addEventListener('click', (e) => {
    const target = e.target as HTMLElement;
    const sortTh = target.closest<HTMLElement>('th[data-sort]');
    if (sortTh) {
      const k = sortTh.dataset.sort!;
      rankSort = rankSort.key === k ? { key: k, desc: !rankSort.desc } : { key: k, desc: k !== 'rank' && k !== 'name' && k !== 'dd' };
      return renderBacktest();
    }
    const wbtn = target.closest<HTMLElement>('[data-wact]');
    if (wbtn && wbtn.tagName === 'BUTTON') {
      const id = wbtn.closest<HTMLElement>('tr[data-row]')?.dataset.row;
      if (!id) return;
      if (wbtn.dataset.wact === 'del') watchlist.remove(id);
      if (wbtn.dataset.wact === 'poll') {
        const r = watchlist.rows.find((x) => x.id === id);
        const st = watchlist.status.get(id);
        if (r && st) void watchlist.poll(r, st);
      }
      dirty.watch = true;
      return schedule();
    }
    const a = target.closest<HTMLElement>('[data-act]');
    if (!a || (a.tagName === 'INPUT' && a.dataset.act !== 'nav')) return;
    const id = a.dataset.id ?? '';
    const t = engine.tracked.get(id);
    switch (a.dataset.act) {
      case 'nav':
        ui.section = id as Section;
        saveUi();
        closePop();
        return renderAll();
      case 'show':
        if (!t) return;
        if (shown.has(id)) shown.delete(id);
        else shown.add(id);
        app.dirty = true;
        dirty.live = true;
        return schedule();
      case 'paper':
        if (t) paperTrade(t);
        return schedule();
      case 'dismiss':
        engine.dismiss(id);
        shown.delete(id);
        app.dirty = true;
        dirty.live = true;
        return schedule();
      case 'mute':
        engine.setMuted(id, !engine.muted.has(id));
        dirty.live = true;
        dirty.strategies = true;
        return schedule();
      case 'closeNow':
        if (t && app.lastTrade) engine.closeManual(id, app.lastTrade.price, app.lastTrade.ts);
        return schedule();
      case 'params':
        return openParams(id, a);
      case 'preset': {
        const ids = presetIds(id, detectors);
        engine.applyPreset(ids);
        if (id === 'social') {
          ui.section = 'backtest';
          void runRank(ids);
          toast(`Social: worth testing — ${ids.length} strategies enabled and being ranked on the chart bars against the coin-flip baseline.`);
          return renderAll();
        }
        toast(`${PRESETS.find((p) => p.id === id)?.name}: ${engine.enabled.size} strategies enabled (account killers are never included).`);
        dirty.strategies = true;
        dirty.status = true;
        return schedule();
      }
      case 'enableAll':
        engine.applyPreset(detectors.filter((d) => !pbKillers.has(d.id)).map((d) => d.id));
        dirty.strategies = true;
        dirty.status = true;
        return schedule();
      case 'disableAll':
        engine.applyPreset([]);
        dirty.strategies = true;
        dirty.status = true;
        return schedule();
      case 'wAdd': {
        const v = root.querySelector<HTMLSelectElement>('[data-r="wVenue"]')!.value;
        const s = root.querySelector<HTMLInputElement>('[data-r="wSym"]')!.value.trim();
        const tf = Number(root.querySelector<HTMLSelectElement>('[data-r="wTf"]')!.value);
        if (!s) return toast('Enter a symbol first.');
        watchlist.add(v, s, tf);
        watchlist.tick();
        dirty.watch = true;
        return schedule();
      }
      case 'peerAdd': {
        const v = root.querySelector<HTMLSelectElement>('[data-r="pVenue"]')!.value;
        const pa = root.querySelector<HTMLInputElement>('[data-r="pA"]')!.value.trim();
        const pb = root.querySelector<HTMLInputElement>('[data-r="pB"]')!.value.trim();
        if (!pa || !pb) return toast('Enter both markets of the pair.');
        watchlist.peers.push({ venue: v, a: pa, b: pb });
        watchlist.savePeers();
        dirty.watch = true;
        return schedule();
      }
      case 'peerDel':
        watchlist.peers.splice(Number(id), 1);
        watchlist.savePeers();
        dirty.watch = true;
        return schedule();
      case 'peerReset':
        watchlist.peers = DEFAULT_PEERS.map((p) => ({ ...p }));
        watchlist.savePeers();
        dirty.watch = true;
        return schedule();
      case 'wAddSet':
        watchlist.add('hyperliquid', 'BTC', 900_000);
        watchlist.add('hyperliquid', 'ETH', 900_000);
        watchlist.add('hyperliquid', 'SOL', 900_000);
        watchlist.add('energy', 'CL', 3_600_000);
        watchlist.tick();
        dirty.watch = true;
        return schedule();
      case 'rank':
        void runRank();
        return;
      case 'rankStop':
        rankAbort?.abort();
        rankAbort = undefined;
        rankMsg = 'stopped';
        return renderBacktest();
      case 'rankSel':
        rankSel = id;
        return renderBacktest();
      case 'optRun':
        void runOptimize();
        return;
      case 'optStop':
        optAbort?.abort();
        optMsg = 'cancelling…';
        return renderOptimize();
      case 'optSel':
        optSel = optSel === id ? undefined : id;
        return renderOptimize();
      case 'optApply': {
        const r = optRows().find((x) => x.detector === id);
        if (!r) return;
        applyOptimized(engine, id, r.best);
        toast(`${r.name}: optimised parameters applied — live alerts use them now.`);
        edgeCache.clear();
        dirty.strategies = true;
        return renderOptimize();
      }
      case 'optRevert':
        revertToDefaults(engine, id);
        toast(`${engine.detector(id)?.name ?? id}: back to default parameters.`);
        edgeCache.clear();
        dirty.strategies = true;
        return renderOptimize();
      case 'optApplyAll': {
        const ids = applyAllRecommended(engine, optRows());
        toast(ids.length ? `Applied optimised parameters to ${ids.length} strateg${ids.length === 1 ? 'y' : 'ies'}.` : 'No strategy has a robust out-of-sample improvement to apply.');
        edgeCache.clear();
        dirty.strategies = true;
        return renderOptimize();
      }
      case 'optRevertAll': {
        const ids = optRows().map((r) => r.detector).filter((x) => engine.params[x]);
        if (ids.length && !window.confirm(`Revert ${ids.length} strateg${ids.length === 1 ? 'y' : 'ies'} in this table to default parameters?`)) return;
        for (const x of ids) revertToDefaults(engine, x);
        edgeCache.clear();
        dirty.strategies = true;
        return renderOptimize();
      }
      case 'mmLast':
        if (app.lastTrade) {
          mm.entry = app.lastTrade.price;
          mm.stop = Number((mm.dir === 'long' ? mm.entry * 0.99 : mm.entry * 1.01).toFixed(decimalsFor(app.grid.rowSize)));
        }
        return renderMoney();
      case 'stake': {
        const s = ui.staking;
        stakingRes = (Object.keys(STAKING) as StakingSystem[]).map((sys) => simulateStaking({ system: sys, winProb: s.winProb, payoff: s.payoff, startBank: engine.settings.account, basePct: s.basePct, trades: s.trades, runs: Math.min(5000, s.runs), seed: 7 }));
        return renderMoney();
      }
      case 'propPreset':
        prop.tr.reset({ ...PROP_PRESETS[id] });
        saveProp();
        return renderMoney();
      case 'propReset':
        if (!window.confirm('Reset the prop tracker (clears its trades)?')) return;
        prop.tr.reset(prop.tr.rules);
        saveProp();
        return renderMoney();
      case 'propAdd': {
        const pnl = Number(root.querySelector<HTMLInputElement>('[data-r="propPnl"]')!.value);
        const q = Number(root.querySelector<HTMLInputElement>('[data-r="propQty"]')!.value) || 1;
        const day = root.querySelector<HTMLInputElement>('[data-r="propDay"]')!.value || new Date().toISOString().slice(0, 10);
        if (!Number.isFinite(pnl) || pnl === 0) return toast('Enter the trade P&L in $.');
        prop.tr.addTrade({ ts: Date.now(), day, pnl, contracts: q });
        saveProp();
        return renderMoney();
      }
      case 'csv':
        return exportCsv();
      case 'clearHist':
        if (window.confirm('Clear the whole setup outcome history? This cannot be undone.')) engine.clearHistory();
        dirty.history = true;
        return schedule();
      case 'desktopPerm':
        void notifier.requestDesktop().then((p) => {
          if (p === 'granted') notifier.settings.desktop = true;
          notifier.save();
          dirty.settings = true;
          schedule();
        });
        return;
      case 'testSound': {
        const seq: Array<'forming' | 'triggered' | 'tp' | 'lost'> = ['forming', 'triggered', 'tp', 'lost'];
        seq.forEach((k, i) => setTimeout(() => notifier.beep(k), i * 700));
        return;
      }
      case 'testOut': {
        const m = root.querySelector<HTMLElement>('[data-r="outMsg"]');
        if (m) m.textContent = 'sending…';
        void notifier.test().then((r) => {
          if (m) m.textContent = r;
        });
        return;
      }
      case 'openTab':
        e.preventDefault();
        return openSideTab(id);
      case 'playDet':
        ui.section = 'strategies';
        renderAll();
        requestAnimationFrame(() => root.querySelector(`[data-act="toggle"][data-id="${CSS.escape(id)}"]`)?.scrollIntoView({ block: 'center' }));
        return;
      case 'playTool':
        return goTool(id, a.dataset.arg || undefined);
    }
  });
  const onDocClick = (e: MouseEvent) => {
    if (pop && !pop.contains(e.target as Node) && !(e.target as HTMLElement).closest('[data-act="params"]')) closePop();
  };
  document.addEventListener('mousedown', onDocClick);

  // ── Loops ─────────────────────────────────────────────────────────────────
  const tick = () => {
    try {
      ensureSubscriptions();
      // Feeds with sparse trades still get bar-close / forming runs.
      if (app.feed && app.fp) feedLive(app.lastTrade?.ts ?? Date.now());
    } catch (err) {
      console.warn('[setups]', err);
    }
    if (engine.version !== lastEngineV) {
      lastEngineV = engine.version;
      dirty.live = true;
      dirty.history = true;
      dirty.status = true;
      if (shown.size) app.dirty = true;
    }
    if (watchlist.version !== lastWatchV) {
      lastWatchV = watchlist.version;
      dirty.watch = true;
      dirty.live = true;
    }
    if (ui.section === 'tools' && feedKind() === 'deriv') dirty.tools = true;
    // Filled cards show live R.
    if (engine.active().some((t) => t.filled)) dirty.live = true;
    dirty.status = true;
    schedule();
  };
  const timer = setInterval(tick, 500);
  watchlist.start(2000);
  tick();

  const setAutoChart = (on: boolean) => {
    autoChart = on;
    try {
      localStorage.setItem(K_AUTO_CHART, on ? '1' : '0');
    } catch {
      /* per-viewer convenience only */
    }
    app.dirty = true;
  };
  // Setup lines: "On chart" (auto) plus the setups pinned with "chart". The absorption rings follow the enabled strategies.
  registerPerfPanel('setupLines', { label: 'Setup Monitor', defPos: 'Bottom Right', redraw: () => (app.dirty = true) });
  registerChartLayer('setupLines', {
    label: 'Setup entry / stop / target lines',
    isOn: () => autoChart || shown.size > 0,
    off: () => {
      setAutoChart(false);
      shown.clear();
      dirty.live = true;
      schedule();
    },
  });

  return {
    engine,
    notifier,
    watchlist,
    refresh() {
      dirty.strategies = true;
      dirty.status = true;
      schedule();
      app.dirty = true;
    },
    open(section) {
      if (section) ui.section = section as Section;
      openSideTab(TAB_ID);
      renderAll();
    },
    autoChart: {
      get: () => autoChart,
      set: setAutoChart,
    },
    destroy() {
      clearInterval(timer);
      watchlist.stop();
      optAbort?.abort();
      optPool?.terminate();
      document.removeEventListener('mousedown', onDocClick);
      closePop();
      btn.remove();
      pane.remove();
      ribbonGroup?.remove();
      shown.clear();
      app.dirty = true;
    },
  };
}
