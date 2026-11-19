/**
 * Indicator templates (DOM-free core): named snapshots of everything switched on / configured on the chart
 * (library indicators, built-in overlay checkboxes, chart display, the suites and packs), re-applied
 * instantly without a reload or feed restart. Drawings are not part of templates.
 *
 *  - TemplateStore: CRUD + default template + per-symbol auto-apply, persisted to localStorage
 *    'trademax.templates.v1';
 *  - validateTemplate / parseTemplatesJson / exportTemplatesJson: schema-versioned JSON files
 *    ({ version: 1, name, createdAt, parts: { [partId]: state } }, or a bundle { version: 1, templates: [...] });
 *  - TemplateEngine: capture → apply (replace | merge) through the parts registry, with one-step undo;
 *  - BUILTIN_TEMPLATES: read-only starters, materialised from the current settings at apply time (only the
 *    on/off flags change, the user's parameters for each item are kept).
 *
 * UI: src/ui/templatesMount.ts.
 */
import type { Inputs } from '../indicators/library';
import { ApplyMode, clone, isObj, partCount, resolveState, TemplatePart, withOnly } from './templateRegistry';

export const TEMPLATES_KEY = 'trademax.templates.v1';
export const TEMPLATE_VERSION = 1;
export const MAX_NAME = 80;

export interface IndicatorTemplate {
  version: typeof TEMPLATE_VERSION;
  id: string;
  name: string;
  createdAt: number;
  updatedAt?: number;
  parts: Record<string, unknown>;
  /** Built-in starter (read-only; duplicate it to edit). */
  builtin?: boolean;
}

/** Ids of the built-in overlay checkboxes in the Indicators ribbon (`.views` inputs). */
export const VIEW_CHECKBOX_IDS = ['heatmap', 'nodes', 'cvd', 'vwap', 'prevVA', 'prints', 'liqs', 'detMarks', 'markLabels', 'liqEst', 'patterns', 'newsLines', 'stratZone'] as const;
export const VIEW_PROFILES = ['volume', 'tpo', 'off'] as const;

type Parts = () => ReadonlyMap<string, TemplatePart>;
type StorageLike = Pick<Storage, 'getItem' | 'setItem'>;

// ───────────────────────────── Validation / JSON files ─────────────────────────────

export type Validation = { ok: true; template: IndicatorTemplate } | { ok: false; error: string };

/** Validates one template object (from a file or storage). The id is kept when present. */
export function validateTemplate(x: unknown): Validation {
  if (!isObj(x)) return { ok: false, error: 'not an object' };
  if (x.version !== TEMPLATE_VERSION) return { ok: false, error: `unsupported version ${JSON.stringify(x.version)} (expected ${TEMPLATE_VERSION})` };
  if (typeof x.name !== 'string' || !x.name.trim()) return { ok: false, error: 'missing name' };
  if (x.name.trim().length > MAX_NAME) return { ok: false, error: `name longer than ${MAX_NAME} characters` };
  const created = typeof x.createdAt === 'number' ? x.createdAt : typeof x.createdAt === 'string' ? Date.parse(x.createdAt) : NaN;
  if (!Number.isFinite(created)) return { ok: false, error: 'missing or invalid createdAt' };
  if (!isObj(x.parts)) return { ok: false, error: 'missing parts object' };
  return {
    ok: true,
    template: {
      version: TEMPLATE_VERSION,
      id: typeof x.id === 'string' ? x.id : '',
      name: x.name.trim(),
      createdAt: created,
      updatedAt: typeof x.updatedAt === 'number' ? x.updatedAt : undefined,
      parts: clone(x.parts),
    },
  };
}

export interface ParsedImport {
  templates: IndicatorTemplate[];
  errors: string[];
  notes: string[];
}

/**
 * Parses an import file: one template, a bundle `{ version: 1, templates: [...] }` or a plain array.
 * Invalid entries are reported in `errors`; parts not in `knownParts` (when given) are dropped with a note.
 */
