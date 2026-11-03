/**
 * "Best order-flow settings" layer of the Orderflow VP Suite (pure; drawn by src/ui/vpSuiteMount.ts).
 *  - Deep Print: a per-bar column of price rows. Type = Delta (ask − bid), Ask bid split (both), Volume (total);
 *    Mode = Profile (bars from the body, green = ask / positive, purple = bid / negative) or Box (bid and ask numbers
 *    on a box whose width ∝ volume, outlined in the dominant side's colour, the largest row filled). Proportion: Bar
 *    relative (each bar to its own largest row), Visible relative (to the largest visible row) or Manual (fixed
 *    multiplier); the reference row is clipped at mean + k·σ of the rows ("Std. Dev (Auto)") so one outlier does not
 *    flatten the rest. Rows outside Filter min / max (0 = no limit) are hidden.
 *    Per bar: POC, 70 % value area, single prints (rows ≤ N), bid / ask ratio at the extremes, volume clusters
 *    (adjacent rows ≥ a share of the bar's largest), pullback (volume after the bar's high / low — from the live
 *    prints) and a stats stack under the bar (volume, delta, trades).
 *  - Big Trades: aggressive orders kept by a Manual size range or an Automatic percentile of the session's orders
 *    (Low 90th, Medium 95th, High 99th). Size and opacity: z-score of the order size among the shown orders, clipped at
 *    ± Standard Dev., mapped linearly to [Minimum, Maximum] × the row height and [Minimum, Maximum] opacity.
 *  - Deep Stats: V / ΔV / Δ% table under the chart, one column per bar.
 *  - One typed config (`DeepConfig`) with a field schema that drives the settings dialog, a sanitizer that clamps
 *    every value, and named templates ("Best Orderflow" = the values read off the reference dialogs).
 */
import type { FootprintBar } from '../core/types';
import { percentileSorted } from './vpSuite';

export type DpType = 'delta' | 'askbid' | 'volume';
export type DpMode = 'profile' | 'box';
export type DpProportion = 'bar' | 'visible' | 'manual';

export interface DeepPrintCfg {
  on: boolean;
  type: DpType;
  mode: DpMode;
  proportion: DpProportion;
  stdDev: number;
  manual: number;
  filterMin: number;
  filterMax: number;
  tickGroup: number;
  poc: boolean;
  valueArea: boolean;
  singlePrint: boolean;
  singlePrintMax: number;
  ratio: boolean;
  volCluster: boolean;
  volClusterPct: number;
  pullback: boolean;
  stats: boolean;
  /** Share of the bar width this column takes when several Deep Prints sit side by side (SIZING). */
  width: number;
}

export type BtFilterMode = 'auto' | 'manual';
export type BtIntensity = 'low' | 'medium' | 'high';
export interface BigTradesCfg {
  on: boolean;
  daysToLoad: number;
  filterMode: BtFilterMode;
  intensity: BtIntensity;
  manualMin: number;
  manualMax: number;
  marker: 'circle' | 'square';
  hollow: boolean;
  showText: boolean;
  stdDev: number;
  minSize: number;
  maxSize: number;
  minOpacity: number;
  maxOpacity: number;
  askColor: string;
  bidColor: string;
}

export interface DeepStatsCfg {
  on: boolean;
  volume: boolean;
  delta: boolean;
  deltaPct: boolean;
}

export interface DeepConfig {
  dpA: DeepPrintCfg;
  dpB: DeepPrintCfg;
  bigTrades: BigTradesCfg;
  deepStats: DeepStatsCfg;
}

const DP_BASE: DeepPrintCfg = {
  on: true,
  type: 'delta',
  mode: 'profile',
  proportion: 'bar',
  stdDev: 1,
  manual: 1,
  filterMin: 0,
  filterMax: 0,
  tickGroup: 1,
  poc: true,
  valueArea: false,
  singlePrint: false,
  singlePrintMax: 1,
  ratio: false,
  volCluster: false,
  volClusterPct: 70,
  pullback: false,
  stats: true,
  width: 0.5,
};

