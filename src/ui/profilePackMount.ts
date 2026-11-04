/**
 * Mounts the Profile & VWAP / Structure & sessions pack:
 *  - two ribbon groups in the Indicators pane ([data-rpane="indicators"]): "Profiles & VWAP" and
 *    "Structure & sessions", each indicator a toggle + ⚙ settings popover;
 *  - a chained chart.overlay layer (the previous overlay is always called first);
 *  - a small stats panel (session profile, VWAP trend, Darvas, HTF candle) at the top right of .cell.main;
 *  - alerts through app.pushEvent + the shared Notifier, only while the feed is live (never in replay);
 *  - full reset when app.fp is replaced (feed change / history load).
 * Settings persist in localStorage "trademax.profilePack.v1".
 *
 * Usage (src/main.ts, after the other overlay modules, before mountRibbonDropdowns()):
 *   import { mountProfilePack } from './ui/profilePackMount';
 *   mountProfilePack({ app, chart });
 */
import type { OrderflowApp } from '../app';
import type { SessionConfig } from '../core/session';
import type { FootprintBar } from '../core/types';
import { zonedTs } from '../indicators/marketplaceSuite';
import {
  DEFAULT_HTF,
  DEFAULT_SVP,
  DEFAULT_SWING,
  DEFAULT_VWAP_PLUS,
  HTF_TFS,
  HtfEngine,
  htfMs,
  HtfTf,
  lineName,
  lineValue,
  SESSION_PRESETS,
  SessionPreset,
  SessionProfileEngine,
  sessionLabel,
  SessionSpec,
  SwingMode,
  SwingProfileEngine,
  vwapPlus,
} from '../indicators/profilePack';
import { darvasBoxes, DEFAULT_DARVAS, DEFAULT_FA, DEFAULT_FIB, DEFAULT_UNTESTED, failedAuctions, timeRangeFib, UntestedSessionDef, untestedSessionLevels } from '../indicators/profilePackStructure';
import { Notifier } from '../setups/notify';
import { ChartView, fmt } from './chart';
import { drawProfilePack, PpDrawState } from './profilePackLayer';
import { registerTemplatePart } from './templateRegistry';
import { dockPanels } from './infoDock';

const STORE_KEY = 'trademax.profilePack.v1';
const NAME = 'Profile pack';

interface Common {
  on: boolean;
  alerts: boolean;
}
interface DayFollow {
  /** Trading day = the app's strategy time zone / session start. */
  followApp: boolean;
  dayTz: string;
  daySessionStart: string;
}
interface SessCfg extends DayFollow {
  preset: SessionPreset;
  tz: string;
  start: string;
  end: string;
}

export interface PpSettings {
  bull: string;
  bear: string;
  panels: boolean;
  svp: Common &
    SessCfg & {
      mode: 'vp' | 'tpo';
      vaPct: number;
      rowGroup: number;
      maxRows: number;
      tpoMinutes: number;
      deltaK: number;
      sessions: number;
      widthPct: number;
      showVa: boolean;
      showDev: boolean;
      showNaked: boolean;
      showTouched: boolean;
      showDelta: boolean;
      showLabels: boolean;
      color: string;
      vaColor: string;
      pocColor: string;
    };
  swing: Common & {
    mode: SwingMode;
    atrLen: number;
    atrMult: number;
    pct: number;
    fractal: number;
    vaPct: number;
    rowGroup: number;
    maxRows: number;
    maxLegs: number;
    vwapExtend: number;
    bosRatio: number;
    widthPx: number;
    showProfile: boolean;
    showVa: boolean;
    showNodes: boolean;
    showVwap: boolean;
    showZigzag: boolean;
    showLabels: boolean;
    up: string;
    down: string;
    pocColor: string;
  };
  vwap: Common &
    SessCfg & {
      anchorMode: 'session' | 'fixed';
      /** "YYYY-MM-DD HH:MM" in the session time zone (anchorMode 'fixed'). */
      anchorAt: string;
      bands: number[];
      slopeLen: number;
      slopeThr: number;
      atrLen: number;
      markers: boolean;
      alertTouch: boolean;
      alertCross: boolean;
      bullColor: string;
      bearColor: string;
      neutralColor: string;
      bandColor: string;
    };
  htf: Common & DayFollow & { tf: HtfTf; count: number; maxRows: number; showProfile: boolean; opacity: number };
  darvas: Common & { confirm: number; breakMode: 'close' | 'touch'; maxBoxes: number; color: string };
  fib: Common & { tz: string; start: string; end: string; levels: number[]; ext: number[]; dir: 'auto' | 'up' | 'down'; days: number; color: string; extColor: string; showLabels: boolean };
  fa: Common & { pivot: number; confirm: number };
  untested: Common & { sessions: UntestedSessionDef[]; lookback: number; showTested: boolean };
}

export type PpId = Exclude<keyof PpSettings, 'bull' | 'bear' | 'panels'>;

const follow: DayFollow = { followApp: true, dayTz: 'UTC', daySessionStart: '00:00' };
const sess = (preset: SessionPreset): SessCfg => ({ preset, tz: 'America/New_York', start: '09:30', end: '16:00', ...follow });

