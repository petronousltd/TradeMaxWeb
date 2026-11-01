import { Trade } from '../core/types';
import { Broker, Fill, Position } from '../exec/paper';

/**
 * ATM-style brackets (NinjaTrader ATM / Sierra attached orders): one stop, several partial targets,
 * optional breakeven and trailing stop, all expressed in ticks from the actual entry fill.
 */

export interface BracketTarget {
  /** Distance from entry in ticks (> 0). */
  ticks: number;
  /** Share of the initial qty closed here (0..1]. */
  qtyFraction: number;
}

export interface BracketTemplate {
  name?: string;
  stopTicks: number;
  targets: BracketTarget[];
  /** Move the stop to entry ± breakevenOffsetTicks once price has gone this many ticks in favour. */
  breakevenAtTicks?: number;
  /** + = lock in ticks of profit, − = leave room below/above entry. Default 0. */
  breakevenOffsetTicks?: number;
  /** Once favourable excursion ≥ startTicks, keep the stop distanceTicks behind the best price. */
  trail?: { startTicks: number; distanceTicks: number };
}

/** Common presets. */
export const BRACKET_PRESETS: Record<string, BracketTemplate> = {
  scalp: { name: 'scalp', stopTicks: 8, targets: [{ ticks: 8, qtyFraction: 1 }] },
  twoTarget: {
    name: 'twoTarget',
    stopTicks: 12,
    targets: [
      { ticks: 12, qtyFraction: 0.5 },
      { ticks: 24, qtyFraction: 0.5 },
    ],
    breakevenAtTicks: 12,
    breakevenOffsetTicks: 1,
  },
  runner: {
    name: 'runner',
    stopTicks: 12,
    targets: [{ ticks: 12, qtyFraction: 0.5 }],
    breakevenAtTicks: 12,
    breakevenOffsetTicks: 0,
    trail: { startTicks: 20, distanceTicks: 10 },
  },
};

/** Returns human-readable problems; empty array = valid. */
export function validateTemplate(t: BracketTemplate): string[] {
  const errs: string[] = [];
  if (!(t.stopTicks > 0)) errs.push('stopTicks must be > 0');
  let sum = 0;
  for (const [i, tg] of t.targets.entries()) {
    if (!(tg.ticks > 0)) errs.push(`target ${i + 1}: ticks must be > 0`);
    if (!(tg.qtyFraction > 0 && tg.qtyFraction <= 1)) errs.push(`target ${i + 1}: qtyFraction must be in (0, 1]`);
    sum += tg.qtyFraction;
  }
  if (sum > 1 + 1e-9) errs.push('target qtyFractions sum to more than 1');
  if (t.breakevenAtTicks !== undefined && !(t.breakevenAtTicks > 0)) errs.push('breakevenAtTicks must be > 0');
  if (t.trail && !(t.trail.startTicks >= 0 && t.trail.distanceTicks > 0)) errs.push('trail needs startTicks ≥ 0 and distanceTicks > 0');
  return errs;
}

/**
 * Splits an integer qty across targets: floor(qty × fraction) each (at least 1 while qty remains);
 * whatever is left is a runner with no target (exits by stop / trail / flatten). If the fractions sum to 1,
 * rounding leftovers go to the last target instead.
 */
export function splitQty(qty: number, fractions: number[]): { targets: number[]; runner: number } {
  const out: number[] = [];
  let left = qty;
  for (const f of fractions) {
    const q = Math.min(left, Math.max(1, Math.floor(qty * f + 1e-9)));
    out.push(left > 0 ? q : 0);
    left -= out[out.length - 1];
  }
  const sum = fractions.reduce((a, b) => a + b, 0);
  if (left > 0 && out.length > 0 && Math.abs(sum - 1) < 1e-9) {
    out[out.length - 1] += left;
    left = 0;
  }
  return { targets: out, runner: left };
}

export interface WorkingTarget {
  price: number;
  qty: number;
  filled: boolean;
}

