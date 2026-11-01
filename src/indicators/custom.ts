/**
 * User-uploaded ("Custom") indicators.
 *
 * Two formats:
 *  - .js  — a script that RETURNS (or `export default`s / assigns to `module.exports`) a definition object:
 *             { id, name, category: 'Custom', placement: 'overlay' | 'pane',
 *               inputs:  [{ key, label, type: 'int'|'float'|'bool'|'select'|'source', default, min, max, options }],
 *               outputs: [{ key, type: 'line'|'histogram'|'band'|'dots', color, color2?, width? }],
 *               levels?: number[] | [{ value, color }],
 *               compute(bars, inputs, ta) => ({ [outputKey]: number[] }) }
 *           `bars` = { time, open, high, low, close, volume, delta, length } (parallel arrays),
 *           `ta`   = the library helpers (customDef.ts, Pine-like).
 *  - .json — the same shape without code; each output carries a `formula` expression evaluated with
 *           open/high/low/close/volume/delta/hl2/hlc3/ohlc4, every input by key, and `ta` in scope,
 *           e.g. "ta.ema(close, fast).map((x, i) => x - ta.ema(close, slow)[i])".
 *
 * SECURITY: .js sources never run on the page. Each one gets its own sandbox worker
 * (src/sandbox/sandbox.worker.ts: no DOM, no preload bridge, no storage or network). The page only keeps
 * the validated definition fields (`meta`) and asks the worker for results: compute() returns the last
 * result for those inputs (NaN until the first one arrives), posts the bars when they changed, and
 * reports through onResult() so the chart redraws. A worker that exceeds its time budget is stopped
 * and the indicator is disabled with that reason. JSON formulas run on the page through the restricted
 * evaluator in formula.ts (no code execution).
 */
import { SANDBOX_BUDGET, SandboxClient, SandboxStopped } from '../sandbox/client';
import type { WireBars } from '../sandbox/protocol';
import { compileJson, CompileResult, CustomKind, CustomMeta, CustomSource, testCustom, validateCustomDef } from './customDef';
import type { IndicatorDef, Inputs, Ohlcv, SeriesOut } from './library';

export {
  CUSTOM_TEMPLATE,
  JSON_TEMPLATE,
  MAX_CONSECUTIVE_ERRORS,
  ta,
  testCustom,
  validateCustomDef,
  type CompileResult,
  type CustomKind,
  type CustomMeta,
  type CustomSource,
} from './customDef';

/** A .js indicator definition whose compute runs in a sandbox worker. */
export interface SandboxedDef extends IndicatorDef {
  /** Fresh result straight from the worker (tests, one-off callers). */
  computeAsync(bars: Ohlcv, inputs: Inputs): Promise<SeriesOut>;
  readonly runner: JsIndicatorRunner;
}

export interface CustomCompileResult extends CompileResult {
  /** Stops the sandbox worker of a result that is not kept (editor "Test"). */
  dispose(): void;
}

interface Entry {
  /** Signature of the bars `out` (or `error`) belongs to. */
  sig?: string;
  out?: SeriesOut;
  time?: number[];
  error?: string;
  inFlight?: Promise<void>;
  aligned?: { sig: string; out: SeriesOut };
}

const MAX_ENTRIES = 16;

function sigOf(b: Ohlcv): string {
  const n = b.close.length;
  const i = n - 1;
  return n ? `${n}|${b.time[0]}|${b.time[i]}|${b.open[i]}|${b.high[i]}|${b.low[i]}|${b.close[i]}|${b.volume[i]}|${b.delta[i]}` : '0';
}

function toWire(b: Ohlcv): WireBars {
  return {
    time: Float64Array.from(b.time),
    open: Float64Array.from(b.open),
    high: Float64Array.from(b.high),
    low: Float64Array.from(b.low),
    close: Float64Array.from(b.close),
    volume: Float64Array.from(b.volume),
    delta: Float64Array.from(b.delta),
  };
}

/** Owns the sandbox worker of one .js indicator source and caches its results per input set. */
export class JsIndicatorRunner {
  readonly client: SandboxClient;
  /** Output keys, known once the definition is validated. */
  keys: string[] = [];
  /** Called after every sandboxed compute (result or error), and when the worker is stopped. */
  onResult?: () => void;
  private initP?: Promise<{ meta?: CustomMeta; errors: string[]; testError?: string }>;
  private entries = new Map<string, Entry>();

  constructor(
    private readonly source: string,
    label = 'Custom indicator',
    private readonly budget = SANDBOX_BUDGET,
  ) {
    this.client = new SandboxClient(label);
    this.client.onStopped(() => this.onResult?.());
  }

  /** Evaluates + validates + test-runs the source in the worker (once). */
  init(): Promise<{ meta?: CustomMeta; errors: string[]; testError?: string }> {
    return (this.initP ??= this.client.call('indicator.init', { source: this.source }, this.budget.init).catch((e: Error) => ({ errors: [e.message] })));
  }