export const DEFAULT_PP_SETTINGS: PpSettings = {
  bull: '#26a69a',
  bear: '#ef5350',
  panels: true,
  svp: {
    on: false,
    alerts: true,
    ...sess('daily'),
    mode: 'vp',
    vaPct: DEFAULT_SVP.vaPct * 100,
    rowGroup: DEFAULT_SVP.rowGroup,
    maxRows: DEFAULT_SVP.maxRows,
    tpoMinutes: DEFAULT_SVP.tpoMinutes,
    deltaK: DEFAULT_SVP.deltaK,
    sessions: 5,
    widthPct: 35,
    showVa: true,
    showDev: true,
    showNaked: true,
    showTouched: false,
    showDelta: true,
    showLabels: true,
    color: '#90a4ae',
    vaColor: '#5c9ded',
    pocColor: '#ffd54f',
  },
  swing: {
    on: false,
    alerts: true,
    ...DEFAULT_SWING,
    vaPct: DEFAULT_SWING.vaPct * 100,
    widthPx: 70,
    showProfile: true,
    showVa: true,
    showNodes: false,
    showVwap: true,
    showZigzag: true,
    showLabels: true,
    up: '#26a69a',
    down: '#ef5350',
    pocColor: '#ffd54f',
  },
  vwap: {
    on: false,
    alerts: true,
    ...sess('daily'),
    anchorMode: 'session',
    anchorAt: '',
    bands: [...DEFAULT_VWAP_PLUS.bands],
    slopeLen: DEFAULT_VWAP_PLUS.slopeLen,
    slopeThr: DEFAULT_VWAP_PLUS.slopeThr,
    atrLen: DEFAULT_VWAP_PLUS.atrLen,
    markers: true,
    alertTouch: true,
    alertCross: true,
    bullColor: '#26a69a',
    bearColor: '#ef5350',
    neutralColor: '#ffd54f',
    bandColor: '#b0bec5',
  },
  htf: { on: false, alerts: false, ...follow, tf: DEFAULT_HTF.tf, count: DEFAULT_HTF.count, maxRows: DEFAULT_HTF.maxRows, showProfile: true, opacity: 0.12 },
  darvas: { on: false, alerts: true, ...DEFAULT_DARVAS, color: '#ffb74d' },
  fib: { on: false, alerts: false, ...DEFAULT_FIB, levels: [...DEFAULT_FIB.levels], ext: [...DEFAULT_FIB.ext], color: '#80cbc4', extColor: '#ce93d8', showLabels: true },
  fa: { on: false, alerts: true, ...DEFAULT_FA },
  untested: { on: false, alerts: true, sessions: DEFAULT_UNTESTED.map((s) => ({ ...s })), lookback: 10, showTested: false },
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
    return (saved.every((x) => typeof x === 'number') ? saved : def) as T;
  }
  if (isObj(def)) {
    const out: Record<string, unknown> = { ...def };
    if (isObj(saved)) for (const k of Object.keys(def)) out[k] = merge((def as Record<string, unknown>)[k], saved[k]);
    return out as T;
  }
  return (saved !== undefined && typeof saved === typeof def ? saved : def) as T;
}

function loadSettings(): PpSettings {
  try {
    const raw = localStorage.getItem(STORE_KEY);
    return merge(structuredClone(DEFAULT_PP_SETTINGS), raw ? JSON.parse(raw) : undefined);
  } catch {
    return structuredClone(DEFAULT_PP_SETTINGS);
  }
}

function saveSettings(s: PpSettings): void {
  try {
    localStorage.setItem(STORE_KEY, JSON.stringify(s));
  } catch {
    /* storage unavailable */
  }
}

// ───────────────────────────────── Catalogue ─────────────────────────────────

type FieldType = 'num' | 'text' | 'bool' | 'color' | 'list' | 'sel' | 'head';
type Field = [path: string, label: string, type: FieldType, options?: readonly string[]];

interface Item {
  id: PpId;
  group: string;
  icon: string;
  label: string;
  /** Alert name in the event log. */
  name: string;
  title: string;
  fields: Field[];
}

const T: Field[] = [['on', 'Enabled', 'bool'], ['alerts', 'Alerts', 'bool']];
const H = (label: string): Field => ['', label, 'head'];
const dayFields: Field[] = [
  ['followApp', 'Trading day = app setting', 'bool'],
  ['dayTz', 'Day time zone', 'text'],
  ['daySessionStart', 'Day starts (HH:MM)', 'text'],
];
const sessFields: Field[] = [
  ['preset', 'Session', 'sel', SESSION_PRESETS],
  ['tz', 'Custom: time zone', 'text'],
  ['start', 'Custom: start (HH:MM)', 'text'],
  ['end', 'Custom: end (HH:MM)', 'text'],
  ...dayFields,
];
const untestedFields = (i: number, name: string): Field[] => [
  [`sessions.${i}.on`, `${name}: show`, 'bool'],
  [`sessions.${i}.tz`, `${name}: time zone`, 'text'],
  [`sessions.${i}.start`, `${name}: start`, 'text'],
  [`sessions.${i}.end`, `${name}: end`, 'text'],
  [`sessions.${i}.color`, `${name}: colour`, 'color'],
];

