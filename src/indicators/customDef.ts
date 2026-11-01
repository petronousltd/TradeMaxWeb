/**
 * Custom-indicator definitions shared by the app and the sandbox worker (src/sandbox/sandbox.worker.ts):
 * the Pine-like `ta` namespace, the templates, definition validation and the JSON-formula compiler.
 * Nothing here executes uploaded JavaScript; .js sources are only ever evaluated inside the worker.
 */
import {
  alma,
  atr,
  change,
  cum,
  dmi,
  ema,
  highest,
  hma,
  IndicatorDef,
  InputDef,
  Inputs,
  LevelDef,
  linreg,
  lowest,
  meanDev,
  nz,
  Ohlcv,
  OutputDef,
  percentRank,
  psar,
  rma,
  roc,
  rsi,
  SeriesOut,
  sma,
  sourceOf,
  stdev,
  stoch,
  sum,
  supertrend,
  swma,
  trueRange,
  vwma,
  wma,
} from './library';
import { evalFormula, parseFormula } from './formula';

/** Pine-like helper namespace handed to custom compute functions. */
export const ta = {
  na: NaN,
  nz,
  sma,
  ema,
  rma,
  wma,
  vwma,
  hma,
  alma,
  swma,
  sum,
  stdev,
  dev: meanDev,
  highest,
  lowest,
  change,
  roc,
  cum,
  rsi,
  stoch,
  percentrank: percentRank,
  linreg,
  atr: (bars: Ohlcv, len: number) => atr(bars, len),
  tr: (bars: Ohlcv) => trueRange(bars, true),
  supertrend,
  dmi,
  sar: psar,
  src: (bars: Ohlcv, name: string) => sourceOf(bars, name),
  /** 1 where a crosses above b on this bar, else 0. */
  crossover: (a: number[], b: number[] | number) => a.map((x, i) => (i > 0 && x > at(b, i) && a[i - 1] <= at(b, i - 1) ? 1 : 0)),
  crossunder: (a: number[], b: number[] | number) => a.map((x, i) => (i > 0 && x < at(b, i) && a[i - 1] >= at(b, i - 1) ? 1 : 0)),
  cross: (a: number[], b: number[] | number) => a.map((x, i) => (i > 0 && Math.sign(x - at(b, i)) !== Math.sign(a[i - 1] - at(b, i - 1)) && i > 0 ? 1 : 0)),
  /** Element-wise helpers so formulas stay short. */
  add: (a: number[], b: number[] | number) => a.map((x, i) => x + at(b, i)),
  sub: (a: number[], b: number[] | number) => a.map((x, i) => x - at(b, i)),
  mul: (a: number[], b: number[] | number) => a.map((x, i) => x * at(b, i)),
  div: (a: number[], b: number[] | number) => a.map((x, i) => x / at(b, i)),
  /** Value of `src` shifted back `k` bars (Pine src[k]). */
  shift: (a: number[], k: number) => a.map((_, i) => (i >= k ? a[i - k] : NaN)),
};
function at(b: number[] | number, i: number): number {
  return typeof b === 'number' ? b : b[i];
}

export type CustomKind = 'js' | 'json';

export interface CustomSource {
  /** Registry id, always "custom:<user id>". */
  id: string;
  name: string;
  kind: CustomKind;
  source: string;
  updatedAt: number;
  /** .js only: the validated definition fields, so the indicator is listed without running its code. */
  meta?: CustomMeta;
}

export interface CompileResult {
  def?: IndicatorDef;
  errors: string[];
  /** Error of the pre-save test run on synthetic bars (compileCustom only). */
  testError?: string;
}

