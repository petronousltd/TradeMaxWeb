/**
 * Flow pack mount — Delta & pressure, Cross-market and Trade manager tools:
 *  - CVD/price divergences (regular + hidden, pivot-confirmed, live "developing" divergence) on price AND on
 *    the chart's CVD pane (drawn right after the chart renders: the pane is painted after the overlay hook);
 *  - Delta analysis strip, absorption candles, book-pressure strip/band, volume-extreme setups;
 *  - correlation table (peers polled once per bar via fetchHistoryBars), volatility table (Deribit DVOL +
 *    realised vol + ATR), ATR risk table (current / historical / picked bar);
 *  - PAPER trade manager on app.broker (PaperBroker): sizing, auto SL/TP, breakeven, trailing, daily lock.
 * Chains chart.overlay (never replaces it), rebuilds when app.fp is replaced, persists to localStorage
 * "trademax.flowPack.v1". Alerts → app.pushEvent + Notifier.custom, only while app.status.state === 'live'.
 *
 * Usage (src/main.ts, before mountRibbonDropdowns()):
 *   import { mountFlowPack } from './ui/flowPackMount';
 *   mountFlowPack({ app, chart });
 */
import type { OrderflowApp } from '../app';
import { PriceGrid, type FootprintBar } from '../core/types';
import type { Fill, PaperBroker } from '../exec/paper';
import { fetchHistoryBars } from '../feeds/history';
import { autoRowSize, createFeed, normalizeSymbol } from '../feeds/registry';
import {
  absorptionCandleAt,
  AbsorptionCandle,
  AbsorptionCandleConfig,
  cvdDivergences,
  cvdHighLow,
  DEFAULT_ABS_CANDLE,
  DEFAULT_DELTA_STATS,
  DEFAULT_DIV,
  DEFAULT_PRESSURE,
  DEFAULT_VOL_SETUP,
  DeltaBarStat,
  deltaStats,
  DeltaStatsConfig,
  deltaSummary,
  developingDivergence,
  DivergenceConfig,
  PressureConfig,
  pressureDivergences,
  pressureSeries,
  PressureStore,
  rowsImbalance,
  SwingDivergence,
  VolumeSetup,
  VolumeSetupConfig,
  volumeSetups,
} from '../indicators/flowPack';
import {
  alignCloses,
  atrAt,
  atrHistoricalAvg,
  AtrRiskConfig,
  atrRiskTable,
  BarClose,
  correlationRegime,
  correlationWindows,
  DEFAULT_ATR_RISK,
  DEFAULT_TM,
  percentileRank,
  periodsPerYear,
  parseLeg,
  Regime,
  riskGate,
  rvCloseToClose,
  rvParkinson,
  structureLevels,
  TmConfig,
  tmManage,
  tmPlan,
  tmTick,
} from '../indicators/flowPackRisk';
import { dayKey } from '../indicators/marketplaceSuite';
import { fetchDvol } from '../quant/arb/venues';
import { Notifier } from '../setups/notify';
import { ChartView, fmt } from './chart';
import { revealedBars } from '../replay/replayCore';
import { drawCvdPaneDivergences, drawFlowPack, FlowDrawState } from './flowPackLayer';
import './flowPack.css';
import { registerTemplatePart } from './templateRegistry';
import { dockPanels } from './infoDock';

const STORE_KEY = 'trademax.flowPack.v1';
const LEDGER_KEY = 'trademax.paperLedger.v1';
const MP_KEY = 'trademax.mpSuite.v1';
const TM_TAG = 'flowpack-tm';
const NAME = 'Flow pack';

interface Common {
  on: boolean;
  alerts: boolean;
}

export interface PairSpec {
  /** "chart" or "<feed kind> <symbol>", e.g. "hyperliquid xyz:XYZ100". */
  a: string;
  /** Same, or "auto" (peer chosen from the chart symbol). */
  b: string;
}

export interface FlowPackSettings {
  bull: string;
  bear: string;
  div: Common & DivergenceConfig & { cvdPane: boolean; labels: boolean; developing: boolean };
  delta: Common & DeltaStatsConfig & { flags: boolean };
  absc: Common & AbsorptionCandleConfig & { mode: 'tint' | 'ghost' | 'both' };
  pressure: Common & PressureConfig & { pane: boolean; band: boolean; flips: boolean };
  volx: Common & VolumeSetupConfig & { showAll: boolean; sessionLevels: boolean };
  corr: Common & { pairs: PairSpec[]; windows: number[]; closedOnly: boolean; strong: number; weak: number; gap: number };
  vol: Common & { windows: number[]; atrLen: number; dvol: boolean };
  atrRisk: Common & AtrRiskConfig & { atrLen: number; mode: 'current' | 'historical' | 'bar'; histWindow: number };
  tm: Common & TmConfig;
}

export type FpId = Exclude<keyof FlowPackSettings, 'bull' | 'bear'>;

export const DEFAULT_FLOWPACK: FlowPackSettings = {
  bull: '#26a69a',
  bear: '#ef5350',
  div: { on: false, alerts: true, ...DEFAULT_DIV, cvdPane: true, labels: true, developing: true },
  delta: { on: false, alerts: false, ...DEFAULT_DELTA_STATS, flags: true },
  absc: { on: false, alerts: false, ...DEFAULT_ABS_CANDLE, mode: 'tint' },
  pressure: { on: false, alerts: false, ...DEFAULT_PRESSURE, pane: true, band: true, flips: true },
  volx: { on: false, alerts: true, ...DEFAULT_VOL_SETUP, showAll: false, sessionLevels: true },
  corr: {
    on: false,
    alerts: true,
    pairs: [
      { a: 'chart', b: 'auto' },
      { a: 'hyperliquid xyz:XYZ100', b: 'hyperliquid xyz:SP500' },
      { a: 'hyperliquid BTC', b: 'hyperliquid ETH' },
    ],
    windows: [20, 50, 100, 200],
    closedOnly: true,
    strong: 0.7,
    weak: 0.3,
    gap: 0.5,
  },
  vol: { on: false, alerts: false, windows: [20, 50, 100, 200], atrLen: 14, dvol: true },
  atrRisk: { on: false, alerts: false, ...DEFAULT_ATR_RISK, multiples: [...DEFAULT_ATR_RISK.multiples], atrLen: 14, mode: 'current', histWindow: 100 },
  tm: { on: false, alerts: true, ...DEFAULT_TM },
};

// ───────────────────────────────── Settings persistence ─────────────────────────────────