/** The configuration read off the reference dialogs (Deep Print (2) / (3), Big Trades (4), Deep Stats (5)). */
export const BEST_ORDERFLOW: DeepConfig = {
  dpA: { ...DP_BASE, type: 'delta', mode: 'profile', width: 0.45 },
  dpB: { ...DP_BASE, type: 'askbid', mode: 'box', stats: false, width: 0.55 },
  bigTrades: {
    on: true,
    daysToLoad: 10,
    filterMode: 'manual',
    intensity: 'low',
    manualMin: 150,
    manualMax: 0,
    marker: 'circle',
    hollow: false,
    showText: false,
    stdDev: 2.5,
    minSize: 1.2,
    maxSize: 6,
    minOpacity: 10,
    maxOpacity: 40,
    askColor: '#19e3d0',
    bidColor: '#ff19e0',
  },
  deepStats: { on: true, volume: true, delta: true, deltaPct: true },
};

export const TEMPLATES: Record<string, DeepConfig> = {
  'Best Orderflow': BEST_ORDERFLOW,
  // Same look, but the order filter follows the market (150 contracts suits NQ / ES, not BTC or EUR/USD).
  'Best Orderflow (any market)': { ...BEST_ORDERFLOW, bigTrades: { ...BEST_ORDERFLOW.bigTrades, filterMode: 'auto', intensity: 'high' } },
};

// ── Schema: drives the settings dialog and the sanitizer ──
export type FieldSpec =
  | { key: string; label: string; kind: 'bool' }
  | { key: string; label: string; kind: 'num'; min: number; max: number; step?: number; hint?: string }
  | { key: string; label: string; kind: 'select'; options: Array<[string, string]> }
  | { key: string; label: string; kind: 'color' };
export interface SectionSpec {
  title: string;
  fields: FieldSpec[];
}

const dpSections = (): SectionSpec[] => [
  {
    title: 'TYPOLOGY',
    fields: [
      { key: 'on', label: 'On', kind: 'bool' },
      { key: 'type', label: 'Type', kind: 'select', options: [['delta', 'Delta'], ['askbid', 'Ask bid split'], ['volume', 'Volume']] },
      { key: 'mode', label: 'Mode', kind: 'select', options: [['profile', 'Profile'], ['box', 'Box']] },
    ],
  },
  {
    title: 'PROFILE PROPORTION',
    fields: [
      { key: 'proportion', label: 'Proportion Type', kind: 'select', options: [['bar', 'Bar relative'], ['visible', 'Visible relative'], ['manual', 'Manual']] },
      { key: 'stdDev', label: 'Proportion Std. Dev (Auto)', kind: 'num', min: 0, max: 10, step: 0.1, hint: '0 = no clipping' },
      { key: 'manual', label: 'Proportion Value (Manual)', kind: 'num', min: 0.05, max: 100, step: 0.05 },
    ],
  },
  {
    title: 'DATA SETTINGS',
    fields: [
      { key: 'filterMin', label: 'Filter min', kind: 'num', min: 0, max: 1e9 },
      { key: 'filterMax', label: 'Filter max (0 = none)', kind: 'num', min: 0, max: 1e9 },
    ],
  },
  { title: 'TICK GROUPING', fields: [{ key: 'tickGroup', label: 'Ticks per row', kind: 'num', min: 1, max: 1000 }] },
  { title: 'POC', fields: [{ key: 'poc', label: 'Highlight the bar POC', kind: 'bool' }] },
  { title: 'VALUE AREA', fields: [{ key: 'valueArea', label: '70 % value area per bar', kind: 'bool' }] },
  {
    title: 'SINGLE PRINT',
    fields: [
      { key: 'singlePrint', label: 'Highlight thin rows', kind: 'bool' },
      { key: 'singlePrintMax', label: 'Volume ≤', kind: 'num', min: 0, max: 1e9 },
    ],
  },
  { title: 'RATIO', fields: [{ key: 'ratio', label: 'Bid / ask ratio at the extremes', kind: 'bool' }] },
  {
    title: 'VOL CLUSTER',
    fields: [
      { key: 'volCluster', label: 'Highlight volume clusters', kind: 'bool' },
      { key: 'volClusterPct', label: 'Rows ≥ % of the bar max', kind: 'num', min: 10, max: 100 },
    ],
  },
  { title: 'PULLBACK', fields: [{ key: 'pullback', label: 'Volume after the high / low', kind: 'bool' }] },
  {
    title: 'SIZING (MULTI COLUMN)',
    fields: [
      { key: 'width', label: 'Share of the bar width', kind: 'num', min: 0.1, max: 1, step: 0.05 },
      { key: 'stats', label: 'Stats under the bar', kind: 'bool' },
    ],
  },
];

