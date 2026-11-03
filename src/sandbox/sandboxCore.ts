/**
 * Request handler of the sandbox worker (src/sandbox/sandbox.worker.ts): evaluates user-supplied
 * JavaScript (custom .js indicators, plugins) and runs it on data sent by the app.
 *
 * Isolation comes from the worker itself: no DOM, no `window`, no preload bridge (`trademaxDesktop`),
 * no access to the app's localStorage. `lockdown()` additionally removes the worker's own network,
 * storage, messaging and code-compiling globals before any user code runs, so uploaded code can only
 * compute on what it is given and return numbers / overlay commands.
 */
import { metaOf, ta, testCustom, validateCustomDef } from '../indicators/customDef';
import type { IndicatorDef, Inputs, Ohlcv } from '../indicators/library';
import type { PluginEvent, PluginOp, PluginState, SandboxReply, SandboxRequest, SandboxRequests, WireBars } from './protocol';

/** Captured before lockdown() removes the global constructors. */
const compile = Function;

/** Globals deleted from the worker scope (and its prototype chain) before user code runs. */
export const LOCKED_GLOBALS = [
  // network
  'fetch',
  'XMLHttpRequest',
  'WebSocket',
  'WebSocketStream',
  'EventSource',
  'WebTransport',
  'Request',
  'Response',
  'Headers',
  'importScripts',
  'navigator',
  // storage
  'indexedDB',
  'caches',
  'localStorage',
  'sessionStorage',
  'FileReaderSync',
  // spawning / messaging (replies go through a reference captured at startup)
  'Worker',
  'SharedWorker',
  'BroadcastChannel',
  'MessageChannel',
  'postMessage',
  'close',
  'addEventListener',
  'removeEventListener',
  'dispatchEvent',
  'onmessage',
  'onmessageerror',
  // compiling new code at runtime
  'eval',
  'Function',
  'WebAssembly',
] as const;