export function parseTemplatesJson(text: string, knownParts?: ReadonlySet<string>): ParsedImport {
  const out: ParsedImport = { templates: [], errors: [], notes: [] };
  let data: unknown;
  try {
    data = JSON.parse(text);
  } catch (e) {
    out.errors.push(`Not valid JSON: ${(e as Error).message}`);
    return out;
  }
  let list: unknown[];
  if (Array.isArray(data)) list = data;
  else if (isObj(data) && Array.isArray(data.templates)) {
    if (data.version !== TEMPLATE_VERSION) {
      out.errors.push(`Unsupported bundle version ${JSON.stringify(data.version)} (expected ${TEMPLATE_VERSION})`);
      return out;
    }
    list = data.templates;
  } else list = [data];
  if (!list.length) out.errors.push('The file contains no templates');
  list.forEach((x, i) => {
    const v = validateTemplate(x);
    const label = isObj(x) && typeof x.name === 'string' ? `"${x.name}"` : `#${i + 1}`;
    if (!v.ok) {
      out.errors.push(`Template ${label}: ${v.error}`);
      return;
    }
    if (knownParts) {
      for (const k of Object.keys(v.template.parts))
        if (!knownParts.has(k)) {
          delete v.template.parts[k];
          out.notes.push(`Template ${label}: unknown part "${k}" ignored`);
        }
    }
    out.templates.push(v.template);
  });
  return out;
}

/** File content for one template (plain schema) or several (bundle). */
export function exportTemplatesJson(list: readonly IndicatorTemplate[]): string {
  const plain = (t: IndicatorTemplate) => ({ version: TEMPLATE_VERSION, name: t.name, createdAt: t.createdAt, updatedAt: t.updatedAt, parts: t.parts });
  const body = list.length === 1 ? plain(list[0]) : { version: TEMPLATE_VERSION, exportedAt: Date.now(), templates: list.map(plain) };
  return JSON.stringify(body, null, 2);
}

// ───────────────────────────── Store (CRUD + prefs) ─────────────────────────────

/** Per-symbol auto-apply key, e.g. "binance:BTCUSDT". */
export function symbolKey(kind: string, symbol: string): string {
  return `${kind}:${symbol.trim().toUpperCase()}`;
}

export class TemplateStore {
  templates: IndicatorTemplate[] = [];
  /** Template applied on startup (user or built-in id); undefined = none. */
  defaultId?: string;
  /** symbolKey → template id, applied when that feed starts. */
  bySymbol: Record<string, string> = {};
  private seq = 0;

  constructor(
    private readonly storage: StorageLike | undefined = typeof localStorage !== 'undefined' ? localStorage : undefined,
    private readonly now: () => number = () => Date.now(),
    /** Durable copy of every save (the desktop app writes it to a file), merged back by mergeFrom() at startup. */
    private readonly mirror?: (json: string) => void,
  ) {
    this.load();
  }

  /**
   * Merges a saved payload (the durable file copy) into this store: templates missing here (by id) are added, the
   * default / per-symbol bindings fill in where unset. Returns how many templates were added (then saved again).
   */
  mergeFrom(raw: string | null | undefined): number {
    if (!raw) return 0;
    let added = 0;
    try {
      const d = JSON.parse(raw) as unknown;
      if (!isObj(d)) return 0;
      for (const x of Array.isArray(d.templates) ? d.templates : []) {
        const v = validateTemplate(x);
        if (v.ok && v.template.id && !this.get(v.template.id)) {
          this.templates.push(v.template);
          added++;
        }
      }
      if (this.defaultId === undefined && typeof d.defaultId === 'string' && this.get(d.defaultId)) this.defaultId = d.defaultId;
      if (isObj(d.bySymbol)) for (const [k, v] of Object.entries(d.bySymbol)) if (typeof v === 'string' && !(k in this.bySymbol)) this.bySymbol[k] = v;
    } catch {
      return 0;
    }
    if (added) this.persist();
    return added;
  }

  /** Writes the current state to storage and the durable mirror (e.g. to seed an empty file copy). */
  saveNow(): void {
    this.persist();
  }

  list(): readonly IndicatorTemplate[] {
    return this.templates;
  }

  get(id: string): IndicatorTemplate | undefined {
    return this.templates.find((t) => t.id === id);
  }

  create(name: string, parts: Record<string, unknown>): IndicatorTemplate {
    const t: IndicatorTemplate = { version: TEMPLATE_VERSION, id: this.newId(), name: this.uniqueName(checkName(name)), createdAt: this.now(), parts: clone(parts) };
    this.templates.push(t);
    this.persist();
    return t;
  }

  overwrite(id: string, parts: Record<string, unknown>): IndicatorTemplate {
    const t = this.must(id);
    t.parts = clone(parts);
    t.updatedAt = this.now();
    this.persist();
    return t;
  }