export interface BracketPosition extends Position {
  initialQty: number;
  targets: WorkingTarget[];
  /** Best price reached since entry (high for longs, low for shorts). */
  best: number;
}

/** Broker that supports multi-target brackets — what BracketManager needs. */
export interface BracketBroker extends Broker {
  readonly position?: BracketPosition;
  readonly tickSize: number;
  enterBracket(side: 'long' | 'short', qty: number, template: BracketTemplate, tag: string): void;
  onTrade(t: Trade): void;
  /** Working limit entry (click-to-trade): fills at `limit` once a trade reaches it. */
  enterBracketLimit?(side: 'long' | 'short', qty: number, template: BracketTemplate, limit: number, tag: string): void;
  /** Cancels a working (unfilled) entry; true when one was cancelled. */
  cancelPending?(): boolean;
  /** The working entry, if any (limit = undefined for a market entry waiting for the next trade). */
  readonly working?: { side: 'long' | 'short'; qty: number; limit?: number };
  /** Moves one unfilled target. */
  moveTarget?(index: number, price: number): void;
}

type Pending =
  | { mode: 'bracket'; side: 'long' | 'short'; qty: number; template: BracketTemplate; tag: string; limit?: number }
  | { mode: 'simple'; side: 'long' | 'short'; qty: number; stop: number; target?: number; tag: string; limit?: number };

/**
 * Paper broker with partial exits, same fill model as PaperBroker:
 *  - market entry fills at the next trade ± slippage; bracket prices are computed from that fill;
 *  - stop: first trade at/through the stop, filled at the WORSE of stop and trade (± slippage), whole remaining qty;
 *  - target: fills only when a trade prints THROUGH it (touch is not enough), at the target price, its own qty.
 * Each exit Fill carries its own qty, points (that qty) and R (per unit, vs. initial risk).
 * The entry trade itself never triggers exits.
 */
export class BracketPaperBroker implements BracketBroker {
  position?: BracketPosition;
  private pending?: Pending;
  private flattenReason?: string;
  private readonly listeners: Array<(f: Fill) => void> = [];

  constructor(
    readonly tickSize: number,
    private readonly slippage = 0,
  ) {
    if (!(tickSize > 0)) throw new Error('tickSize must be > 0');
  }

  onFill(cb: (f: Fill) => void): void {
    this.listeners.push(cb);
  }

  enterBracket(side: 'long' | 'short', qty: number, template: BracketTemplate, tag: string): void {
    if (this.position || this.pending || qty <= 0) return;
    const errs = validateTemplate(template);
    if (errs.length) throw new Error(`invalid bracket: ${errs.join('; ')}`);
    this.pending = { mode: 'bracket', side, qty, template, tag };
  }

  /** Broker-interface entry: absolute stop and one optional target for the full qty. */
  enter(side: 'long' | 'short', qty: number, stop: number, target: number | undefined, tag: string): void {
    if (this.position || this.pending || qty <= 0) return;
    this.pending = { mode: 'simple', side, qty, stop, target, tag };
  }

  /** Limit entry: waits until a trade reaches `limit` (buy: at or below, sell: at or above), fills AT the limit. */
  enterBracketLimit(side: 'long' | 'short', qty: number, template: BracketTemplate, limit: number, tag: string): void {
    if (this.position || this.pending || qty <= 0 || !(limit > 0)) return;
    const errs = validateTemplate(template);
    if (errs.length) throw new Error(`invalid bracket: ${errs.join('; ')}`);
    this.pending = { mode: 'bracket', side, qty, template, tag, limit };
  }

  cancelPending(): boolean {
    if (!this.pending) return false;
    this.pending = undefined;
    return true;
  }

  get working(): { side: 'long' | 'short'; qty: number; limit?: number } | undefined {
    const p = this.pending;
    return p ? { side: p.side, qty: p.qty, limit: p.limit } : undefined;
  }

  moveStop(price: number): void {
    if (this.position) this.position.stop = price;
  }

