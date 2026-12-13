/**
 * TradingView-style object editing helpers (pure data, no DOM):
 *  - visibility per timeframe range (Seconds / Minutes / Hours / Days, each with a from–to range),
 *  - style templates per tool ("Save as…", apply, delete) and a per-tool default for new objects,
 *  - exact coordinate edits and multi-object style changes.
 *
 * Storage (KeyValueStore = localStorage in the app): "trademax.drawings.templates.v1" →
 * { [kind]: { [name]: Template } } and "trademax.drawings.defaults.v1" → { [kind]: Template }.
 */
import type { DObj, DStyle, KeyValueStore, TP, ToolKind } from './model';

// ── Visibility on timeframes ─────────────────────────────────────────────────

export type TfUnit = 'sec' | 'min' | 'hour' | 'day';
export interface TfRange {
  on: boolean;
  from: number;
  to: number;
}
export type Visibility = Record<TfUnit, TfRange>;

export const TF_UNITS: Array<{ unit: TfUnit; label: string; ms: number; max: number }> = [
  { unit: 'sec', label: 'Seconds', ms: 1000, max: 59 },
  { unit: 'min', label: 'Minutes', ms: 60_000, max: 59 },
  { unit: 'hour', label: 'Hours', ms: 3_600_000, max: 24 },
  { unit: 'day', label: 'Days', ms: 86_400_000, max: 366 },
];

export function defaultVisibility(): Visibility {
  return {
    sec: { on: true, from: 1, to: 59 },
    min: { on: true, from: 1, to: 59 },
    hour: { on: true, from: 1, to: 24 },
    day: { on: true, from: 1, to: 366 },
  };
}

/**
 * Unit and count of a bar timeframe (5 min → {min, 5}); a timeframe of 60 min counts as 1 hour. A count beyond the
 * unit's range (90 min) moves up to the next unit, rounded (→ 2 hours), so it stays inside the visibility ranges.
 */
export function tfUnitOf(tfMs: number): { unit: TfUnit; n: number } {
  const desc = [...TF_UNITS].reverse();
  const u = desc.find((x) => tfMs >= x.ms && tfMs % x.ms === 0 && tfMs / x.ms <= x.max) ?? desc.find((x) => tfMs >= x.ms) ?? TF_UNITS[0];
  return { unit: u.unit, n: Math.max(1, Math.min(u.max, Math.round(tfMs / u.ms))) };
}

/** Is the object shown on a chart with bars of `tfMs`? (no visibility settings = everywhere) */
export function visibleOnTf(d: Pick<DObj, 'vis'>, tfMs: number): boolean {
  if (!d.vis) return true;
  const { unit, n } = tfUnitOf(tfMs);
  const r = d.vis[unit];
  return !!r && r.on && n >= r.from && n <= r.to;
}

export function validVisibility(x: unknown): Visibility | undefined {
  if (!x || typeof x !== 'object') return undefined;
  const out = defaultVisibility();
  for (const { unit, max } of TF_UNITS) {
    const r = (x as Record<string, unknown>)[unit] as Partial<TfRange> | undefined;
    if (!r || typeof r !== 'object') continue;
    const from = Number.isFinite(r.from) ? Math.max(1, Math.min(max, Math.round(r.from!))) : 1;
    const to = Number.isFinite(r.to) ? Math.max(from, Math.min(max, Math.round(r.to!))) : max;
    out[unit] = { on: r.on !== false, from, to };
  }
  return out;
}

/** true when every unit is on over its full range (store nothing then). */
export function isDefaultVisibility(v: Visibility): boolean {
  return TF_UNITS.every(({ unit, max }) => v[unit].on && v[unit].from === 1 && v[unit].to === max);
}

// ── Templates & defaults ─────────────────────────────────────────────────────

export interface Template {
  style: DStyle;
  levels?: number[];
}

const TPL_KEY = 'trademax.drawings.templates.v1';
const DEF_KEY = 'trademax.drawings.defaults.v1';

function readJson<T>(store: KeyValueStore, key: string, d: T): T {
  try {
    const s = store.getItem(key);
    return s ? (JSON.parse(s) as T) : d;
  } catch {
    return d;
  }
}

export const templateOf = (d: DObj): Template => ({ style: { ...d.style }, ...(d.levels ? { levels: [...d.levels] } : {}) });

/** Applies a template's look; geometry, text, name, lock and visibility stay. */
export function applyTemplate(d: DObj, t: Template): DObj {
  return { ...d, style: { ...d.style, ...t.style }, ...(t.levels && d.levels ? { levels: [...t.levels] } : {}) };
}

export function listTemplates(store: KeyValueStore, kind: ToolKind): string[] {
  return Object.keys(readJson<Record<string, Record<string, Template>>>(store, TPL_KEY, {})[kind] ?? {}).sort();
}
export function getTemplate(store: KeyValueStore, kind: ToolKind, name: string): Template | undefined {
  return readJson<Record<string, Record<string, Template>>>(store, TPL_KEY, {})[kind]?.[name];
}
export function saveTemplate(store: KeyValueStore, kind: ToolKind, name: string, t: Template): void {
  const all = readJson<Record<string, Record<string, Template>>>(store, TPL_KEY, {});
  all[kind] = { ...(all[kind] ?? {}), [name]: t };
  store.setItem(TPL_KEY, JSON.stringify(all));
}
export function deleteTemplate(store: KeyValueStore, kind: ToolKind, name: string): void {
  const all = readJson<Record<string, Record<string, Template>>>(store, TPL_KEY, {});
  if (!all[kind]) return;
  delete all[kind][name];
  store.setItem(TPL_KEY, JSON.stringify(all));
}

/** The user's default look for new objects of `kind` (undefined = factory defaults). */
export function getDefault(store: KeyValueStore, kind: ToolKind): Template | undefined {
  return readJson<Record<string, Template>>(store, DEF_KEY, {})[kind];
}
export function setDefault(store: KeyValueStore, kind: ToolKind, t: Template | undefined): void {
  const all = readJson<Record<string, Template>>(store, DEF_KEY, {});
  if (t) all[kind] = t;
  else delete all[kind];
  store.setItem(DEF_KEY, JSON.stringify(all));
}

// ── Edits ────────────────────────────────────────────────────────────────────

/** Sets anchor `i` to an exact time / price. */
export function setPoint(d: DObj, i: number, q: Partial<TP>): DObj {
  if (i < 0 || i >= d.pts.length) return d;
  const pts = d.pts.map((p, j) => (j === i ? { t: q.t ?? p.t, p: q.p ?? p.p } : { ...p }));
  return { ...d, pts };
}

/** Same style change on several objects (locked ones are skipped). */
export function restyle(objs: DObj[], ids: ReadonlySet<string>, patch: Partial<DStyle>): DObj[] {
  return objs.map((d) => (ids.has(d.id) && !d.locked ? { ...d, style: { ...d.style, ...patch } } : d));
}
