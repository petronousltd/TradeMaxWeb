/**
 * Module Web Worker computing OrderflowApp.derived() off the UI thread.
 * Keeps a mirror of the footprint bars keyed by bar start; each request carries only changed bars.
 * Started by DerivedClient via `new Worker(new URL('./derived.worker.ts', import.meta.url), { type: 'module' })`.
 */
import { DerivedEngine, DerivedRequest, DerivedResponse, wireTransferables } from './derivedCompute';

/** Minimal worker-scope typing (the project compiles against the DOM lib, not "webworker"). */
interface WorkerScope {
  onmessage: ((e: MessageEvent<DerivedRequest>) => void) | null;
  postMessage(msg: DerivedResponse, transfer?: Transferable[]): void;
}

const engine = new DerivedEngine();
const scope = self as unknown as WorkerScope;

scope.onmessage = (e) => {
  const res = engine.handle(e.data);
  if (res.ok) scope.postMessage(res, wireTransferables(res.wire));
  else scope.postMessage(res);
};