const G1 = 'Profiles & VWAP';
const G2 = 'Structure & sessions';

const ITEMS: Item[] = [
  {
    id: 'svp',
    group: G1,
    icon: '▥',
    label: 'Session VP',
    name: 'Session profile',
    title: 'Per-session volume / TPO profile drawn at each session: POC, VAH/VAL, value-area %, developing POC, naked POCs until touched, delta zones, shape (P/b/D/B/trend)',
    fields: [
      ...T,
      H('Session'),
      ...sessFields,
      ['sessions', 'Sessions shown', 'num'],
      H('Profile'),
      ['mode', 'Profile type', 'sel', ['vp', 'tpo']],
      ['vaPct', 'Value area %', 'num'],
      ['tpoMinutes', 'TPO period (min)', 'num'],
      ['rowGroup', 'Rows per level (0 = auto)', 'num'],
      ['maxRows', 'Auto: max levels', 'num'],
      ['widthPct', 'Width (% of session)', 'num'],
      ['deltaK', 'Delta zone ≥ × mean |Δ|', 'num'],
      H('Display'),
      ['showVa', 'Value area', 'bool'],
      ['showDev', 'Developing POC', 'bool'],
      ['showNaked', 'Naked POCs', 'bool'],
      ['showTouched', 'Touched POCs (until touch)', 'bool'],
      ['showDelta', 'Delta zones', 'bool'],
      ['showLabels', 'Labels', 'bool'],
      ['color', 'Profile colour', 'color'],
      ['vaColor', 'Value-area colour', 'color'],
      ['pocColor', 'POC colour', 'color'],
    ],
  },
  {
    id: 'swing',
    group: G1,
    icon: '⋰',
    label: 'Swing profile',
    name: 'Swing profile',
    title: 'Zigzag swings (ATR / % / fractal) with a volume profile, POC/VA, HVN/LVN and anchored VWAP per leg; break-of-structure marked volume-supported or thin',
    fields: [
      ...T,
      H('Swing detection'),
      ['mode', 'Mode', 'sel', ['atr', 'percent', 'fractal']],
      ['atrLen', 'ATR length', 'num'],
      ['atrMult', 'Reversal × ATR', 'num'],
      ['pct', 'Reversal %', 'num'],
      ['fractal', 'Fractal bars each side', 'num'],
      ['maxLegs', 'Legs kept', 'num'],
      H('Profile'),
      ['showProfile', 'Show profile', 'bool'],
      ['rowGroup', 'Rows per level (0 = auto)', 'num'],
      ['maxRows', 'Auto: max levels', 'num'],
      ['widthPx', 'Max width (px)', 'num'],
      ['showNodes', 'HVN / LVN lines', 'bool'],
      H('Value area'),
      ['showVa', 'Highlight value area', 'bool'],
      ['vaPct', 'Value area %', 'num'],
      H('VWAP'),
      ['showVwap', 'Swing VWAPs', 'bool'],
      ['vwapExtend', 'Extend last N VWAPs', 'num'],
      H('Break of structure'),
      ['bosRatio', 'Accepted if vol/row beyond ≥ × avg', 'num'],
      H('Colours & labels'),
      ['up', 'Up leg', 'color'],
      ['down', 'Down leg', 'color'],
      ['pocColor', 'POC', 'color'],
      ['showZigzag', 'Zigzag line', 'bool'],
      ['showLabels', 'Volume / Δ labels', 'bool'],
    ],
  },
  {
    id: 'vwap',
    group: G1,
    icon: '≋',
    label: 'VWAP trend',
    name: 'VWAP trend',
    title: 'Session or anchored VWAP with ±σ bands, first-touch markers, touch/cross alerts and a slope-based trend state (line colour + panel)',
    fields: [
      ...T,
      ['alertTouch', 'Alert on touches', 'bool'],
      ['alertCross', 'Alert on crosses', 'bool'],
      H('Anchor'),
      ['anchorMode', 'Anchor', 'sel', ['session', 'fixed']],
      ['anchorAt', 'Fixed anchor (YYYY-MM-DD HH:MM, custom tz)', 'text'],
      ...sessFields,
      H('Bands & trend'),
      ['bands', 'σ bands (e.g. 1,2,3)', 'list'],
      ['slopeLen', 'Slope look-back (bars)', 'num'],
      ['slopeThr', 'Trend if |slope| ≥ (ATR/bar)', 'num'],
      ['atrLen', 'ATR length', 'num'],
      ['markers', 'Touch markers', 'bool'],
      H('Colours'),
      ['bullColor', 'Bull', 'color'],
      ['bearColor', 'Bear', 'color'],
      ['neutralColor', 'Neutral', 'color'],
      ['bandColor', 'Bands', 'color'],
    ],
  },
  {
    id: 'htf',
    group: G1,
    icon: '▯',
    label: 'HTF candles',
    name: 'HTF candles',
    title: 'Higher-timeframe candles as translucent boxes with wicks, each with its own small volume profile + POC; the forming candle is flagged (no look-ahead)',
    fields: [['on', 'Enabled', 'bool'], ['tf', 'Higher timeframe', 'sel', HTF_TFS], ['count', 'Candles shown', 'num'], ['showProfile', 'Volume profile', 'bool'], ['maxRows', 'Profile levels', 'num'], ['opacity', 'Body opacity (0–1)', 'num'], ...dayFields],
  },
  {
    id: 'darvas',
    group: G2,
    icon: '⊓',
    label: 'Darvas box',
    name: 'Darvas box',
    title: 'Darvas boxes: top/bottom confirmed after N bars without a new high/low, breakout markers, trend colour, current box extended',
    fields: [...T, ['confirm', 'Confirm bars', 'num'], ['breakMode', 'Breakout on', 'sel', ['close', 'touch']], ['maxBoxes', 'Boxes kept', 'num'], ['color', 'Box colour', 'color']],
  },
  {
    id: 'fib',
    group: G2,
    icon: 'ϕ',
    label: 'Range fib',
    name: 'Range fib',
    title: 'Fibonacci retracement / extension levels of a daily time window (e.g. 00:00–09:30 New York), reset every day',
    fields: [
      ...T,
      ['tz', 'Time zone', 'text'],
      ['start', 'Window start (HH:MM)', 'text'],
      ['end', 'Window end (HH:MM)', 'text'],
      ['levels', 'Retracements (e.g. 0,0.382,0.5)', 'list'],
      ['ext', 'Extensions (e.g. -0.272,1.272)', 'list'],
      ['dir', 'Direction', 'sel', ['auto', 'up', 'down']],
      ['days', 'Days shown', 'num'],
      ['showLabels', 'Price / % labels', 'bool'],
      ['color', 'Level colour', 'color'],
      ['extColor', 'Extension colour', 'color'],
    ],
  },
  { id: 'fa', group: G2, icon: '⤒', label: 'Failed auct.', name: 'Failed auction', title: 'Failed auctions (FA) and failed auction extensions (FAE) at swing extremes: probe beyond, close back inside, no follow-through', fields: [...T, ['pivot', 'Swing strength (bars)', 'num'], ['confirm', 'No follow-through bars', 'num']] },
  {
    id: 'untested',
    group: G2,
    icon: '┅',
    label: 'Untested lvls',
    name: 'Untested levels',
    title: 'Highs/lows of NY, London/overnight and Asia sessions projected until price trades back to them',
    fields: [...T, ['lookback', 'Sessions back (each)', 'num'], ['showTested', 'Keep tested (until touch)', 'bool'], ...untestedFields(0, 'NY'), ...untestedFields(1, 'London/ON'), ...untestedFields(2, 'Asia')],
  },
];