  rename(id: string, name: string): IndicatorTemplate {
    const t = this.must(id);
    const n = checkName(name);
    if (n !== t.name) t.name = this.uniqueName(n, id);
    t.updatedAt = this.now();
    this.persist();
    return t;
  }

  /** Copies a stored template, or any template object (e.g. a built-in), into a new user template. */
  duplicate(src: string | IndicatorTemplate, name?: string): IndicatorTemplate {
    const from = typeof src === 'string' ? this.must(src) : src;
    return this.create(name ?? `${from.name} copy`, from.parts);
  }

  remove(id: string): void {
    this.must(id);
    this.templates = this.templates.filter((t) => t.id !== id);
    if (this.defaultId === id) this.defaultId = undefined;
    for (const [k, v] of Object.entries(this.bySymbol)) if (v === id) delete this.bySymbol[k];
    this.persist();
  }

  setDefault(id: string | undefined): void {
    this.defaultId = id;
    this.persist();
  }

  bindSymbol(key: string, id: string | undefined): void {
    if (id) this.bySymbol[key] = id;
    else delete this.bySymbol[key];
    this.persist();
  }

  boundTo(key: string): string | undefined {
    return this.bySymbol[key];
  }

  /** Adds validated templates (fresh ids, names de-duplicated). */
  importTemplates(list: readonly IndicatorTemplate[]): IndicatorTemplate[] {
    const added = list.map((t) => {
      const n: IndicatorTemplate = { version: TEMPLATE_VERSION, id: this.newId(), name: this.uniqueName(checkName(t.name)), createdAt: t.createdAt, updatedAt: t.updatedAt, parts: clone(t.parts) };
      this.templates.push(n);
      return n;
    });
    this.persist();
    return added;
  }

  private must(id: string): IndicatorTemplate {
    const t = this.get(id);
    if (!t) throw new Error(id.startsWith('builtin:') ? 'Built-in templates are read-only — duplicate it first' : `Template ${id} not found`);
    return t;
  }

  private newId(): string {
    let id: string;
    do id = `tpl${this.now().toString(36)}${(this.seq++).toString(36)}`;
    while (this.get(id));
    return id;
  }

  private uniqueName(name: string, selfId?: string): string {
    const taken = (n: string) => this.templates.some((t) => t.id !== selfId && t.name.toLowerCase() === n.toLowerCase());
    if (!taken(name)) return name;
    for (let i = 2; ; i++) if (!taken(`${name} (${i})`)) return `${name} (${i})`;
  }

  private persist(): void {
    const json = JSON.stringify({ version: TEMPLATE_VERSION, templates: this.templates, defaultId: this.defaultId, bySymbol: this.bySymbol });
    try {
      this.storage?.setItem(TEMPLATES_KEY, json);
    } catch {
      /* storage unavailable — the mirror below still keeps a copy */
    }
    try {
      this.mirror?.(json);
    } catch {
      /* mirror unavailable */
    }
  }

  private load(): void {
    try {
      const raw = this.storage?.getItem(TEMPLATES_KEY);
      if (!raw) return;
      const d = JSON.parse(raw) as unknown;
      if (!isObj(d)) return;
      for (const x of Array.isArray(d.templates) ? d.templates : []) {
        const v = validateTemplate(x);
        if (v.ok && v.template.id && !this.get(v.template.id)) this.templates.push(v.template);
      }
      if (typeof d.defaultId === 'string') this.defaultId = d.defaultId;
      if (isObj(d.bySymbol)) for (const [k, v] of Object.entries(d.bySymbol)) if (typeof v === 'string') this.bySymbol[k] = v;
    } catch {
      /* corrupt storage → start empty */
    }
  }
}

function checkName(name: string): string {
  const n = (name ?? '').trim();
  if (!n) throw new Error('A template name is required');
  if (n.length > MAX_NAME) throw new Error(`Template names are limited to ${MAX_NAME} characters`);
  return n;
}

// ───────────────────────────── Engine (capture / apply / undo) ─────────────────────────────

export interface ApplyResult {
  /** Part labels that were applied. */
  applied: string[];
  /** Part labels left unchanged (merge mode for non-mergeable parts). */
  skipped: string[];
  /** Warnings: unknown parts, missing custom indicators, failures. */
  notes: string[];
}

