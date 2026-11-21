import { Trade } from '../core/types';

/**
 * Execution interface. The strategy only talks to this, so a live broker adapter
 * (Rithmic, IB, exchange REST) can replace the paper broker without touching strategy code.
 */
export interface Broker {
  readonly position?: Position;
  enter(side: 'long' | 'short', qty: number, stop: number, target: number | undefined, tag: string): void;
  moveStop(price: number): void;
  setTarget(price: number | undefined): void;
  flatten(reason: string): void;
  onFill(cb: (f: Fill) => void): void;
}

export interface Position {
  side: 'long' | 'short';
  qty: number;
  entry: number;
  stop: number;
  target?: number;
  /** Initial risk per unit (|entry − initial stop|), for R multiples. */
  risk: number;
  openedAt: number;
  tag: string;
}

export interface Fill {
  kind: 'entry' | 'stop' | 'target' | 'flatten';
  side: 'long' | 'short';
  price: number;
  qty: number;
  ts: number;
  /** Realised price points × qty (exits only). */
  points?: number;
  /** R multiple (exits only). */
  r?: number;
  reason?: string;
}

/**
 * Paper broker driven by the live/replayed trade stream.
 * Market entries fill at the next trade price ± slippage; stops fill at the first trade through
 * the stop (worse of trade and stop, ± slippage); flatten exits at the next trade ∓ slippage; targets fill at
 * their price, only when price trades *through* it (conservative — touching it is not enough).
 */
export class PaperBroker implements Broker {
  position?: Position;
  private pending?: { side: 'long' | 'short'; qty: number; stop: number; target?: number; tag: string; child?: boolean };
  /** An entry is waiting for the next trade to fill (enter() is ignored meanwhile). */
  get hasPending(): boolean {
    return !!this.pending;
  }
  private flattenReason?: string;
  private readonly listeners: Array<(f: Fill) => void> = [];

  constructor(private readonly slippage = 0) {}

  onFill(cb: (f: Fill) => void): void {
    this.listeners.push(cb);
  }

  enter(side: 'long' | 'short', qty: number, stop: number, target: number | undefined, tag: string): void {
    if (this.position || this.pending || qty <= 0) return;
    this.pending = { side, qty, stop, target, tag };
  }

  moveStop(price: number): void {
    if (this.position) this.position.stop = price;
  }

  setTarget(price: number | undefined): void {
    if (this.position) this.position.target = price;
  }

  flatten(reason: string): void {
    if (this.position) this.flattenReason = reason;
    this.pending = undefined;
    this.adds.length = 0;
  }

  /** Queued same-side additions from `marketChild` (execution-algo child orders). */
  private readonly adds: Array<{ side: 'long' | 'short'; qty: number; tag: string }> = [];

  /**
   * Paper market child order for execution algos: opens a position (no stop, no target) or adds to an open
   * position on the same side, filling at the next trade ± slippage (entry becomes the size-weighted average).
   * Returns false, and does nothing, for a non-positive size or when the order would reduce/flip the
   * current position (flatten first). Existing enter/stop/target behaviour is unchanged.
   */
  marketChild(side: 'long' | 'short', qty: number, tag: string): boolean {
    if (!(qty > 0)) return false;
    const cur = this.position?.side ?? this.pending?.side;
    if (cur && cur !== side) return false;
    if (!this.position && !this.pending) {
      // Stop at 0 (long) / +∞ (short) never triggers; risk is ∞ so R multiples report 0.
      this.pending = { side, qty, stop: side === 'long' ? 0 : Infinity, target: undefined, tag, child: true };
      return true;
    }
    this.adds.push({ side, qty, tag });
    return true;
  }

  onTrade(t: Trade): void {
    if (this.adds.length && this.position && !this.pending) {
      const pos = this.position;
      for (const a of this.adds.splice(0)) {
        const price = a.side === 'long' ? t.price + this.slippage : t.price - this.slippage;
        pos.entry = (pos.entry * pos.qty + price * a.qty) / (pos.qty + a.qty);
        pos.qty += a.qty;
        pos.risk = Math.abs(pos.entry - pos.stop);
        this.emit({ kind: 'entry', side: a.side, price, qty: a.qty, ts: t.ts, reason: a.tag });
      }
      return;
    }
    if (this.pending) {
      const p = this.pending;
      this.pending = undefined;
      const price = p.side === 'long' ? t.price + this.slippage : t.price - this.slippage;
      const { child, ...rest } = p;
      this.position = { ...rest, entry: price, risk: Math.abs(price - p.stop), openedAt: t.ts };
      this.emit(child ? { kind: 'entry', side: p.side, price, qty: p.qty, ts: t.ts, reason: p.tag } : { kind: 'entry', side: p.side, price, qty: p.qty, ts: t.ts });
      return;
    }
    const pos = this.position;
    if (!pos) return;

    if (this.flattenReason) {
      const reason = this.flattenReason;
      this.flattenReason = undefined;
      // A flatten is a market exit: it pays the same slippage as a market entry (limit targets keep their price).
      this.exit('flatten', pos.side === 'long' ? t.price - this.slippage : t.price + this.slippage, t.ts, reason);
      return;
    }
    const long = pos.side === 'long';
    if (long ? t.price <= pos.stop : t.price >= pos.stop) {
      const px = long ? Math.min(t.price, pos.stop) - this.slippage : Math.max(t.price, pos.stop) + this.slippage;
      this.exit('stop', px, t.ts);
    } else if (pos.target !== undefined && (long ? t.price > pos.target : t.price < pos.target)) {
      this.exit('target', pos.target, t.ts);
    }
  }

  private exit(kind: Fill['kind'], price: number, ts: number, reason?: string): void {
    const pos = this.position!;
    const dir = pos.side === 'long' ? 1 : -1;
    const points = (price - pos.entry) * dir * pos.qty;
    const r = pos.risk > 0 ? ((price - pos.entry) * dir) / pos.risk : 0;
    this.position = undefined;
    this.emit({ kind, side: pos.side, price, qty: pos.qty, ts, points, r, reason });
  }

  private emit(f: Fill): void {
    for (const l of this.listeners) l(f);
  }
}