export const CUSTOM_TEMPLATE = `// TradeMax custom indicator  (File → save as .js, then Indicators → Upload)
// Custom code runs in an isolated worker (no page, storage, network or desktop bridge); it gets bars and returns numbers.
//
// Return a definition object. bars = { time, open, high, low, close, volume, delta, length }
// (parallel number arrays, oldest first). ta = Pine-like helpers:
//   ta.sma/ema/rma/wma/vwma/hma/alma(src, len), ta.stdev, ta.highest, ta.lowest, ta.sum,
//   ta.change(src, k), ta.roc, ta.rsi, ta.stoch(src, hi, lo, len), ta.atr(bars, len), ta.tr(bars),
//   ta.crossover(a, b), ta.crossunder(a, b), ta.shift(a, k), ta.add/sub/mul/div(a, b), ta.src(bars, 'hl2'), ta.nz, ta.na
// Every output must be an array as long as bars.close, using NaN for "no value".
// Use only bars up to index i to compute value i (no look-ahead).
return {
  id: 'ema_cross',
  name: 'EMA Cross Histogram',
  category: 'Custom',
  placement: 'pane',            // 'overlay' draws on the price chart
  inputs: [
    { key: 'fast', label: 'Fast EMA', type: 'int', default: 9, min: 1, max: 500 },
    { key: 'slow', label: 'Slow EMA', type: 'int', default: 21, min: 1, max: 500 },
  ],
  outputs: [
    { key: 'diff', type: 'histogram', color: '#26a69a', color2: '#ef5350' },
    { key: 'signal', type: 'line', color: '#ffd54f' },
  ],
  levels: [0],
  compute(bars, inputs, ta) {
    const fast = ta.ema(bars.close, inputs.fast);
    const slow = ta.ema(bars.close, inputs.slow);
    const diff = ta.sub(fast, slow);
    return { diff, signal: ta.ema(diff, 5) };
  },
};
`;

export const JSON_TEMPLATE = `{
  "id": "hl_range",
  "name": "High-Low Range SMA",
  "placement": "pane",
  "inputs": [{ "key": "len", "label": "Length", "type": "int", "default": 14, "min": 1, "max": 500 }],
  "outputs": [{ "key": "range", "type": "line", "color": "#00bcd4", "formula": "ta.sma(ta.sub(high, low), len)" }]
}
`;

const ID_RE = /^[A-Za-z_][A-Za-z0-9_\-]{0,63}$/;
const COLOR_FALLBACK = ['#2962FF', '#FF6D00', '#26A69A', '#E91E63', '#7E57C2', '#FFD54F'];
const MAX_CONSECUTIVE_ERRORS = 3;
export { MAX_CONSECUTIVE_ERRORS };

/** Compiles a JSON definition's formulas into a compute function. */
function jsonCompute(raw: Record<string, unknown>, errors: string[]): ((bars: Ohlcv, p: Inputs) => SeriesOut) | undefined {
  const outs = Array.isArray(raw.outputs) ? (raw.outputs as Array<Record<string, unknown>>) : [];
  const inputKeys = (Array.isArray(raw.inputs) ? (raw.inputs as Array<Record<string, unknown>>) : []).map((i) => String(i.key ?? i.id));
  // JSON formulas are parsed by a restricted evaluator (formula.ts), never compiled as code.
  const vars = ['open', 'high', 'low', 'close', 'volume', 'delta', 'hl2', 'hlc3', 'ohlc4', 'bars', ...inputKeys.filter((k) => ID_RE.test(k))];
  const fns: Array<[string, ReturnType<typeof parseFormula>]> = [];
  for (const o of outs) {
    const key = String(o.key ?? o.id);
    if (typeof o.formula !== 'string' || !o.formula.trim()) {
      errors.push(`outputs.${key}: JSON indicators need a "formula" string per output.`);
      continue;
    }
    try {
      fns.push([key, parseFormula(o.formula, vars)]);
    } catch (e) {
      errors.push(`outputs.${key}: formula does not parse — ${(e as Error).message}`);
    }
  }
  if (errors.length) return undefined;
  return (bars, p) => {
    const env: Record<string, unknown> = { open: bars.open, high: bars.high, low: bars.low, close: bars.close, volume: bars.volume, delta: bars.delta, hl2: sourceOf(bars, 'hl2'), hlc3: sourceOf(bars, 'hlc3'), ohlc4: sourceOf(bars, 'ohlc4'), bars };
    for (const k of inputKeys) if (ID_RE.test(k)) env[k] = p[k];
    const out: SeriesOut = {};
    for (const [k, f] of fns) out[k] = evalFormula(f, env, ta as unknown as Record<string, unknown>) as number[];
    return out;
  };
}

/**
 * Validates a raw definition object and converts it to the library's IndicatorDef.
 * The returned compute is wrapped: it checks every output is a numeric array of bars.length.
 */