  async computeAsync(bars: Ohlcv, inputs: Inputs): Promise<SeriesOut> {
    const r = await this.init();
    if (r.errors.length) throw new SandboxStopped(r.errors.join('\n'));
    const n = bars.close.length;
    const wire = toWire(bars);
    const { out } = await this.client.call('indicator.compute', { bars: wire, inputs }, this.budget.compute, Object.values(wire).map((x) => x.buffer));
    const res: SeriesOut = {};
    for (const k of this.keys) {
      const s = out?.[k];
      if (!(s instanceof Float64Array) || s.length !== n) throw new Error(`Output "${k}" is missing or has the wrong length.`);
      res[k] = Array.from(s);
    }
    return res;
  }

  /**
   * Synchronous view for the chart: the last result for these inputs, re-indexed onto `bars`
   * (NaN until the first result). Starts a recompute when the bars changed since that result.
   * Throws the last compute error, and a fatal SandboxStopped once the worker was stopped.
   */
  compute(bars: Ohlcv, inputs: Inputs): SeriesOut {
    if (this.client.dead) throw new SandboxStopped(this.client.dead);
    const key = JSON.stringify(inputs);
    let e = this.entries.get(key);
    if (!e) {
      e = {};
      this.entries.set(key, e);
      if (this.entries.size > MAX_ENTRIES) this.entries.delete(this.entries.keys().next().value!);
    }
    const sig = sigOf(bars);
    if (sig !== e.sig && !e.inFlight) this.refresh(e, bars, inputs, sig);
    if (e.error) throw new Error(e.error);
    return this.aligned(e, bars, sig);
  }

  /** Resolves when no compute is in flight. */
  async idle(): Promise<void> {
    await this.initP;
    for (;;) {
      const busy = [...this.entries.values()].map((e) => e.inFlight).filter(Boolean);
      if (!busy.length) return;
      await Promise.all(busy);
    }
  }

  dispose(): void {
    this.client.dispose();
    this.entries.clear();
  }

  private refresh(e: Entry, bars: Ohlcv, inputs: Inputs, sig: string): void {
    const time = bars.time.slice();
    e.inFlight = this.computeAsync(bars, inputs)
      .then(
        (out) => {
          e.out = out;
          e.time = time;
          e.error = undefined;
        },
        (err: Error) => {
          if (!this.client.dead) e.error = err.message; // a stopped worker throws from compute() itself
        },
      )
      .finally(() => {
        e.sig = sig;
        e.inFlight = undefined;
        e.aligned = undefined;
        this.onResult?.();
      });
  }

  private aligned(e: Entry, bars: Ohlcv, sig: string): SeriesOut {
    const n = bars.close.length;
    if (e.out && e.sig === sig) return e.out;
    if (e.aligned?.sig === sig) return e.aligned.out;
    const res: SeriesOut = {};
    const old = e.time ?? [];
    // The result may predate a ring-buffer shift or new bars: index it by bar time.
    const shift = old.length ? Math.max(0, old.indexOf(bars.time[0])) : 0;
    for (const k of this.keys) {
      const src = e.out?.[k];
      const arr = new Array<number>(n);
      for (let i = 0; i < n; i++) arr[i] = src && i + shift < src.length ? src[i + shift] : NaN;
      res[k] = arr;
    }
    e.aligned = { sig, out: res };
    return res;
  }
}

/**
 * Builds the page-side definition from worker-reported fields. The fields are validated again here
 * (the worker's word is not trusted), and compute is routed to the runner.
 */
function sandboxedDef(meta: CustomMeta, runner: JsIndicatorRunner): CompileResult {
  const r = validateCustomDef({ ...meta, compute() {} }, 'js');
  if (!r.def) return r;
  runner.keys = r.def.outputs.map((o) => o.id);
  runner.client.label = r.def.name;
  const def: SandboxedDef = {
    ...r.def,
    compute: (bars, p) => runner.compute(bars, p),
    computeAsync: (bars, p) => runner.computeAsync(bars, p),
    runner,
  };
  return { def, errors: [] };
}

/**
 * Parses source text into a validated definition. .js sources are evaluated, validated and test-run on
 * 300 synthetic bars inside a new sandbox worker; JSON is parsed here. Never throws.
 */
export async function compileCustom(source: string, kind: CustomKind, budget = SANDBOX_BUDGET): Promise<CustomCompileResult> {
  if (kind === 'json') {
    const r = compileJson(source);
    return { ...r, testError: r.def ? testCustom(r.def) : undefined, dispose: () => undefined };
  }
  const runner = new JsIndicatorRunner(source, 'Custom indicator', budget);
  const dispose = () => runner.dispose();
  const init = await runner.init();
  if (!init.meta || init.errors.length) {
    dispose();
    return { errors: init.errors.length ? init.errors : ['The script did not produce a definition.'], dispose };
  }
  const r = sandboxedDef(init.meta, runner);
  if (!r.def) dispose();
  return { ...r, testError: init.testError, dispose };
}

const STORE_KEY = 'trademax.indicators.custom.v1';

/** Persistent store of uploaded indicator sources (source text + validated fields in localStorage). */
export class CustomRegistry {
  /** Settles once sources stored without `meta` (saved by older versions) were compiled in their workers. */
  readonly ready: Promise<void>;
  private items: CustomSource[] = [];
  private compiled = new Map<string, CompileResult>();
  private runners = new Map<string, JsIndicatorRunner>();
  private readonly resultCbs: Array<(indicatorId: string) => void> = [];

