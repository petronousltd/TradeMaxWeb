/**
 * Messages between the app and the sandbox worker that runs user-supplied JavaScript
 * (custom .js indicators and plugins). Plain request/response: every request carries an id and gets
 * exactly one reply with the same id. Everything is structured-clone data; no functions cross.
 */
import type { CustomMeta } from '../indicators/customDef';
import type { Inputs } from '../indicators/library';
import type { BookSnapshot, FootprintBar, Trade } from '../core/types';

/** Bars as parallel Float64Arrays (transferred, not copied). */
export interface WireBars {
  time: Float64Array;
  open: Float64Array;
  high: Float64Array;
  low: Float64Array;
  close: Float64Array;
  volume: Float64Array;
  delta: Float64Array;
}

export type PluginEvent = { k: 'trade'; v: Trade } | { k: 'bar'; v: FootprintBar } | { k: 'book'; v: BookSnapshot };

/** API calls a plugin made, replayed by the host in order. */
export type PluginOp =
  | { k: 'marker'; ts: number; price: number; color: string; label?: string }
  | { k: 'line'; price: number; color: string; label?: string }
  | { k: 'clearLines' }
  | { k: 'alert'; text: string; level: 'info' | 'signal' | 'warn' };

export type PluginState = Record<string, number | string | boolean | undefined>;

export interface SandboxRequests {
  /** Evaluates an indicator source, validates it and test-runs it on synthetic bars. */
  'indicator.init': { args: { source: string }; result: { meta?: CustomMeta; errors: string[]; testError?: string } };
  'indicator.compute': { args: { bars: WireBars; inputs: Inputs }; result: { out: Record<string, Float64Array> } };
  /** Evaluates a plugin source (a function body receiving `api` and returning hooks). */
  'plugin.init': {
    args: { source: string; name: string; maxErrors: number };
    result: { name: string; hooks: { onTrade: boolean; onBar: boolean; onBook: boolean }; ops: PluginOp[]; state: PluginState };
  };
  /** Runs the hooks for a batch of events, in order. `errors` is the plugin's running total. */
  'plugin.events': { args: { events: PluginEvent[] }; result: { ops: PluginOp[]; state: PluginState; errors: number; lastError?: string } };
}

export type SandboxOp = keyof SandboxRequests;

export interface SandboxRequest<K extends SandboxOp = SandboxOp> {
  id: number;
  op: K;
  args: SandboxRequests[K]['args'];
}

export type SandboxReply = { id: number; ok: true; value: unknown } | { id: number; ok: false; error: string };