export function validateCustomDef(raw: unknown, kind: CustomKind = 'js'): CompileResult {
  const errors: string[] = [];
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return { errors: ['The script must return a definition object ({ id, name, placement, outputs, compute }).'] };
  const r = raw as Record<string, unknown>;
  const userId = String(r.id ?? '');
  if (!ID_RE.test(userId)) errors.push('id: required; letters, digits, "_" or "-" (max 64), starting with a letter or "_".');
  if (typeof r.name !== 'string' || !r.name.trim()) errors.push('name: required non-empty string.');
  const placement = r.placement ?? 'pane';
  if (placement !== 'overlay' && placement !== 'pane') errors.push('placement: must be "overlay" or "pane".');
  if (r.category !== undefined && r.category !== 'Custom') errors.push('category: must be "Custom" (or omitted).');

  const inputs: InputDef[] = [];
  if (r.inputs !== undefined && !Array.isArray(r.inputs)) errors.push('inputs: must be an array.');
  for (const [n, raw0] of (Array.isArray(r.inputs) ? r.inputs : []).entries()) {
    const i = raw0 as Record<string, unknown>;
    const key = String(i?.key ?? i?.id ?? '');
    if (!ID_RE.test(key)) {
      errors.push(`inputs[${n}].key: required identifier.`);
      continue;
    }
    if (inputs.some((x) => x.id === key)) errors.push(`inputs[${n}].key: duplicate "${key}".`);
    const type = String(i.type ?? (typeof i.default === 'boolean' ? 'bool' : typeof i.default === 'string' ? 'select' : 'float'));
    if (!['int', 'float', 'bool', 'select', 'source'].includes(type)) {
      errors.push(`inputs.${key}.type: must be int, float, bool, select or source.`);
      continue;
    }
    if ((type === 'int' || type === 'float') && (typeof i.default !== 'number' || !Number.isFinite(i.default))) errors.push(`inputs.${key}.default: must be a finite number.`);
    if (type === 'bool' && typeof i.default !== 'boolean') errors.push(`inputs.${key}.default: must be true/false.`);
    const options = type === 'source' ? ['close', 'open', 'high', 'low', 'hl2', 'hlc3', 'ohlc4', 'hlcc4'] : Array.isArray(i.options) ? i.options.map(String) : undefined;
    if (type === 'select' && (!options?.length || !options.includes(String(i.default)))) errors.push(`inputs.${key}: select needs "options" containing the default.`);
    inputs.push({
      id: key,
      label: typeof i.label === 'string' ? i.label : key,
      type: type as InputDef['type'],
      default: (i.default ?? (type === 'source' ? 'close' : 0)) as InputDef['default'],
      min: typeof i.min === 'number' ? i.min : undefined,
      max: typeof i.max === 'number' ? i.max : undefined,
      step: typeof i.step === 'number' ? i.step : type === 'int' ? 1 : undefined,
      options,
    });
  }

  const outputs: OutputDef[] = [];
  if (!Array.isArray(r.outputs) || r.outputs.length === 0) errors.push('outputs: at least one output is required.');
  const bands: string[] = [];
  for (const [n, raw0] of (Array.isArray(r.outputs) ? r.outputs : []).entries()) {
    const o = raw0 as Record<string, unknown>;
    const key = String(o?.key ?? o?.id ?? '');
    if (!ID_RE.test(key)) {
      errors.push(`outputs[${n}].key: required identifier.`);
      continue;
    }
    if (outputs.some((x) => x.id === key)) errors.push(`outputs[${n}].key: duplicate "${key}".`);
    const type = String(o.type ?? 'line');
    if (!['line', 'histogram', 'band', 'dots'].includes(type)) errors.push(`outputs.${key}.type: must be line, histogram, band or dots.`);
    const color = typeof o.color === 'string' && o.color ? o.color : COLOR_FALLBACK[n % COLOR_FALLBACK.length];
    const width = typeof o.width === 'number' ? Math.max(1, Math.min(6, o.width)) : 1;
    if (type === 'histogram') outputs.push({ id: key, title: String(o.title ?? key), kind: 'histogram', color, color2: typeof o.color2 === 'string' ? o.color2 : '#EF5350', colorMode: o.color2 ? 'sign' : 'single' });
    else if (type === 'dots') outputs.push({ id: key, title: String(o.title ?? key), kind: 'dots', color, width: Math.max(2, width) });
    else {
      outputs.push({ id: key, title: String(o.title ?? key), kind: 'line', color, width });
      if (type === 'band') bands.push(key);
    }
  }

  const levels: LevelDef[] = [];
  if (r.levels !== undefined && !Array.isArray(r.levels)) errors.push('levels: must be an array of numbers or { value, color }.');
  for (const l of Array.isArray(r.levels) ? r.levels : []) {
    const v = typeof l === 'number' ? l : Number((l as Record<string, unknown>)?.value);
    if (!Number.isFinite(v)) errors.push('levels: each level must be a number or { value: number }.');
    else levels.push({ value: v, color: typeof l === 'object' && typeof (l as Record<string, unknown>).color === 'string' ? String((l as Record<string, unknown>).color) : '#787B86', dash: true });
  }

  let compute: ((bars: Ohlcv, p: Inputs) => SeriesOut) | undefined;
  if (kind === 'json') compute = jsonCompute(r, errors);
  else if (typeof r.compute !== 'function') errors.push('compute: required function compute(bars, inputs, ta) returning { outputKey: number[] }.');
  else {
    const user = r.compute as (bars: unknown, inputs: Inputs, t: typeof ta) => unknown;
    compute = (bars, p) => user({ ...bars, length: bars.close.length }, p, ta) as SeriesOut;
  }
  if (errors.length || !compute) return { errors };

  const keys = outputs.map((o) => o.id);
  const inner = compute;
  const def: IndicatorDef = {
    id: `custom:${userId}`,
    name: String(r.name),
    short: typeof r.short === 'string' ? r.short : String(r.name).slice(0, 16),
    category: 'Custom',
    placement: placement as 'overlay' | 'pane',
    doc: typeof r.description === 'string' ? r.description : 'User-uploaded indicator.',
    inputs,
    outputs,
    levels,
    fills: bands.length >= 2 ? [{ a: bands[0], b: bands[1], color: 'rgba(41,98,255,0.08)' }] : undefined,
    compute: (bars, p) => {
      const out = inner(bars, p);
      if (!out || typeof out !== 'object') throw new Error('compute() must return an object { outputKey: number[] }.');
      const n = bars.close.length;
      const res: SeriesOut = {};
      for (const k of keys) {
        const s = (out as Record<string, unknown>)[k];
        if (s === undefined) throw new Error(`compute() did not return output "${k}".`);
        if (!Array.isArray(s) && !(ArrayBuffer.isView(s) && !(s instanceof DataView))) throw new Error(`Output "${k}" must be an array.`);
        const arr = Array.from(s as ArrayLike<unknown>, (x) => (typeof x === 'number' ? x : x === null || x === undefined ? NaN : Number(x)));
        if (arr.length !== n) throw new Error(`Output "${k}" has length ${arr.length}; it must equal the number of bars (${n}).`);
        res[k] = arr;
      }
      return res;
    },
  };
  return { def, errors: [] };
}

