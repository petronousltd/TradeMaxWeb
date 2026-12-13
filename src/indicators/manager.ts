/**
 * Indicator instances: add / remove / edit, persistence (one symbol-independent localStorage key),
 * and cached computation. Results are cached per instance and recomputed only when the bar data
 * signature (bars length + first bar time + last bar OHLCV/delta) or the instance inputs change.
 * Updates to the forming bar are throttled so a fast tape does not recompute every frame.
 * Every compute is isolated with try/catch; an instance is disabled after repeated errors.
 * Custom .js indicators compute in sandbox workers: their compute() returns the last result and the
 * registry reports when a new one arrives, which drops the cached entries and calls onRedraw listeners.
 * A sandbox stopped for exceeding its time budget disables its instances at once.
 */
import { CustomRegistry, MAX_CONSECUTIVE_ERRORS } from './custom';
import { INDICATOR_MAP, IndicatorDef, Inputs, Ohlcv, sanitizeInputs, SeriesOut } from './library';

export interface OutputStyle {
  color: string;
  width: number;
  visible: boolean;
}

export interface InstanceStyle {
  outputs: Record<string, OutputStyle>;
  showLevels: boolean;
  showFills: boolean;
}

export interface IndicatorInstance {
  id: string;
  indicatorId: string;
  inputs: Inputs;
  style: InstanceStyle;
  visible: boolean;
  /** 'main' for overlays, otherwise the sub-pane id (defaults to the instance id). */
  paneId: string;
  /** Sub-pane height, CSS px. */
  paneHeight?: number;
  /** Sub-pane collapsed to its legend bar. */
  collapsed?: boolean;
  /** Set when the instance was auto-disabled after repeated compute errors. */
  error?: string;
}

export interface BarLike {
  start: number;
  open: number;
  high: number;
  low: number;
  close: number;
  volume?: number;
  delta?: number;
}

type StorageLike = Pick<Storage, 'getItem' | 'setItem'>;

const STORE_KEY = 'trademax.indicators.v1';
const FAV_KEY = 'trademax.indicators.favs';
export const DEFAULT_PANE_H = 120;

interface CacheEntry {
  key: string;
  dataVersion: number;
  at: number;
  out: SeriesOut;
}

export class IndicatorManager {
  instances: IndicatorInstance[] = [];
  favourites = new Set<string>(['rsi', 'macd', 'bb', 'ema', 'volume']);
  readonly custom: CustomRegistry;
  /** Minimum ms between recomputes when only the forming bar changed. */
  liveThrottleMs = 120;

  private data: Ohlcv = { time: [], open: [], high: [], low: [], close: [], volume: [], delta: [] };
  private dataRef?: readonly BarLike[];
  private dataSig = '';
  private dataVersion = 0;
  private lenVersion = 0;
  private cache = new Map<string, CacheEntry>();
  private errCount = new Map<string, number>();
  private listeners: Array<() => void> = [];
  private redrawCbs: Array<() => void> = [];
  /** Stored instances of custom indicators still compiling (saved by an older version), revived once ready. */
  private deferred: Partial<IndicatorInstance>[] = [];
  private seq = 0;

  constructor(
    private readonly storage: StorageLike | undefined = typeof localStorage !== 'undefined' ? localStorage : undefined,
    private readonly now: () => number = () => (typeof performance !== 'undefined' ? performance.now() : Date.now()),
  ) {
    this.custom = new CustomRegistry(storage);
    this.custom.onResult((indicatorId) => this.asyncResult(indicatorId));
    this.load();
    if (this.deferred.length) void this.custom.ready.then(() => this.reviveDeferred());
  }

  // ── Definitions ──────────────────────────────────────────────────────────
  defOf(indicatorId: string): IndicatorDef | undefined {
    return indicatorId.startsWith('custom:') ? this.custom.def(indicatorId) : INDICATOR_MAP.get(indicatorId);
  }

  allDefs(): IndicatorDef[] {
    return [...INDICATOR_MAP.values(), ...this.custom.defs()];
  }

  // ── Instances ────────────────────────────────────────────────────────────
  onChange(cb: () => void): void {
    this.listeners.push(cb);
  }

  /** A sandboxed (custom .js) result arrived: the chart should redraw (app.dirty = true). */
  onRedraw(cb: () => void): void {
    this.redrawCbs.push(cb);
  }