  constructor(
    private readonly storage?: Pick<Storage, 'getItem' | 'setItem'>,
    private readonly budget = SANDBOX_BUDGET,
  ) {
    try {
      const raw = storage?.getItem(STORE_KEY);
      const arr = raw ? (JSON.parse(raw) as CustomSource[]) : [];
      if (Array.isArray(arr)) this.items = arr.filter((x) => x && typeof x.source === 'string' && typeof x.id === 'string');
    } catch {
      this.items = [];
    }
    const legacy = this.items.filter((x) => x.kind === 'js' && !x.meta);
    this.ready = Promise.all(legacy.map((x) => this.upgrade(x))).then(() => undefined);
  }

  /** `cb(indicatorId)` after a sandboxed compute finished: cached chart values are stale, redraw. */
  onResult(cb: (indicatorId: string) => void): void {
    this.resultCbs.push(cb);
  }

  list(): readonly CustomSource[] {
    return this.items;
  }

  get(id: string): CustomSource | undefined {
    return this.items.find((x) => x.id === id);
  }

  /** Compiled definition (cached); undefined if it does not compile (or is still loading). */
  def(id: string): IndicatorDef | undefined {
    return this.result(id)?.def;
  }

  /** undefined while a source saved by an older version is still being compiled in its worker. */
  result(id: string): CompileResult | undefined {
    const it = this.get(id);
    if (!it) return undefined;
    let r = this.compiled.get(id);
    if (!r) {
      if (it.kind === 'json') r = compileJson(it.source);
      else if (it.meta) r = sandboxedDef(it.meta, this.runnerFor(it));
      else return undefined;
      if (r.def && r.def.id !== id) r = { errors: [`Stored definition id "${r.def.id}" does not match "${id}".`] };
      this.compiled.set(id, r);
    }
    return r;
  }

  defs(): IndicatorDef[] {
    return this.items.map((x) => this.def(x.id)).filter((d): d is IndicatorDef => !!d);
  }

  /**
   * Validates, test-runs and stores a source. `replaceId` keeps the registry id when editing.
   * Returns the compile result; nothing is stored when it has errors.
   */
  async save(source: string, kind: CustomKind, replaceId?: string): Promise<CompileResult> {
    const r = await compileCustom(source, kind, this.budget);
    if (!r.def) return r;
    if (r.testError) {
      r.dispose();
      return { errors: [`Test run failed: ${r.testError}`] };
    }
    const id = r.def.id;
    if (replaceId && replaceId !== id) this.drop(replaceId);
    const runner = kind === 'js' ? (r.def as SandboxedDef).runner : undefined;
    const item: CustomSource = { id, name: r.def.name, kind, source, updatedAt: Date.now(), meta: runner ? (await runner.init()).meta : undefined };
    const at = this.items.findIndex((x) => x.id === id);
    if (at >= 0) this.items[at] = item;
    else this.items.push(item);
    this.runners.get(id)?.dispose();
    this.runners.delete(id);
    if (runner) this.adopt(id, runner);
    this.compiled.set(id, { def: r.def, errors: [] });
    this.persist();
    return { def: r.def, errors: [] };
  }

  remove(id: string): void {
    this.drop(id);
    this.persist();
  }

  /** Resolves when no stored source is compiling and no sandboxed compute is in flight. */
  async idle(): Promise<void> {
    await this.ready;
    await Promise.all([...this.runners.values()].map((r) => r.idle()));
  }

  private drop(id: string): void {
    this.items = this.items.filter((x) => x.id !== id);
    this.compiled.delete(id);
    this.runners.get(id)?.dispose();
    this.runners.delete(id);
  }

  private runnerFor(it: CustomSource): JsIndicatorRunner {
    let r = this.runners.get(it.id);
    if (!r) {
      r = new JsIndicatorRunner(it.source, it.name, this.budget);
      this.adopt(it.id, r);
    }
    return r;
  }

  private adopt(id: string, r: JsIndicatorRunner): void {
    r.onResult = () => {
      for (const cb of this.resultCbs) cb(id);
    };
    this.runners.set(id, r);
  }

  /** Compiles a source stored without `meta` and stores the fields, so later starts need no worker round trip. */
  private async upgrade(it: CustomSource): Promise<void> {
    const r = await compileCustom(it.source, 'js', this.budget);
    if (!r.def || r.def.id !== it.id) {
      r.dispose();
      this.compiled.set(it.id, r.def ? { errors: [`Stored definition id "${r.def.id}" does not match "${it.id}".`] } : r);
      return;
    }
    const runner = (r.def as SandboxedDef).runner;
    it.meta = (await runner.init()).meta;
    this.adopt(it.id, runner);
    this.compiled.set(it.id, { def: r.def, errors: [] });
    this.persist();
  }

  private persist(): void {
    try {
      this.storage?.setItem(STORE_KEY, JSON.stringify(this.items));
    } catch {
      /* storage full / unavailable */
    }
  }
}
