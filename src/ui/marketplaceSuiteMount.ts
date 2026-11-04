/**
 * Mounts the Levels & sessions / Flow & structure / Risk indicator suite:
 *  - ribbon groups in the Indicators pane ([data-rpane="indicators"]) with a toggle + ⚙ settings popover per indicator;
 *  - chained chart.overlay layer (keeps every previous layer);
 *  - small HTML stat panels (opening range, initial balance, levels/ADR, position size) inside .cell.main;
 *  - alerts through app.pushEvent; full reset when the feed (footprint aggregator) changes.
 * Settings persist in localStorage "trademax.mpSuite.v1".
 *
 * Usage (src/main.ts, after the other overlay modules):
 *   import { mountMarketplaceSuite } from './ui/marketplaceSuiteMount';
 *   mountMarketplaceSuite({ app, chart });
 */
import type { OrderflowApp } from '../app';
import type { SessionConfig } from '../core/session';
import type { FootprintBar } from '../core/types';
import {
  atr,
  auctionMarks,
  cvdVwap,
  dayKey,
  DEFAULT_GAP,
  DEFAULT_IB,
  DEFAULT_LEVELS,
  DEFAULT_MVWAP,
  DEFAULT_OCI,
  DEFAULT_OR,
  DEFAULT_SIZING,
  DEFAULT_ZONES,
  deltaReversals,
  equalLevels,
  GapConfig,
  IbClassification,
  InitialBalanceConfig,
  initialBalance,
  LevelsConfig,
  marketStructure,
  multiVwap,
  MultiVwapConfig,
  oci,
  OciConfig,
  OpeningRangeConfig,
  openingRange,
  positionSize,
  ReactionZoneConfig,
  reactionZones,
  sessionGaps,
  sessionLevels,
  SizingConfig,
  volumeExtremes,
  volumeLadders,
  wickPoc,
} from '../indicators/marketplaceSuite';
import { ChartView, fmt } from './chart';
import { drawMarketplaceSuite, MpDrawState } from './marketplaceSuiteLayer';
import { registerTemplatePart } from './templateRegistry';
import { dockPanels } from './infoDock';

const STORE_KEY = 'trademax.mpSuite.v1';

interface Common {
  on: boolean;
  alerts: boolean;
}
interface DayFollow {
  /** Use the app's trading-day definition (Settings → strategy tz / session start). */
  followApp: boolean;
  dayTz: string;
  daySessionStart: string;
}

export interface MpSettings {
  bull: string;
  bear: string;
  panels: boolean;
  or: Common & OpeningRangeConfig & { color: string };
  ib: Common & InitialBalanceConfig & { color: string };
  levels: Common & Omit<LevelsConfig, 'day'> & DayFollow & { color: string; showAdr: boolean };
  vwap: Common & Omit<MultiVwapConfig, 'day'> & DayFollow;
  oci: Common & OciConfig;
  zones: Common & ReactionZoneConfig & { color: string };
  sizing: Common & SizingConfig;
  wick: Common & { minWickTicks: number; minPocShare: number };
  ladder: Common & { minRows: number };
  auction: Common & { pivot: number; exhaustRatio: number };
  gap: Common & GapConfig;
  eq: Common & { pivot: number; tolTicks: number; maxAgeBars: number };
  structure: Common & { pivot: number };
  volx: Common & { lookback: number; z: number; climaxRange: number };
  cvdv: Common & { zAlert: number };
  drev: Common & { lookback: number; k: number };
}

export type MpId = Exclude<keyof MpSettings, 'bull' | 'bear' | 'panels'>;

const follow: DayFollow = { followApp: true, dayTz: 'America/New_York', daySessionStart: '18:00' };
const { day: _ld, ...levelsRest } = DEFAULT_LEVELS;
const { day: _vd, ...vwapRest } = DEFAULT_MVWAP;