const NAMES = Object.fromEntries(ITEMS.map((i) => [i.id, i.name])) as Record<PpId, string>;

function getPath(o: unknown, path: string): unknown {
  return path.split('.').reduce<unknown>((a, k) => (a as Record<string, unknown> | undefined)?.[k], o);
}
function setPath(o: unknown, path: string, v: unknown): void {
  const ks = path.split('.');
  const last = ks.pop()!;
  const tgt = ks.reduce<unknown>((a, k) => (a as Record<string, unknown>)[k], o) as Record<string, unknown>;
  tgt[last] = v;
}
function validTz(tz: string): boolean {
  try {
    new Intl.DateTimeFormat('en-US', { timeZone: tz });
    return true;
  } catch {
    return false;
  }
}

const CSS = `
.ppk-item{position:relative;display:inline-flex}
.ppk-item .rbig{min-width:50px;padding:2px 5px;font-size:10px}
.ppk-gear{position:absolute;top:0;right:0;width:14px;height:14px;padding:0;border:0;background:transparent;color:var(--muted);font-size:10px;line-height:14px;cursor:pointer}
.ppk-gear:hover{color:#fff}
.ppk-pop{position:fixed;z-index:1000;background:var(--panel);border:1px solid var(--border);border-radius:6px;padding:8px 10px;width:290px;max-height:70vh;overflow:auto;font-size:11px;color:var(--text);box-shadow:0 6px 24px rgba(0,0,0,.5)}
.ppk-pop h4{margin:0 0 6px;font-size:12px;display:flex;justify-content:space-between}
.ppk-pop h4 button{background:none;border:0;color:var(--muted);cursor:pointer}
.ppk-pop h5{margin:8px 0 2px;font-size:10px;color:var(--muted);text-transform:uppercase;letter-spacing:.04em;border-bottom:1px solid var(--border)}
.ppk-pop label{display:flex;justify-content:space-between;align-items:center;gap:6px;margin:3px 0}
.ppk-pop input[type=text],.ppk-pop input[type=number],.ppk-pop select{width:110px;background:#0e0a09;color:var(--text);border:1px solid var(--border);border-radius:3px;padding:1px 4px;font-size:11px}
.ppk-pop input[type=color]{width:40px;height:18px;padding:0;border:0;background:none}
.ppk-pop .muted{color:var(--muted);font-size:10px;margin-top:6px}
.ppk-panels{position:absolute;right:84px;top:44px;display:flex;flex-direction:column;align-items:flex-end;gap:4px;z-index:5;pointer-events:none;max-width:380px}
.ppk-panel{background:rgba(21,16,14,.9);border:1px solid var(--border);border-radius:4px;padding:3px 6px;font:10px/1.35 system-ui,sans-serif;color:var(--text);pointer-events:auto}
.ppk-panel b{color:#fff;font-weight:600}
.ppk-panel .up{color:#26a69a}.ppk-panel .dn{color:#ef5350}.ppk-panel .mu{color:var(--muted)}
`;