export const SCHEMA: Record<keyof DeepConfig, SectionSpec[]> = {
  dpA: dpSections(),
  dpB: dpSections(),
  bigTrades: [
    {
      title: 'DATA',
      fields: [
        { key: 'on', label: 'On', kind: 'bool' },
        { key: 'daysToLoad', label: 'Days to load', kind: 'num', min: 1, max: 30, hint: 'uses the trade history the feed loads' },
        { key: 'filterMode', label: 'Filter mode', kind: 'select', options: [['auto', 'Automatic'], ['manual', 'Manual']] },
        { key: 'intensity', label: 'Automatic – Intensity', kind: 'select', options: [['low', 'Low (90th pct)'], ['medium', 'Medium (95th)'], ['high', 'High (99th)']] },
        { key: 'manualMin', label: 'Manual – Filter Min.', kind: 'num', min: 0, max: 1e9 },
        { key: 'manualMax', label: 'Manual – Filter Max. (0 = none)', kind: 'num', min: 0, max: 1e9 },
      ],
    },
    {
      title: 'GENERAL',
      fields: [
        { key: 'marker', label: 'Marker', kind: 'select', options: [['circle', 'Circle'], ['square', 'Square']] },
        { key: 'hollow', label: 'Hollow fill', kind: 'bool' },
        { key: 'showText', label: 'Show text', kind: 'bool' },
      ],
    },
    {
      title: 'SIZE',
      fields: [
        { key: 'stdDev', label: 'Standard Dev.', kind: 'num', min: 0.5, max: 10, step: 0.1 },
        { key: 'minSize', label: 'Minimum size', kind: 'num', min: 0.2, max: 20, step: 0.1 },
        { key: 'maxSize', label: 'Maximum size', kind: 'num', min: 0.5, max: 40, step: 0.1 },
      ],
    },
    {
      title: 'COLOR',
      fields: [
        { key: 'minOpacity', label: 'Minimum opacity', kind: 'num', min: 0, max: 100 },
        { key: 'maxOpacity', label: 'Maximum opacity', kind: 'num', min: 0, max: 100 },
        { key: 'askColor', label: 'Ask color', kind: 'color' },
        { key: 'bidColor', label: 'Bid color', kind: 'color' },
      ],
    },
  ],
  deepStats: [
    {
      title: 'ROWS',
      fields: [
        { key: 'on', label: 'On (replaces the volume bars)', kind: 'bool' },
        { key: 'volume', label: 'V', kind: 'bool' },
        { key: 'delta', label: 'ΔV', kind: 'bool' },
        { key: 'deltaPct', label: 'Δ%', kind: 'bool' },
      ],
    },
  ],
};

