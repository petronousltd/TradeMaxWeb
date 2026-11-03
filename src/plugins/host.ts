import { BookSnapshot, FootprintBar, Trade } from '../core/types';
import { SANDBOX_BUDGET, SandboxClient } from '../sandbox/client';
import type { PluginEvent, PluginOp, PluginState } from '../sandbox/protocol';

/**
 * Plugin API (Phase 6). Users write indicators/strategies in JavaScript (in-app) or Python (via the
 * local bridge in bridges/python). Both produce the same overlay commands, which the chart draws.
 *
 * JS plugin source is the body of a function receiving `api` and returning hooks, e.g.
 *
 *   return {
 *     name: 'Delta spike marker',
 *     onBar(bar) {
 *       const avg = Number(api.state.avg || Math.abs(bar.delta));
 *       if (Math.abs(bar.delta) > 3 * avg) api.marker(bar.start, bar.close, bar.delta > 0 ? '#2bd99f' : '#ff5d73', 'Δ spike');
 *       api.state.avg = 0.9 * avg + 0.1 * Math.abs(bar.delta);
 *     },
 *   };
 *
 * JS plugins never run on the page: each one gets its own sandbox worker (src/sandbox/sandbox.worker.ts:
 * no DOM, no preload bridge, no storage or network). Trades, closed bars and book snapshots are queued
 * and sent in batches; the worker runs the hooks and returns the `api` calls (marker / line (alias
 * drawLine) / clearLines / alert) plus a copy of `api.state`, which the host replays here. A batch that
 * exceeds its time budget stops the worker and disables the plugin with that reason.
 */

export interface MarkerOverlay {
  kind: 'marker';
  ts: number;
  price: number;
  color: string;
  label?: string;
  source: string;
}
export interface LineOverlay {
  kind: 'line';
  price: number;
  color: string;
  label?: string;
  source: string;
}
export type Overlay = MarkerOverlay | LineOverlay;

export interface PluginApi {
  marker(ts: number, price: number, color?: string, label?: string): void;
  line(price: number, color?: string, label?: string): void;
  /** Clears this plugin's horizontal lines (markers are history and stay). */
  clearLines(): void;
  alert(text: string, level?: 'info' | 'signal' | 'warn'): void;
  /** Scratch space that survives between calls. */
  state: Record<string, number | string | boolean | undefined>;
}

export interface LoadedPlugin {
  name: string;
  /** Which hooks the plugin defines. */
  hooks: { onTrade: boolean; onBar: boolean; onBook: boolean };
  errors: number;
  disabled: boolean;
  /** Copy of the plugin's `api.state` as of its last batch. */
  state: PluginState;
  /** Why the plugin was disabled. */
  error?: string;
}

export interface PluginAlert {
  source: string;
  text: string;
  level: 'info' | 'signal' | 'warn';
}

export interface PluginHostOptions {
  /** Per-call time budgets, ms (load / one batch of hooks). */
  budget?: { init: number; events: number };
  /** Events are collected for this long before a batch is sent. */
  flushMs?: number;
  /** Oldest events are dropped beyond this many queued per plugin. */
  maxQueue?: number;
}

interface Running {
  p: LoadedPlugin;
  client: SandboxClient;
  queue: PluginEvent[];
  inFlight?: Promise<void>;
}

/** Horizontal lines kept per plugin source; a plugin that keeps drawing loses its oldest lines first. */
const MAX_LINES_PER_SOURCE = 500;

/** Runs plugins in sandbox workers, isolates their errors, and collects overlays for the chart. */
export class PluginHost {
  readonly plugins: LoadedPlugin[] = [];
  readonly markers: MarkerOverlay[] = [];
  readonly lines = new Map<string, LineOverlay[]>();
  /** Flat allLines() result, rebuilt only after a line is added or cleared (the chart asks every frame). */
  private flatLines?: LineOverlay[];
  private readonly alertCbs: Array<(a: PluginAlert) => void> = [];
  private readonly running = new Map<LoadedPlugin, Running>();
  private readonly budget: { init: number; events: number };
  private readonly flushMs: number;
  private readonly maxQueue: number;
  private timer?: ReturnType<typeof setTimeout>;

  constructor(
    private readonly maxMarkers = 2000,
    /** A plugin that throws this many times is disabled. */
    private readonly maxErrors = 20,
    opts: PluginHostOptions = {},
  ) {
    this.budget = opts.budget ?? { init: SANDBOX_BUDGET.init, events: SANDBOX_BUDGET.events };
    this.flushMs = opts.flushMs ?? 50;
    this.maxQueue = opts.maxQueue ?? 20_000;
  }

  onAlert(cb: (a: PluginAlert) => void): void {
    this.alertCbs.push(cb);
  }

  /** Creates the API object bound to one source name (used by the Python bridge, which runs out of process). */
  apiFor(source: string): PluginApi {
    return {
      marker: (ts, price, color = '#ffd54f', label) => this.addMarker({ kind: 'marker', ts, price, color, label, source }),
      line: (price, color = '#ffd54f', label) => {
        const l = this.lines.get(source) ?? [];
        l.push({ kind: 'line', price, color, label, source });
        if (l.length > MAX_LINES_PER_SOURCE) l.splice(0, l.length - MAX_LINES_PER_SOURCE); // drop the oldest
        this.lines.set(source, l);
        this.flatLines = undefined;
      },
      clearLines: () => {
        this.lines.delete(source);
        this.flatLines = undefined;
      },
      alert: (text, level = 'signal') => this.emit({ source, text, level }),
      state: {},
    };
  }