  /** Resolves when no custom indicator is compiling or computing (tests). */
  idle(): Promise<void> {
    return this.custom.idle();
  }

  private asyncResult(indicatorId: string): void {
    for (const i of this.instances) if (i.indicatorId === indicatorId) this.cache.delete(i.id);
    for (const cb of this.redrawCbs) cb();
  }

  private reviveDeferred(): void {
    const list = this.deferred;
    this.deferred = [];
    let added = 0;
    for (const x of list) {
      if (this.instances.some((i) => i.id === x.id)) continue;
      const inst = this.revive(x);
      if (inst) {
        this.instances.push(inst);
        added++;
      }
    }
    if (added) this.changed();
  }

  add(indicatorId: string, inputs?: Inputs): IndicatorInstance | undefined {
    const def = this.defOf(indicatorId);
    if (!def) return undefined;
    const id = `ind${Date.now().toString(36)}${(this.seq++).toString(36)}`;
    const inst: IndicatorInstance = {
      id,
      indicatorId,
      inputs: sanitizeInputs(def, inputs),
      style: defaultStyle(def),
      visible: true,
      paneId: def.placement === 'overlay' ? 'main' : id,
      paneHeight: def.placement === 'overlay' ? undefined : DEFAULT_PANE_H,
    };
    this.instances.push(inst);
    this.changed();
    return inst;
  }

  get(id: string): IndicatorInstance | undefined {
    return this.instances.find((x) => x.id === id);
  }

  remove(id: string): void {
    this.instances = this.instances.filter((x) => x.id !== id);
    this.cache.delete(id);
    this.errCount.delete(id);
    this.changed();
  }

  /** Removes every instance of an indicator (used when a custom definition is deleted). */
  removeIndicator(indicatorId: string): void {
    for (const i of this.instances.filter((x) => x.indicatorId === indicatorId)) this.remove(i.id);
  }

  update(id: string, patch: Partial<Pick<IndicatorInstance, 'inputs' | 'style' | 'visible' | 'paneHeight' | 'collapsed'>>): void {
    const inst = this.get(id);
    if (!inst) return;
    const def = this.defOf(inst.indicatorId);
    if (patch.inputs && def) inst.inputs = sanitizeInputs(def, patch.inputs);
    if (patch.style) inst.style = patch.style;
    if (patch.visible !== undefined) {
      inst.visible = patch.visible;
      if (patch.visible) {
        inst.error = undefined;
        this.errCount.delete(id);
      }
    }
    if (patch.paneHeight !== undefined) inst.paneHeight = Math.max(40, Math.round(patch.paneHeight));
    if (patch.collapsed !== undefined) inst.collapsed = patch.collapsed || undefined;
    if (patch.inputs || patch.visible) this.cache.delete(id);
    this.changed();
  }

  /** Forgets cached results of instances of this indicator (after a custom definition was edited). */
  invalidateIndicator(indicatorId: string): void {
    for (const i of this.instances)
      if (i.indicatorId === indicatorId) {
        this.cache.delete(i.id);
        this.errCount.delete(i.id);
        i.error = undefined;
        const def = this.defOf(indicatorId);
        if (def) {
          i.inputs = sanitizeInputs(def, i.inputs);
          i.style = mergeStyle(def, i.style);
        }
      }
    this.changed();
  }

  toggleFavourite(indicatorId: string): void {
    if (this.favourites.has(indicatorId)) this.favourites.delete(indicatorId);
    else this.favourites.add(indicatorId);
    this.persist();
    for (const l of this.listeners) l();
  }

  overlays(): IndicatorInstance[] {
    return this.instances.filter((i) => i.paneId === 'main');
  }

  panes(): IndicatorInstance[] {
    return this.instances.filter((i) => i.paneId !== 'main');
  }

  /** Moves a sub-pane one place up (-1) or down (+1) among the sub-panes. */
  movePane(id: string, dir: -1 | 1): void {
    const panes = this.panes();
    const k = panes.findIndex((p) => p.id === id);
    const j = k + dir;
    if (k < 0 || j < 0 || j >= panes.length) return;
    const a = this.instances.indexOf(panes[k]);
    const b = this.instances.indexOf(panes[j]);
    [this.instances[a], this.instances[b]] = [this.instances[b], this.instances[a]];
    this.changed();
  }

