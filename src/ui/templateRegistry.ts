/**
 * Indicator-template parts registry (DOM-free).
 *
 * Every module that owns chart indicator state (library indicators, the built-in overlay checkboxes, the
 * suites and packs) registers one "part" here with a tiny get/apply API, so the template system
 * (src/ui/templates.ts) never imports the modules themselves:
 *
 *   registerTemplatePart('mpSuite', { label: 'Levels/flow/risk suite', kind: 'overlays',
 *     get: () => handle.getState(), apply: (s) => handle.applyState(s), toggles: { ids: [...], flag: 'on' } });
 *
 * `apply(state)` always receives a FULL state (replace semantics). Merge mode is resolved here, before
 * apply: toggle-style parts merge generically through `toggles`, other parts may provide `merge`, and
 * parts with neither (e.g. chart display) are left unchanged by a merge.
 */

export type ApplyMode = 'replace' | 'merge';

/** Describes the on/off items of a toggle-style state. */
export interface TemplateToggles {
  /** Item ids (keys of the state object), e.g. ['bigPrints', 'imbZones']. Ignored when `single`. */
  ids: readonly string[];
  /** Key of the on/off flag inside each item; undefined = the item value itself is the boolean. */
  flag?: string;
  /** The whole state is ONE item whose flag sits on the root (e.g. HVN profile `{ enabled, ... }`). */
  single?: boolean;
}

export interface TemplatePart {
  /** Human label (shown in notes and summaries). */
  label: string;
  /** How the part counts in a template summary ("6 indicators · 4 overlays"); display parts do not count. */
  kind: 'indicators' | 'overlays' | 'display';
  /** Current state, JSON-serialisable (a deep copy, never a live reference). */
  get(): unknown;
  /** Replaces the part's state (in-memory settings, ribbon toggles, open popovers, persistence, redraw). Returns notes. */
  apply(state: unknown): string[] | void;
  /** Number of active items in a state (defaults to the toggles count). */
  count?(state: unknown): number;
  /** Toggle-style parts: enables generic merge, counting and built-in templates. */
  toggles?: TemplateToggles;
  /** Custom merge (current ⊕ incoming → full state). */
  merge?(current: unknown, incoming: unknown): unknown;
}

const parts = new Map<string, TemplatePart>();

export function registerTemplatePart(id: string, part: TemplatePart): void {
  parts.set(id, part);
}

export function unregisterTemplatePart(id: string): void {
  parts.delete(id);
}

/** Registered parts, in registration order. */
export function templateParts(): ReadonlyMap<string, TemplatePart> {
  return parts;
}

// ───────────────────────────── Helpers for toggle-style states ─────────────────────────────

export function isObj(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

export function clone<T>(v: T): T {
  return v === undefined ? v : (JSON.parse(JSON.stringify(v)) as T);
}

/** Is item `id` on in `state`? */
export function isOn(state: unknown, t: TemplateToggles, id?: string): boolean {
  if (!isObj(state)) return false;
  if (t.single) return !!state[t.flag ?? 'enabled'];
  const item = state[id ?? ''];
  return t.flag ? isObj(item) && !!item[t.flag] : item === true;
}

/** Ids that are on in `state`. */
export function onIds(state: unknown, t: TemplateToggles): string[] {
  if (t.single) return isOn(state, t) ? ['*'] : [];
  return t.ids.filter((id) => isOn(state, t, id));
}

export function countOn(state: unknown, t: TemplateToggles): number {
  return onIds(state, t).length;
}

/** Copy of `state` with exactly `ids` on (everything else off); item settings are kept. */
export function withOnly(state: unknown, t: TemplateToggles, ids: readonly string[]): Record<string, unknown> {
  const out = isObj(state) ? clone(state) : {};
  if (t.single) {
    out[t.flag ?? 'enabled'] = ids.length > 0;
    return out;
  }
  for (const id of t.ids) {
    const on = ids.includes(id);
    if (t.flag) {
      const item = isObj(out[id]) ? (out[id] as Record<string, unknown>) : {};
      item[t.flag] = on;
      out[id] = item;
    } else out[id] = on;
  }
  return out;
}

/**
 * Merge for toggle-style states: items that are on in `incoming` are taken from it (with their settings),
 * everything else (other items, shared colours/flags) stays as in `current`.
 */
export function mergeToggles(current: unknown, incoming: unknown, t: TemplateToggles): Record<string, unknown> {
  const out = isObj(current) ? clone(current) : {};
  if (!isObj(incoming)) return out;
  if (t.single) return isOn(incoming, t) ? clone(incoming) : out;
  for (const id of t.ids) if (isOn(incoming, t, id)) out[id] = clone(incoming[id]);
  return out;
}

/** State to hand to `part.apply` for a mode; undefined = leave the part unchanged. */
export function resolveState(part: TemplatePart, incoming: unknown, mode: ApplyMode): unknown {
  if (mode === 'replace') return clone(incoming);
  if (part.toggles) return mergeToggles(part.get(), incoming, part.toggles);
  if (part.merge) return part.merge(part.get(), clone(incoming));
  return undefined;
}

/** Active-item count of a state for summaries. */
export function partCount(part: TemplatePart, state: unknown): number {
  if (part.count) return part.count(state);
  if (part.toggles) return countOn(state, part.toggles);
  return 0;
}