/** A clean config from anything (stored JSON, a form): unknown keys dropped, numbers clamped, bad values defaulted. */
export function sanitizeDeep(x: unknown, base: DeepConfig = BEST_ORDERFLOW): DeepConfig {
  const src = (x && typeof x === 'object' ? x : {}) as Record<string, Record<string, unknown>>;
  const out = {} as Record<string, Record<string, unknown>>;
  for (const part of Object.keys(SCHEMA) as Array<keyof DeepConfig>) {
    const d = base[part] as unknown as Record<string, unknown>;
    const s = (src[part] && typeof src[part] === 'object' ? src[part] : {}) as Record<string, unknown>;
    const o: Record<string, unknown> = { ...d };
    for (const sec of SCHEMA[part])
      for (const f of sec.fields) {
        const v = s[f.key];
        if (v === undefined) continue;
        if (f.kind === 'bool') o[f.key] = typeof v === 'boolean' ? v : d[f.key];
        else if (f.kind === 'num') {
          const n = Number(v);
          o[f.key] = Number.isFinite(n) ? Math.min(f.max, Math.max(f.min, n)) : d[f.key];
        } else if (f.kind === 'select') o[f.key] = f.options.some(([k]) => k === v) ? v : d[f.key];
        else o[f.key] = typeof v === 'string' && /^#[0-9a-f]{6}$/i.test(v) ? v : d[f.key];
      }
    out[part] = o;
  }
  const c = out as unknown as DeepConfig;
  if (c.bigTrades.maxSize < c.bigTrades.minSize) c.bigTrades.maxSize = c.bigTrades.minSize;
  if (c.bigTrades.maxOpacity < c.bigTrades.minOpacity) c.bigTrades.maxOpacity = c.bigTrades.minOpacity;
  return c;
}

// ── Deep Print maths ──

export interface DpRow {
  /** Grouped row index: rows [k·tickGroup, (k+1)·tickGroup − 1]. */
  k: number;
  bid: number;
  ask: number;
}

/** The bar's rows grouped by `tickGroup` ticks, low to high. */
export function groupRows(b: FootprintBar, tickGroup: number): DpRow[] {
  const g = Math.max(1, Math.round(tickGroup));
  const m = new Map<number, DpRow>();
  for (const [r, lv] of b.levels) {
    const k = Math.floor(r / g);
    const x = m.get(k) ?? { k, bid: 0, ask: 0 };
    x.bid += lv.bid;
    x.ask += lv.ask;
    m.set(k, x);
  }
  return [...m.values()].sort((a, c) => a.k - c.k);
}

/** The value a row shows for the type (signed for delta). */
export const rowValue = (r: DpRow, type: DpType): number => (type === 'delta' ? r.ask - r.bid : r.ask + r.bid);

/** Filter min / max on the row's magnitude (0 = no limit). */
export const passFilter = (v: number, min: number, max: number): boolean => Math.abs(v) >= min && (max <= 0 || Math.abs(v) <= max);

/**
 * Reference magnitude a full-width row has: the largest |value|, clipped at mean + k·σ of the magnitudes (k = 0: no
 * clipping). Manual proportion: the largest value ÷ the multiplier.
 */
export function proportionRef(values: readonly number[], cfg: Pick<DeepPrintCfg, 'proportion' | 'stdDev' | 'manual'>): number {
  const a = values.map(Math.abs).filter((x) => x > 0);
  if (!a.length) return 0;
  const max = Math.max(...a);
  if (cfg.proportion === 'manual') return max / Math.max(1e-9, cfg.manual);
  if (!(cfg.stdDev > 0) || a.length < 3) return max;
  const m = a.reduce((s, x) => s + x, 0) / a.length;
  const sd = Math.sqrt(a.reduce((s, x) => s + (x - m) ** 2, 0) / a.length);
  return Math.min(max, Math.max(m, m + cfg.stdDev * sd));
}

/** Runs of adjacent rows with volume ≥ pct % of the bar's largest row (≥ 2 rows each), as [fromK, toK]. */
export function volClusters(rows: readonly DpRow[], pct: number): Array<[number, number]> {
  const v = rows.map((r) => r.ask + r.bid);
  const max = Math.max(0, ...v);
  const out: Array<[number, number]> = [];
  for (let i = 0; i < rows.length; ) {
    if (!(max > 0) || v[i] < (pct / 100) * max) {
      i++;
      continue;
    }
    let j = i;
    while (j + 1 < rows.length && rows[j + 1].k === rows[j].k + 1 && v[j + 1] >= (pct / 100) * max) j++;
    if (j > i) out.push([rows[i].k, rows[j].k]);
    i = j + 1;
  }
  return out;
}