  moveTarget(index: number, price: number): void {
    const tg = this.position?.targets[index];
    if (!tg || tg.filled || !(price > 0)) return;
    tg.price = price;
    this.syncTarget();
  }

  /** Replaces all unfilled targets with a single target for the remaining qty (undefined = no target). */
  setTarget(price: number | undefined): void {
    const p = this.position;
    if (!p) return;
    p.targets = p.targets.filter((t) => t.filled);
    if (price !== undefined) p.targets.push({ price, qty: p.qty, filled: false });
    p.target = price;
  }

  flatten(reason: string): void {
    if (this.position) this.flattenReason = reason;
    this.pending = undefined;
  }

  onTrade(t: Trade): void {
    const pend = this.pending;
    if (pend) {
      // A limit entry waits for a trade at or through its price.
      if (pend.limit !== undefined && (pend.side === 'long' ? t.price > pend.limit : t.price < pend.limit)) return;
      return this.fillEntry(pend, t);
    }
    const pos = this.position;
    if (!pos) return;

    if (this.flattenReason !== undefined) {
      const reason = this.flattenReason;
      this.flattenReason = undefined;
      return this.exit('flatten', t.price, pos.qty, t.ts, reason);
    }
    const long = pos.side === 'long';
    pos.best = long ? Math.max(pos.best, t.price) : Math.min(pos.best, t.price);

    if (long ? t.price <= pos.stop : t.price >= pos.stop) {
      const px = long ? Math.min(t.price, pos.stop) - this.slippage : Math.max(t.price, pos.stop) + this.slippage;
      return this.exit('stop', px, pos.qty, t.ts);
    }
    for (const tg of pos.targets) {
      if (tg.filled || !(long ? t.price > tg.price : t.price < tg.price)) continue;
      tg.filled = true;
      const q = Math.min(tg.qty, pos.qty);
      if (q > 0) this.exit('target', tg.price, q, t.ts);
      if (!this.position) return;
    }
    this.syncTarget();
  }

  private fillEntry(p: Pending, t: Trade): void {
    this.pending = undefined;
    const long = p.side === 'long';
    const dir = long ? 1 : -1;
    // Limit entries fill at the limit (no slippage); market entries at the next trade ± slippage.
    const entry = p.limit !== undefined ? p.limit : long ? t.price + this.slippage : t.price - this.slippage;
    let stop: number;
    let targets: WorkingTarget[];
    if (p.mode === 'bracket') {
      const tk = this.tickSize;
      stop = px(entry - dir * p.template.stopTicks * tk);
      const { targets: qs } = splitQty(p.qty, p.template.targets.map((x) => x.qtyFraction));
      targets = p.template.targets
        .map((x, i) => ({ price: px(entry + dir * x.ticks * tk), qty: qs[i], filled: false }))
        .filter((x) => x.qty > 0);
    } else {
      stop = p.stop;
      targets = p.target !== undefined ? [{ price: p.target, qty: p.qty, filled: false }] : [];
    }
    this.position = {
      side: p.side,
      qty: p.qty,
      initialQty: p.qty,
      entry,
      stop,
      targets,
      risk: Math.abs(entry - stop),
      openedAt: t.ts,
      tag: p.tag,
      best: entry,
    };
    this.syncTarget();
    this.emit({ kind: 'entry', side: p.side, price: entry, qty: p.qty, ts: t.ts });
  }

  /** Position.target mirrors the nearest unfilled target (for UIs that show one target line). */
  private syncTarget(): void {
    const p = this.position;
    if (p) p.target = p.targets.find((t) => !t.filled)?.price;
  }

  private exit(kind: Fill['kind'], price: number, qty: number, ts: number, reason?: string): void {
    const pos = this.position!;
    const dir = pos.side === 'long' ? 1 : -1;
    const points = (price - pos.entry) * dir * qty;
    const r = pos.risk > 0 ? ((price - pos.entry) * dir) / pos.risk : 0;
    pos.qty -= qty;
    if (pos.qty <= 0) this.position = undefined;
    this.emit({ kind, side: pos.side, price, qty, ts, points, r, reason });
  }

