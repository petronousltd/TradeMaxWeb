import { BookSnapshot, FootprintBar, Trade } from '../core/types';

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
 * Plugins run with the app's privileges — load only code you wrote or trust (same rule as ATAS/NinjaScript DLLs).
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

export interface PluginHooks {
  name?: string;
  onTrade?(t: Trade): void;
  onBar?(bar: FootprintBar): void;
  onBook?(b: BookSnapshot): void;
}

export interface LoadedPlugin {
  name: string;
  hooks: PluginHooks;
  errors: number;
  disabled: boolean;
}

export interface PluginAlert {
  source: string;
  text: string;
  level: 'info' | 'signal' | 'warn';
}

/** Runs plugins, isolates their errors, and collects overlays for the chart. */
export class PluginHost {
  readonly plugins: LoadedPlugin[] = [];
  readonly markers: MarkerOverlay[] = [];
  readonly lines = new Map<string, LineOverlay[]>();
  private readonly alertCbs: Array<(a: PluginAlert) => void> = [];

  constructor(
    private readonly maxMarkers = 2000,
    /** A plugin that throws this many times is disabled. */
    private readonly maxErrors = 20,
  ) {}

  onAlert(cb: (a: PluginAlert) => void): void {
    this.alertCbs.push(cb);
  }

  /** Creates the API object bound to one source name (also used by the Python bridge). */
  apiFor(source: string): PluginApi {
    return {
      marker: (ts, price, color = '#ffd54f', label) => this.addMarker({ kind: 'marker', ts, price, color, label, source }),
      line: (price, color = '#ffd54f', label) => {
        const l = this.lines.get(source) ?? [];
        l.push({ kind: 'line', price, color, label, source });
        this.lines.set(source, l);
      },
      clearLines: () => this.lines.delete(source),
      alert: (text, level = 'signal') => {
        for (const cb of this.alertCbs) cb({ source, text, level });
      },
      state: {},
    };
  }

  /** Compiles plugin source (a function body returning hooks). Throws on syntax errors. */
  load(source: string, fallbackName = 'plugin'): LoadedPlugin {
    const api = this.apiFor(fallbackName);
    const factory = new Function('api', `"use strict";\n${source}`) as (api: PluginApi) => PluginHooks | undefined;
    const hooks = factory(api) ?? {};
    const p: LoadedPlugin = { name: hooks.name ?? fallbackName, hooks, errors: 0, disabled: false };
    this.plugins.push(p);
    return p;
  }

  unload(name: string): void {
    const i = this.plugins.findIndex((p) => p.name === name);
    if (i >= 0) this.plugins.splice(i, 1);
    this.lines.delete(name);
  }

  onTrade(t: Trade): void {
    for (const p of this.plugins) if (p.hooks.onTrade) this.safe(p, () => p.hooks.onTrade!(t));
  }

  onBar(bar: FootprintBar): void {
    for (const p of this.plugins) if (p.hooks.onBar) this.safe(p, () => p.hooks.onBar!(bar));
  }

  onBook(b: BookSnapshot): void {
    for (const p of this.plugins) if (p.hooks.onBook) this.safe(p, () => p.hooks.onBook!(b));
  }

  allLines(): LineOverlay[] {
    return [...this.lines.values()].flat();
  }

  addMarker(m: MarkerOverlay): void {
    this.markers.push(m);
    if (this.markers.length > this.maxMarkers) this.markers.shift();
  }

  private safe(p: LoadedPlugin, fn: () => void): void {
    if (p.disabled) return;
    try {
      fn();
    } catch (e) {
      if (++p.errors >= this.maxErrors) {
        p.disabled = true;
        for (const cb of this.alertCbs) cb({ source: p.name, text: `disabled after ${p.errors} errors: ${String(e)}`, level: 'warn' });
      }
    }
  }
}