const DYNAMIC_IMPORT = /\bimport\s*(\(|\.\s*meta\b)/;
/** Block, line and HTML-like (Annex B) comments — all legal between `import` and `(` / `.` (`.` stops at any line terminator). */
const COMMENTS = /\/\*[\s\S]*?\*\/|\/\/.*|<!--.*/g;
/** `import` followed, after any whitespace / comments, by `(` or `.` (`important` etc. stay allowed). */
const IMPORT_TOKEN = /\bimport\b(?:\s|\/\*[\s\S]*?\*\/|\/\/.*|<!--.*)*[(.]/;
const MAX_OPS = 5000;

/** Removes LOCKED_GLOBALS from `scope` and blocks the Function constructors reachable from any function. */
export function lockdown(scope: object): void {
  // Taken before `Function` itself is removed below.
  const protos = [
    Function.prototype,
    Object.getPrototypeOf(async function () {}),
    Object.getPrototypeOf(function* () {}),
    Object.getPrototypeOf(async function* () {}),
  ];
  for (const name of LOCKED_GLOBALS) {
    for (let o: object | null = scope; o && o !== Object.prototype; o = Object.getPrototypeOf(o)) {
      if (Object.prototype.hasOwnProperty.call(o, name)) {
        try {
          delete (o as Record<string, unknown>)[name];
        } catch {
          /* non-configurable: shadowed below */
        }
      }
    }
    try {
      Object.defineProperty(scope, name, { value: undefined, writable: false, configurable: false });
    } catch {
      /* already non-configurable */
    }
  }
  // (() => {}).constructor, (async () => {}).constructor, … would otherwise still compile code.
  for (const p of protos) {
    try {
      Object.defineProperty(p, 'constructor', { value: undefined, writable: false, configurable: false });
    } catch {
      /* ignore */
    }
  }
}

/**
 * True when the source could reach import() / import.meta. Checked on the raw text (comments allowed between the
 * keyword and `(` / `.`) and again with comments stripped, so `import` + block comment + `(` and `import//` + newline
 * + `(` are caught. A false positive inside a string literal only rejects the upload, never lets code through.
 */
export function usesDynamicImport(source: string): boolean {
  return IMPORT_TOKEN.test(source) || DYNAMIC_IMPORT.test(source.replace(COMMENTS, ' '));
}

function checkSource(source: string): void {
  if (usesDynamicImport(source)) throw new Error('import() / import.meta are not available to custom code.');
}

/** Evaluates a .js indicator source and returns whatever definition object it produces. */
export function evaluateIndicator(source: string): unknown {
  checkSource(source);
  const body = source.replace(/^\s*export\s+default\s+/m, 'return ');
  const module = { exports: {} as unknown };
  const fn = compile('ta', 'module', 'exports', `"use strict";\n${body}`) as (t: typeof ta, m: typeof module, e: unknown) => unknown;
  const ret = fn(ta, module, module.exports);
  if (ret !== undefined) return ret;
  const ex = module.exports as Record<string, unknown>;
  if (ex && typeof ex === 'object' && 'default' in ex) return ex.default;
  return module.exports;
}

function toOhlcv(b: WireBars): Ohlcv {
  return {
    time: Array.from(b.time),
    open: Array.from(b.open),
    high: Array.from(b.high),
    low: Array.from(b.low),
    close: Array.from(b.close),
    volume: Array.from(b.volume),
    delta: Array.from(b.delta),
  };
}

interface PluginHooks {
  name?: unknown;
  onTrade?: unknown;
  onBar?: unknown;
  onBook?: unknown;
}

function str(x: unknown, max = 500): string {
  return String(x).slice(0, max);
}

/** One sandbox = one user script (an indicator or a plugin). */
export class Sandbox {
  private indicator?: IndicatorDef;
  private plugin?: { hooks: PluginHooks; api: { state: PluginState }; errors: number; maxErrors: number; lastError?: string };
  private ops: PluginOp[] = [];

  handle(req: SandboxRequest): { reply: SandboxReply; transfer: Transferable[] } {
    try {
      const { value, transfer } = this.run(req);
      return { reply: { id: req.id, ok: true, value }, transfer };
    } catch (e) {
      return { reply: { id: req.id, ok: false, error: (e as Error)?.message ?? String(e) }, transfer: [] };
    }
  }

  private run(req: SandboxRequest): { value: unknown; transfer: Transferable[] } {
    switch (req.op) {
      case 'indicator.init':
        return { value: this.initIndicator((req.args as SandboxRequests['indicator.init']['args']).source), transfer: [] };
      case 'indicator.compute': {
        const a = req.args as SandboxRequests['indicator.compute']['args'];
        if (!this.indicator) throw new Error('Indicator is not initialised.');
        const res = this.indicator.compute(toOhlcv(a.bars), a.inputs as Inputs);
        const out: Record<string, Float64Array> = {};
        for (const k of Object.keys(res)) out[k] = Float64Array.from(res[k]);
        return { value: { out }, transfer: Object.values(out).map((x) => x.buffer) };
      }
      case 'plugin.init':
        return { value: this.initPlugin(req.args as SandboxRequests['plugin.init']['args']), transfer: [] };
      case 'plugin.events':
        return { value: this.events((req.args as SandboxRequests['plugin.events']['args']).events), transfer: [] };
      default:
        throw new Error(`Unknown request ${String((req as { op: unknown }).op)}`);
    }
  }

  private initIndicator(source: string): SandboxRequests['indicator.init']['result'] {
    let raw: unknown;
    try {
      raw = evaluateIndicator(source);
    } catch (e) {
      return { errors: [`Script error: ${(e as Error)?.message ?? String(e)}`] };
    }
    try {
      const r = validateCustomDef(raw, 'js');
      if (!r.def) return { errors: r.errors };
      this.indicator = r.def;
      return { meta: metaOf(raw), errors: [], testError: testCustom(r.def) };
    } catch (e) {
      return { errors: [`Validation error: ${(e as Error)?.message ?? String(e)}`] };
    }
  }

  private api() {
    const push = (op: PluginOp) => {
      if (this.ops.length < MAX_OPS) this.ops.push(op);
    };
    const line = (price: number, color = '#ffd54f', label?: string) => push({ k: 'line', price: Number(price), color: str(color, 64), label: label === undefined ? undefined : str(label) });
    return {
      marker: (ts: number, price: number, color = '#ffd54f', label?: string) =>
        push({ k: 'marker', ts: Number(ts), price: Number(price), color: str(color, 64), label: label === undefined ? undefined : str(label) }),
      line,
      drawLine: line,
      clearLines: () => push({ k: 'clearLines' }),
      alert: (text: string, level: 'info' | 'signal' | 'warn' = 'signal') => push({ k: 'alert', text: str(text), level: level === 'info' || level === 'warn' ? level : 'signal' }),
      state: {} as PluginState,
    };
  }

  private initPlugin(a: SandboxRequests['plugin.init']['args']): SandboxRequests['plugin.init']['result'] {
    checkSource(a.source);
    const api = this.api();
    const factory = compile('api', `"use strict";\n${a.source}`) as (api: unknown) => PluginHooks | undefined;
    const ret = factory(api);
    const hooks: PluginHooks = ret && typeof ret === 'object' ? ret : {};
    this.plugin = { hooks, api, errors: 0, maxErrors: a.maxErrors };
    return {
      name: typeof hooks.name === 'string' && hooks.name ? str(hooks.name, 100) : a.name,
      hooks: { onTrade: typeof hooks.onTrade === 'function', onBar: typeof hooks.onBar === 'function', onBook: typeof hooks.onBook === 'function' },
      ops: this.takeOps(),
      state: this.stateCopy(),
    };
  }

  private events(events: PluginEvent[]): SandboxRequests['plugin.events']['result'] {
    const p = this.plugin;
    if (!p) throw new Error('Plugin is not initialised.');
    for (const ev of events) {
      if (p.errors >= p.maxErrors) break;
      const fn = ev.k === 'trade' ? p.hooks.onTrade : ev.k === 'bar' ? p.hooks.onBar : p.hooks.onBook;
      if (typeof fn !== 'function') continue;
      try {
        (fn as (v: unknown) => void).call(p.hooks, ev.v);
      } catch (e) {
        p.errors++;
        p.lastError = String(e);
      }
    }
    return { ops: this.takeOps(), state: this.stateCopy(), errors: p.errors, lastError: p.lastError };
  }

  private takeOps(): PluginOp[] {
    const ops = this.ops;
    this.ops = [];
    return ops;
  }

  private stateCopy(): PluginState {
    const out: PluginState = {};
    const s = this.plugin?.api.state;
    if (!s || typeof s !== 'object') return out;
    for (const k of Object.keys(s).slice(0, 200)) {
      const v = s[k];
      if (typeof v === 'number' || typeof v === 'boolean') out[k] = v;
      else if (typeof v === 'string') out[k] = v.slice(0, 1000);
    }
    return out;
  }
}