  // ── Data + computation ───────────────────────────────────────────────────
  /** Feeds the current bar series; cheap when nothing changed (incremental append / last-bar patch). */
  setBars(bars: readonly BarLike[]): void {
    const n = bars.length;
    const d = this.data;
    const last = bars[n - 1];
    const sig = last ? `${n}|${bars[0].start}|${last.start}|${last.open}|${last.high}|${last.low}|${last.close}|${last.volume ?? 0}|${last.delta ?? 0}` : '0';
    if (sig === this.dataSig && bars === this.dataRef) return;
    // Same content in a new array (replay slices, Heikin-Ashi / Renko series rebuilt every render): keep the data and
    // every cached result — rebuilding would recompute all indicators over the whole history on every frame.
    if (sig === this.dataSig && n === d.close.length && n > 0 && d.time[0] === bars[0].start && d.close[n - 1] === last.close) {
      this.dataRef = bars;
      return;
    }
    const rebuild = bars !== this.dataRef || n < d.close.length || (n > 0 && d.time.length > 0 && d.time[0] !== bars[0].start);
    const from = rebuild ? 0 : Math.max(0, d.close.length - 1);
    if (rebuild) for (const k of Object.keys(d) as Array<keyof Ohlcv>) d[k].length = 0;
    for (let i = from; i < n; i++) {
      const b = bars[i];
      d.time[i] = b.start;
      d.open[i] = b.open;
      d.high[i] = b.high;
      d.low[i] = b.low;
      d.close[i] = b.close;
      d.volume[i] = b.volume ?? 0;
      d.delta[i] = b.delta ?? 0;
    }
    const lenChanged = rebuild || n !== this.lenOf(this.dataSig);
    this.dataRef = bars;
    this.dataSig = sig;
    this.dataVersion++;
    if (lenChanged) this.lenVersion = this.dataVersion;
  }

  private lenOf(sig: string): number {
    return Number(sig.split('|')[0]) || 0;
  }

  get ohlcv(): Ohlcv {
    return this.data;
  }

  /** Cached outputs for an instance; undefined when hidden, unknown or failing. */
  result(id: string): SeriesOut | undefined {
    const inst = this.get(id);
    if (!inst || !inst.visible) return undefined;
    const def = this.defOf(inst.indicatorId);
    if (!def) return undefined;
    const key = JSON.stringify(inst.inputs);
    const c = this.cache.get(id);
    const t = this.now();
    if (c && c.key === key) {
      if (c.dataVersion === this.dataVersion) return c.out;
      // Only the forming bar moved: allow a short throttle window.
      if (c.dataVersion >= this.lenVersion && t - c.at < this.liveThrottleMs) return c.out;
    }
    try {
      const out = def.compute(this.data, inst.inputs);
      this.cache.set(id, { key, dataVersion: this.dataVersion, at: t, out });
      this.errCount.delete(id);
      return out;
    } catch (e) {
      const n = (this.errCount.get(id) ?? 0) + 1;
      this.errCount.set(id, n);
      const msg = (e as Error)?.message ?? String(e);
      const fatal = (e as { fatal?: boolean })?.fatal === true;
      if (n >= MAX_CONSECUTIVE_ERRORS || fatal) {
        inst.visible = false;
        inst.error = fatal ? `Disabled: ${msg}` : `Disabled after ${n} errors: ${msg}`;
        this.changed();
      } else inst.error = msg;
      return c?.out;
    }
  }

  // ── Persistence ──────────────────────────────────────────────────────────
  private changed(): void {
    this.persist();
    for (const l of this.listeners) l();
  }

  private persist(): void {
    try {
      this.storage?.setItem(STORE_KEY, JSON.stringify(this.instances));
      this.storage?.setItem(FAV_KEY, JSON.stringify([...this.favourites]));
    } catch {
      /* storage unavailable */
    }
  }

  private load(): void {
    try {
      const favs = this.storage?.getItem(FAV_KEY);
      if (favs) this.favourites = new Set((JSON.parse(favs) as string[]).filter((x) => typeof x === 'string'));
      const raw = this.storage?.getItem(STORE_KEY);
      if (!raw) return;
      const arr = JSON.parse(raw) as IndicatorInstance[];
      if (!Array.isArray(arr)) return;
      for (const x of arr) {
        const inst = this.revive(x);
        if (inst) this.instances.push(inst);
        else if (x && typeof x.indicatorId === 'string' && this.custom.get(x.indicatorId) && !this.custom.result(x.indicatorId)) this.deferred.push(x);
      }
    } catch {
      /* corrupt storage → start empty */
    }
  }

