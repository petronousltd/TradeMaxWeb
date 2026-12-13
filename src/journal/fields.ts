/**
 * User-defined journal fields: the dashboard's entry form, table columns, filters and exports are built from this
 * list, so every trader can add, rename, reorder or remove the details they record (setup, account, emotion, …).
 * Values live on each entry in `custom[fieldId]`. Persisted in localStorage (trademax.journal.fields.v1).
 */
import type { CustomValue } from './journalStats';

export type FieldType = 'text' | 'longtext' | 'number' | 'select' | 'multi' | 'checkbox' | 'rating' | 'date' | 'url';
export const FIELD_TYPES: Array<{ id: FieldType; label: string }> = [
  { id: 'text', label: 'Text' },
  { id: 'longtext', label: 'Long text' },
  { id: 'number', label: 'Number' },
  { id: 'select', label: 'Dropdown' },
  { id: 'multi', label: 'Multi-select' },
  { id: 'checkbox', label: 'Yes / No' },
  { id: 'rating', label: 'Rating 1–5' },
  { id: 'date', label: 'Date' },
  { id: 'url', label: 'Link' },
];

export interface FieldDef {
  id: string;
  label: string;
  type: FieldType;
  /** Choices for select / multi. */
  options?: string[];
  /** Show as a column in the trades table. */
  inTable?: boolean;
  /** Offer as a filter / analytics breakdown (select, multi, checkbox, rating). */
  groupable?: boolean;
}

export const DEFAULT_FIELDS: FieldDef[] = [
  { id: 'setup', label: 'Setup', type: 'select', options: ['Breakout', 'Pullback', 'Reversal', 'Range', 'News', 'ICC', 'MSNR', 'Other'], inTable: true, groupable: true },
  { id: 'timeframe', label: 'Timeframe', type: 'select', options: ['1m', '5m', '15m', '1H', '4H', '1D'], inTable: false, groupable: true },
  { id: 'emotion', label: 'Emotion', type: 'select', options: ['Calm', 'Confident', 'Fearful', 'Greedy', 'FOMO', 'Revenge', 'Bored'], inTable: false, groupable: true },
  { id: 'followedPlan', label: 'Followed plan', type: 'checkbox', inTable: true, groupable: true },
  { id: 'rating', label: 'Execution rating', type: 'rating', inTable: true, groupable: true },
  { id: 'confluences', label: 'Confluences', type: 'multi', options: ['HTF trend', 'Key level', 'Liquidity sweep', 'FVG', 'Order block', 'Session open', 'Volume'], inTable: false, groupable: true },
  { id: 'lesson', label: 'Lesson learned', type: 'longtext', inTable: false },
];

export const FIELDS_KEY = 'trademax.journal.fields.v1';

/** Clean, de-duplicated field list (unknown types dropped, ids made safe and unique). */
export function sanitizeFields(raw: unknown): FieldDef[] {
  if (!Array.isArray(raw)) return DEFAULT_FIELDS.map((f) => ({ ...f, options: f.options ? [...f.options] : undefined }));
  const used = new Set<string>();
  const out: FieldDef[] = [];
  for (const x of raw) {
    if (!x || typeof x !== 'object') continue;
    const o = x as Partial<FieldDef>;
    const type = FIELD_TYPES.some((t) => t.id === o.type) ? (o.type as FieldType) : undefined;
    const label = typeof o.label === 'string' ? o.label.trim().slice(0, 60) : '';
    if (!type || !label) continue;
    let id = (typeof o.id === 'string' && o.id ? o.id : slug(label)).replace(/[^a-zA-Z0-9_-]/g, '').slice(0, 40) || 'field';
    for (let k = 2; used.has(id); k++) id = `${id.replace(/\d+$/, '')}${k}`;
    used.add(id);
    const options = Array.isArray(o.options) ? [...new Set(o.options.filter((s): s is string => typeof s === 'string').map((s) => s.trim()).filter(Boolean))].slice(0, 100) : undefined;
    out.push({ id, label, type, options: type === 'select' || type === 'multi' ? (options ?? []) : undefined, inTable: !!o.inTable, groupable: o.groupable ?? (type === 'select' || type === 'multi' || type === 'checkbox' || type === 'rating') });
  }
  return out;
}

export function slug(s: string): string {
  return s
    .toLowerCase()
    .replace(/[^a-z0-9]+(.)?/g, (_, c: string | undefined) => (c ? c.toUpperCase() : ''))
    .replace(/^[^a-z]+/, '')
    .slice(0, 40);
}

/** Coerce a raw form / CSV value to the field's type (empty → null). */
export function coerce(f: FieldDef, v: unknown): CustomValue {
  if (v === undefined || v === null || v === '') return null;
  switch (f.type) {
    case 'number': {
      const n = typeof v === 'number' ? v : Number(String(v).replace(/[, ]/g, ''));
      return Number.isFinite(n) ? n : null;
    }
    case 'rating': {
      // Our own CSV export writes ratings as "★★★☆☆".
      const stars = typeof v === 'string' && /^[★☆]+$/.test(v.trim()) ? [...v].filter((c) => c === '★').length : undefined;
      const n = stars ?? Math.round(Number(v));
      return Number.isFinite(n) && n >= 1 && n <= 5 ? n : null;
    }
    case 'checkbox':
      return typeof v === 'boolean' ? v : /^(1|true|yes|y|x|✓)$/i.test(String(v).trim());
    case 'multi':
      return (Array.isArray(v) ? v.map(String) : String(v).split(/[|;,]/))
        .map((s) => s.trim())
        .filter(Boolean);
    default:
      return String(v).slice(0, 5000);
  }
}

/** Display text for a value. */
export function fmtValue(f: FieldDef, v: CustomValue | undefined): string {
  if (v === null || v === undefined || (Array.isArray(v) && !v.length)) return '';
  if (f.type === 'checkbox') return v ? 'Yes' : 'No';
  if (f.type === 'rating') return '★'.repeat(Number(v)) + '☆'.repeat(Math.max(0, 5 - Number(v)));
  if (Array.isArray(v)) return v.join(', ');
  return String(v);
}

/** Group key for analytics (multi → several keys; rating → "★★★"). */
export function groupKey(f: FieldDef, v: CustomValue | undefined): string | string[] | undefined {
  if (v === null || v === undefined) return undefined;
  if (Array.isArray(v)) return v;
  if (f.type === 'checkbox') return v ? 'Yes' : 'No';
  if (f.type === 'rating') return `${v} ★`;
  return String(v);
}
