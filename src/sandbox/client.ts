/**
 * App side of the sandbox: one SandboxClient per user script, each with its own dedicated worker
 * (src/sandbox/sandbox.worker.ts). Requests are serialised (one in flight) and each gets a time
 * budget; a worker that does not answer in time (endless loop, runaway compute) is terminated and the
 * client is marked dead with a reason the UI shows. There is deliberately no main-thread fallback:
 * without Web Workers, user JavaScript does not run at all.
 */
import type { SandboxOp, SandboxReply, SandboxRequest, SandboxRequests } from './protocol';
// Inline (blob:) worker: inherits the page CSP and loads under file:// (a lazy import() chunk does not).
import SandboxWorker from './sandbox.worker?worker&inline';

export interface SandboxPort {
  post(msg: SandboxRequest, transfer: Transferable[]): void;
  listen(onMessage: (data: SandboxReply) => void, onError: (message: string) => void): void;
  terminate(): void;
}

export type SandboxFactory = () => SandboxPort | Promise<SandboxPort>;

/** Default per-call time budgets, ms. */
export const SANDBOX_BUDGET = { init: 3000, compute: 2000, events: 1000 };

/** Thrown for every call on a client whose worker was stopped; `fatal` tells callers not to retry. */
export class SandboxStopped extends Error {
  readonly fatal = true;
}

function browserPort(): SandboxPort {
  if (typeof Worker === 'undefined') throw new Error('Custom JavaScript needs Web Worker support; it never runs on the main thread.');
  const w = new SandboxWorker({ name: 'trademax-sandbox' });
  return {
    post: (m, t) => w.postMessage(m, t),
    listen(onMessage, onError) {
      w.onmessage = (e: MessageEvent<SandboxReply>) => onMessage(e.data);
      w.onerror = (e) => {
        e.preventDefault();
        onError(e.message || 'worker error');
      };
      w.onmessageerror = () => onError('unreadable message');
    },
    terminate: () => w.terminate(),
  };
}

let factory: SandboxFactory = browserPort;

/** Replaces how sandbox workers are spawned (tests run them as node worker threads); no argument restores the default. */
export function setSandboxFactory(f?: SandboxFactory): void {
  factory = f ?? browserPort;
}

const VERB: Record<SandboxOp, string> = {
  'indicator.init': 'loading',
  'indicator.compute': 'compute()',
  'plugin.init': 'loading',
  'plugin.events': 'a hook',
};

export class SandboxClient {
  /** Set once the worker was stopped (time budget, worker error, dispose); every later call rejects. */
  dead?: string;
  private port?: Promise<SandboxPort>;
  private live?: SandboxPort;
  private seq = 1;
  private queue: Promise<unknown> = Promise.resolve();
  private pending?: { id: number; resolve: (v: unknown) => void; reject: (e: Error) => void; timer: ReturnType<typeof setTimeout> };
  private readonly deathCbs: Array<(reason: string) => void> = [];

  constructor(public label: string) {}

  /** Called once when the worker is stopped for any reason other than dispose(). */
  onStopped(cb: (reason: string) => void): void {
    this.deathCbs.push(cb);
  }

  call<K extends SandboxOp>(op: K, args: SandboxRequests[K]['args'], budgetMs: number, transfer: Transferable[] = []): Promise<SandboxRequests[K]['result']> {
    const run = () => this.send(op, args, budgetMs, transfer);
    const p = this.queue.then(run, run);
    this.queue = p.catch(() => undefined);
    return p as Promise<SandboxRequests[K]['result']>;
  }

  /** Stops the worker and reports `reason` to onStopped listeners. */
  kill(reason: string): void {
    if (this.dead) return;
    this.stop(reason);
    for (const cb of this.deathCbs) cb(reason);
  }

  dispose(): void {
    if (!this.dead) this.stop('stopped');
  }

  private stop(reason: string): void {
    this.dead = reason;
    const p = this.pending;
    this.pending = undefined;
    if (p) {
      clearTimeout(p.timer);
      p.reject(new SandboxStopped(reason));
    }
    this.live?.terminate();
    this.live = undefined;
    this.port?.then((x) => x.terminate()).catch(() => undefined);
  }

  private async send(op: SandboxOp, args: unknown, budgetMs: number, transfer: Transferable[]): Promise<unknown> {
    if (this.dead) throw new SandboxStopped(this.dead);
    const port = await (this.port ??= this.start());
    if (this.dead) throw new SandboxStopped(this.dead);
    return new Promise((resolve, reject) => {
      const id = this.seq++;
      const timer = setTimeout(() => this.kill(`${this.label}: ${VERB[op]} exceeded the ${budgetMs} ms time budget; the script was stopped (endless loop?).`), budgetMs);
      this.pending = { id, resolve, reject, timer };
      try {
        port.post({ id, op, args } as SandboxRequest, transfer);
      } catch (e) {
        clearTimeout(timer);
        this.pending = undefined;
        reject(e as Error);
      }
    });
  }

  private async start(): Promise<SandboxPort> {
    const port = await factory();
    port.listen(
      (r) => this.onReply(r),
      (m) => this.kill(`${this.label}: worker error — ${m}`),
    );
    if (this.dead) port.terminate();
    else this.live = port;
    return port;
  }

  private onReply(r: SandboxReply): void {
    const p = this.pending;
    if (!p || !r || typeof r !== 'object' || r.id !== p.id) return;
    clearTimeout(p.timer);
    this.pending = undefined;
    if (r.ok) p.resolve(r.value);
    else p.reject(new Error(String(r.error)));
  }
}