export interface ProfilePackHandle {
  settings: PpSettings;
  setEnabled(id: PpId, on: boolean): void;
  /** Last computed draw state (debugging / tests). */
  state(): PpDrawState | undefined;
  /** Indicator-template state (deep copy of the settings). */
  getState(): unknown;
  /** Replaces the settings (sanitised onto defaults), repaints the ribbon, closes the popover, persists, recomputes. */
  applyState(state: unknown): void;
}

/** One pack per chart: mounting twice returns the first handle (no duplicate ribbon groups / overlay layers). */
const mounted = new WeakMap<ChartView, ProfilePackHandle>();

export function mountProfilePack(ctx: { app: OrderflowApp; chart: ChartView }): ProfilePackHandle {
  const existing = mounted.get(ctx.chart);
  if (existing) return existing;
  const { app, chart } = ctx;
  const settings = loadSettings();
  let version = 0;
  const primedIds = new Set<PpId>();
  const changed = (id?: PpId) => {
    if (id) primedIds.delete(id);
    version++;
    saveSettings(settings);
    app.dirty = true;
  };

  if (!document.getElementById('ppk-style')) {
    const st = document.createElement('style');
    st.id = 'ppk-style';
    st.textContent = CSS;
    document.head.append(st);
  }

  // ── Ribbon ──
  const buttons = new Map<PpId, HTMLButtonElement>();
  const pane = document.querySelector<HTMLElement>('[data-rpane="indicators"]');
  if (pane) {
    const groups = new Map<string, HTMLElement>();
    for (const it of ITEMS) {
      let row = groups.get(it.group);
      if (!row) {
        const g = document.createElement('div');
        g.className = 'rgroup ppk-group';
        row = document.createElement('div');
        row.className = 'rrow';
        const cap = document.createElement('div');
        cap.className = 'rcap';
        cap.textContent = it.group;
        g.append(row, cap);
        pane.append(g);
        groups.set(it.group, row);
      }
      const wrap = document.createElement('span');
      wrap.className = 'ppk-item';
      const b = document.createElement('button');
      b.className = 'rbig';
      b.title = it.title;
      const ic = document.createElement('span');
      ic.textContent = it.icon;
      b.append(ic, it.label);
      b.addEventListener('click', () => setEnabled(it.id, !settings[it.id].on));
      const gear = document.createElement('button');
      gear.className = 'ppk-gear';
      gear.textContent = '⚙';
      gear.title = `${it.label} settings`;
      gear.addEventListener('click', (e) => {
        e.stopPropagation();
        openPopover(it, gear);
      });
      wrap.append(b, gear);
      row.append(wrap);
      buttons.set(it.id, b);
    }
  }
  const syncButtons = () => {
    for (const [id, b] of buttons) b.classList.toggle('active', settings[id].on);
  };
  function setEnabled(id: PpId, on: boolean): void {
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
    p.className = 'ppk-pop';
    const h = document.createElement('h4');
    h.textContent = it.label;
    const x = document.createElement('button');
    x.textContent = '✕';
    x.addEventListener('click', closePop);
    h.append(x);
    p.append(h);
    for (const [path, label, type, opts] of it.fields) {
      if (type === 'head') {
        const hh = document.createElement('h5');
        hh.textContent = label;
        p.append(hh);
        continue;
      }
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
        const raw = input.value.trim();
        if (type === 'bool') v = (input as HTMLInputElement).checked;
        else if (type === 'num') {
          const n = Number(raw);
          if (!Number.isFinite(n)) return;
          v = n;
        } else if (type === 'list')
          v = raw
            .split(',')
            .map((s) => Number(s.trim()))
            .filter((n) => Number.isFinite(n));
        else if (type === 'text' && /(start|end|SessionStart)$/i.test(path) && !/^\d{1,2}:\d{2}$/.test(raw)) return;
        else if (type === 'text' && /tz$/i.test(path) && !validTz(raw)) return;
        else if (type === 'text' && path === 'anchorAt' && raw && !/^\d{4}-\d{2}-\d{2}[ T]\d{1,2}:\d{2}$/.test(raw)) return;
        else v = raw;
        setPath(obj, path, v);
        if (path === 'on') syncButtons();
        changed(it.id);
      });
      l.append(input);
      p.append(l);
    }
    const note = document.createElement('div');
    note.className = 'muted';
    note.textContent = 'Times are wall-clock in the given IANA zone (DST handled). "≈" marks profiles built from candle-derived history bars. Analysis only — no orders are sent.';
    p.append(note);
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
  panelsEl.className = 'ppk-panels';
  dockPanels(cell, 'ppk', 'Profiles & VWAP', panelsEl);
  let panelHtml = '';

  // ── Engines / compute ──
  const svpEngine = new SessionProfileEngine();
  const swingEngine = new SwingProfileEngine();
  const htfEngine = new HtfEngine();
  let notifier: Notifier | undefined;
  let lastFp: unknown;
  let state: PpDrawState | undefined;
  let sig = '';
  let lastAt = 0;
  let seen = new Set<string>();
  let htfNote = '';

  const dayCfg = (f: DayFollow): SessionConfig => (f.followApp ? { tz: app.cfg.strategy.tz, sessionStart: app.cfg.strategy.sessionStart } : { tz: f.dayTz, sessionStart: f.daySessionStart });
  const spec = (c: SessCfg): SessionSpec => ({ preset: c.preset, tz: c.tz, start: c.start, end: c.end, day: dayCfg(c) });
  const anchorTs = (c: PpSettings['vwap']): number | undefined => {
    if (c.anchorMode !== 'fixed') return undefined;
    const m = /^(\d{4}-\d{2}-\d{2})[ T](\d{1,2}):(\d{2})$/.exec(c.anchorAt.trim());
    if (!m) return undefined;
    return zonedTs(m[1], Number(m[2]) * 60 + Number(m[3]), validTz(c.tz) ? c.tz : 'UTC');
  };

  function compute(): void {
    const fp = app.fp;
    if (fp !== lastFp) {
      lastFp = fp;
      state = undefined;
      sig = '';
      seen = new Set();
      primedIds.clear();
      svpEngine.reset();
      swingEngine.reset();
      htfEngine.reset();
      panelHtml = '';
      panelsEl.replaceChildren();
    }
    const all = fp?.bars ?? [];
    const bars: FootprintBar[] = chart.replayIndex !== undefined && all.length ? all.slice(0, Math.max(1, Math.min(all.length, chart.replayIndex + 1))) : all;
    if (!bars.length || !app.grid) {
      state = undefined;
      return;
    }
    const last = bars[bars.length - 1];
    const nextSig = `${version}|${bars.length}|${last.start}|${last.close}|${last.volume}|${last.high}|${last.low}|${app.cfg.strategy.tz}|${app.cfg.strategy.sessionStart}`;
    const now = performance.now();
    if (nextSig === sig) return;
    // Same bar count/start → only the forming bar changed: throttle to ~200 ms.
    if (state && now - lastAt < 200 && nextSig.split('|').slice(0, 3).join() === sig.split('|').slice(0, 3).join()) return;
    sig = nextSig;
    lastAt = now;

    const rowSize = app.grid.rowSize;
    const tf = app.cfg.timeframeMs;
    const replay = chart.replayIndex !== undefined;
    const nowTs = replay ? last.start + tf - 1 : Math.max(last.start, app.lastTrade?.ts ?? last.start);
    const closed = bars.slice(0, -1);
    const S = settings;
    const st: PpDrawState = { bars, bull: S.bull, bear: S.bear };
    try {
      if (S.svp.on) {
        const c = S.svp;
        const sp = spec(c);
        const sessions = svpEngine.update(bars, { session: sp, vaPct: c.vaPct / 100, rowGroup: c.rowGroup, maxRows: c.maxRows, tpoMinutes: c.tpoMinutes, deltaK: c.deltaK }, rowSize, nowTs, Math.max(1, c.sessions) + 20);
        st.svp = {
          sessions: sessions.slice(-Math.max(1, c.sessions)),
          mode: c.mode,
          label: sessionLabel(sp),
          vaPct: c.vaPct / 100,
          widthPct: Math.max(0.05, Math.min(1, c.widthPct / 100)),
          color: c.color,
          vaColor: c.vaColor,
          pocColor: c.pocColor,
          showVa: c.showVa,
          showDev: c.showDev,
          showNaked: c.showNaked,
          showTouched: c.showTouched,
          showDelta: c.showDelta,
          showLabels: c.showLabels,
        };
        // Older sessions only contribute their naked-POC lines (startTs = ∞ hides the histogram) and touch alerts.
        const older = sessions.slice(0, -Math.max(1, c.sessions)).filter((x) => x.closed);
        st.svp.sessions = [...older.map((x) => ({ ...x, startTs: Infinity })), ...st.svp.sessions];
      }
      if (S.swing.on) {
        const c = S.swing;
        const r = swingEngine.update(bars, { ...c, vaPct: c.vaPct / 100 }, rowSize);
        st.swing = { legs: r.legs, pivots: r.pivots, widthPx: c.widthPx, up: c.up, down: c.down, pocColor: c.pocColor, showProfile: c.showProfile, showVa: c.showVa, showNodes: c.showNodes, showVwap: c.showVwap, showZigzag: c.showZigzag, showLabels: c.showLabels };
      }
      if (S.vwap.on) {
        const c = S.vwap;
        const res = vwapPlus(bars, { session: spec(c), anchorTs: anchorTs(c), bands: c.bands.filter((k) => k > 0).slice(0, 4), slopeLen: Math.max(1, c.slopeLen), slopeThr: c.slopeThr, atrLen: Math.max(1, c.atrLen) }, rowSize, bars.length - 1);
        st.vwap = { res, bands: c.bands.filter((k) => k > 0).slice(0, 4), markers: c.markers, colors: { bull: c.bullColor, bear: c.bearColor, neutral: c.neutralColor }, bandColor: c.bandColor };
      }
      htfNote = '';
      if (S.htf.on) {
        const c = S.htf;
        if (htfMs(c.tf) <= tf) htfNote = `HTF ${c.tf} must be above the chart timeframe`;
        else st.htf = { candles: htfEngine.update(bars, { tf: c.tf, count: Math.max(1, c.count), maxRows: Math.max(4, c.maxRows), day: dayCfg(c) }, rowSize, nowTs), showProfile: c.showProfile, opacity: Math.max(0.02, Math.min(1, c.opacity)), label: c.tf };
      }
      if (S.darvas.on) st.darvas = { res: darvasBoxes(closed, S.darvas), color: S.darvas.color };
      if (S.fib.on) st.fib = { fibs: timeRangeFib(bars, S.fib, nowTs), color: S.fib.color, extColor: S.fib.extColor, showLabels: S.fib.showLabels };
      if (S.fa.on) st.fa = { marks: failedAuctions(closed, S.fa) };
      if (S.untested.on) st.untested = { levels: untestedSessionLevels(bars, S.untested.sessions, Math.max(1, S.untested.lookback), nowTs), showTested: S.untested.showTested };
    } catch (e) {
      console.error('[profilePack]', e);
    }
    state = st;
    runAlerts(st, closed);
    renderPanels(st);
  }

  function runAlerts(st: PpDrawState, closed: readonly FootprintBar[]): void {
    const out: Array<[PpId, string, string]> = [];
    const S = settings;
    if (st.svp && S.svp.alerts)
      for (const sp of st.svp.sessions) {
        const stats = S.svp.mode === 'tpo' ? sp.tpo : sp.vol;
        const t = S.svp.mode === 'tpo' ? sp.tpocTouchTs : sp.pocTouchTs;
        if (stats && t !== undefined) out.push(['svp', `svp-n-${sp.key}-${S.svp.mode}`, `Naked ${S.svp.mode === 'tpo' ? 'TPO ' : ''}POC ${fmt(stats.poc)} (${sp.key}) touched${sp.profile.approx ? ' ≈' : ''}`]);
      }
    if (st.swing && S.swing.alerts)
      for (const l of st.swing.legs)
        if (l.bos) out.push(['swing', `sw-bos-${l.fromTs}-${l.dir}`, `Break of structure ${l.dir} through ${fmt(l.bos.level)} — ${l.bos.accepted ? 'volume-supported' : 'thin (low volume beyond the level)'}`]);
    if (st.vwap && S.vwap.alerts) {
      const lastClosed = closed.length - 1;
      // Only the most recent closed bars (history is primed silently).
      if (S.vwap.alertTouch) for (const m of st.vwap.res.touches) if (m.i >= lastClosed - 1) out.push(['vwap', `vw-t-${m.ts}-${m.line}`, `Touched ${lineName(m.line)} ${fmt(m.price)}`]);
      if (S.vwap.alertCross) for (const m of st.vwap.res.crosses) if (m.i >= lastClosed - 1) out.push(['vwap', `vw-x-${m.ts}-${m.line}`, `Close crossed ${m.dir === 'up' ? 'above' : 'below'} ${lineName(m.line)} ${fmt(m.price)}`]);
    }
    if (st.darvas && S.darvas.alerts) for (const b of st.darvas.res.boxes) if (b.breakTs !== undefined) out.push(['darvas', `dv-${b.breakTs}`, `Box ${b.breakDir === 'up' ? 'breakout above' : 'breakdown below'} ${fmt(b.breakPrice ?? 0)}`]);
    if (st.fib && S.fib.alerts) {
      const f = st.fib.fibs[st.fib.fibs.length - 1];
      if (f?.done)
        for (const l of f.levels)
          for (const b of closed)
            if (b.start >= f.endTs && b.start < f.dayEndTs && b.low <= l.price && b.high >= l.price) {
              out.push(['fib', `fb-${f.key}-${l.r}`, `${(l.r * 100).toFixed(1)}% level ${fmt(l.price)} touched`]);
              break;
            }
    }
    if (st.fa && S.fa.alerts) for (const m of st.fa.marks) out.push(['fa', `fa-${m.ts}-${m.side}`, `${m.kind === 'FA' ? 'Failed auction' : 'Failed auction extension'} at ${m.side} ${fmt(m.price)}`]);
    if (st.untested && S.untested.alerts) for (const l of st.untested.levels) if (l.testedTs !== undefined) out.push(['untested', `ut-${l.sid}-${l.key}-${l.side}`, `${l.label} session ${l.side} ${fmt(l.price)} (${l.key}) tested`]);

    const live = app.status.state === 'live' && chart.replayIndex === undefined;
    let pushed = 0;
    for (const [id, k, text] of out) {
      if (seen.has(k)) continue;
      seen.add(k);
      if (!live || !primedIds.has(id) || pushed >= 5) continue;
      pushed++;
      const ts = app.lastTrade?.ts ?? Date.now();
      app.pushEvent({ ts, level: 'signal', text: `[${NAMES[id]}] ${text}` });
      try {
        notifier ??= new Notifier({ pushEvent: (e) => app.pushEvent(e) });
        notifier.custom({ type: 'triggered', title: NAMES[id], text, tag: `ppk-${k}`, ts, source: NAME });
      } catch (e) {
        console.error('[profilePack] notifier', e);
      }
    }
    for (const it of ITEMS) if (settings[it.id].on) primedIds.add(it.id);
  }

  function renderPanels(st: PpDrawState): void {
    const parts: string[] = [];
    if (settings.panels) {
      if (st.svp) {
        const cur = st.svp.sessions[st.svp.sessions.length - 1];
        const v = cur && (st.svp.mode === 'tpo' ? cur.tpo : cur.vol);
        const naked = st.svp.sessions.filter((x) => x.closed && (st.svp!.mode === 'tpo' ? x.tpocTouchTs : x.pocTouchTs) === undefined).length;
        if (cur && v)
          parts.push(
            `<div class="ppk-panel"><b>${st.svp.label} ${st.svp.mode === 'tpo' ? 'TPO' : 'VP'}</b> <span class="mu">${cur.key}${cur.closed ? '' : ' · developing'}${cur.profile.approx ? ' · ≈' : ''}</span><br>` +
              `POC <b>${fmt(v.poc)}</b> VAH ${fmt(v.vah)} VAL ${fmt(v.val)} <span class="mu">(${Math.round(v.enclosed * 100)}%)</span> · shape <b>${cur.shape}</b> · naked ${naked}</div>`,
          );
      }
      if (st.vwap) {
        const pts = st.vwap.res.points;
        const p = pts[pts.length - 1];
        const last = st.bars[st.bars.length - 1];
        if (p) {
          const cls = p.state === 'bull' ? 'up' : p.state === 'bear' ? 'dn' : 'mu';
          const z = p.sd > 0 ? (last.close - p.v) / p.sd : 0;
          const lines = [0, ...st.vwap.bands.flatMap((k) => [k, -k])];
          const near = lines.reduce((a, b) => (Math.abs(lineValue(p, b) - last.close) < Math.abs(lineValue(p, a) - last.close) ? b : a), 0);
          parts.push(
            `<div class="ppk-panel"><b>VWAP</b> ${fmt(p.v)} <b class="${cls}">${p.state === 'bull' ? '▲ BULL' : p.state === 'bear' ? '▼ BEAR' : '◆ NEUTRAL'}</b> ` +
              `<span class="mu">slope ${p.angle.toFixed(1)}° · price ${z >= 0 ? '+' : ''}${z.toFixed(2)}σ · nearest ${lineName(near)}</span></div>`,
          );
        }
      }
      if (st.darvas) {
        const d = st.darvas.res;
        const c = d.current;
        parts.push(
          `<div class="ppk-panel"><b>Darvas</b> <span class="${d.trend === 'long' ? 'up' : d.trend === 'short' ? 'dn' : 'mu'}">${d.trend}</span> ` +
            (c ? `<span class="mu">${c.state === 'top' ? 'top ' + fmt(c.top) + ' · bottom pending' : `box ${fmt(c.bottom ?? 0)} – ${fmt(c.top)}`}</span>` : '<span class="mu">seeking top</span>') +
            `</div>`,
        );
      }
      if (st.htf) {
        const c = st.htf.candles[st.htf.candles.length - 1];
        if (c)
          parts.push(
            `<div class="ppk-panel"><b>${st.htf.label}</b> <span class="mu">${c.forming ? 'forming' : 'closed'}${c.approx ? ' ≈' : ''}</span> O ${fmt(c.open)} H ${fmt(c.high)} L ${fmt(c.low)} C ${fmt(c.close)}${c.poc !== undefined ? ` · POC ${fmt(c.poc)}` : ''}</div>`,
          );
      }
      if (htfNote) parts.push(`<div class="ppk-panel mu">${htfNote}</div>`);
    }
    const html = parts.join('');
    if (html !== panelHtml) {
      panelHtml = html;
      panelsEl.innerHTML = html;
    }
  }

  // The chart's session VWAP yields while VWAP trend draws the VWAP.
  chart.claim('vwap', 'vwapTrend', () => settings.vwap.on);
  // ── Overlay (chained) ──
  const prev = chart.overlay;
  chart.overlay = (g, t) => {
    prev?.(g, t);
    try {
      compute();
      if (state) drawProfilePack(g, t, state);
      else if (panelHtml) {
        panelHtml = '';
        panelsEl.replaceChildren();
      }
    } catch (e) {
      console.error('[profilePack]', e);
    }
  };
  app.dirty = true;

  // ── Indicator templates ──
  const getState = (): unknown => JSON.parse(JSON.stringify(settings));
  const applyState = (incoming: unknown): void => {
    closePop();
    const next = merge(structuredClone(DEFAULT_PP_SETTINGS), incoming) as unknown as Record<string, unknown>;
    for (const k of Object.keys(next)) (settings as unknown as Record<string, unknown>)[k] = next[k];
    primedIds.clear();
    syncButtons();
    changed();
  };
  registerTemplatePart('profilePack', {
    label: 'Profile pack',
    kind: 'overlays',
    get: getState,
    apply: applyState,
    toggles: { ids: ITEMS.map((it) => it.id), flag: 'on' },
  });

  const handle: ProfilePackHandle = { settings, setEnabled, state: () => state, getState, applyState };
  mounted.set(chart, handle);
  return handle;
}