/** Parses a JSON definition (formulas, no code) into a validated definition. Never throws. */
export function compileJson(source: string): CompileResult {
  let raw: unknown;
  try {
    raw = JSON.parse(source);
  } catch (e) {
    return { errors: [`JSON parse error: ${(e as Error).message}`] };
  }
  try {
    return validateCustomDef(raw, 'json');
  } catch (e) {
    return { errors: [`Validation error: ${(e as Error).message}`] };
  }
}

/**
 * The definition fields of a .js indicator without its compute function, as the sandbox worker reports
 * them (structured-clone safe). The app re-validates them with validateCustomDef before using them.
 */
export type CustomMeta = Record<string, unknown>;

/** Strips functions (and anything JSON cannot carry) from a raw definition object. */
export function metaOf(raw: unknown): CustomMeta {
  return JSON.parse(JSON.stringify(raw, (_k, v) => (typeof v === 'function' ? undefined : v))) as CustomMeta;
}

/** Runs a compiled definition on a small synthetic series to catch runtime errors before saving. */
export function testCustom(def: IndicatorDef): string | undefined {
  const bars = syntheticBars();
  const p0: Inputs = {};
  for (const i of def.inputs) p0[i.id] = i.default;
  try {
    def.compute(bars, p0);
    return undefined;
  } catch (e) {
    return (e as Error).message;
  }
}

/** 300 deterministic bars used for the pre-save test run. */
export function syntheticBars(): Ohlcv {
  const n = 300;
  const close: number[] = [];
  let p = 100;
  for (let i = 0; i < n; i++) {
    p += Math.sin(i / 7) + Math.cos(i / 3) * 0.5;
    close.push(p);
  }
  const bars: Ohlcv = {
    time: close.map((_, i) => i * 60_000),
    open: close.map((c, i) => (i ? close[i - 1] : c)),
    high: close.map((c) => c + 0.8),
    low: close.map((c) => c - 0.8),
    close,
    volume: close.map((_, i) => 100 + (i % 17) * 10),
    delta: close.map((_, i) => ((i % 9) - 4) * 5),
  };
  return bars;
}