/** Bid ratio at the low (bid at the low ÷ bid one row up) and ask ratio at the high (ask at the high ÷ ask one row down). */
export function extremeRatios(rows: readonly DpRow[]): { low?: number; high?: number } {
  if (rows.length < 2) return {};
  const lo = rows[0];
  const lo1 = rows[1];
  const hi = rows[rows.length - 1];
  const hi1 = rows[rows.length - 2];
  return { low: lo1.bid > 0 ? lo.bid / lo1.bid : undefined, high: hi1.ask > 0 ? hi.ask / hi1.ask : undefined };
}

/** Per-bar 70 % value area (two-row method) in grouped-row indexes. */
export function barValueArea(rows: readonly DpRow[], pct = 0.7): { poc: number; vah: number; val: number } | undefined {
  if (!rows.length) return undefined;
  const lo = rows[0].k;
  const n = rows[rows.length - 1].k - lo + 1;
  const v = new Array<number>(n).fill(0);
  for (const r of rows) v[r.k - lo] = r.ask + r.bid;
  const total = v.reduce((s, x) => s + x, 0);
  if (!(total > 0)) return undefined;
  let poc = 0;
  for (let i = 1; i < n; i++) if (v[i] > v[poc]) poc = i;
  let a = poc;
  let b = poc;
  let acc = v[poc];
  while (acc < total * pct - 1e-9 && (a > 0 || b < n - 1)) {
    const up = b < n - 1 ? v[b + 1] + (b + 2 < n ? v[b + 2] : 0) : -1;
    const dn = a > 0 ? v[a - 1] + (a - 2 >= 0 ? v[a - 2] : 0) : -1;
    if (up >= dn) for (let s = 0; s < 2 && b < n - 1; s++) acc += v[++b];
    else for (let s = 0; s < 2 && a > 0; s++) acc += v[--a];
  }
  return { poc: poc + lo, vah: b + lo, val: a + lo };
}

// ── Big Trades ──

export const INTENSITY_PCT: Record<BtIntensity, number> = { low: 0.9, medium: 0.95, high: 0.99 };

/** Size range an order must fall in: manual [min, max] (max 0 = none) or the automatic percentile of `sortedSizes`. */
export function bigTradeRange(cfg: Pick<BigTradesCfg, 'filterMode' | 'intensity' | 'manualMin' | 'manualMax'>, sortedSizes: readonly number[]): { min: number; max: number } {
  if (cfg.filterMode === 'manual') return { min: cfg.manualMin, max: cfg.manualMax > 0 ? cfg.manualMax : Infinity };
  const p = percentileSorted(sortedSizes, INTENSITY_PCT[cfg.intensity]);
  return { min: Number.isFinite(p) ? p : Infinity, max: Infinity };
}

/**
 * Radius and opacity of a big trade: z = (size − mean) / σ of the shown orders, clipped to ± stdDev, mapped linearly
 * to [minSize, maxSize] × base (the row height) and [minOpacity, maxOpacity] %.
 */
export function bigTradeStyle(size: number, mean: number, sd: number, cfg: Pick<BigTradesCfg, 'stdDev' | 'minSize' | 'maxSize' | 'minOpacity' | 'maxOpacity'>, base: number): { r: number; alpha: number; u: number } {
  const k = Math.max(1e-9, cfg.stdDev);
  const z = sd > 0 ? Math.max(-k, Math.min(k, (size - mean) / sd)) : 0;
  const u = (z + k) / (2 * k);
  return { r: (cfg.minSize + u * (cfg.maxSize - cfg.minSize)) * base, alpha: (cfg.minOpacity + u * (cfg.maxOpacity - cfg.minOpacity)) / 100, u };
}

// ── Deep Stats ──

export const STATS_COLORS = { volume: '#e8a33c', pos: '#19d3b0', neg: '#b48cf0', posDark: '#0f8f78', negDark: '#7a5bb0' };

/** V / ΔV / Δ% of a bar (Δ% = delta ÷ volume, in %). */
export const barStats = (b: Pick<FootprintBar, 'volume' | 'delta'>): { v: number; d: number; pct: number } => ({ v: b.volume, d: b.delta, pct: b.volume > 0 ? (b.delta / b.volume) * 100 : 0 });
