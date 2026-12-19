/**
 * The Report tab's ⚙ Inputs: every strategy's adjustable inputs, edited in the SAME saved settings its own window
 * (and the chart, scanners and alerts) uses — so the Report always backtests the original strategy with exactly the
 * settings the chart draws, and a change made here shows on the chart too (the window is told to reload).
 *
 * Two kinds of source:
 *  - a window's store: localStorage `key`, the params under `path` ('' = the stored object itself, 'p' = its `p`);
 *  - an Indicator-settings section (`section`: the tool's deep values, shared with Indicators → Indicator settings).
 */
import { resetSettingsSection, setSettingsValue, settingsSection } from '../ui/indicatorSettings';
import { settingsChanged } from '../ui/settingsBus';
import { BASE_INPUTS } from './strategyInputsBase';
import { MORE_INPUTS_A } from './strategyInputsMoreA';
import { MORE_INPUTS_B } from './strategyInputsMoreB';
import { SPIKE_INPUTS } from './strategyInputsSpike';
import { BOE_INPUTS } from './strategyInputsBoe';
import { CRTLOC_INPUTS } from './strategyInputsCrtLoc';
import { TRADMAX_INPUTS } from './strategiesTradmax';
import { CRTPRO_INPUTS } from './strategyInputsCrtPro';
import { STAT_INPUTS } from './strategiesStat';
import { CDXMSNR_INPUTS } from './strategiesCdxMsnr';
import { APA_INPUTS } from './strategiesApa';
import { MODELS_INPUTS } from './strategiesModels';
import { EBP_INPUTS } from './strategiesEbp';

export type InputField =
  | { k: string; label: string; type: 'num'; min?: number; max?: number; step?: number; hint?: string }
  | { k: string; label: string; type: 'bool'; hint?: string }
  | { k: string; label: string; type: 'select'; opts: Array<[string | number, string]>; hint?: string };

export interface StoreGroup {
  /** Heading shown above the fields. */
  title: string;
  key: string;
  /** Where the params sit in the stored JSON: '' = top level, 'p' = stored.p (one level only). */
  path: string;
  /** The values the strategy uses when nothing is saved (the same defaults its loader merges). */
  defaults: () => Record<string, unknown>;
  fields: InputField[];
}
export interface SectionGroup {
  /** Indicator-settings section id (src/ui/indicatorSettings.ts SECTIONS). */
  section: string;
}
export interface StrategyInputs {
  /** Report strategy id. */
  id: string;
  groups: Array<StoreGroup | SectionGroup>;
  /** Optional one-line note (e.g. what the strategy reads that is not editable here). */
  note?: string;
}

export const STRATEGY_INPUTS: StrategyInputs[] = [...BASE_INPUTS, ...MORE_INPUTS_A, ...MORE_INPUTS_B, ...SPIKE_INPUTS, ...BOE_INPUTS, ...CRTLOC_INPUTS, ...TRADMAX_INPUTS, ...CRTPRO_INPUTS, ...STAT_INPUTS, ...CDXMSNR_INPUTS, ...APA_INPUTS, ...MODELS_INPUTS, ...EBP_INPUTS];
export const inputsOf = (id: string): StrategyInputs | undefined => STRATEGY_INPUTS.find((x) => x.id === id);

const readJson = (key: string): Record<string, unknown> => {
  try {
    const v = JSON.parse(localStorage.getItem(key) ?? '{}') as unknown;
    return v && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, unknown>) : {};
  } catch {
    return {};
  }
};
const at = (o: Record<string, unknown>, path: string): Record<string, unknown> => {
  if (!path) return o;
  const v = o[path];
  return v && typeof v === 'object' ? (v as Record<string, unknown>) : {};
};

/** A field's value now (saved, else default). */
export function inputValue(g: StoreGroup, k: string): unknown {
  const v = at(readJson(g.key), g.path)[k];
  return v !== undefined ? v : g.defaults()[k];
}
/** Save one field (keeps everything else in the store) and tell the strategy's window to reload. */
export function setInputValue(g: StoreGroup, k: string, v: unknown): void {
  const all = readJson(g.key);
  if (g.path) all[g.path] = { ...at(all, g.path), [k]: v };
  else all[k] = v;
  try {
    localStorage.setItem(g.key, JSON.stringify(all));
  } catch {
    return;
  }
  settingsChanged(g.key);
}
/** Back to the defaults for this group's fields only (other stored values, e.g. colours, are kept). */
export function resetInputGroup(g: StoreGroup): void {
  const all = readJson(g.key);
  const tgt = g.path ? { ...at(all, g.path) } : all;
  for (const f of g.fields) delete tgt[f.k];
  if (g.path) all[g.path] = tgt;
  try {
    localStorage.setItem(g.key, JSON.stringify(all));
  } catch {
    return;
  }
  settingsChanged(g.key);
}
/** Is the field changed from its default? */
export const inputChanged = (g: StoreGroup, k: string): boolean => {
  const v = at(readJson(g.key), g.path)[k];
  return v !== undefined && JSON.stringify(v) !== JSON.stringify(g.defaults()[k]);
};

export { resetSettingsSection, setSettingsValue, settingsSection };
export const isSection = (g: StoreGroup | SectionGroup): g is SectionGroup => 'section' in g;
