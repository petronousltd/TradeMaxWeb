/**
 * App side of the IDE worker: one request at a time, each with a time budget. A run that does not answer
 * in time (an endless while / for loop, a huge computation) gets its worker terminated and a fresh one
 * is started for the next run. User scripts never run on the main thread.
 */
import type { IdeReply, IdeRequest } from './protocol';
import IdeWorker from './ide.worker?worker&inline';

export class IdeClient {
  private w?: Worker;
  private seq = 0;
  private waiting?: { id: number; resolve: (r: IdeReply) => void; reject: (e: Error) => void; timer: ReturnType<typeof setTimeout> };

  private worker(): Worker {
    if (this.w) return this.w;
    if (typeof Worker === 'undefined') throw new Error('Scripts need Web Worker support; they never run on the main thread.');
    const w = new IdeWorker({ name: 'trademax-ide' });
    w.onmessage = (e: MessageEvent<IdeReply>) => {
      const p = this.waiting;
      if (!p || e.data.id !== p.id) return;
      clearTimeout(p.timer);
      this.waiting = undefined;
      p.resolve(e.data);
    };
    w.onerror = (e) => {
      e.preventDefault();
      this.fail(new Error(`Worker error: ${e.message || 'unknown'}`));
    };
    this.w = w;
    return w;
  }
  private fail(err: Error) {
    const p = this.waiting;
    this.waiting = undefined;
    this.w?.terminate();
    this.w = undefined;
    if (p) {
      clearTimeout(p.timer);
      p.reject(err);
    }
  }
  /** Stops the running request (the Stop button). */
  stop(): void {
    if (this.waiting) this.fail(new Error('Stopped.'));
  }
  get busy(): boolean {
    return !!this.waiting;
  }
  run(req: Omit<IdeRequest, 'id'>, budgetMs: number): Promise<IdeReply> {
    if (this.waiting) this.fail(new Error('Replaced by a newer run.'));
    const id = ++this.seq;
    return new Promise<IdeReply>((resolve, reject) => {
      const timer = setTimeout(() => this.fail(new Error(`Stopped after ${(budgetMs / 1000).toFixed(0)} s — the script is too slow or loops forever (check while / for loops and very long lengths).`)), budgetMs);
      this.waiting = { id, resolve, reject, timer };
      try {
        this.worker().postMessage({ ...req, id });
      } catch (e) {
        this.fail(e as Error);
      }
    });
  }
}