export class TemplateEngine {
  private undoState?: Record<string, unknown>;

  constructor(private readonly parts: Parts) {}

  /** Current state of every registered part. */
  capture(): Record<string, unknown> {
    const out: Record<string, unknown> = {};
    for (const [id, p] of this.parts()) {
      try {
        out[id] = clone(p.get());
      } catch (e) {
        console.error(`[templates] capture ${id}`, e);
      }
    }
    return out;
  }

  /**
   * Applies a template. replace: every part present in the template takes its state (parts absent from the
   * template are left as they are). merge: toggle-style parts switch ON what the template has on (keeping
   * everything else), library indicators are appended, display parts are left unchanged.
   */
  apply(t: Pick<IndicatorTemplate, 'parts'>, mode: ApplyMode = 'replace'): ApplyResult {
    this.undoState = this.capture();
    return this.run(t.parts, mode);
  }

  get canUndo(): boolean {
    return this.undoState !== undefined;
  }

  /** Restores the state captured just before the last apply (one step). */
  undo(): ApplyResult | undefined {
    const s = this.undoState;
    if (!s) return undefined;
    this.undoState = undefined;
    return this.run(s, 'replace');
  }

  private run(stateParts: Record<string, unknown>, mode: ApplyMode): ApplyResult {
    const res: ApplyResult = { applied: [], skipped: [], notes: [] };
    const reg = this.parts();
    for (const [id, state] of Object.entries(stateParts ?? {})) {
      const part = reg.get(id);
      if (!part) {
        res.notes.push(`Unknown part "${id}" ignored`);
        continue;
      }
      try {
        const eff = resolveState(part, state, mode);
        if (eff === undefined) {
          res.skipped.push(part.label);
          continue;
        }
        const notes = part.apply(eff);
        if (Array.isArray(notes)) res.notes.push(...notes.filter((n): n is string => typeof n === 'string'));
        res.applied.push(part.label);
      } catch (e) {
        res.notes.push(`${part.label}: could not be applied (${(e as Error)?.message ?? e})`);
        console.error(`[templates] apply ${id}`, e);
      }
    }
    return res;
  }
}

// ───────────────────────────── Summary ─────────────────────────────

export function summarize(t: Pick<IndicatorTemplate, 'parts'>, parts: ReadonlyMap<string, TemplatePart>): { indicators: number; overlays: number; text: string } {
  let indicators = 0;
  let overlays = 0;
  for (const [id, state] of Object.entries(t.parts)) {
    const p = parts.get(id);
    if (!p || p.kind === 'display') continue;
    const n = partCount(p, state);
    if (p.kind === 'indicators') indicators += n;
    else overlays += n;
  }
  const pl = (n: number, w: string) => `${n} ${w}${n === 1 ? '' : 's'}`;
  return { indicators, overlays, text: `${pl(indicators, 'indicator')} · ${pl(overlays, 'overlay')}` };
}

// ───────────────────────────── Built-in starter templates ─────────────────────────────

export interface BuiltinSpec {
  id: string;
  name: string;
  description: string;
  /** Library indicators (ids from src/indicators/library.ts). */
  indicators: Array<{ indicatorId: string; inputs?: Inputs }>;
  /** Toggle-part id → item ids switched ON (everything else in that part is switched off). */
  on: Partial<Record<BuiltinPart, string[]>>;
  /** Extra values merged onto a part's materialised state. */
  patch?: Partial<Record<BuiltinPart, Record<string, unknown>>>;
}

/** Overlay parts every built-in sets (on-lists default to "nothing on"). */
export const BUILTIN_PARTS = ['views', 'ofSuite', 'mpSuite', 'profilePack', 'flowPack', 'hvnProfile'] as const;
export type BuiltinPart = (typeof BUILTIN_PARTS)[number];