function isObj(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

/** Deep merge of saved values onto defaults (types of the defaults win; arrays of objects merge by index). */
function merge<T>(def: T, saved: unknown): T {
  if (Array.isArray(def)) {
    if (!Array.isArray(saved)) return def;
    if (def.length && isObj(def[0])) return def.map((d, i) => merge(d, saved[i])) as T;
    return (saved.every((x) => typeof x === typeof (def[0] ?? 0)) ? saved : def) as T;
  }
  if (isObj(def)) {
    const out: Record<string, unknown> = { ...def };
    if (isObj(saved)) for (const k of Object.keys(def)) out[k] = merge((def as Record<string, unknown>)[k], saved[k]);
    return out as T;
  }
  return (saved !== undefined && typeof saved === typeof def ? saved : def) as T;
}

function loadSettings(): FlowPackSettings {
  try {
    const raw = localStorage.getItem(STORE_KEY);
    return merge(structuredClone(DEFAULT_FLOWPACK), raw ? JSON.parse(raw) : undefined);
  } catch {
    return structuredClone(DEFAULT_FLOWPACK);
  }
}

function saveSettings(s: FlowPackSettings): void {
  try {
    localStorage.setItem(STORE_KEY, JSON.stringify(s));
  } catch {
    /* storage unavailable */
  }
}

// ───────────────────────────────── Catalogue ─────────────────────────────────

type FieldType = 'num' | 'text' | 'bool' | 'color' | 'list' | 'sel';
type Field = [path: string, label: string, type: FieldType, options?: string[]];
interface Item {
  id: FpId;
  group: string;
  icon: string;
  label: string;
  title: string;
  fields: Field[];
  note?: string;
}

const T: Field[] = [['on', 'Enabled', 'bool'], ['alerts', 'Alerts (live data only)', 'bool']];

const ITEMS: Item[] = [
  {
    id: 'div',
    group: 'Delta & pressure',
    icon: '⋰',
    label: 'CVD div',
    title: 'Regular + hidden divergences between price swings and CVD, on price and on the CVD pane (confirmed after the pivot; dotted = developing)',
    fields: [...T, ['left', 'Pivot bars left', 'num'], ['right', 'Pivot bars right (confirmation)', 'num'], ['minGap', 'Min bars between pivots', 'num'], ['maxGap', 'Max bars between pivots', 'num'], ['regular', 'Regular', 'bool'], ['hidden', 'Hidden', 'bool'], ['developing', 'Developing (forming bar)', 'bool'], ['cvdPane', 'Lines on CVD pane', 'bool'], ['labels', 'Labels', 'bool']],
    note: 'A divergence is confirmed `right` bars after its second pivot. "Developing" lines are live and may disappear. ≈ = history bars with estimated delta.',
  },
  {
    id: 'delta',
    group: 'Delta & pressure',
    icon: 'Δ',
    label: 'Δ analysis',
    title: 'Strip: candle delta, intrabar max/min, avg buy/sell delta, session CVD, extremes, exhaustion (x), divergence (d), extreme absorption (A)',
    fields: [...T, ['lookback', 'Average lookback', 'num'], ['extremeK', 'Extreme = k × average', 'num'], ['minDelta', 'Min |delta| for extremes', 'num'], ['exhaustKeep', 'Exhaustion: close kept < share of peak', 'num'], ['absorbBars', 'Absorption: overcome within bars', 'num'], ['divMinShare', 'Divergence min |Δ|/volume', 'num'], ['flags', 'Flags', 'bool']],
  },
  {
    id: 'absc',
    group: 'Delta & pressure',
    icon: '▯',
    label: 'Abs candle',
    title: 'Candles re-shaped by delta: body shaded by delta share, hollow outline = delta opposes the close (absorption), yellow outline = effort without result; ghost = delta-shaped candle',
    fields: [...T, ['mode', 'Style', 'sel', ['tint', 'ghost', 'both']], ['lookback', 'Calibration bars', 'num'], ['minShare', 'Min |Δ|/volume', 'num'], ['effortRatio', 'Effort: move < × delta-implied', 'num']],
    note: 'Magenta hollow = buying absorbed (bearish), cyan hollow = selling absorbed (bullish). Candle chart type only; in footprint mode only the outline is drawn.',
  },
  {
    id: 'pressure',
    group: 'Delta & pressure',
    icon: '⇅',
    label: 'Pressure',
    title: 'Order-book pressure over time: (bid − ask)/(bid + ask) of the first N rows each side, per bar, with flips and price/pressure divergences',
    fields: [...T, ['levels', 'Rows each side', 'num'], ['smooth', 'EMA length', 'num'], ['threshold', 'Flip threshold (0–1)', 'num'], ['pane', 'Strip', 'bool'], ['band', 'Band under candles', 'bool'], ['flips', 'Flip markers', 'bool'], ['divergence', 'Divergences', 'bool'], ['pivot', 'Divergence pivot bars', 'num']],
    note: 'Sampled from the liquidity heatmap (book snapshots every 500 ms) since this pack was mounted / the feed connected; older bars have no book data.',
  },
  {
    id: 'volx',
    group: 'Delta & pressure',
    icon: '◆',
    label: 'Vol setups',
    title: 'Volume extremes + setup conditions: close in upper/lower third, delta agreement, at a level (swing / prior-session H/L)',
    fields: [
      ...T,
      ['method', 'Volume method', 'sel', ['z', 'sma', 'pct']],
      ['threshold', 'Threshold (z / × SMA / pct)', 'num'],
      ['lookback', 'Lookback bars', 'num'],
      ['closeThird', 'Close in upper/lower third', 'bool'],
      ['deltaAgree', 'Delta agrees', 'bool'],
      ['deltaMinShare', 'Delta min |Δ|/volume', 'num'],
      ['atLevel', 'At a level', 'bool'],
      ['tolTicks', 'Level tolerance (ticks)', 'num'],
      ['pivot', 'Swing strength', 'num'],
      ['sessionLevels', 'Prior-session H/L as levels', 'bool'],
      ['showAll', 'Also mark extremes without setup', 'bool'],
    ],
  },
  {
    id: 'corr',
    group: 'Cross-market',
    icon: 'ρ',
    label: 'Correlation',
    title: 'Rolling correlation of log returns over several windows for up to 3 pairs at the chart timeframe; flags breakdowns',
    fields: [
      ...T,
      ['pairs.0.a', 'Pair 1 A', 'text'],
      ['pairs.0.b', 'Pair 1 B', 'text'],
      ['pairs.1.a', 'Pair 2 A', 'text'],
      ['pairs.1.b', 'Pair 2 B', 'text'],
      ['pairs.2.a', 'Pair 3 A', 'text'],
      ['pairs.2.b', 'Pair 3 B', 'text'],
      ['windows', 'Windows (bars)', 'list'],
      ['closedOnly', 'Closed bars only', 'bool'],
      ['strong', 'Strong ≥', 'num'],
      ['weak', 'Weak <', 'num'],
      ['gap', 'Breakdown gap short vs long', 'num'],
    ],
    note: 'Legs: "chart", "auto" (peer from the chart symbol) or "<feed> <symbol>", e.g. "hyperliquid xyz:XYZ100", "binance ETHUSDT". Leave A empty to hide a pair. Peers are fetched once per bar.',
  },
  {
    id: 'vol',
    group: 'Cross-market',
    icon: 'σ',
    label: 'Vol table',
    title: 'Volatility table: Deribit DVOL (BTC/ETH), realised vol (close-to-close + Parkinson), ATR / ATR%, IV − RV spread',
    fields: [...T, ['windows', 'RV windows (bars)', 'list'], ['atrLen', 'ATR length', 'num'], ['dvol', 'Deribit DVOL', 'bool']],
    note: 'VIX has no free source here (Yahoo removed; Hyperliquid xyz:VIX is delisted). DVOL is Deribit’s 30-day implied-vol index. RV is annualised on a 24×365 calendar.',
  },
  {
    id: 'atrRisk',
    group: 'Trade manager',
    icon: '⚖',
    label: 'ATR risk',
    title: 'ATR risk table: ATR now / historical average / at a picked bar, stop distances for several ATR multiples, size, $ and % risk',
    fields: [
      ['on', 'Enabled', 'bool'],
      ['mode', 'ATR mode', 'sel', ['current', 'historical', 'bar']],
      ['atrLen', 'ATR length', 'num'],
      ['histWindow', 'Historical average bars', 'num'],
      ['multiples', 'ATR multiples', 'list'],
      ['account', 'Account', 'num'],
      ['riskPct', 'Risk %', 'num'],
      ['riskUsd', 'Custom $ risk (0 = %)', 'num'],
      ['tickSize', 'Tick size (0 = row size)', 'num'],
      ['tickValue', '$ per tick per unit (0 = tick size)', 'num'],
      ['lotStep', 'Quantity step', 'num'],
    ],
    note: 'Quantities use the same engine as Position size (ATR mode). "bar" mode: press "Pick bar" in the table, then click a bar.',
  },
  {
    id: 'tm',
    group: 'Trade manager',
    icon: '🛡',
    label: 'Trade mgr',
    title: 'PAPER trade manager: risk-based size, automatic SL/TP, breakeven, trailing stop and a daily risk lock (simulated fills only)',
    fields: [
      ['on', 'Panel', 'bool'],
      ['alerts', 'Alerts', 'bool'],
      ['account', 'Account', 'num'],
      ['riskPct', 'Risk %', 'num'],
      ['riskUsd', 'Custom $ risk (0 = %)', 'num'],
      ['tickSize', 'Tick size (0 = row size)', 'num'],
      ['tickValue', '$ per tick per unit (0 = tick size)', 'num'],
      ['lotStep', 'Quantity step', 'num'],
      ['maxQty', 'Max quantity (0 = none)', 'num'],
      ['stopMode', 'Stop', 'sel', ['ticks', 'atr', 'structure', 'both']],
      ['stopTicks', 'Stop ticks', 'num'],
      ['atrLen', 'ATR length', 'num'],
      ['atrMult', 'ATR ×', 'num'],
      ['structPivot', 'Structure swing strength', 'num'],
      ['bufferTicks', 'Structure buffer ticks', 'num'],
      ['targetR', 'Target R (0 = none)', 'num'],
      ['beAtR', 'Breakeven at +R (0 = off)', 'num'],
      ['beOffsetTicks', 'Breakeven offset ticks', 'num'],
      ['trail', 'Trailing', 'sel', ['off', 'ticks', 'atr', 'structure']],
      ['trailStartR', 'Trail from +R', 'num'],
      ['trailTicks', 'Trail ticks', 'num'],
      ['trailAtrMult', 'Trail ATR ×', 'num'],
      ['maxDailyLoss', 'Max daily loss $ (0 = off)', 'num'],
      ['maxConsecLosses', 'Max consecutive losses (0 = off)', 'num'],
      ['maxTrades', 'Max trades per day (0 = off)', 'num'],
    ],
    note: 'PAPER ONLY — orders go to the in-app PaperBroker (simulated on the live trade stream). Nothing is ever sent to an exchange or broker.',
  },
];

const LABEL = Object.fromEntries(ITEMS.map((i) => [i.id, i.label])) as Record<FpId, string>;

function getPath(o: unknown, path: string): unknown {
  return path.split('.').reduce<unknown>((a, k) => (a as Record<string, unknown> | undefined)?.[k], o);
}
function setPath(o: unknown, path: string, v: unknown): void {
  const ks = path.split('.');
  const last = ks.pop()!;
  const tgt = ks.reduce<unknown>((a, k) => (a as Record<string, unknown>)[k], o) as Record<string, unknown>;
  tgt[last] = v;
}

const esc = (s: string) => s.replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' })[c]!);
const pct = (v: number | undefined, d = 1) => (v === undefined || !Number.isFinite(v) ? '—' : `${(v * 100).toFixed(d)}%`);
const money = (v: number) => `${v < 0 ? '−' : ''}$${Math.abs(v).toLocaleString(undefined, { maximumFractionDigits: 2 })}`;

export interface FlowPackHandle {
  settings: FlowPackSettings;
  setEnabled(id: FpId, on: boolean): void;
  state(): FlowDrawState | undefined;
  /** Indicator-template state (deep copy of the settings). */
  getState(): unknown;
  /** Replaces the settings (sanitised onto defaults), repaints the ribbon, closes the popover, persists, recomputes. */
  applyState(state: unknown): void;
}

interface PeerCache {
  bars: BarClose[];
  barStart: number;
  inflight: boolean;
  lastTry: number;
  error?: string;
  ac?: AbortController;
}

interface DvolData {
  daily: Array<[number, number]>;
  hourly: Array<[number, number]>;
  at: number;
  dailyAt: number;
  error?: string;
}

export function mountFlowPack(ctx: { app: OrderflowApp; chart: ChartView }): FlowPackHandle {
  const { app, chart } = ctx;
  const settings = loadSettings();
  let version = 0;
  const primed = new Set<FpId>();
  let notifier: Notifier | undefined;
  const changed = (id?: FpId) => {
    if (id) primed.delete(id);
    version++;
    saveSettings(settings);
    app.dirty = true;
  };

  // ── Ribbon ──
  const buttons = new Map<FpId, HTMLButtonElement>();
  const pane = document.querySelector<HTMLElement>('[data-rpane="indicators"]');
  if (pane) {
    const groups = new Map<string, HTMLElement>();
    for (const it of ITEMS) {
      let row = groups.get(it.group);
      if (!row) {
        const g = document.createElement('div');
        g.className = 'rgroup fpk-group';
        row = document.createElement('div');
        row.className = 'rrow';
        const cap = document.createElement('div');
        cap.className = 'rcap';
        cap.textContent = it.group;
        g.append(row, cap);
        pane.append(g);
        groups.set(it.group, row);
      }
      row.append(itemButton(it));
    }
  }
  const tradePane = document.querySelector<HTMLElement>('[data-rpane="tradeR"]');
  if (tradePane) {
    const g = document.createElement('div');
    g.className = 'rgroup fpk-group';
    const row = document.createElement('div');
    row.className = 'rrow';
    const cap = document.createElement('div');
    cap.className = 'rcap';
    cap.textContent = 'Trade manager (paper)';
    const tmIt = ITEMS.find((i) => i.id === 'tm')!;
    const b = itemButton(tmIt, 'tm-trade');
    row.append(b);
    g.append(row, cap);
    tradePane.append(g);
  }

  function itemButton(it: Item, key: string = it.id): HTMLElement {
    const wrap = document.createElement('span');
    wrap.className = 'fpk-item';
    const b = document.createElement('button');
    b.className = 'rbig';
    b.title = it.title;
    const ic = document.createElement('span');
    ic.textContent = it.icon;
    b.append(ic, it.label);
    b.addEventListener('click', () => setEnabled(it.id, !settings[it.id].on));
    const gear = document.createElement('button');
    gear.className = 'fpk-gear';
    gear.textContent = '⚙';
    gear.title = `${it.label} settings. ${it.title}`;
    gear.addEventListener('click', (e) => {
      e.stopPropagation();
      openPopover(it, gear);
    });
    wrap.append(b, gear);
    buttons.set(key as FpId, b);
    (b as HTMLButtonElement & { fpkId?: FpId }).fpkId = it.id;
    return wrap;
  }
  const syncButtons = () => {
    for (const b of buttons.values()) {
      const id = (b as HTMLButtonElement & { fpkId?: FpId }).fpkId!;
      b.classList.toggle('active', settings[id].on);
    }
  };
  function setEnabled(id: FpId, on: boolean): void {
    settings[id].on = on;
    syncButtons();
    changed(id);
  }
  syncButtons();

  // ── Settings popover ──
  let pop: HTMLDivElement | undefined;
  const closePop = () => {
    pop?.remove();
    pop = undefined;
  };
  document.addEventListener('mousedown', (e) => {
    if (pop && !pop.contains(e.target as Node)) closePop();
  });
  function openPopover(it: Item, anchor: HTMLElement): void {
    closePop();
    const obj = settings[it.id] as unknown;
    const p = document.createElement('div');
    p.className = 'fpk-pop';
    const h = document.createElement('h4');
    h.textContent = it.label;
    const x = document.createElement('button');
    x.textContent = '✕';
    x.addEventListener('click', closePop);
    h.append(x);
    p.append(h);
    for (const [path, label, type, opts] of it.fields) {
      const l = document.createElement('label');
      l.append(label);
      const cur = getPath(obj, path);
      let input: HTMLInputElement | HTMLSelectElement;
      if (type === 'sel') {
        const s = document.createElement('select');
        for (const o of opts ?? []) s.append(new Option(o, o, false, o === cur));
        input = s;
      } else {
        const i = document.createElement('input');
        i.type = type === 'bool' ? 'checkbox' : type === 'num' ? 'number' : type === 'color' ? 'color' : 'text';
        if (type === 'bool') i.checked = !!cur;
        else if (type === 'list') i.value = (cur as number[]).join(',');
        else i.value = String(cur ?? '');
        if (type === 'num') i.step = 'any';
        input = i;
      }
      input.addEventListener('change', () => {
        let v: unknown;
        if (type === 'bool') v = (input as HTMLInputElement).checked;
        else if (type === 'num') {
          const n = Number(input.value);
          if (!Number.isFinite(n) || n < 0) return;
          v = n;
        } else if (type === 'list') {
          const xs = input.value
            .split(',')
            .map((s) => Number(s.trim()))
            .filter((n) => Number.isFinite(n) && n > 0);
          if (!xs.length) return;
          v = xs;
        } else v = input.value.trim();
        setPath(obj, path, v);
        if (path === 'on') syncButtons();
        if (it.id === 'corr') resetPeers();
        changed(it.id);
      });
      l.append(input);
      p.append(l);
    }
    if (it.id === 'div' || it.id === 'absc') {
      for (const [k, lab] of [
        ['bull', 'Bull colour'],
        ['bear', 'Bear colour'],
      ] as const) {
        const l = document.createElement('label');
        l.append(lab);
        const i = document.createElement('input');
        i.type = 'color';
        i.value = settings[k];
        i.addEventListener('change', () => {
          settings[k] = i.value;
          changed();
        });
        l.append(i);
        p.append(l);
      }
    }
    if (it.note) {
      const note = document.createElement('div');
      note.className = 'muted';
      note.textContent = it.note;
      p.append(note);
    }
    document.body.append(p);
    const r = anchor.getBoundingClientRect();
    p.style.left = `${Math.max(4, Math.min(window.innerWidth - 304, r.left - 120))}px`;
    p.style.top = `${r.bottom + 4}px`;
    pop = p;
  }

  // ── Panels ──
  const canvas = (document.querySelector('.cell.main canvas') ?? document.getElementById('chart')) as HTMLCanvasElement | null;
  const cell = (canvas?.closest('.cell') ?? canvas?.parentElement ?? document.body) as HTMLElement;
  const panelsEl = document.createElement('div');
  panelsEl.className = 'fpk-panels';
  dockPanels(cell, 'fpk', 'Flow, risk & cross-market', panelsEl);
  const corrEl = document.createElement('div');
  const volEl = document.createElement('div');
  const atrEl = document.createElement('div');
  const tmEl = document.createElement('div');
  for (const el of [corrEl, volEl, atrEl, tmEl]) {
    el.className = 'fpk-panel';
    el.hidden = true;
    panelsEl.append(el);
  }
  const htmlCache = new WeakMap<HTMLElement, string>();
  /** Panels folded to their title line (click the title to toggle). */
  const folded = new Set<string>();
  panelsEl.addEventListener('click', (e) => {
    const h = (e.target as HTMLElement).closest<HTMLElement>('[data-fold]');
    if (!h) return;
    const k = h.dataset.fold!;
    if (folded.has(k)) folded.delete(k);
    else folded.add(k);
    renderPanels(app.fp?.bars ?? []);
  });
  /** Title line (click to fold) + body. */
  const panel = (key: string, title: string, body: string) =>
    `<div data-fold="${key}" style="cursor:pointer" title="Click to fold / unfold">${folded.has(key) ? '▸' : '▾'} ${title}</div>${folded.has(key) ? '' : body}`;
  const setHtml = (el: HTMLElement, html: string | undefined) => {
    el.hidden = !html;
    if (html && htmlCache.get(el) !== html) {
      htmlCache.set(el, html);
      el.innerHTML = html;
    }
  };

  // ── Alerts ──
  let seen = new Set<string>();
  function alert(id: FpId, key: string, text: string, level: 'signal' | 'warn' = 'signal'): void {
    if (seen.has(key)) return;
    seen.add(key);
    if (!primed.has(id) || !settings[id].alerts || app.status.state !== 'live') return;
    const ts = app.lastTrade?.ts ?? Date.now();
    app.pushEvent({ ts, level, text: `[${LABEL[id]}] ${text}` });
    try {
      notifier ??= new Notifier({ pushEvent: (e) => app.pushEvent(e) });
      notifier.custom({ type: 'triggered', title: `${NAME} · ${app.feed?.symbol ?? ''} · ${LABEL[id]}`, text, tag: `fpk-${id}`, ts, source: NAME });
    } catch (e) {
      console.error('[flowPack] notifier', e);
    }
  }

  // ── Caches ──
  let lastFp: unknown;
  let state: FlowDrawState | undefined;
  let sig = '';
  let lastAt = 0;
  interface ClosedCache {
    key: string;
    divs: SwingDivergence[];
    stats: DeltaBarStat[];
    absc: AbsorptionCandle[];
    volx: VolumeSetup[];
    prevSess: { hi: number[]; lo: number[] };
  }
  let closedCache: ClosedCache | undefined;
  let pressureStore: PressureStore | undefined;
  let pressureHeat: unknown;
  let cvdCache: { hi: number[]; lo: number[] } | undefined;
  let lastCvdDivs: { list: SwingDivergence[]; dev?: SwingDivergence } | undefined;

  const sessCfg = () => ({ tz: app.cfg.strategy.tz, sessionStart: app.cfg.strategy.sessionStart });

  function ingestPressure(): void {
    const hm = app.heatmap;
    const grid = app.grid;
    if (!hm || !grid) return;
    if (hm !== pressureHeat || !pressureStore || pressureStore.tfMs !== app.cfg.timeframeMs) {
      pressureHeat = hm;
      pressureStore = new PressureStore(app.cfg.timeframeMs);
    }
    const st = pressureStore;
    const cols = hm.columns;
    // Columns are ascending: walk back to the first unseen one.
    let k = cols.length - 1;
    while (k >= 0 && cols[k].ts > st.lastTs) k--;
    const lv = Math.max(1, Math.round(settings.pressure.levels));
    for (let j = k + 1; j < cols.length; j++) {
      const c = cols[j];
      if (c.bestBid === undefined || c.bestAsk === undefined) continue;
      let b = grid.row(c.bestBid);
      let a = grid.row(c.bestAsk);
      if (a <= b) {
        // Coarse rows: best bid and ask share a row → skip the mixed row.
        b = b - 1;
        a = b + 2;
      }
      const imb = rowsImbalance(c.liquidity, b, a, lv);
      if (imb !== undefined) st.add(c.ts, imb);
    }
  }

  function compute(): void {
    const fp = app.fp;
    if (fp !== lastFp) {
      lastFp = fp;
      state = undefined;
      sig = '';
      seen = new Set();
      primed.clear();
      closedCache = undefined;
    }
    if (settings.pressure.on) ingestPressure();
    manageTrade();
    const all = fp?.bars ?? [];
    const bars: FootprintBar[] = revealedBars(all, chart.replayIndex, chart.replayPartial);
    if (!bars.length || !app.grid) {
      state = undefined;
      return;
    }
    const last = bars[bars.length - 1];
    const nextSig = `${version}|${bars.length}|${last.start}|${last.close}|${last.volume}|${last.high}|${last.low}|${app.broker?.position?.stop ?? ''}`;
    const now = performance.now();
    if (nextSig === sig && now - lastAt < 1000) return;
    if (state && now - lastAt < 200) return;
    sig = nextSig;
    lastAt = now;
    const S = settings;
    const tick = app.grid.rowSize;
    const n = bars.length;
    const closed = bars.slice(0, -1);
    const sc = sessCfg();
    const isNew = (i: number) => i > 0 && dayKey(bars[i].start, sc) !== dayKey(bars[i - 1].start, sc);

    // Closed-bar results are cached until a bar closes or settings change.
    const ckey = `${version}|${closed.length}|${bars[0].start}|${closed[closed.length - 1]?.start ?? ''}|${closed[closed.length - 1]?.approx ? 1 : 0}`;
    if (closedCache?.key !== ckey) {
      const prevSess = { hi: [] as number[], lo: [] as number[] };
      let ph = NaN;
      let pl = NaN;
      let ch = -Infinity;
      let cl = Infinity;
      for (let i = 0; i < bars.length; i++) {
        if (isNew(i)) (ph = ch), (pl = cl), (ch = -Infinity), (cl = Infinity);
        prevSess.hi.push(ph);
        prevSess.lo.push(pl);
        ch = Math.max(ch, bars[i].high);
        cl = Math.min(cl, bars[i].low);
      }
      closedCache = {
        key: ckey,
        divs: S.div.on ? cvdDivergences(closed, S.div) : [],
        stats: S.delta.on ? deltaStats(closed, isNew, S.delta) : [],
        absc: S.absc.on ? closed.map((_, i) => absorptionCandleAt(closed, i, S.absc)) : [],
        volx: S.volx.on ? volumeSetups(closed, tick, S.volx, S.volx.sessionLevels ? (i) => [prevSess.hi[i], prevSess.lo[i]].filter(Number.isFinite) : undefined) : [],
        prevSess,
      };
    }
    const cc = closedCache;
    const st: FlowDrawState = { bars, bull: S.bull, bear: S.bear, reservedStrips: reservedStrips() };
    try {
      if (S.div.on) {
        const cv = cvdOf(bars);
        const dev = S.div.developing && chart.replayIndex === undefined ? developingDivergence(bars.map((b) => b.high), bars.map((b) => b.low), cv.hi, cv.lo, S.div) : undefined;
        if (dev) dev.approx = !!last.approx;
        st.div = { list: cc.divs, dev, labels: S.div.labels };
        lastCvdDivs = { list: cc.divs, dev };
        for (const d of cc.divs)
          alert('div', `dv-${d.type}-${d.dir}-${bars[d.to].start}`, `${d.type === 'regular' ? 'Regular' : 'Hidden'} ${d.dir === 'bull' ? 'bullish' : 'bearish'} CVD divergence confirmed (${fmt(d.priceFrom)} → ${fmt(d.priceTo)})${d.approx ? ' · ≈ estimated delta' : ''}`);
      } else lastCvdDivs = undefined;
      if (S.delta.on) {
        // Forming bar: run on a short tail (enough history for the averages) and patch the session CVD.
        const tailN = Math.min(n, S.delta.lookback + S.delta.absorbBars + 2);
        const tail = deltaStats(bars.slice(n - tailN), (i) => isNew(n - tailN + i), S.delta);
        const f = tail[tail.length - 1];
        if (f) {
          const prev = cc.stats[cc.stats.length - 1];
          f.newSession = isNew(n - 1);
          f.sessionCvd = (f.newSession || !prev ? 0 : prev.sessionCvd) + f.delta;
          if (f.absorption) f.absorption = { ...f.absorption, from: f.absorption.from + n - tailN };
        }
        const stats = f ? [...cc.stats, f] : cc.stats;
        let sStart = n - 1;
        while (sStart > 0 && !isNew(sStart)) sStart--;
        st.delta = { stats, summary: deltaSummary(stats, sStart, S.delta.lookback), flags: S.delta.flags };
        for (let i = 0; i < cc.stats.length; i++) {
          const x = cc.stats[i];
          if (x.absorption) alert('delta', `da-${bars[i].start}`, `Extreme ${x.absorption.dir === 'bear' ? 'buying' : 'selling'} absorbed and overcome${x.approx ? ' (≈)' : ''}`);
          if (x.exhaustion) alert('delta', `dx-${bars[i].start}`, `Delta exhaustion (${x.exhaustion === 'bear' ? 'buyers faded' : 'sellers faded'})${x.approx ? ' (≈)' : ''}`);
        }
      }
      if (S.absc.on) {
        st.absc = { candles: [...cc.absc, absorptionCandleAt(bars, n - 1, S.absc)], mode: S.absc.mode, footprint: chart.opts.mode === 'footprint' };
        for (let i = 0; i < cc.absc.length; i++) {
          const c = cc.absc[i];
          if (!c.approx && (c.cls === 'absorbBuy' || c.cls === 'absorbSell')) alert('absc', `ac-${bars[i].start}`, `Absorption candle: ${c.cls === 'absorbBuy' ? 'buying absorbed (bearish)' : 'selling absorbed (bullish)'}`);
        }
      }
      if (S.pressure.on && pressureStore) {
        const pts = pressureSeries(bars, pressureStore.bars, S.pressure);
        const divs = S.pressure.divergence ? pressureDivergences(closed, pts.slice(0, -1), Math.max(1, S.pressure.pivot)) : [];
        st.pressure = { pts, divs, pane: S.pressure.pane, band: S.pressure.band, flips: S.pressure.flips, live: app.feed?.hasDepth ? app.dom?.bookImbalance(S.pressure.levels) : undefined, levels: S.pressure.levels, hasBook: !!app.feed?.hasDepth };
        for (let i = 0; i < n - 1; i++) if (pts[i].flip) alert('pressure', `pf-${bars[i].start}`, `Book pressure flipped ${pts[i].flip === 'bull' ? 'to bids (bullish)' : 'to offers (bearish)'}`);
        for (const d of divs) alert('pressure', `pd-${bars[d.to].start}`, `Price / book-pressure ${d.dir === 'bull' ? 'bullish' : 'bearish'} divergence`);
      }
      if (S.volx.on) {
        const ex = S.volx.sessionLevels ? (i: number) => [cc.prevSess.hi[i], cc.prevSess.lo[i]].filter(Number.isFinite) : undefined;
        const formingList = chart.replayIndex === undefined ? volumeSetups(bars, tick, S.volx, ex, n - 1) : [];
        st.volx = { list: cc.volx, showAll: S.volx.showAll, forming: formingList.find((v) => v.i === n - 1) };
        for (const v of cc.volx)
          if (v.setup) {
            const c = v.conditions;
            alert('volx', `vx-${v.ts}`, `${v.dir === 'bull' ? 'Bullish' : 'Bearish'} volume-extreme setup (${S.volx.method} ${v.score.toFixed(1)}${c.closeThird ? ', close third' : ''}${c.deltaAgree ? ', delta agrees' : ''}${c.atLevel && v.level !== undefined ? `, at ${fmt(v.level)}` : ''})${v.approx ? ' (≈ delta)' : ''}`);
          }
      }
      if (S.atrRisk.on && atrPickTs !== undefined) {
        const i = indexAtTs(bars, atrPickTs);
        if (i !== undefined) st.atrPick = { i, atr: atrAt(bars, i, S.atrRisk.atrLen) };
      }
      const pos = app.broker?.position;
      if (pos && pos.tag === TM_TAG) st.tm = { entry: pos.entry, stop: pos.stop, target: pos.target, side: pos.side };
    } catch (e) {
      console.error('[flowPack]', e);
    }
    for (const it of ITEMS) if (S[it.id].on) primed.add(it.id);
    state = st;
    renderPanels(bars);
  }

  const cvdMemo = { key: '', v: { hi: [] as number[], lo: [] as number[], close: [] as number[] } };
  function cvdOf(bars: readonly FootprintBar[]) {
    const l = bars[bars.length - 1];
    const key = `${bars.length}|${bars[0]?.start}|${l?.delta}|${l?.maxDelta}|${l?.minDelta}`;
    if (cvdMemo.key !== key) cvdMemo.v = cvdHighLow(bars);
    cvdMemo.key = key;
    cvdCache = cvdMemo.v;
    return cvdMemo.v;
  }

  /** Bottom strips used by the levels/flow suite (Flow control, CVD VWAP) so ours stack above them. */
  function reservedStrips(): number {
    try {
      const s = JSON.parse(localStorage.getItem(MP_KEY) ?? '{}') as { oci?: { on?: boolean }; cvdv?: { on?: boolean } };
      return (s.oci?.on ? 1 : 0) + (s.cvdv?.on ? 1 : 0);
    } catch {
      return 0;
    }
  }

  function indexAtTs(bars: readonly FootprintBar[], ts: number): number | undefined {
    let lo = 0;
    let hi = bars.length - 1;
    if (hi < 0 || ts < bars[0].start) return undefined;
    while (lo < hi) {
      const mid = (lo + hi + 1) >> 1;
      if (bars[mid].start <= ts) lo = mid;
      else hi = mid - 1;
    }
    return lo;
  }

  // ───────────────────────────── Correlation ─────────────────────────────
  const peers = new Map<string, PeerCache>();
  const lastRegime = new Map<string, Regime>();
  const resetPeers = () => {
    lastRegime.clear();
    for (const p of peers.values()) p.ac?.abort();
    peers.clear();
  };
  function peerBars(kind: string, symbol: string, tf: number, need: number): PeerCache {
    const key = `${kind}|${symbol}|${tf}`;
    let p = peers.get(key);
    if (!p) {
      p = { bars: [], barStart: -1, inflight: false, lastTry: 0 };
      peers.set(key, p);
    }
    const barStart = Math.floor(Date.now() / tf) * tf;
    const nowMs = Date.now();
    // Poll once per bar (a couple of seconds after it opens so the previous candle is final); back off on errors.
    if (!p.inflight && p.barStart !== barStart && nowMs - barStart >= 2000 && nowMs - p.lastTry > (p.error ? 30_000 : 5_000)) {
      p.inflight = true;
      p.lastTry = nowMs;
      const ac = new AbortController();
      p.ac = ac;
      const cache = p;
      void (async () => {
        try {
          const feed = createFeed(kind, symbol);
          if (!feed) throw new Error(`unknown feed "${kind}"`);
          const grid = new PriceGrid(autoRowSize(kind, normalizeSymbol(kind, symbol)));
          const hist = await fetchHistoryBars(feed, tf, grid, need, ac.signal);
          if (!hist.length) throw new Error('no history for this feed/timeframe');
          cache.bars = hist.map((b) => ({ start: b.start, close: b.close }));
          cache.barStart = barStart;
          cache.error = undefined;
        } catch (e) {
          if (!ac.signal.aborted) cache.error = e instanceof Error ? e.message : String(e);
        } finally {
          cache.inflight = false;
          app.dirty = true;
        }
      })();
    }
    return p;
  }

  function corrHtml(bars: readonly FootprintBar[]): string {
    const S = settings.corr;
    const tf = app.cfg.timeframeMs;
    const sym = app.feed?.symbol ?? '';
    const need = Math.max(...S.windows) + 5;
    const curStart = Math.floor(Date.now() / tf) * tf;
    const chartBars: BarClose[] = (S.closedOnly ? bars.slice(0, -1) : bars).map((b) => ({ start: b.start, close: b.close }));
    const legBars = (spec: string): { label: string; bars?: BarClose[]; err?: string; loading?: boolean } => {
      const leg = parseLeg(spec, sym);
      if (!leg) return { label: spec || '—', err: 'invalid' };
      if ('chart' in leg) return { label: sym || 'chart', bars: chartBars };
      const p = peerBars(leg.kind, leg.symbol, tf, need);
      const label = leg.symbol;
      const b = S.closedOnly ? p.bars.filter((x) => x.start < curStart) : p.bars;
      return { label, bars: p.bars.length ? b : undefined, err: p.error, loading: p.inflight && !p.bars.length };
    };
    const head = `<tr class="mu"><th>Pair</th>${S.windows.map((w) => `<th>${w}</th>`).join('')}<th>Regime</th></tr>`;
    const rows: string[] = [];
    S.pairs.forEach((pair, k) => {
      if (!pair.a.trim()) return;
      const A = legBars(pair.a);
      const B = legBars(pair.b);
      const name = `${esc(A.label)} / ${esc(B.label)}`;
      if (!A.bars || !B.bars) {
        const why = A.err ?? B.err ?? (A.loading || B.loading ? 'loading…' : 'no data');
        rows.push(`<tr><td>${name}</td><td colspan="${S.windows.length + 1}" class="mu">${esc(why)}</td></tr>`);
        return;
      }
      const al = alignCloses(A.bars, B.bars);
      const cells = correlationWindows(al.a, al.b, S.windows);
      const reg: Regime = correlationRegime(cells, S);
      const td = cells
        .map((c) => {
          if (c.value === undefined) return `<td class="mu">—</td>`;
          const cls = c.value >= S.strong ? 'fpk-cell-ok' : c.value <= -S.strong ? 'fpk-cell-neg' : 'fpk-cell-weak';
          const arrow = c.prev === undefined ? '' : c.value > c.prev + 0.01 ? '↑' : c.value < c.prev - 0.01 ? '↓' : '→';
          const short = c.n < c.window ? `<span class="mu">(${c.n})</span>` : '';
          return `<td class="${cls}">${c.value.toFixed(2)}${arrow}${short}</td>`;
        })
        .join('');
      const regCls = reg === 'breakdown' ? 'wa' : reg === 'aligned' ? 'up' : reg === 'inverse' ? 'dn' : 'mu';
      rows.push(`<tr><td>${name}</td>${td}<td class="${regCls}">${reg === 'breakdown' ? '⚠ breakdown' : reg}</td></tr>`);
      // Alert on the transition into a breakdown only (not on every bar while it lasts).
      const pk = `${k}|${pair.a}|${pair.b}`;
      const before = lastRegime.get(pk);
      lastRegime.set(pk, reg);
      if (reg === 'breakdown' && before !== undefined && before !== 'breakdown')
        alert('corr', `cb-${pk}-${al.ts[al.ts.length - 1]}`, `Correlation breakdown ${A.label}/${B.label}: ${cells.map((c) => `${c.window}=${c.value?.toFixed(2) ?? '—'}`).join(' ')}`, 'warn');
    });
    return panel('corr', `<b>Correlation</b> <span class="mu">log returns · ${S.closedOnly ? 'closed bars' : 'live'} · peers polled once per bar</span>`, `<table>${head}${rows.join('')}</table>`);
  }

  // ───────────────────────────── Volatility ─────────────────────────────
  const dvol: Partial<Record<'BTC' | 'ETH', DvolData>> = {};
  const dvolInflight = new Set<string>();
  function pollDvol(coin: 'BTC' | 'ETH'): void {
    const d = dvol[coin];
    const now = Date.now();
    if (dvolInflight.has(coin)) return;
    if (d && now - d.at < (d.error ? 120_000 : 300_000)) return;
    dvolInflight.add(coin);
    void (async () => {
      const cur: DvolData = d ?? { daily: [], hourly: [], at: 0, dailyAt: 0 };
      try {
        const needDaily = now - cur.dailyAt > 3_600_000;
        const [hourly, daily] = await Promise.all([fetchDvol(coin, 2, '3600'), needDaily ? fetchDvol(coin, 400, '1D') : Promise.resolve(cur.daily)]);
        cur.hourly = hourly;
        cur.daily = daily;
        if (needDaily) cur.dailyAt = now;
        cur.error = undefined;
      } catch (e) {
        cur.error = e instanceof Error ? e.message : String(e);
      } finally {
        cur.at = Date.now();
        dvol[coin] = cur;
        dvolInflight.delete(coin);
        app.dirty = true;
      }
    })();
  }

  function volHtml(bars: readonly FootprintBar[]): string {
    const S = settings.vol;
    const tf = app.cfg.timeframeMs;
    const closed = bars.slice(0, -1);
    const ppy = periodsPerYear(tf);
    const closes = closed.map((b) => b.close);
    const highs = closed.map((b) => b.high);
    const lows = closed.map((b) => b.low);
    const sym = app.feed?.symbol ?? '';
    const head = `<tr class="mu"><th>${esc(sym)}</th>${S.windows.map((w) => `<th>${w}</th>`).join('')}</tr>`;
    const cc = S.windows.map((w) => rvCloseToClose(closes, w, ppy));
    const pk = S.windows.map((w) => rvParkinson(highs, lows, w, ppy));
    const tdv = (xs: Array<number | undefined>, ws: readonly number[]) => xs.map((v, i) => `<td>${pct(v)}${closes.length < ws[i] ? '<span class="mu">*</span>' : ''}</td>`).join('');
    const a = atrAt(bars, bars.length - 2, S.atrLen);
    const px = bars[bars.length - 1].close;
    let html = `<table>${head}<tr><td>RV close-close</td>${tdv(cc, S.windows)}</tr><tr><td>RV Parkinson</td>${tdv(pk, S.windows)}</tr></table>`;
    html += `<div>ATR(${S.atrLen}) <b>${a !== undefined ? fmt(a) : '—'}</b> · ATR% <b>${a !== undefined && px > 0 ? ((100 * a) / px).toFixed(2) + '%' : '—'}</b></div>`;
    if (S.dvol) {
      const rows: string[] = [];
      for (const coin of ['BTC', 'ETH'] as const) {
        pollDvol(coin);
        const d = dvol[coin];
        if (!d || (!d.hourly.length && !d.error)) {
          rows.push(`<tr><td>${coin} DVOL</td><td colspan="5" class="mu">loading…</td></tr>`);
          continue;
        }
        if (!d.hourly.length) {
          rows.push(`<tr><td>${coin} DVOL</td><td colspan="5" class="mu">${esc(d.error ?? 'n/a')}</td></tr>`);
          continue;
        }
        const curV = d.hourly[d.hourly.length - 1][1];
        const dayAgo = d.hourly.find((h) => h[0] >= d.hourly[d.hourly.length - 1][0] - 86_400_000)?.[1];
        const last24 = d.hourly.filter((h) => h[0] >= d.hourly[d.hourly.length - 1][0] - 86_400_000).map((h) => h[1]);
        const yr = d.daily.slice(-365).map((x) => x[1]);
        const p = percentileRank(yr, curV);
        const chg = dayAgo !== undefined ? curV - dayAgo : undefined;
        const mine = new RegExp(coin === 'BTC' ? 'BTC|XBT' : 'ETH', 'i').test(sym) && !/^xyz:/i.test(sym);
        const rvRef = cc[cc.length - 1];
        const spread = mine && rvRef !== undefined ? curV - rvRef : undefined;
        rows.push(
          `<tr><td>${coin} DVOL</td><td><b>${pct(curV)}</b></td><td class="${chg === undefined ? 'mu' : chg >= 0 ? 'up' : 'dn'}">${chg === undefined ? '—' : `${chg >= 0 ? '+' : '−'}${Math.abs(chg * 100).toFixed(1)}`}</td>` +
            `<td>${last24.length ? `${pct(Math.min(...last24))}–${pct(Math.max(...last24))}` : '—'}</td><td>${yr.length ? `${pct(Math.min(...yr))}–${pct(Math.max(...yr))}` : '—'}</td><td>${p === undefined ? '—' : p.toFixed(0)}</td>` +
            `<td>${spread === undefined ? '<span class="mu">—</span>' : `<b class="${spread >= 0 ? 'wa' : 'up'}">${spread >= 0 ? '+' : '−'}${Math.abs(spread * 100).toFixed(1)}</b>`}</td></tr>`,
        );
      }
      html += `<table><tr class="mu"><th>Implied</th><th>now</th><th>24h Δ</th><th>24h range</th><th>52w range</th><th>pctl</th><th>IV−RV${S.windows.length ? S.windows[S.windows.length - 1] : ''}</th></tr>${rows.join('')}</table>`;
    }
    html += `<div class="mu">VIX: no free source here (Yahoo removed; Hyperliquid xyz:VIX delisted) — Deribit DVOL shown instead. * = fewer bars than the window.</div>`;
    return panel('vol', `<b>Volatility</b> <span class="mu">annualised, 24×365</span>`, html);
  }

  // ───────────────────────────── ATR risk ─────────────────────────────
  let atrPickTs: number | undefined;
  atrEl.addEventListener('click', (e) => {
    const b = (e.target as HTMLElement).closest('button');
    if (!b) return;
    if (b.dataset.act === 'pick') {
      chart.pickHandler = (ts) => {
        atrPickTs = ts;
        chart.pickHandler = undefined;
        if (settings.atrRisk.mode !== 'bar') settings.atrRisk.mode = 'bar';
        changed('atrRisk');
      };
      app.dirty = true;
    } else if (b.dataset.act === 'clear') {
      atrPickTs = undefined;
      chart.pickHandler = undefined;
      changed('atrRisk');
    } else if (b.dataset.mode) {
      settings.atrRisk.mode = b.dataset.mode as FlowPackSettings['atrRisk']['mode'];
      changed('atrRisk');
    }
  });

  function atrHtml(bars: readonly FootprintBar[]): string {
    const S = settings.atrRisk;
    const tick = app.grid.rowSize;
    const lastClosed = bars.length - 2;
    let idx = lastClosed;
    let label = 'current (last closed bar)';
    let a: number | undefined;
    if (S.mode === 'bar' && atrPickTs !== undefined) {
      idx = indexAtTs(bars, atrPickTs) ?? lastClosed;
      label = `at bar ${new Date(bars[idx].start).toLocaleString()}`;
      a = atrAt(bars, idx, S.atrLen);
    } else if (S.mode === 'historical') {
      a = atrHistoricalAvg(bars, lastClosed, S.atrLen, S.histWindow);
      label = `historical avg of ${S.histWindow} bars`;
    } else a = atrAt(bars, lastClosed, S.atrLen);
    const price = S.mode === 'bar' && atrPickTs !== undefined ? bars[idx].close : (app.lastTrade?.price ?? bars[bars.length - 1].close);
    const btn = (m: string, t: string) => `<button data-mode="${m}" class="${S.mode === m ? 'on' : ''}">${t}</button>`;
    const title = `<b>ATR risk</b> <span class="mu">ATR(${S.atrLen}) ${label}${bars[idx]?.approx ? ' ≈' : ''}</span>`;
    let html = `<div>${btn('current', 'Current')}${btn('historical', 'Historical')}${btn('bar', 'At bar')}<button data-act="pick">${chart.pickHandler ? 'Click a bar…' : 'Pick bar'}</button>${atrPickTs !== undefined ? '<button data-act="clear">Clear</button>' : ''}</div>`;
    if (a === undefined || !(a > 0)) return panel('atr', title, html + '<div class="mu">ATR not available yet</div>');
    const r = atrRiskTable(S, price, a, tick);
    html += `<div>ATR <b>${fmt(a)}</b> (${r.atrPct.toFixed(2)}%) · ref price ${fmt(price)} · budget <b>${money(r.budget)}</b> · tick ${r.tick} = $${r.tickValue}</div>`;
    html += `<table><tr class="mu"><th>× ATR</th><th>stop</th><th>ticks</th><th>qty</th><th>$ risk</th><th>% acct</th><th>long SL</th><th>short SL</th></tr>${r.rows
      .map((x) => `<tr><td>${x.mult}</td><td>${fmt(x.dist)}</td><td>${x.ticks}</td><td><b>${x.qty}</b></td><td>${money(x.riskUsd)}</td><td>${x.riskPct.toFixed(2)}%</td><td class="dn">${fmt(x.longStop)}</td><td class="dn">${fmt(x.shortStop)}</td></tr>`)
      .join('')}</table><div class="mu">Analysis only — no orders.</div>`;
    return panel('atr', title, html);
  }

  // ───────────────────────────── Trade manager (PAPER, or LIVE when routed) ─────────────────────────────
  type TmBroker = Pick<PaperBroker, 'position' | 'enter' | 'moveStop' | 'flatten' | 'onFill'> & {
    readonly isLive?: boolean;
    enterChecked?(side: 'long' | 'short', qty: number, stop: number | undefined, target: number | undefined, tag: string): string | undefined;
  };
  /** The trade manager's broker: router source 'tm' (PAPER unless "Trade manager" is enabled in LIVE AUTO). */
  const tmBroker = (): TmBroker | undefined => (app as { router?: { for(s: string): TmBroker } }).router?.for('tm') ?? app.broker;
  let tmSide: 'long' | 'short' = 'long';
  let boundBroker: TmBroker | undefined;
  let ourPending = false;
  let ourOpen = false;
  let reverseTo: 'long' | 'short' | undefined;
  const ownExits: Array<{ ts: number; price: number; kind: string; pnl: number }> = [];
  let lockAnnounced = '';

  function bindBroker(): void {
    const br = tmBroker();
    if (!br || br === boundBroker) return;
    boundBroker = br;
    ourPending = false;
    ourOpen = !!br.position && br.position.tag === TM_TAG;
    br.onFill((f: Fill) => {
      if (tmBroker() !== br) return;
      if (f.kind === 'entry') {
        if (ourPending && br.position?.tag === TM_TAG) {
          ourPending = false;
          ourOpen = true;
          tmEvent(`PAPER ${f.side} ${f.qty} filled @ ${fmt(f.price)} · stop ${fmt(br.position.stop)}${br.position.target !== undefined ? ` · target ${fmt(br.position.target)}` : ''}`);
        }
        return;
      }
      if (!ourOpen) return;
      // A partial exit leaves the rest open and managed.
      ourOpen = br.position?.tag === TM_TAG;
      const { tick, tickValue } = tmTick(settings.tm, app.grid.rowSize);
      const pnl = (f.points ?? 0) * (tickValue / tick);
      ownExits.push({ ts: f.ts, price: f.price, kind: f.kind, pnl });
      if (ownExits.length > 500) ownExits.shift();
      tmEvent(`PAPER exit (${f.kind}${f.reason ? `: ${f.reason}` : ''}) @ ${fmt(f.price)} · ${f.r !== undefined ? `${f.r.toFixed(2)}R · ` : ''}${money(pnl)}`);
      if (reverseTo && !ourOpen && f.kind === 'flatten') {
        const side = reverseTo;
        reverseTo = undefined;
        enter(side);
      }
      app.dirty = true;
    });
  }

  function tmEvent(text: string): void {
    app.pushEvent({ ts: app.lastTrade?.ts ?? Date.now(), level: 'info', text: `[Trade mgr · ${tmBroker()?.isLive ? 'LIVE' : 'PAPER'}] ${text}` });
  }

  function todayExits(): Array<{ pnl: number }> {
    const sc = sessCfg();
    const nowTs = app.lastTrade?.ts ?? Date.now();
    const today = dayKey(nowTs, sc);
    const byKey = new Map<string, { ts: number; pnl: number }>();
    // Simulated clocks (synthetic / replay / CSV) restart on every Start, so the shared ledger's timestamps are
    // meaningless there: only this session's own fills count. Real feeds use ledger ∪ own fills.
    const simulated = /synthetic|replay|csv/i.test(app.feed?.name ?? '');
    if (!simulated)
      try {
        const raw = JSON.parse(localStorage.getItem(LEDGER_KEY) ?? '{"v":[]}') as { v?: Array<{ ts: number; kind: string; price: number; pnl?: number }> };
        for (const e of raw.v ?? []) {
          if (e.kind === 'entry' || e.pnl === undefined || e.ts > nowTs || dayKey(e.ts, sc) !== today) continue;
          byKey.set(`${e.ts}|${e.kind}|${e.price}`, { ts: e.ts, pnl: e.pnl });
        }
      } catch {
        /* no ledger */
      }
    // Own fills win over the ledger copy of the same fill (they use this tool's tick value).
    for (const e of ownExits) if (dayKey(e.ts, sc) === today) byKey.set(`${e.ts}|${e.kind}|${e.price}`, { ts: e.ts, pnl: e.pnl });
    return [...byKey.values()].sort((a, b) => a.ts - b.ts);
  }

  function marketNow(): { m: Parameters<typeof tmPlan>[2]; bars: FootprintBar[] } | undefined {
    const bars = app.fp?.bars ?? [];
    if (bars.length < 3 || !app.grid) return undefined;
    const price = app.lastTrade?.price ?? bars[bars.length - 1].close;
    const closed = bars.slice(0, -1);
    const sl = structureLevels(closed, Math.max(1, settings.tm.structPivot), price);
    return { m: { price, rowSize: app.grid.rowSize, atr: atrAt(bars, bars.length - 2, settings.tm.atrLen), ...sl }, bars };
  }

  function enter(side: 'long' | 'short'): void {
    const br = tmBroker();
    if (!br) return tmEvent('no paper broker — press Start first');
    if (br.position) return tmEvent(`paper broker already holds a ${br.position.side} position (${br.position.tag}) — close it first`);
    const gate = riskGate(settings.tm, todayExits());
    if (gate.blocked) return tmEvent(`entry blocked: ${gate.reason}`);
    const mk = marketNow();
    if (!mk) return tmEvent('not enough bars yet');
    const plan = tmPlan(settings.tm, side, mk.m);
    if (!plan.ok) return tmEvent(`no entry: ${plan.reason}`);
    ourPending = true;
    const refused = br.enterChecked ? br.enterChecked(side, plan.qty, plan.stop, plan.target, TM_TAG) : (br.enter(side, plan.qty, plan.stop, plan.target, TM_TAG), undefined);
    if (refused) {
      ourPending = false;
      return tmEvent(`LIVE entry refused: ${refused}`);
    }
    tmEvent(`${br.isLive ? 'LIVE' : 'PAPER'} ${side} ${plan.qty} sent (market) · stop ${fmt(plan.stop)} (${plan.stopTicks}t) · ${plan.target !== undefined ? `target ${fmt(plan.target)} · ` : ''}risk ${money(plan.riskUsd)}`);
    app.dirty = true;
  }

  function manageTrade(): void {
    bindBroker();
    const br = tmBroker();
    const pos = br?.position;
    if (!br || !pos || pos.tag !== TM_TAG || !ourOpen) return;
    const mk = marketNow();
    if (!mk) return;
    const u = tmManage(settings.tm, pos, mk.m);
    if (u) {
      br.moveStop(u.stop);
      tmEvent(`stop → ${fmt(u.stop)} (${u.reason})`);
      if (settings.tm.alerts && app.status.state === 'live') {
        try {
          notifier ??= new Notifier({ pushEvent: (e) => app.pushEvent(e) });
          notifier.custom({ type: u.reason === 'breakeven' ? 'be' : 'filled', title: `${NAME} · Trade mgr (PAPER)`, text: `Stop moved to ${fmt(u.stop)} (${u.reason})`, tag: 'fpk-tm', ts: Date.now(), source: NAME });
        } catch {
          /* ignore */
        }
      }
    }
  }

  tmEl.addEventListener('click', (e) => {
    const b = (e.target as HTMLElement).closest('button');
    if (!b) return;
    const act = b.dataset.act;
    const br = tmBroker();
    if (act === 'long' || act === 'short') tmSide = act;
    else if (act === 'enter') enter(tmSide);
    else if (act === 'be' && br?.position?.tag === TM_TAG) {
      const { tick } = tmTick(settings.tm, app.grid.rowSize);
      const dir = br.position.side === 'long' ? 1 : -1;
      const be = br.position.entry + dir * settings.tm.beOffsetTicks * tick;
      const px = app.lastTrade?.price ?? br.position.entry;
      if ((px - be) * dir > 0) {
        br.moveStop(Number(be.toFixed(10)));
        tmEvent(`stop → ${fmt(be)} (manual breakeven)`);
      } else tmEvent('breakeven not possible: price is not beyond entry + offset');
    } else if (act === 'close' && br?.position?.tag === TM_TAG) br.flatten('manual close');
    else if (act === 'reverse' && br?.position?.tag === TM_TAG) {
      reverseTo = br.position.side === 'long' ? 'short' : 'long';
      br.flatten('reverse');
    } else if (act === 'flatall' && br?.position) br.flatten('flatten all (trade mgr)');
    app.dirty = true;
    renderPanels(app.fp?.bars ?? []);
  });

  function tmHtml(): string {
    const S = settings.tm;
    const br = tmBroker();
    const gate = riskGate(S, todayExits());
    if (gate.blocked && lockAnnounced !== gate.reason) {
      lockAnnounced = gate.reason ?? '';
      tmEvent(`LOCKED for today: ${gate.reason}`);
    } else if (!gate.blocked) lockAnnounced = '';
    const mk = marketNow();
    const plan = mk ? tmPlan(S, tmSide, mk.m) : undefined;
    const pos = br?.position;
    const ours = pos?.tag === TM_TAG;
    const title = `<b>Trade manager</b><span class="fpk-paper">PAPER</span> <span class="mu">simulated fills · no real orders</span>${gate.blocked ? ' <span class="fpk-lock">LOCKED</span>' : ''}`;
    let html = `<div><button data-act="long" class="buy ${tmSide === 'long' ? 'on' : ''}">Long</button><button data-act="short" class="sell ${tmSide === 'short' ? 'on' : ''}">Short</button>`;
    html += `<button data-act="enter" ${!br || pos || gate.blocked || !plan?.ok ? 'disabled' : ''}>Enter ${br?.isLive ? 'LIVE' : 'paper'} ${tmSide}</button><button data-act="flatall" ${pos ? '' : 'disabled'}>Flatten all</button></div>`;
    if (plan)
      html += plan.ok
        ? `<div>Plan: <b>${plan.qty}</b> @ ~${fmt(plan.entry)} · SL ${fmt(plan.stop)} (${plan.stopTicks}t, ${S.stopMode}) · ${plan.target !== undefined ? `TP ${fmt(plan.target)} (${S.targetR}R) · ` : ''}risk <b>${money(plan.riskUsd)}</b> of ${money(plan.budget)}</div>`
        : `<div class="mu">Plan: ${esc(plan.reason ?? '')}</div>`;
    if (pos) {
      const px = app.lastTrade?.price ?? pos.entry;
      const dir = pos.side === 'long' ? 1 : -1;
      const r = pos.risk > 0 && Number.isFinite(pos.risk) ? ((px - pos.entry) * dir) / pos.risk : 0;
      html += `<div>${ours ? '' : '<span class="wa">other source · </span>'}<b class="${dir > 0 ? 'up' : 'dn'}">${pos.side} ${pos.qty}</b> @ ${fmt(pos.entry)} · SL ${fmt(pos.stop)}${pos.target !== undefined ? ` · TP ${fmt(pos.target)}` : ''} · <b class="${r >= 0 ? 'up' : 'dn'}">${r.toFixed(2)}R</b></div>`;
      if (ours) html += `<div><button data-act="be">Move to BE</button><button data-act="close">Close</button><button data-act="reverse">Reverse</button></div>`;
    }
    const auto = [S.beAtR > 0 ? `BE at +${S.beAtR}R` : '', S.trail !== 'off' ? `trail ${S.trail} from +${S.trailStartR}R` : ''].filter(Boolean).join(' · ');
    html += `<div class="mu">${auto || 'no auto stop management'}</div>`;
    html += `<div>Today: ${money(gate.realised)} · ${gate.trades} trades · ${gate.consecLosses} losses in a row${S.maxDailyLoss > 0 ? ` · cap −$${S.maxDailyLoss}` : ''}</div>`;
    if (gate.blocked) html += `<div class="fpk-lock">LOCKED: ${esc(gate.reason ?? '')} — new paper entries blocked until the next trading day</div>`;
    if (!br) html += `<div class="mu">Press Start to create the paper broker.</div>`;
    return panel('tm', title, html);
  }

  function renderPanels(bars: readonly FootprintBar[]): void {
    const has = bars.length >= 2 && !!app.grid;
    try {
      setHtml(corrEl, settings.corr.on && has ? corrHtml(bars) : undefined);
      setHtml(volEl, settings.vol.on && has ? volHtml(bars) : undefined);
      setHtml(atrEl, settings.atrRisk.on && has ? atrHtml(bars) : undefined);
      setHtml(tmEl, settings.tm.on ? tmHtml() : undefined);
    } catch (e) {
      console.error('[flowPack] panels', e);
    }
  }

  // ── Overlay (chained) ──
  const prev = chart.overlay;
  chart.overlay = (g, t) => {
    prev?.(g, t);
    try {
      compute();
      if (state) drawFlowPack(g, t, state);
    } catch (e) {
      console.error('[flowPack]', e);
    }
  };

  // ── CVD-pane lines: the chart paints the CVD pane after the overlay hook, so draw right after render ──
  const origRender = chart.render.bind(chart);
  chart.render = (a: OrderflowApp) => {
    origRender(a);
    try {
      const t = chart.transform;
      const cv = (chart as unknown as { canvas?: HTMLCanvasElement }).canvas;
      if (!settings.div.on || !settings.div.cvdPane || !chart.opts.cvd || !t || t.priceBased || !cv || !lastCvdDivs || !cvdCache) return;
      if (cvdCache.hi.length !== (state?.bars.length ?? -1)) return;
      const g = cv.getContext('2d');
      if (!g) return;
      const dpr = window.devicePixelRatio || 1;
      g.save();
      g.setTransform(dpr, 0, 0, dpr, 0, 0);
      drawCvdPaneDivergences(g, t, cv.clientHeight, cvdCache, lastCvdDivs.list, lastCvdDivs.dev, settings.bull, settings.bear);
      g.restore();
    } catch (e) {
      console.error('[flowPack] cvd pane', e);
    }
  };

  // Panels that depend on time (peer polling, DVOL, trade manager) refresh even when no trade arrives.
  setInterval(() => {
    if (settings.corr.on || settings.vol.on || settings.tm.on) {
      manageTrade();
      renderPanels(app.fp?.bars ?? []);
    }
  }, 1000);

  app.dirty = true;
  // ── Indicator templates ──
  const getState = (): unknown => JSON.parse(JSON.stringify(settings));
  const applyState = (incoming: unknown): void => {
    closePop();
    const next = merge(structuredClone(DEFAULT_FLOWPACK), incoming) as unknown as Record<string, unknown>;
    for (const k of Object.keys(next)) (settings as unknown as Record<string, unknown>)[k] = next[k];
    primed.clear();
    syncButtons();
    changed();
  };
  registerTemplatePart('flowPack', {
    label: 'Flow pack',
    kind: 'overlays',
    get: getState,
    apply: applyState,
    toggles: { ids: ITEMS.map((it) => it.id), flag: 'on' },
  });

  return { settings, setEnabled, state: () => state, getState, applyState };
}