  /**
   * Starts a sandbox worker for the plugin source (a function body returning hooks) and evaluates it there.
   * Rejects on syntax / load errors and when loading exceeds its time budget.
   */
  async load(source: string, fallbackName = 'plugin'): Promise<LoadedPlugin> {
    const client = new SandboxClient(fallbackName);
    let init;
    try {
      init = await client.call('plugin.init', { source, name: fallbackName, maxErrors: this.maxErrors }, this.budget.init);
    } catch (e) {
      client.dispose();
      throw e;
    }
    const p: LoadedPlugin = { name: init.name, hooks: init.hooks, errors: 0, disabled: false, state: init.state };
    client.label = p.name;
    const r: Running = { p, client, queue: [] };
    client.onStopped((reason) => this.disable(r, reason));
    this.plugins.push(p);
    this.running.set(p, r);
    this.apply(p.name, init.ops);
    return p;
  }

  unload(name: string): void {
    const i = this.plugins.findIndex((p) => p.name === name);
    if (i >= 0) {
      const [p] = this.plugins.splice(i, 1);
      this.running.get(p)?.client.dispose();
      this.running.delete(p);
    }
    this.lines.delete(name);
    this.flatLines = undefined;
    // `markers` is readonly (callers hold the array): remove this plugin's markers in place.
    let w = 0;
    for (const m of this.markers) if (m.source !== name) this.markers[w++] = m;
    this.markers.length = w;
  }

  onTrade(t: Trade): void {
    this.enqueue('onTrade', { k: 'trade', v: t });
  }

  onBar(bar: FootprintBar): void {
    this.enqueue('onBar', { k: 'bar', v: bar });
  }

  onBook(b: BookSnapshot): void {
    this.enqueue('onBook', { k: 'book', v: b });
  }

  /** Sends every queued event now and resolves when all plugins have processed them. */
  async flush(): Promise<void> {
    for (;;) {
      this.send();
      const busy = [...this.running.values()].map((r) => r.inFlight).filter(Boolean);
      if (!busy.length) return;
      await Promise.all(busy);
    }
  }

  allLines(): LineOverlay[] {
    return (this.flatLines ??= [...this.lines.values()].flat());
  }

  addMarker(m: MarkerOverlay): void {
    this.markers.push(m);
    if (this.markers.length > this.maxMarkers) this.markers.shift();
  }

  private emit(a: PluginAlert): void {
    for (const cb of this.alertCbs) cb(a);
  }

  private enqueue(hook: keyof LoadedPlugin['hooks'], ev: PluginEvent): void {
    for (const r of this.running.values()) {
      if (r.p.disabled || !r.p.hooks[hook]) continue;
      const q = r.queue;
      // Only the latest book matters: replace a book still waiting at the end of the queue.
      if (ev.k === 'book' && q.length && q[q.length - 1].k === 'book') q[q.length - 1] = ev;
      else q.push(ev);
      if (q.length > this.maxQueue) q.splice(0, q.length - this.maxQueue);
      this.schedule();
    }
  }

  private schedule(): void {
    this.timer ??= setTimeout(() => {
      this.timer = undefined;
      this.send();
    }, this.flushMs);
  }

  /** Posts one batch to every idle plugin with queued events. */
  private send(): void {
    for (const r of this.running.values()) {
      if (r.inFlight || r.p.disabled || !r.queue.length) continue;
      const events = r.queue;
      r.queue = [];
      r.inFlight = r.client
        .call('plugin.events', { events }, this.budget.events)
        .then(
          (res) => {
            r.p.state = res.state;
            r.p.errors = res.errors;
            this.apply(r.p.name, res.ops);
            if (res.errors >= this.maxErrors) this.disable(r, `disabled after ${res.errors} errors: ${res.lastError ?? ''}`);
          },
          () => undefined, // a stopped worker reports through onStopped
        )
        .finally(() => {
          r.inFlight = undefined;
          if (r.queue.length && !r.p.disabled) this.schedule();
        });
    }
  }

  private apply(source: string, ops: PluginOp[]): void {
    const api = this.apiFor(source);
    for (const op of Array.isArray(ops) ? ops : []) {
      if (op?.k === 'marker') api.marker(Number(op.ts), Number(op.price), String(op.color), op.label === undefined ? undefined : String(op.label));
      else if (op?.k === 'line') api.line(Number(op.price), String(op.color), op.label === undefined ? undefined : String(op.label));
      else if (op?.k === 'clearLines') api.clearLines();
      else if (op?.k === 'alert') api.alert(String(op.text), op.level === 'info' || op.level === 'warn' ? op.level : 'signal');
    }
  }

  private disable(r: Running, reason: string): void {
    if (r.p.disabled) return;
    r.p.disabled = true;
    r.p.error = reason;
    r.queue = [];
    r.client.dispose();
    this.emit({ source: r.p.name, text: reason, level: 'warn' });
  }
}