export const DEFAULT_MP_SETTINGS: MpSettings = {
  bull: '#26a69a',
  bear: '#ef5350',
  panels: true,
  or: { on: false, alerts: true, ...DEFAULT_OR, color: '#26c6da' },
  ib: { on: false, alerts: true, ...DEFAULT_IB, color: '#ffca28' },
  levels: { on: false, alerts: true, ...levelsRest, sessions: DEFAULT_LEVELS.sessions.map((s) => ({ ...s })), ...follow, color: '#b0bec5', showAdr: true },
  vwap: { on: false, alerts: false, ...vwapRest, anchors: DEFAULT_MVWAP.anchors.map((a) => ({ ...a, bands: [...a.bands] })), ...follow },
  oci: { on: false, alerts: false, ...DEFAULT_OCI, absLevels: [...DEFAULT_OCI.absLevels] },
  zones: { on: false, alerts: false, ...DEFAULT_ZONES, color: '#90caf9' },
  sizing: { on: false, alerts: false, ...DEFAULT_SIZING },
  wick: { on: false, alerts: false, minWickTicks: 2, minPocShare: 0.1 },
  ladder: { on: false, alerts: false, minRows: 4 },
  auction: { on: false, alerts: false, pivot: 2, exhaustRatio: 0.2 },
  gap: { on: false, alerts: true, ...DEFAULT_GAP },
  eq: { on: false, alerts: true, pivot: 3, tolTicks: 2, maxAgeBars: 300 },
  structure: { on: false, alerts: true, pivot: 3 },
  volx: { on: false, alerts: false, lookback: 50, z: 2.5, climaxRange: 1.5 },
  cvdv: { on: false, alerts: false, zAlert: 2 },
  drev: { on: false, alerts: false, lookback: 30, k: 2 },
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

function loadSettings(): MpSettings {
  try {
    const raw = localStorage.getItem(STORE_KEY);
    return merge(structuredClone(DEFAULT_MP_SETTINGS), raw ? JSON.parse(raw) : undefined);
  } catch {
    return structuredClone(DEFAULT_MP_SETTINGS);
  }
}

function saveSettings(s: MpSettings): void {
  try {
    localStorage.setItem(STORE_KEY, JSON.stringify(s));
  } catch {
    /* storage unavailable */
  }
}

// ───────────────────────────────── Catalogue (ribbon + settings forms) ─────────────────────────────────

type FieldType = 'num' | 'text' | 'bool' | 'color' | 'list' | 'sel';
type Field = [path: string, label: string, type: FieldType, options?: string[]];

interface Item {
  id: MpId;
  group: string;
  icon: string;
  label: string;
  title: string;
  fields: Field[];
}

const T: Field[] = [['on', 'Enabled', 'bool'], ['alerts', 'Alerts', 'bool']];
const sessionFields = (i: number, name: string): Field[] => [
  [`sessions.${i}.on`, `${name}: show`, 'bool'],
  [`sessions.${i}.tz`, `${name}: time zone`, 'text'],
  [`sessions.${i}.start`, `${name}: start`, 'text'],
  [`sessions.${i}.end`, `${name}: end`, 'text'],
];
const dayFields: Field[] = [
  ['followApp', 'Trading day = app setting', 'bool'],
  ['dayTz', 'Day time zone', 'text'],
  ['daySessionStart', 'Day starts (HH:MM)', 'text'],
];
const vwapFields = (i: number, name: string): Field[] => [
  [`anchors.${i}.on`, `${name}: show`, 'bool'],
  [`anchors.${i}.bands`, `${name}: σ bands (e.g. 1,2)`, 'list'],
  [`anchors.${i}.color`, `${name}: colour`, 'color'],
];

const ITEMS: Item[] = [
  {
    id: 'or',
    group: 'Levels & sessions',
    icon: '▭',
    label: 'Open range',
    title: 'Opening range box with up to 4+4 range-multiple targets and a stats panel',
    fields: [...T, ['tz', 'Time zone', 'text'], ['start', 'Start (HH:MM)', 'text'], ['end', 'End (HH:MM)', 'text'], ['up', 'Up multiples', 'list'], ['down', 'Down multiples', 'list'], ['breakMode', 'Break on', 'sel', ['close', 'touch']], ['days', 'Days shown', 'num'], ['color', 'Colour', 'color']],
  },
  {
    id: 'ib',
    group: 'Levels & sessions',
    icon: '◫',
    label: 'Init. balance',
    title: 'Initial balance: high/low, quartiles, ×-extensions, breakout state, bias, day type and SMALL/MEDIUM/BIG class vs history',
    fields: [
      ...T,
      ['tz', 'Time zone', 'text'],
      ['start', 'Start (HH:MM)', 'text'],
      ['end', 'End (HH:MM)', 'text'],
      ['ext', 'Extensions (× IB from opposite side)', 'list'],
      ['breakMode', 'Break on', 'sel', ['close', 'touch']],
      ['days', 'Days shown', 'num'],
      ['classLookback', 'Classifier lookback (sessions, 0 = off)', 'num'],
      ['classExt', 'Classifier: "extended" ≥ × IB', 'num'],
      ['color', 'Colour', 'color'],
    ],
  },
  {
    id: 'levels',
    group: 'Levels & sessions',
    icon: '≡',
    label: 'Key levels',
    title: 'Session ranges (Asia/London/NY/overnight) + prior day/week/month H/L/C, opens, untested session H/L, ADR',
    fields: [
      ...T,
      ...dayFields,
      ['prevDay', 'Prior day H/L/C', 'bool'],
      ['prevWeek', 'Prior week H/L', 'bool'],
      ['prevMonth', 'Prior month H/L', 'bool'],
      ['opens', 'Day/week/month opens', 'bool'],
      ['sessionDays', 'Session boxes per session', 'num'],
      ...sessionFields(0, 'Asia'),
      ...sessionFields(1, 'London'),
      ...sessionFields(2, 'New York'),
      ...sessionFields(3, 'Overnight'),
      ['adrDays', 'ADR days (0 = off)', 'num'],
      ['showAdr', 'ADR projection lines', 'bool'],
      ['color', 'Level colour', 'color'],
    ],
  },
  {
    id: 'vwap',
    group: 'Levels & sessions',
    icon: '〰',
    label: 'Multi VWAP',
    title: 'Up to 5 anchored VWAPs (day, week, month, London, New York) with σ bands and frozen prior-period levels',
    fields: [
      ...T,
      ...dayFields,
      ...vwapFields(0, 'Daily'),
      ...vwapFields(1, 'Weekly'),
      ...vwapFields(2, 'Monthly'),
      ...vwapFields(3, 'London'),
      ['london.start', 'London start', 'text'],
      ['london.end', 'London end', 'text'],
      ...vwapFields(4, 'New York'),
      ['newyork.start', 'New York start', 'text'],
      ['newyork.end', 'New York end', 'text'],
      ['frozenKeep', 'Frozen prior levels kept', 'num'],
    ],
  },
  {
    id: 'zones',
    group: 'Levels & sessions',
    icon: '▤',
    label: 'Reaction zones',
    title: 'Auto support/resistance zones where price reversed repeatedly (touch counts)',
    fields: [...T, ['pivot', 'Swing strength (bars)', 'num'], ['tolTicks', 'Tolerance ticks (0 = auto)', 'num'], ['atrFrac', 'Auto tolerance × avg range', 'num'], ['minTouches', 'Min touches', 'num'], ['maxZones', 'Max zones', 'num'], ['lookback', 'Lookback bars', 'num'], ['color', 'Colour', 'color']],
  },
  {
    id: 'gap',
    group: 'Levels & sessions',
    icon: '⇳',
    label: 'Session gaps',
    title: 'Gap between a session open and the previous session close, tracked until filled',
    fields: [...T, ['tz', 'Time zone', 'text'], ['start', 'Session start', 'text'], ['end', 'Session end', 'text'], ['minTicks', 'Min gap (ticks)', 'num']],
  },
  {
    id: 'oci',
    group: 'Flow & structure',
    icon: '⚖',
    label: 'Flow control',
    title: 'Pane: control index, effective initiative (aggression that moved price) and absorption scores',
    fields: [...T, ['norm', 'Normalisation bars', 'num'], ['period', 'Control EMA period', 'num'], ['absImpact', 'Absorption impact (0–1)', 'num'], ['absLevels', 'Absorption thresholds weak,med,strong', 'list']],
  },
  { id: 'cvdv', group: 'Flow & structure', icon: 'Σ', label: 'CVD VWAP', title: 'Pane: session CVD vs its volume-weighted mean with ±1/2σ bands and z-score', fields: [...T, ['zAlert', 'Alert |z| ≥', 'num']] },
  { id: 'wick', group: 'Flow & structure', icon: '⊙', label: 'Wick POC', title: 'Bar POC inside the wick: lower wick = bullish rejection, upper wick = bearish', fields: [...T, ['minWickTicks', 'Min wick (ticks)', 'num'], ['minPocShare', 'Min POC share of bar volume', 'num']] },
  { id: 'ladder', group: 'Flow & structure', icon: '☰', label: 'Vol ladders', title: 'Aggressive volume strictly increasing into the bar extreme → zone until tested', fields: [...T, ['minRows', 'Min rows', 'num']] },
  { id: 'auction', group: 'Flow & structure', icon: '⊼', label: 'Auctions', title: 'Unfinished auctions (both sides traded at a swing extreme) and exhaustion prints', fields: [...T, ['pivot', 'Swing strength (bars)', 'num'], ['exhaustRatio', 'Exhaustion: extreme ≤ × avg row', 'num']] },
  { id: 'eq', group: 'Flow & structure', icon: '⩵', label: 'Equal H/L', title: 'Equal highs / lows (resting liquidity) until swept', fields: [...T, ['pivot', 'Swing strength (bars)', 'num'], ['tolTicks', 'Tolerance (ticks)', 'num'], ['maxAgeBars', 'Max bars apart', 'num']] },
  { id: 'structure', group: 'Flow & structure', icon: '⋀', label: 'Structure', title: 'HH/HL/LH/LL swing labels with break of structure / change of character on close', fields: [...T, ['pivot', 'Swing strength (bars)', 'num']] },
  { id: 'volx', group: 'Flow & structure', icon: '▮', label: 'Vol spikes', title: 'Volume z-score extremes vs the prior bars (filled = wide-range climax)', fields: [...T, ['lookback', 'Lookback bars', 'num'], ['z', 'z threshold', 'num'], ['climaxRange', 'Climax range × avg', 'num']] },
  { id: 'drev', group: 'Flow & structure', icon: '↯', label: 'Δ reversal', title: 'Outlier delta (adaptive σ band) followed by a delta flip confirmed by price', fields: [...T, ['lookback', 'Band lookback', 'num'], ['k', 'Band σ', 'num']] },
  {
    id: 'sizing',
    group: 'Risk',
    icon: '⚖',
    label: 'Position size',
    title: 'Live tick-exact position size, SL/TP and R:R for long and short (no orders are sent)',
    fields: [
      ['on', 'Enabled', 'bool'],
      ['account', 'Account', 'num'],
      ['riskPct', 'Risk %', 'num'],
      ['tickSize', 'Tick size (0 = row size)', 'num'],
      ['tickValue', 'Tick value per contract (0 = tick size)', 'num'],
      ['lotStep', 'Quantity step', 'num'],
      ['slMode', 'Stop mode', 'sel', ['ticks', 'bar', 'atr']],
      ['slTicks', 'Stop ticks', 'num'],
      ['slOffsetTicks', 'Bar-stop offset ticks', 'num'],
      ['atrMult', 'ATR × (14)', 'num'],
      ['tpMode', 'Target mode', 'sel', ['rr', 'ticks']],
      ['rr', 'R:R', 'num'],
      ['tpTicks', 'Target ticks', 'num'],
      ['lines', 'Draw SL/TP lines', 'bool'],
    ],
  },
];

const LABEL = Object.fromEntries(ITEMS.map((i) => [i.id, i.label])) as Record<MpId, string>;

function getPath(o: unknown, path: string): unknown {
  return path.split('.').reduce<unknown>((a, k) => (a as Record<string, unknown> | undefined)?.[k], o);
}
function setPath(o: unknown, path: string, v: unknown): void {
  const ks = path.split('.');
  const last = ks.pop()!;
  const tgt = ks.reduce<unknown>((a, k) => (a as Record<string, unknown>)[k], o) as Record<string, unknown>;
  tgt[last] = v;
}

const CSS = `
.mps-item{position:relative;display:inline-flex}
.mps-item .rbig{min-width:50px;padding:2px 5px;font-size:10px}
.mps-gear{position:absolute;top:0;right:0;width:14px;height:14px;padding:0;border:0;background:transparent;color:var(--muted);font-size:10px;line-height:14px;cursor:pointer}
.mps-gear:hover{color:#fff}
.mps-pop{position:fixed;z-index:1000;background:var(--panel);border:1px solid var(--border);border-radius:6px;padding:8px 10px;width:270px;max-height:70vh;overflow:auto;font-size:11px;color:var(--text);box-shadow:0 6px 24px rgba(0,0,0,.5)}
.mps-pop h4{margin:0 0 6px;font-size:12px;display:flex;justify-content:space-between}
.mps-pop h4 button{background:none;border:0;color:var(--muted);cursor:pointer}
.mps-pop label{display:flex;justify-content:space-between;align-items:center;gap:6px;margin:3px 0}
.mps-pop input[type=text],.mps-pop input[type=number],.mps-pop select{width:110px;background:#0e0a09;color:var(--text);border:1px solid var(--border);border-radius:3px;padding:1px 4px;font-size:11px}
.mps-pop input[type=color]{width:40px;height:18px;padding:0;border:0;background:none}
.mps-pop .muted{color:var(--muted);font-size:10px;margin-top:6px}
.mps-panels{position:absolute;left:8px;top:44px;display:flex;flex-direction:column;gap:4px;z-index:5;pointer-events:none;max-width:460px}
.mps-panel{background:rgba(21,16,14,.9);border:1px solid var(--border);border-radius:4px;padding:3px 6px;font:10px/1.35 system-ui,sans-serif;color:var(--text);pointer-events:auto}
.mps-panel b{color:#fff;font-weight:600}
.mps-panel table{border-collapse:collapse}
.mps-panel td{padding:0 6px 0 0;white-space:nowrap}
.mps-panel .up{color:#26a69a}.mps-panel .dn{color:#ef5350}.mps-panel .mu{color:var(--muted)}
`;

/** IB classifier rows of the Initial balance panel. */
function ibClassHtml(c: IbClassification | undefined): string {
  if (!c) return '';
  const pct = (x: number) => `${Math.round(x * 100)}%`;
  const cls = c.cls ? `<b class="${c.cls === 'BIG' ? 'up' : c.cls === 'SMALL' ? 'dn' : ''}">${c.cls}</b>${c.provisional ? ' <span class="mu">(forming)</span>' : ''}` : '<span class="mu">—</span>';
  const row = (k: 'SMALL' | 'MEDIUM' | 'BIG') => {
    const s = c.byClass[k];
    return `<tr${c.cls === k ? ' style="color:#fff"' : ' class="mu"'}><td>${k}</td><td>${s.n ? fmt(s.avgRange) : '—'}</td><td>${s.n}</td><td>${s.n ? pct(s.breakoutRate) : '—'}</td><td>${s.n ? pct(s.extensionRate) : '—'}</td></tr>`;
  };
  return (
    `<div>IB class ${cls} <span class="mu">vs ${c.n} sessions · terciles ${fmt(c.p33)} / ${fmt(c.p67)}</span></div>` +
    `<table><tr class="mu"><td></td><td>avg IB</td><td>days</td><td>broke</td><td>extended</td></tr>${row('SMALL')}${row('MEDIUM')}${row('BIG')}</table>`
  );
}

export interface MarketplaceSuiteHandle {
  settings: MpSettings;
  setEnabled(id: MpId, on: boolean): void;
  /** Last computed draw state (for debugging/tests). */
  state(): MpDrawState | undefined;
  /** Indicator-template state (deep copy of the settings). */
  getState(): unknown;
  /** Replaces the settings (sanitised onto defaults), repaints the ribbon, closes the popover, persists, recomputes. */
  applyState(state: unknown): void;
}

export function mountMarketplaceSuite(ctx: { app: OrderflowApp; chart: ChartView }): MarketplaceSuiteHandle {
  const { app, chart } = ctx;
  const settings = loadSettings();
  let version = 0;
  /** Indicators whose history has been seeded into `seen` (only NEW events after that raise alerts). */
  const primedIds = new Set<MpId>();
  const changed = (id?: MpId) => {
    if (id) primedIds.delete(id);
    version++;
    saveSettings(settings);
    app.dirty = true;
  };

  if (!document.getElementById('mps-style')) {
    const st = document.createElement('style');
    st.id = 'mps-style';
    st.textContent = CSS;
    document.head.append(st);
  }

  // ── Ribbon ──
  const buttons = new Map<MpId, HTMLButtonElement>();
  const pane = document.querySelector<HTMLElement>('[data-rpane="indicators"]');
  if (pane) {
    const groups = new Map<string, HTMLElement>();
    for (const it of ITEMS) {
      let row = groups.get(it.group);
      if (!row) {
        const g = document.createElement('div');
        g.className = 'rgroup mps-group';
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
      wrap.className = 'mps-item';
      const b = document.createElement('button');
      b.className = 'rbig';
      b.title = it.title;
      const ic = document.createElement('span');
      ic.textContent = it.icon;
      b.append(ic, it.label);
      b.addEventListener('click', () => setEnabled(it.id, !settings[it.id].on));
      const gear = document.createElement('button');
      gear.className = 'mps-gear';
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
  function setEnabled(id: MpId, on: boolean): void {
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
    p.className = 'mps-pop';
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
          if (!Number.isFinite(n)) return;
          v = n;
        } else if (type === 'list')
          v = input.value
            .split(',')
            .map((s) => Number(s.trim()))
            .filter((n) => Number.isFinite(n) && n > 0);
        else if (type === 'text' && /(start|end|SessionStart)$/i.test(path) && !/^\d{1,2}:\d{2}$/.test(input.value.trim())) return;
        else if (type === 'text' && /tz$/i.test(path) && !validTz(input.value.trim())) return;
        else v = input.value.trim();
        setPath(obj, path, v);
        if (path === 'on') syncButtons();
        changed(it.id);
      });
      l.append(input);
      p.append(l);
    }
    const note = document.createElement('div');
    note.className = 'muted';
    note.textContent = 'Times are local wall-clock in the given IANA zone (DST handled). Analysis only — no orders are sent.';
    p.append(note);
    document.body.append(p);
    const r = anchor.getBoundingClientRect();
    p.style.left = `${Math.max(4, Math.min(window.innerWidth - 284, r.left - 120))}px`;
    p.style.top = `${r.bottom + 4}px`;
    pop = p;
  }
  function validTz(tz: string): boolean {
    try {
      new Intl.DateTimeFormat('en-US', { timeZone: tz });
      return true;
    } catch {
      return false;
    }
  }

  // ── Panels ──
  const canvas = (document.querySelector('.cell.main canvas') ?? document.getElementById('chart')) as HTMLCanvasElement | null;
  const cell = (canvas?.closest('.cell') ?? canvas?.parentElement ?? document.body) as HTMLElement;
  const panelsEl = document.createElement('div');
  panelsEl.className = 'mps-panels';
  dockPanels(cell, 'mps', 'Levels & sessions', panelsEl);
  let panelHtml = '';

  // ── Compute + alerts ──
  let lastFp: unknown;
  let state: MpDrawState | undefined;
  let sig = '';
  let lastAt = 0;
  let seen = new Set<string>();

  const dayCfg = (f: DayFollow): SessionConfig => (f.followApp ? { tz: app.cfg.strategy.tz, sessionStart: app.cfg.strategy.sessionStart } : { tz: f.dayTz, sessionStart: f.daySessionStart });

  function compute(): void {
    const fp = app.fp;
    if (fp !== lastFp) {
      lastFp = fp;
      state = undefined;
      sig = '';
      seen = new Set();
      primedIds.clear();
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
    const nextSig = `${version}|${bars.length}|${last.start}|${last.close}|${last.volume}|${last.high}|${last.low}`;
    const now = performance.now();
    if (nextSig === sig) return;
    if (state && now - lastAt < 200 && nextSig.split('|').slice(0, 3).join() === sig.split('|').slice(0, 3).join()) return;
    sig = nextSig;
    lastAt = now;

    const tick = app.grid.rowSize;
    const tf = app.cfg.timeframeMs;
    const replay = chart.replayIndex !== undefined;
    const nowTs = replay ? last.start : Math.max(last.start, app.lastTrade?.ts ?? last.start);
    const closed = bars.slice(0, -1);
    const S = settings;
    const st: MpDrawState = { bars, bull: S.bull, bear: S.bear };
    try {
      if (S.or.on) (st.or = openingRange(bars, S.or, tick, nowTs)), (st.orColor = S.or.color);
      if (S.ib.on) (st.ib = initialBalance(bars, S.ib, tick, tick, nowTs)), (st.ibColor = S.ib.color);
      if (S.levels.on) {
        st.levels = sessionLevels(bars, { ...S.levels, day: dayCfg(S.levels) }, nowTs);
        st.levelsColor = S.levels.color;
        st.showAdr = S.levels.showAdr;
      }
      if (S.vwap.on) st.vwaps = multiVwap(bars, { ...S.vwap, day: dayCfg(S.vwap) }, tick, tf);
      if (S.oci.on) st.oci = oci(bars, S.oci);
      if (S.zones.on) (st.zones = reactionZones(closed, S.zones, tick)), (st.zonesColor = S.zones.color);
      if (S.gap.on) st.gaps = sessionGaps(bars, S.gap, tick).slice(-10);
      if (S.wick.on) st.wick = wickPoc(closed, tick, S.wick);
      if (S.ladder.on) st.ladders = volumeLadders(closed, tick, S.ladder.minRows).slice(-200);
      if (S.auction.on) st.auctions = auctionMarks(closed, tick, S.auction);
      if (S.eq.on) st.eq = equalLevels(closed, tick, S.eq);
      if (S.structure.on) st.structure = marketStructure(closed, S.structure.pivot);
      if (S.volx.on) st.volx = volumeExtremes(closed, S.volx);
      if (S.drev.on) st.drev = deltaReversals(closed, S.drev);
      if (S.cvdv.on) {
        const day = dayCfg(follow);
        st.cvdv = cvdVwap(bars, (i) => dayKey(bars[i].start, day) !== dayKey(bars[i - 1].start, day));
      }
      if (S.sizing.on && S.sizing.lines) st.sizing = sizingNow(bars, tick);
    } catch (e) {
      console.error('[mpSuite]', e);
    }
    state = st;
    runAlerts(st, closed.length);
    renderPanels(st, bars, tick);
  }

  function sizingNow(bars: readonly FootprintBar[], tick: number) {
    const last = bars[bars.length - 1];
    const price = chart.replayIndex !== undefined ? last.close : (app.lastTrade?.price ?? last.close);
    return positionSize(settings.sizing, { price, rowSize: tick, barHigh: last.high, barLow: last.low, atr: atr(bars, 14) });
  }

  function runAlerts(st: MpDrawState, nClosed: number): void {
    const out: Array<[MpId, string, string]> = [];
    const S = settings;
    const p = (v: number) => fmt(v);
    if (st.or && S.or.alerts)
      for (const d of st.or.days) {
        if (d.breakUpTs !== undefined) out.push(['or', `or-u-${d.key}`, `Opening range break UP (> ${p(d.high)})`]);
        if (d.breakDownTs !== undefined) out.push(['or', `or-d-${d.key}`, `Opening range break DOWN (< ${p(d.low)})`]);
        for (const t of [...d.upTargets, ...d.downTargets]) if (t.hitTs !== undefined) out.push(['or', `or-t-${d.key}-${t.price}`, `Opening range ${t.k}× target ${p(t.price)} reached`]);
      }
    if (st.ib && S.ib.alerts)
      for (const d of st.ib.days) {
        if (d.breakUpTs !== undefined) out.push(['ib', `ib-u-${d.key}`, `IB break UP (> ${p(d.high)})`]);
        if (d.breakDownTs !== undefined) out.push(['ib', `ib-d-${d.key}`, `IB break DOWN (< ${p(d.low)})`]);
        for (const t of [...d.upExt, ...d.downExt]) if (t.hitTs !== undefined) out.push(['ib', `ib-t-${d.key}-${t.price}`, `IB ${t.k}× extension ${p(t.price)} reached`]);
      }
    if (st.levels && S.levels.alerts) {
      for (const l of st.levels.levels) if (l.tested) out.push(['levels', `lv-${l.id}-${l.fromTs}-${l.price}`, `${l.label} ${p(l.price)} tested`]);
      for (const b of st.levels.sessions) {
        if (b.highTestedTs !== undefined) out.push(['levels', `ss-h-${b.id}-${b.key}`, `${b.label} session high ${p(b.high)} retested`]);
        if (b.lowTestedTs !== undefined) out.push(['levels', `ss-l-${b.id}-${b.key}`, `${b.label} session low ${p(b.low)} retested`]);
      }
    }
    if (st.gaps && S.gap.alerts) for (const g of st.gaps) if (g.filledTs !== undefined) out.push(['gap', `gap-${g.key}`, `Session gap ${g.sizeTicks}t (${p(g.prevClose)}) filled`]);
    if (st.eq && S.eq.alerts) for (const e of st.eq) if (e.sweptTs !== undefined) out.push(['eq', `eq-${e.side}-${e.firstTs}`, `Equal ${e.side}s ${p(e.price)} ×${e.members.length} swept`]);
    if (st.structure && S.structure.alerts) for (const b of st.structure.breaks) out.push(['structure', `ms-${b.ts}-${b.dir}`, `${b.kind} ${b.dir} through ${p(b.level)}`]);
    if (st.wick && S.wick.alerts) for (const m of st.wick) out.push(['wick', `wp-${m.ts}`, `Wick POC ${m.bull ? 'bullish' : 'bearish'} rejection @ ${p(m.price)}`]);
    if (st.drev && S.drev.alerts) for (const m of st.drev) out.push(['drev', `dr-${m.ts}`, `Delta reversal ${m.bull ? 'up' : 'down'}`]);
    if (st.volx && S.volx.alerts) for (const v of st.volx) out.push(['volx', `vx-${v.ts}`, `Volume spike z=${v.z.toFixed(1)} (${v.buy ? 'buy' : 'sell'} delta${v.climax ? ', climax' : ''})`]);
    if (st.ladders && S.ladder.alerts) for (const z of st.ladders) out.push(['ladder', `la-${z.ts}-${z.side}`, `${z.side === 'buy' ? 'Buy' : 'Sell'} volume ladder ${p(z.lo)}–${p(z.hi)}`]);
    if (st.auctions && S.auction.alerts) for (const a of st.auctions) out.push(['auction', `au-${a.ts}-${a.side}`, `${a.unfinished ? 'Unfinished auction' : 'Exhaustion print'} at swing ${a.side} ${p(a.price)}`]);
    if (st.oci && S.oci.alerts)
      for (let i = 0; i < nClosed; i++) if (st.oci[i].absLevel === 3) out.push(['oci', `oc-${st.bars[i].start}`, `Strong absorption (passive ${st.oci[i].absorbedBy === 'sell' ? 'sellers' : 'buyers'})`]);
    if (st.cvdv && S.cvdv.alerts)
      for (let i = 1; i < nClosed; i++) {
        const z = st.cvdv[i].z;
        if (Math.abs(z) >= S.cvdv.zAlert && Math.abs(st.cvdv[i - 1].z) < S.cvdv.zAlert) out.push(['cvdv', `cz-${st.bars[i].start}`, `CVD ${z > 0 ? 'above' : 'below'} its VWAP by ${z.toFixed(1)}σ`]);
      }
    let pushed = 0;
    for (const [id, k, text] of out) {
      if (seen.has(k)) continue;
      seen.add(k);
      if (primedIds.has(id) && pushed < 5) {
        app.pushEvent({ ts: app.lastTrade?.ts ?? Date.now(), level: 'signal', text: `[${LABEL[id]}] ${text}` });
        pushed++;
      }
    }
    for (const it of ITEMS) if (S[it.id].on) primedIds.add(it.id);
  }

  function renderPanels(st: MpDrawState, bars: readonly FootprintBar[], tick: number): void {
    const parts: string[] = [];
    const S = settings;
    if (S.panels) {
      if (st.or) {
        const o = st.or;
        const s = o.stats;
        const statusTxt = { idle: 'Idle', collecting: 'Collecting', fixed: 'Range fixed', none: 'No range today' }[o.status];
        const brk = o.current?.breakUpTs !== undefined ? ' · <span class="up">broke up</span>' : o.current?.breakDownTs !== undefined ? ' · <span class="dn">broke down</span>' : '';
        parts.push(
          `<div class="mps-panel"><b>Opening range</b> <span class="mu">${statusTxt}${brk}</span>` +
            (s ? `<table><tr><td>ORH</td><td>${fmt(s.high)}</td><td>ORL</td><td>${fmt(s.low)}</td></tr><tr><td>Range</td><td>${fmt(s.rangePts)}</td><td>${s.rangeTicks} t</td><td>${s.rangePct.toFixed(2)}%</td></tr></table>` : '') +
            `</div>`,
        );
      }
      if (st.ib) {
        const c = st.ib.current;
        const statusTxt = { idle: 'Idle', collecting: 'Forming', fixed: 'Formed', none: 'No IB today' }[st.ib.status];
        parts.push(
          `<div class="mps-panel"><b>Initial balance</b> <span class="mu">${statusTxt}</span>` +
            (c
              ? `<table><tr><td>IBH</td><td>${fmt(c.high)}</td><td>IBL</td><td>${fmt(c.low)}</td></tr>` +
                `<tr><td>Range</td><td>${fmt(c.range)}</td><td>${Math.round(c.range / tick)} t</td><td>first: ${c.firstFormed}</td></tr>` +
                `<tr><td>Break</td><td>${{ none: 'none', up: 'single ↑', down: 'single ↓', both: 'double' }[c.breakState]}</td><td>Bias</td><td class="${c.bias === 'Long' ? 'up' : c.bias === 'Short' ? 'dn' : 'mu'}">${c.bias}</td></tr>` +
                `<tr><td>Ext</td><td>↑${c.extUp.toFixed(2)}×</td><td>↓${c.extDown.toFixed(2)}×</td><td></td></tr>` +
                `<tr><td>Day type</td><td colspan="3">${c.dayType}</td></tr></table>`
              : '') +
            ibClassHtml(st.ib.classifier) +
            `</div>`,
        );
      }
      if (st.levels?.adr) {
        const a = st.levels.adr;
        const untested = st.levels.levels.filter((l) => !l.tested).map((l) => l.label);
        parts.push(
          `<div class="mps-panel"><b>Range</b> <span class="mu">ADR(${a.days}) ${fmt(a.adr)}</span><br>Today ${fmt(a.todayRange)} = <b>${a.pct.toFixed(0)}%</b> of ADR` +
            (untested.length ? `<br><span class="mu">Untested: ${untested.join(', ')}</span>` : '') +
            `</div>`,
        );
      }
    }
    if (S.sizing.on) {
      const z = st.sizing ?? sizingNow(bars, tick);
      const money = (v: number) => v.toLocaleString(undefined, { maximumFractionDigits: 2 });
      const col = (x: typeof z.long, cls: string) => `<td class="${cls}">${fmt(x.entry)}</td><td>${fmt(x.sl)} (${x.slTicks}t)</td><td>${fmt(x.tp)} (${x.tpTicks}t)</td><td><b>${x.qty}</b></td><td>${money(x.risk)}</td><td>${money(x.reward)}</td><td>${x.rr.toFixed(2)}</td>`;
      parts.push(
        `<div class="mps-panel"><b>Position size</b> <span class="mu">risk ${money(z.budget)} · tick ${z.tick} = ${z.tickValue}</span>` +
          `<table><tr class="mu"><td></td><td>Entry</td><td>SL</td><td>TP</td><td>Qty</td><td>Risk</td><td>Reward</td><td>R:R</td></tr>` +
          `<tr><td class="up">Long</td>${col(z.long, 'up')}</tr><tr><td class="dn">Short</td>${col(z.short, 'dn')}</tr></table></div>`,
      );
    }
    const html = parts.join('');
    if (html !== panelHtml) {
      panelHtml = html;
      panelsEl.innerHTML = html;
    }
  }

  // The chart's session VWAP yields while Multi VWAP draws a daily VWAP (same concept, one line + label).
  chart.claim('vwap', 'multiVwap', () => settings.vwap.on && settings.vwap.anchors.some((a) => a.id === 'day' && a.on));
  // ── Overlay (chained) ──
  const prev = chart.overlay;
  chart.overlay = (g, t) => {
    prev?.(g, t);
    try {
      compute();
      if (state) drawMarketplaceSuite(g, t, state);
      else if (panelHtml) {
        panelHtml = '';
        panelsEl.replaceChildren();
      }
    } catch (e) {
      console.error('[mpSuite]', e);
    }
  };
  app.dirty = true;

  // ── Indicator templates ──
  const getState = (): unknown => JSON.parse(JSON.stringify(settings));
  const applyState = (incoming: unknown): void => {
    closePop();
    const next = merge(structuredClone(DEFAULT_MP_SETTINGS), incoming) as unknown as Record<string, unknown>;
    for (const k of Object.keys(next)) (settings as unknown as Record<string, unknown>)[k] = next[k];
    primedIds.clear();
    syncButtons();
    changed();
  };
  registerTemplatePart('mpSuite', {
    label: 'Levels/flow/risk suite',
    kind: 'overlays',
    get: getState,
    apply: applyState,
    toggles: { ids: ITEMS.map((it) => it.id), flag: 'on' },
  });

  return { settings, setEnabled, state: () => state, getState, applyState };
}
