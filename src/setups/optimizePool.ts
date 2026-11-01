/**
 * Pool of optimizer Web Workers (src/setups/optimize.worker.ts): runs candidate replays in parallel off the UI
 * thread. Falls back to the in-thread replay for any call the workers cannot serve (no Worker support, unknown /
 * custom detector, worker error), so results never depend on whether workers ran.
 */
import { BacktestOptions, backtestDetector } from './backtest';
import { compactTrades, EvalTrades, Evaluator } from './optimize';
import { Detector, Params, SBar } from './types';

export type PoolRequest =
  | { type: 'data'; dataId: number; bars: SBar[]; bt: BacktestOptions }
  | { type: 'eval'; req: number; dataId: number; detector: string; params: Params; refresh: number };

export type PoolResponse = { req: number; ok: true; sig: Int32Array; exit: Int32Array; r: Float64Array } | { req: number; ok: false; error: string };

interface Slot {
  w: Worker;
  busy: number;
  dead: boolean;
}

export class EvalPool {
  private readonly slots: Slot[] = [];
  private readonly pending = new Map<number, { resolve: (t: EvalTrades) => void; reject: (e: Error) => void; slot: Slot }>();
  private req = 0;
  private dataId = 0;
  private bars: readonly SBar[] = [];
  private bt: BacktestOptions = { tfMs: 60_000, tick: 0.01 };
  /** Replays served by workers / in-thread fallbacks (for the UI). */
  served = { worker: 0, local: 0 };

  private constructor(n: number, factory: () => Worker) {
    for (let i = 0; i < n; i++) {
      try {
        const w = factory();
        const slot: Slot = { w, busy: 0, dead: false };
        w.onmessage = (e: MessageEvent<PoolResponse>) => this.onMessage(slot, e.data);
        w.onerror = () => this.kill(slot, 'worker error');
        this.slots.push(slot);
      } catch {
        break;
      }
    }
  }

  /** A pool of `n` workers, or undefined where module workers are unavailable (tests, CSP, file://). */
  static create(n = defaultPoolSize(), factory?: () => Worker): EvalPool | undefined {
    if (!factory && typeof Worker === 'undefined') return undefined;
    const make = factory ?? (() => new Worker(new URL('./optimize.worker.ts', import.meta.url), { type: 'module' }));
    const p = new EvalPool(Math.max(1, n), make);
    return p.slots.length ? p : undefined;
  }

  get size(): number {
    return this.slots.filter((s) => !s.dead).length;
  }

  /** Ships the dataset to every worker (once per optimisation run). */
  setData(bars: readonly SBar[], bt: BacktestOptions): void {
    this.dataId++;
    this.bars = bars;
    this.bt = { ...bt, params: undefined, frames: undefined, peer: undefined };
    const msg: PoolRequest = { type: 'data', dataId: this.dataId, bars: bars as SBar[], bt: this.bt };
    for (const s of this.slots) if (!s.dead) s.w.postMessage(msg);
  }

  /** Evaluator for optimizeDetector(); `refresh` = replays per shared-window rebuild in the worker. */
  evaluator(refresh = 10): Evaluator {
    return (d: Detector, params: Params) => this.run(d, params, refresh);
  }

  private local(d: Detector, params: Params): EvalTrades {
    this.served.local++;
    return compactTrades(backtestDetector(d, this.bars, { ...this.bt, params }).trades);
  }

  private run(d: Detector, params: Params, refresh: number): Promise<EvalTrades> {
    const live = this.slots.filter((s) => !s.dead);
    if (!live.length) return Promise.resolve(this.local(d, params));
    const slot = live.reduce((a, b) => (b.busy < a.busy ? b : a));
    const req = ++this.req;
    slot.busy++;
    return new Promise<EvalTrades>((resolve, reject) => {
      this.pending.set(req, { resolve, reject, slot });
      slot.w.postMessage({ type: 'eval', req, dataId: this.dataId, detector: d.id, params, refresh } satisfies PoolRequest);
    }).catch(() => this.local(d, params));
  }

  private onMessage(slot: Slot, m: PoolResponse): void {
    const p = this.pending.get(m.req);
    if (!p) return;
    this.pending.delete(m.req);
    slot.busy = Math.max(0, slot.busy - 1);
    if (m.ok) {
      this.served.worker++;
      p.resolve({ sig: m.sig, exit: m.exit, r: m.r });
    } else p.reject(new Error(m.error));
  }

  private kill(slot: Slot, why: string): void {
    slot.dead = true;
    try {
      slot.w.terminate();
    } catch {
      /* ignore */
    }
    for (const [k, p] of this.pending)
      if (p.slot === slot) {
        this.pending.delete(k);
        p.reject(new Error(why));
      }
  }

  terminate(): void {
    for (const s of this.slots) this.kill(s, 'terminated');
  }
}

export function defaultPoolSize(): number {
  const hc = typeof navigator !== 'undefined' && navigator.hardwareConcurrency ? navigator.hardwareConcurrency : 2;
  return Math.max(1, Math.min(4, hc - 1));
}