  /** Sanitised instance from stored data; undefined when malformed or its definition is unknown. */
  private revive(x: Partial<IndicatorInstance> | undefined, id = x?.id): IndicatorInstance | undefined {
    if (!x || typeof id !== 'string' || typeof x.indicatorId !== 'string') return undefined;
    const def = this.defOf(x.indicatorId);
    if (!def) return undefined;
    return {
      id,
      indicatorId: x.indicatorId,
      inputs: sanitizeInputs(def, x.inputs),
      style: mergeStyle(def, x.style),
      visible: x.visible !== false,
      paneId: def.placement === 'overlay' ? 'main' : typeof x.paneId === 'string' && x.paneId !== 'main' ? x.paneId : id,
      paneHeight: def.placement === 'overlay' ? undefined : Number(x.paneHeight) || DEFAULT_PANE_H,
      collapsed: x.collapsed === true || undefined,
      error: typeof x.error === 'string' ? x.error : undefined,
    };
  }

  // ── Templates ────────────────────────────────────────────────────────────
  /** Deep copy of the instances for an indicator template (each entry also carries the indicator's name). */
  snapshot(): Array<Omit<IndicatorInstance, 'error'> & { name?: string }> {
    return this.instances.map((i) => ({
      id: i.id,
      indicatorId: i.indicatorId,
      name: this.defOf(i.indicatorId)?.name,
      inputs: JSON.parse(JSON.stringify(i.inputs)) as Inputs,
      style: JSON.parse(JSON.stringify(i.style)) as InstanceStyle,
      visible: i.visible,
      paneId: i.paneId,
      paneHeight: i.paneHeight,
      collapsed: i.collapsed,
    }));
  }

  /**
   * Replaces every instance with `list` (sanitised like stored data). Ids that collide get fresh ones and
   * shared pane ids are remapped. Entries whose definition no longer exists (deleted custom indicators)
   * are skipped and returned in `missing` (name or id). One change notification, one persist.
   */
  restore(list: ReadonlyArray<Partial<IndicatorInstance> & { name?: string }>): { added: number; missing: string[] } {
    const missing: string[] = [];
    const next: Array<{ inst: IndicatorInstance; ownPane: boolean }> = [];
    const used = new Set<string>();
    const idMap = new Map<string, string>();
    for (const x of Array.isArray(list) ? list : []) {
      if (!x || typeof x.indicatorId !== 'string') continue;
      if (!this.defOf(x.indicatorId)) {
        missing.push(typeof x.name === 'string' && x.name ? `${x.name} (${x.indicatorId})` : x.indicatorId);
        continue;
      }
      const orig = typeof x.id === 'string' ? x.id : '';
      const id = orig && !used.has(orig) ? orig : `ind${Date.now().toString(36)}${(this.seq++).toString(36)}`;
      used.add(id);
      if (orig && !idMap.has(orig)) idMap.set(orig, id);
      const inst = this.revive({ ...x, error: undefined }, id);
      if (inst) next.push({ inst, ownPane: !x.paneId || x.paneId === orig });
    }
    // Sub-panes: own pane → the (possibly new) own id; a pane shared with another entry → that entry's id.
    for (const { inst, ownPane } of next) if (inst.paneId !== 'main') inst.paneId = ownPane ? inst.id : (idMap.get(inst.paneId) ?? inst.id);
    this.instances = next.map((n) => n.inst);
    this.cache.clear();
    this.errCount.clear();
    this.changed();
    return { added: next.length, missing };
  }
}

export function defaultStyle(def: IndicatorDef): InstanceStyle {
  const outputs: Record<string, OutputStyle> = {};
  for (const o of def.outputs) outputs[o.id] = { color: o.color, width: o.width ?? 1, visible: !o.hidden };
  return { outputs, showLevels: true, showFills: true };
}

function mergeStyle(def: IndicatorDef, s: Partial<InstanceStyle> | undefined): InstanceStyle {
  const base = defaultStyle(def);
  if (!s || typeof s !== 'object') return base;
  for (const o of def.outputs) {
    const v = s.outputs?.[o.id];
    if (v && typeof v === 'object') base.outputs[o.id] = { color: typeof v.color === 'string' ? v.color : o.color, width: Number(v.width) || 1, visible: v.visible !== false };
  }
  base.showLevels = s.showLevels !== false;
  base.showFills = s.showFills !== false;
  return base;
}