export const BUILTIN_TEMPLATES: readonly BuiltinSpec[] = [
  { id: 'clean', name: 'Clean', description: 'Nothing on: no indicators, overlays or suites; profile off', indicators: [], on: {}, patch: { views: { profile: 'off' } } },
  {
    id: 'orderflow',
    name: 'Order flow',
    description: 'CVD, VWAP, HVN/LVN, Big prints, imbalance zones, Dir POC, HVN Profile (session) — the inputs of the absorption setups',
    indicators: [],
    on: { views: ['cvd', 'vwap', 'nodes'], ofSuite: ['bigPrints', 'imbZones', 'dirPoc'], hvnProfile: ['*'] },
    patch: { views: { profile: 'volume' }, hvnProfile: { timeframe: 'session' } },
  },
  {
    id: 'levels',
    name: 'Levels',
    description: 'Key levels, Open range, Initial balance, Multi VWAP, Untested levels',
    indicators: [],
    on: { mpSuite: ['levels', 'or', 'ib', 'vwap'], profilePack: ['untested'] },
  },
  {
    id: 'trend',
    name: 'Trend',
    description: 'EMA 20/50/200, Supertrend, ADX pane',
    indicators: [
      { indicatorId: 'ema', inputs: { length: 20 } },
      { indicatorId: 'ema', inputs: { length: 50 } },
      { indicatorId: 'ema', inputs: { length: 200 } },
      { indicatorId: 'supertrend' },
      { indicatorId: 'adx' },
    ],
    on: {},
  },
  {
    id: 'smc',
    name: 'SMC',
    description: 'Structure (BOS/CHoCH), Equal H/L, FVG-like imbalance zones, Session VP',
    indicators: [],
    on: { mpSuite: ['structure', 'eq'], ofSuite: ['imbZones'], profilePack: ['svp'] },
  },
  {
    id: 'scalper',
    name: 'Scalper',
    description: 'VWAP trend, Delta analysis pane, Big prints, Pressure',
    indicators: [],
    on: { profilePack: ['vwap'], flowPack: ['delta', 'pressure'], ofSuite: ['bigPrints'] },
  },
];

export const BUILTIN_PREFIX = 'builtin:';

/** A built-in as a full template, built from the current part states (only on/off flags change). */
export function materializeBuiltin(spec: BuiltinSpec, parts: ReadonlyMap<string, TemplatePart>): IndicatorTemplate {
  const out: Record<string, unknown> = {
    indicators: spec.indicators.map((x, i) => ({ id: `${spec.id}${i}`, indicatorId: x.indicatorId, inputs: { ...(x.inputs ?? {}) }, visible: true })),
  };
  for (const id of BUILTIN_PARTS) {
    const p = parts.get(id);
    if (!p?.toggles) continue;
    const st = withOnly(p.get(), p.toggles, spec.on[id] ?? []);
    out[id] = { ...st, ...(spec.patch?.[id] ?? {}) };
  }
  return { version: TEMPLATE_VERSION, id: BUILTIN_PREFIX + spec.id, name: spec.name, createdAt: 0, parts: out, builtin: true };
}

/** Problems with the built-ins against the registry (toggle ids) and the indicator library; [] = all good. */
export function validateBuiltins(parts: ReadonlyMap<string, TemplatePart>, hasIndicator: (id: string) => boolean, specs: readonly BuiltinSpec[] = BUILTIN_TEMPLATES): string[] {
  const errs: string[] = [];
  for (const s of specs) {
    for (const x of s.indicators) if (!hasIndicator(x.indicatorId)) errs.push(`${s.name}: unknown indicator "${x.indicatorId}"`);
    for (const [pid, ids] of Object.entries(s.on)) {
      const p = parts.get(pid);
      if (!p?.toggles) {
        errs.push(`${s.name}: part "${pid}" is not a registered toggle part`);
        continue;
      }
      for (const id of ids ?? []) if (!p.toggles.single && !p.toggles.ids.includes(id)) errs.push(`${s.name}: "${id}" is not an item of ${pid}`);
    }
  }
  return errs;
}

/** User template or built-in by id. */
export function resolveTemplate(id: string | undefined, store: TemplateStore, parts: ReadonlyMap<string, TemplatePart>): IndicatorTemplate | undefined {
  if (!id) return undefined;
  if (id.startsWith(BUILTIN_PREFIX)) {
    const spec = BUILTIN_TEMPLATES.find((b) => BUILTIN_PREFIX + b.id === id);
    return spec && materializeBuiltin(spec, parts);
  }
  return store.get(id);
}

/** Applies the default template (if one is set and still exists); used once on startup. */
export function applyDefaultTemplate(store: TemplateStore, engine: TemplateEngine, parts: ReadonlyMap<string, TemplatePart>): { template: IndicatorTemplate; result: ApplyResult } | undefined {
  const t = resolveTemplate(store.defaultId, store, parts);
  if (!t) return undefined;
  return { template: t, result: engine.apply(t, 'replace') };
}
