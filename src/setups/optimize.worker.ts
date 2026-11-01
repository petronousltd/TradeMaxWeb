/**
 * Module Web Worker for the setup optimizer: replays one detector with given parameters over the current dataset
 * and returns its compact trades (typed arrays, transferred). Same code path as the in-thread replay
 * (backtestDetector with shared per-bar windows), so results are identical.
 * Started by EvalPool (src/setups/optimizePool.ts).
 */
import { backtestDetector, prepareFrames, ReplayFrames } from './backtest';
import { compactTrades } from './optimize';
import { detectorById } from './registry';
import type { PoolRequest, PoolResponse } from './optimizePool';

interface WorkerScope {
  onmessage: ((e: MessageEvent<PoolRequest>) => void) | null;
  postMessage(msg: PoolResponse, transfer?: Transferable[]): void;
}
const scope = self as unknown as WorkerScope;

let data: Extract<PoolRequest, { type: 'data' }> | undefined;
/** Shared windows per detector window size; rebuilt every `refresh` replays to bound the indicator caches. */
let frames: { key: string; fr: ReplayFrames; uses: number } | undefined;

scope.onmessage = (e) => {
  const m = e.data;
  if (m.type === 'data') {
    data = m;
    frames = undefined;
    return;
  }
  try {
    if (!data || data.dataId !== m.dataId) throw new Error('dataset not loaded');
    const d = detectorById(m.detector);
    if (!d) throw new Error(`unknown detector ${m.detector}`);
    const window = Math.max(data.bt.window ?? 600, d.minBars + 10);
    const key = `${data.dataId}|${window}|${m.detector}`;
    if (!frames || frames.key !== key || frames.uses >= m.refresh) frames = { key, fr: prepareFrames(data.bars, { tfMs: data.bt.tfMs, window, htfMult: data.bt.htfMult }), uses: 0 };
    frames.uses++;
    const t = compactTrades(backtestDetector(d, data.bars, { ...data.bt, params: m.params, frames: frames.fr }).trades);
    scope.postMessage({ req: m.req, ok: true, sig: t.sig, exit: t.exit, r: t.r }, [t.sig.buffer, t.exit.buffer, t.r.buffer]);
  } catch (err) {
    scope.postMessage({ req: m.req, ok: false, error: err instanceof Error ? err.message : String(err) });
  }
};