  private emit(f: Fill): void {
    for (const l of this.listeners) l(f);
  }
}

export interface BracketState {
  breakevenDone: boolean;
  trailing: boolean;
  /** Max favourable excursion in ticks since entry. */
  mfeTicks: number;
}

/**
 * Drives a BracketBroker with a template: call `enter`, then `onTrade` for every trade. After the broker has
 * processed a trade (fills first, so a stop change never fills on the trade that caused it), the manager:
 *  - breakeven: once mfeTicks ≥ breakevenAtTicks, stop → entry ± breakevenOffsetTicks (only if that tightens it);
 *  - trail: once mfeTicks ≥ trail.startTicks, stop → best ∓ distanceTicks (only ever tightens).
 */
export class BracketManager {
  private template?: BracketTemplate;
  readonly state: BracketState = { breakevenDone: false, trailing: false, mfeTicks: 0 };

  constructor(readonly broker: BracketBroker) {}

  get position(): BracketPosition | undefined {
    return this.broker.position;
  }

  onFill(cb: (f: Fill) => void): void {
    this.broker.onFill(cb);
  }

  /** Queues a market entry with the bracket; ignored while a position or entry is working. */
  enter(side: 'long' | 'short', qty: number, template: BracketTemplate, tag = template.name ?? 'bracket'): void {
    if (this.broker.position) return;
    this.template = template;
    this.state.breakevenDone = false;
    this.state.trailing = false;
    this.state.mfeTicks = 0;
    this.broker.enterBracket(side, qty, template, tag);
  }

  flatten(reason: string): void {
    this.broker.flatten(reason);
  }

  /** Manual stop move (e.g. dragged on the chart). Breakeven / trail may still tighten it further. */
  moveStop(price: number): void {
    this.broker.moveStop(price);
  }

  /** Manual move of one unfilled target (dragged on the chart). */
  moveTarget(index: number, price: number): void {
    this.broker.moveTarget?.(index, price);
  }

  /** Working limit entry with this bracket (DOM click-to-trade). */
  enterLimit(side: 'long' | 'short', qty: number, template: BracketTemplate, limit: number, tag = template.name ?? 'limit'): void {
    if (this.broker.position || !this.broker.enterBracketLimit) return;
    this.template = template;
    this.state.breakevenDone = false;
    this.state.trailing = false;
    this.state.mfeTicks = 0;
    this.broker.enterBracketLimit(side, qty, template, limit, tag);
  }

  /** Cancels the working entry (true when there was one). */
  cancelWorking(): boolean {
    return this.broker.cancelPending?.() ?? false;
  }

  get working(): { side: 'long' | 'short'; qty: number; limit?: number } | undefined {
    return this.broker.working;
  }

  onTrade(t: Trade): void {
    this.broker.onTrade(t);
    const pos = this.broker.position;
    const tpl = this.template;
    if (!pos || !tpl) return;
    const tk = this.broker.tickSize;
    const long = pos.side === 'long';
    const dir = long ? 1 : -1;
    const mfe = Math.round(((pos.best - pos.entry) * dir) / tk + 1e-9);
    this.state.mfeTicks = Math.max(this.state.mfeTicks, mfe);
    const tighter = (p: number) => (long ? p > pos.stop : p < pos.stop);

    if (tpl.breakevenAtTicks !== undefined && !this.state.breakevenDone && this.state.mfeTicks >= tpl.breakevenAtTicks) {
      this.state.breakevenDone = true;
      const be = px(pos.entry + dir * (tpl.breakevenOffsetTicks ?? 0) * tk);
      if (tighter(be)) this.broker.moveStop(be);
    }
    if (tpl.trail && this.state.mfeTicks >= tpl.trail.startTicks) {
      this.state.trailing = true;
      const tr = px(pos.best - dir * tpl.trail.distanceTicks * tk);
      if (tighter(tr)) this.broker.moveStop(tr);
    }
  }
}

function px(x: number): number {
  return Number(x.toFixed(10));
}
