/**
 * Indicator parameter optimizer off the UI thread. Started by src/ui/paramOptimizerMount.ts with
 * `new Worker(new URL('../workers/paramOpt.worker.ts', import.meta.url), { type: 'module' })`.
 *
 * The strategies read their saved settings from localStorage when they run, which a worker does not have: the page
 * sends a snapshot of its storage, installed here as an in-memory localStorage. Indicator settings read theirs once,
 * when their module loads (before the snapshot arrives), so their saved values are put back in memory here
 * (overrideSection: never saved). The worker's copy is private — the values a search tries never reach the page.
 *
 * Static imports only: the build makes workers single classic scripts (no code splitting).
 *
 * In:  { type: 'start', job: SmartJob, storage: Array<[key, value]> }
 * Out: { type: 'progress', step: JobStep } · { type: 'done', result: SmartJobResult } · { type: 'error', message }
 * Stop: the page terminates the worker.
 */
import { smartJobSteps, type JobStep, type SmartJob, type SmartJobResult } from '../report/smartOptJob';
import { REPORT_STRATEGIES } from '../report/strategies';
import { overrideSection } from '../ui/indicatorSettings';

export type OptWorkerIn = { type: 'start'; job: SmartJob; storage: Array<[string, string]> };
export type OptWorkerOut = { type: 'progress'; step: JobStep } | { type: 'done'; result: SmartJobResult } | { type: 'error'; message: string };

const post = (m: OptWorkerOut) => (self as unknown as { postMessage(m: OptWorkerOut): void }).postMessage(m);

function installStorage(entries: Array<[string, string]>): void {
  const mem = new Map(entries);
  const store = {
    get length() {
      return mem.size;
    },
    key: (i: number) => [...mem.keys()][i] ?? null,
    getItem: (k: string) => mem.get(k) ?? null,
    setItem: (k: string, v: string) => void mem.set(k, String(v)),
    removeItem: (k: string) => void mem.delete(k),
    clear: () => mem.clear(),
  };
  Object.defineProperty(globalThis, 'localStorage', { value: store, configurable: true, writable: true });
}

/** The page's saved Indicator-settings values (src/ui/indicatorSettings.ts KEY), applied in memory. */
function applySavedSections(): void {
  try {
    const saved = JSON.parse(localStorage.getItem('trademax.indicatorSettings.v1') ?? '{}') as Record<string, Record<string, unknown>>;
    for (const [id, vals] of Object.entries(saved ?? {})) for (const [k, v] of Object.entries(vals ?? {})) if (typeof v === 'number' || typeof v === 'boolean') overrideSection(id, k, v);
  } catch {
    /* nothing saved */
  }
}

self.onmessage = (e: MessageEvent<OptWorkerIn>) => {
  const msg = e.data;
  if (msg?.type !== 'start') return;
  try {
    installStorage(msg.storage);
    applySavedSections();
    const g = smartJobSteps(msg.job, REPORT_STRATEGIES);
    let last = 0;
    for (;;) {
      const x = g.next();
      if (x.done) {
        post({ type: 'done', result: x.value });
        return;
      }
      const now = Date.now();
      if (now - last > 120 || x.value.phase === 'checks') {
        last = now;
        post({ type: 'progress', step: x.value });
      }
    }
  } catch (err) {
    post({ type: 'error', message: String((err as Error)?.message ?? err).slice(0, 200) });
  }
};
