import { afterEach, describe, expect, it, vi } from 'vitest';
import { AppConfig, OrderflowApp } from '../src/app';
import { FootprintAggregator } from '../src/core/footprint';
import { PriceGrid } from '../src/core/types';
import { DEFAULT_CREAMER } from '../src/strategy/creamer';
import { DEFAULT_RISK } from '../src/strategy/risk';
import { DerivedEngine, DerivedRequest, wireTransferables } from '../src/workers/derivedCompute';
import { DerivedClient } from '../src/workers/derivedClient';

const TF = 60_000;

function makeApp(): OrderflowApp {
  const cfg: AppConfig = {
    timeframeMs: TF,
    rowSize: 0.5,
    strategy: { ...DEFAULT_CREAMER, tz: 'UTC', sessionStart: '00:00' },
    risk: DEFAULT_RISK,
    bookAbsorption: {} as AppConfig['bookAbsorption'],
  };
  const app = new OrderflowApp(cfg);
  app.grid = new PriceGrid(0.5);
  app.fp = new FootprintAggregator(app.grid, TF, 500);
  const t0 = Date.UTC(2026, 9, 26, 10, 0);
  for (let i = 0; i < 400; i++) app.fp.add({ ts: t0 + i * 15_000, price: 100 + (i % 7) * 0.5, size: 1, side: i % 2 ? 'buy' : 'sell' });
  return app;
}

/** A worker that holds requests until answer() is called (a real worker answering later). */
function heldWorker() {
  const engine = new DerivedEngine();
  const held: DerivedRequest[] = [];
  const w = {
    onmessage: null as ((e: MessageEvent) => void) | null,
    onerror: null,
    onmessageerror: null,
    terminated: false,
    postMessage(msg: DerivedRequest, transfer: Transferable[]) {
      held.push(structuredClone(msg, { transfer }));
    },
    terminate() {
      w.terminated = true;
    },
    answer() {
      for (const req of held.splice(0)) {
        const res = engine.handle(req);
        const back = res.ok ? structuredClone(res, { transfer: wireTransferables(res.wire) }) : structuredClone(res);
        w.onmessage?.({ data: back } as MessageEvent);
      }
    },
  };
  return w;
}

let clock = 0;
afterEach(() => vi.restoreAllMocks());
const at = (ms: number) => {
  clock = ms;
};

describe('DerivedClient — main-thread stalls and worker timeouts', () => {
  it('a long main-thread block is not a worker timeout: the worker stays and its late answer is used', () => {
    vi.spyOn(performance, 'now').mockImplementation(() => clock);
    const workers: ReturnType<typeof heldWorker>[] = [];
    const client = new DerivedClient({ timeoutMs: 3000, workerFactory: () => (workers.push(heldWorker()), workers.at(-1) as unknown as Worker) });
    const app = makeApp();
    at(0);
    client.request(app, 0);
    at(8000); // the page was frozen for 8 s: this is the first call since
    client.request(app, 0);
    expect(client.mode).toBe('worker');
    expect(workers.length).toBe(1);
    workers[0].answer();
    expect(client.current(app)).toBeDefined();
    expect(client.mode).toBe('worker');
  });

  it('a real timeout restarts the worker; only 3 in a row move the work to the main thread', () => {
    vi.spyOn(performance, 'now').mockImplementation(() => clock);
    const workers: ReturnType<typeof heldWorker>[] = [];
    const client = new DerivedClient({ timeoutMs: 3000, workerFactory: () => (workers.push(heldWorker()), workers.at(-1) as unknown as Worker) });
    const app = makeApp();
    let t = 0;
    const runFor = (ms: number) => {
      for (const end = t + ms; t < end; t += 200) {
        at(t);
        const last = app.fp!.bars[app.fp!.bars.length - 1];
        app.fp!.add({ ts: last.start + 1, price: 100, size: 1, side: 'buy' }); // a live print: there is always something to send
        client.request(app, 0);
      }
    };
    runFor(3500); // no answer for 3.5 s while the page keeps calling (not stalled)
    expect(workers.length).toBe(2);
    expect(workers[0].terminated).toBe(true);
    expect(client.mode).toBe('worker');
    workers[1].answer(); // the restarted worker answers: the count starts again
    runFor(3500);
    runFor(3500);
    expect(client.mode).toBe('worker');
    runFor(3500);
    expect(client.mode).toBe('sync');
    expect(client.current(app)).toBeDefined();
  });
});
