/**
 * FlowCast full refit off the main thread. Started by flowCastLive (src/indicators/flowCast.ts) via
 * `new Worker(new URL('../workers/flowCast.worker.ts', import.meta.url), { type: 'module' })`.
 * In: { id, d: Ohlcv, o: FlowCastOpts }. Out: { id, out: FlowCastOut } or { id, err }.
 */
import { flowCast, type FlowCastOpts } from '../indicators/flowCast';
import type { Ohlcv } from '../indicators/library';

self.onmessage = (e: MessageEvent<{ id: string; d: Ohlcv; o: FlowCastOpts }>) => {
  const { id, d, o } = e.data;
  try {
    self.postMessage({ id, out: flowCast(d, o) });
  } catch (err) {
    self.postMessage({ id, err: String((err as Error)?.message ?? err) });
  }
};
