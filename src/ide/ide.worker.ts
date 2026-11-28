/**
 * Worker that compiles and runs IDE scripts off the main thread. The reply channel is captured first,
 * then lockdown() removes network, storage, messaging and code-compiling globals (the runtime captured
 * the Function constructor at import time), so a script can only compute on the bars it is given.
 * The client terminates this worker when a run exceeds its time budget (endless loops).
 */
import { lockdown } from '../sandbox/sandboxCore';
import { runChecks } from './checks';
import { runScript } from './runtime';
import { compileSource } from './tms';
import type { IdeReply, IdeRequest } from './protocol';

interface WorkerScope {
  addEventListener(type: 'message', cb: (e: MessageEvent<IdeRequest>) => void): void;
  postMessage(msg: IdeReply): void;
}
const scope = self as unknown as WorkerScope;
const post = scope.postMessage.bind(scope);

scope.addEventListener('message', (e) => {
  const q = e.data;
  try {
    const c = compileSource(q.lang, q.src);
    const compile = { js: c.js, diags: c.diags, vars: c.vars, converted: c.converted, lineMap: c.lineMap };
    if (c.diags.some((d) => d.severity === 'error')) {
      post({ id: q.id, compile });
      return;
    }
    if (q.op === 'scan') {
      const rows = (q.sets ?? []).map((s) => {
        const r = runScript(c.js, s.bars, { ...q.opts, symbol: s.symbol, lineMap: c.lineMap, debug: false });
        const last = s.bars.close.length - 1;
        return {
          symbol: s.symbol,
          error: r.error?.msg,
          kind: r.meta.kind,
          plots: r.plots.slice(0, 6).map((p) => ({ title: p.title, value: p.values[last] })),
          alerts: r.alerts.filter((a) => a.i >= last - 1).map((a) => a.title + (a.msg && a.msg !== a.title ? `: ${a.msg}` : '')),
          marks: r.marks.filter((m) => m.i === last).map((m) => m.title || m.text || m.shape),
          position: r.trades.find((t) => t.open)?.dir ?? 0,
          stats: r.stats,
        };
      });
      post({ id: q.id, compile, scan: rows });
      return;
    }
    const result = runScript(c.js, q.bars!, { ...q.opts, lineMap: c.lineMap });
    const checks = q.checks && !result.error ? runChecks(c.js, q.bars!, result, { ...q.opts, lineMap: c.lineMap }, q.noiseRuns ?? 20) : undefined;
    post({ id: q.id, compile, result, checks });
  } catch (err) {
    post({ id: q.id, error: String((err as Error)?.message ?? err) });
  }
});
lockdown(scope);
