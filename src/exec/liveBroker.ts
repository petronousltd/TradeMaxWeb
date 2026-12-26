import { Trade } from '../core/types';
import { BridgeCommand, ExecEvent } from '../feeds/bridgeProtocol';
import { GateResult, OrderIntent } from './liveRisk';
import { Broker, Fill, Position } from './paper';

/**
 * LIVE broker: the Broker interface of the paper broker, routed to a TradeMax bridge (NT8 Account API / MT5
 * CTrade). Every new order goes through `approve` (risk gate + confirmation + audit, owned by LiveTrading)
 * before it is sent; every entry carries its stop-loss (and target) so the bracket lives bridge-side.
 * The position is rebuilt from bridge fills and overwritten by the bridge's authoritative position events.
 */
export interface LiveBrokerDeps {
  send(cmd: BridgeCommand): boolean;
  account: string;
  symbol: string;
  /** Gate + confirm (+ audit of the decision). Called once per new order, before sending. */
  approve(intent: OrderIntent & { tag: string }): GateResult;
  /** The order was handed to the bridge (rate limits count it). */
  sent(cmd: BridgeCommand, intent?: OrderIntent): void;
  pointValue(): number;
  lastPrice(): number | undefined;
  /** Price increment for algo protective stops. */
  tick(): number;
  algoStopTicks(): number;
  now(): number;
  /** A live command was refused or could not be sent: tell the trader (never silent). */
  refused?(what: string, reason: string): void;
}

/** Order-ack statuses after which an order can no longer fill (bridges and broker adapters spell them differently). */
/** order-ack status of a stop move (modify sl) the broker adapter could not apply. */
export const STOP_MODIFY_REJECTED = 'stop-modify-rejected';

const TERMINAL_ACK = new Set(['expired', 'cancelled', 'canceled', 'rejected', 'done_for_day', 'stopped', 'expired_in_match', 'deactivated']);

let seq = 0;
/** Unique, short (MT5 comments are ≤ 31 chars) TradeMax order id. */
export function newOrderId(now = Date.now()): string {
  seq = (seq + 1) % 100_000;
  return `TM${(now % 1e10).toString(36)}${seq.toString(36)}`;
}

export class LiveBroker implements Broker {
  position?: Position;
  /** Signed net position (+long / −short) and average price as reported by the bridge. */
  netQty = 0;
  avg = 0;
  /**
   * Open P&L of the position in account currency as the bridge / broker last reported it (its own currency
   * conversion); undefined until reported and after any fill changes the position (then estimated with the point value).
   */
  upnl?: number;
  /** Source that opened the current position (fills are reported to its SourceBroker). */
  owner?: string;
  private entryId?: string;
  /** Stop of the entry as first placed: R multiples and the "never loosen past it" check use it (moveStop trails). */
  private initialStop?: number;
  /** Stop before the first stop move the broker has not confirmed yet (restored if the adapter reports the move failed). */
  private stopBeforeMove?: number;
  /**
   * Signed qty of market child orders sent but not filled yet, per order id (max-position check of the next child):
   * a reject / terminal ack of one child drops only that child, the others are still working.
   */
  private inFlightById = new Map<string, number>();
  private get inFlight(): number {
    let sum = 0;
    for (const q of this.inFlightById.values()) sum += q;
    return sum;
  }
  private pending?: { id: string; side: 'long' | 'short'; qty: number; stop: number; target?: number; tag: string; source: string; limit?: number; filledAck?: boolean };
  /** The last entry that stopped working (cancelled / expired): a fill of it that is reported late still gets its stop. */
  private ended?: NonNullable<LiveBroker['pending']>;
  /**
   * Signed qty a position snapshot already showed before its entry fills arrived (brokers polled for both): those
   * fills are booked, but not added to the position a second time.
   */
  private covered = 0;
  private coveredAt = 0;
  private lastFillAt = 0;
  /** The position a flat position snapshot just closed (for a protective fill that arrives after the snapshot). */
  private lastClosed?: { netQty: number; avg: number; risk: number; owner?: string; at: number };
  /** True while late exit fills of a position the broker already reported flat are still being booked. */
  get closingPending(): boolean {
    return !!this.lastClosed;
  }
  private readonly fillCbs: Array<(f: Fill, source: string | undefined) => void> = [];
  private readonly rejectCbs: Array<(id: string, reason: string) => void> = [];

  constructor(private readonly d: LiveBrokerDeps) {}

  /**
   * Re-arm on the same account and symbol: take over what the previous broker knew (open position, working entry,
   * in-flight children, a just-closed position), since brokers / bridges re-send a position only when it changes.
   */
  adoptFrom(prev: LiveBroker): void {
    if (prev === this || prev.account !== this.account || prev.symbol !== this.symbol) return;
    this.position = prev.position;
    this.netQty = prev.netQty;
    this.avg = prev.avg;
    this.upnl = prev.upnl;
    this.owner = prev.owner;
    this.entryId = prev.entryId;
    this.initialStop = prev.initialStop;
    this.stopBeforeMove = prev.stopBeforeMove;
    this.inFlightById = new Map(prev.inFlightById);
    this.pending = prev.pending;
    this.ended = prev.ended;
    this.covered = prev.covered;
    this.coveredAt = prev.coveredAt;
    this.lastFillAt = prev.lastFillAt;
    this.lastClosed = prev.lastClosed;
  }

  get account(): string {
    return this.d.account;
  }
  get symbol(): string {
    return this.d.symbol;
  }
  get hasPending(): boolean {
    return this.pending !== undefined;
  }
  /** The working (not yet filled) entry, for chart / DOM display. */
  get working(): { side: 'long' | 'short'; qty: number; limit?: number } | undefined {
    const p = this.pending;
    return p ? { side: p.side, qty: p.qty, limit: p.limit } : undefined;
  }

  onFill(cb: (f: Fill) => void): void {
    this.fillCbs.push((f) => cb(f));
  }
  onSourceFill(cb: (f: Fill, source: string | undefined) => void): void {
    this.fillCbs.push(cb);
  }
  onReject(cb: (id: string, reason: string) => void): void {
    this.rejectCbs.push(cb);
  }

  /** Broker.enter for an anonymous source (prefer enterFor). */
  enter(side: 'long' | 'short', qty: number, stop: number, target: number | undefined, tag: string): void {
    const why = this.enterFor('manual', side, qty, stop, target, tag);
    if (why) this.d.refused?.('entry', why);
  }

  /**
   * Market entry (or a limit entry at `limit`) with a bridge-side SL (required) and optional TP. Returns the refusal
   * reason, if any. A limit entry's risk is checked at its own price.
   */
  enterFor(source: string, side: 'long' | 'short', qty: number, stop: number | undefined, target: number | undefined, tag: string, limit?: number): string | undefined {
    if (this.position || this.pending) return 'a live position or entry is already open — flatten it first';
    const last = this.d.lastPrice();
    if (last === undefined) return 'no last price yet';
    if (limit !== undefined && !(limit > 0)) return 'invalid limit price';
    const ref = limit ?? last;
    const intent: OrderIntent & { tag: string } = {
      source,
      symbol: this.d.symbol,
      side: side === 'long' ? 'buy' : 'sell',
      qty,
      stop,
      target,
      refPrice: ref,
      pointValue: this.d.pointValue(),
      positionQty: this.netQty,
      tag,
    };
    const g = this.d.approve(intent);
    if (!g.ok) return g.reason;
    const id = newOrderId(this.d.now());
    const cmd: BridgeCommand = {
      t: 'order',
      id,
      account: this.d.account,
      symbol: this.d.symbol,
      side: intent.side,
      qty,
      type: limit !== undefined ? 'limit' : 'market',
      ...(limit !== undefined ? { price: limit } : {}),
      sl: stop,
      tp: target,
      tif: 'day',
      tag: `${source}:${tag}`.slice(0, 60),
    };
    if (!this.d.send(cmd)) return 'bridge not connected';
    this.d.sent(cmd, intent);
    this.pending = { id, side, qty, stop: stop as number, target, tag, source, limit };
    this.entryId = id;
    this.initialStop = stop;
    this.stopBeforeMove = undefined;
    return undefined;
  }

  /** Cancels the working (unfilled) entry order at the bridge. */
  cancelPending(): boolean {
    const p = this.pending;
    // A partly filled entry can still be cancelled: the remainder stops working, the filled part stays open.
    if (!p) return false;
    const cmd: BridgeCommand = { t: 'cancel', id: p.id, account: this.d.account };
    if (!this.d.send(cmd)) {
      this.d.refused?.('cancel', 'bridge not connected — the entry order is still working');
      return false;
    }
    this.d.sent(cmd);
    this.endPending();
    return true;
  }

  /**
   * Moves the bridge-side stop. Refused when it is not a finite price, on the wrong side of the market (would close
   * the trade at once) or looser than the stop the entry was approved with (that would bypass the risk-per-trade check).
   */
  moveStop(price: number): void {
    const pos = this.position;
    if (!pos || !this.entryId) return;
    const no = (why: string) => this.d.refused?.('stop move', why);
    if (!(price > 0) || !Number.isFinite(price)) return no('invalid price');
    const dir = pos.side === 'long' ? 1 : -1;
    const last = this.d.lastPrice();
    if (last !== undefined && (price - last) * dir >= 0) return no('the stop would be on the wrong side of the market');
    if (this.initialStop !== undefined && (price - this.initialStop) * dir < 0) return no('looser than the approved stop');
    const cmd: BridgeCommand = { t: 'modify', id: this.entryId, account: this.d.account, sl: price };
    if (this.d.send(cmd)) {
      this.d.sent(cmd);
      this.stopBeforeMove ??= pos.stop;
      pos.stop = price;
    } else no('bridge not connected — the old stop is still in place');
  }

  setTarget(price: number | undefined): void {
    if (!this.position || !this.entryId || price === undefined || !(price > 0) || !Number.isFinite(price)) return;
    const cmd: BridgeCommand = { t: 'modify', id: this.entryId, account: this.d.account, tp: price };
    if (this.d.send(cmd)) {
      this.d.sent(cmd);
      this.position.target = price;
    } else this.d.refused?.('target move', 'bridge not connected — the old target is still in place');
  }

  /** Reports a refused command to the trader (alert + audit). */
  reportRefusal(what: string, why: string): void {
    this.d.refused?.(what, why);
  }

  private endPending(): void {
    if (this.pending) this.ended = this.pending;
    this.pending = undefined;
  }

  /** Forgets the working entry (an account-wide flatten was sent: it cancels it bridge-side). */
  clearPending(): void {
    this.pending = undefined;
  }

  /** Closes the symbol's position and cancels its working orders (bridge-side). Always allowed. */
  flatten(reason: string): void {
    const cmd: BridgeCommand = { t: 'flatten', account: this.d.account, symbol: this.d.symbol };
    if (this.d.send(cmd)) {
      this.d.sent(cmd);
      this.pending = undefined;
      this.inFlightById.clear();
    } else this.d.refused?.('FLATTEN', `bridge not connected — the live position on ${this.d.symbol} is still OPEN (${reason}); flatten it in your platform`);
  }

  /**
   * Exec-algo child order: opens (with the algo protective stop) or adds to a same-side position (with the
   * position's stop). False when refused (opposite position, no stop configured, gate).
   */
  marketChildFor(source: string, side: 'long' | 'short', qty: number, tag: string): boolean {
    if (!(qty > 0)) return false;
    if (this.position && this.position.side !== side) return false;
    if (this.pending) return false;
    const ref = this.d.lastPrice();
    if (ref === undefined) return false;
    const ticks = this.d.algoStopTicks();
    const stop = this.position ? this.position.stop : ticks > 0 ? ref + (side === 'long' ? -1 : 1) * ticks * this.d.tick() : undefined;
    const intent: OrderIntent & { tag: string } = { source, symbol: this.d.symbol, side: side === 'long' ? 'buy' : 'sell', qty, stop, refPrice: ref, pointValue: this.d.pointValue(), positionQty: this.netQty + this.inFlight, tag };
    const g = this.d.approve(intent);
    if (!g.ok) return false;
    const id = newOrderId(this.d.now());
    const cmd: BridgeCommand = { t: 'order', id, account: this.d.account, symbol: this.d.symbol, side: intent.side, qty, type: 'market', sl: stop, tif: 'day', tag: `${source}:${tag}`.slice(0, 60) };
    if (!this.d.send(cmd)) return false;
    this.d.sent(cmd, intent);
    this.inFlightById.set(id, side === 'long' ? qty : -qty);
    if (!this.position) {
      this.pending = { id, side, qty, stop: stop as number, tag, source };
      this.entryId = id;
      this.initialStop = stop;
      this.stopBeforeMove = undefined;
    }
    return true;
  }

  /** Unrealised P&L in account currency at `price`. */
  unrealized(price: number | undefined): number {
    if (!this.netQty || price === undefined) return 0;
    return (price - this.avg) * this.netQty * this.d.pointValue();
  }

  /** The live broker needs no trade stream for fills (the bridge reports them); kept for interface parity. */
  onTrade(t: Trade): void {
    void t;
  }

  onExec(ev: ExecEvent): void {
    if (ev.t === 'order-reject') {
      if (this.pending && ev.id === this.pending.id) this.pending = undefined;
      this.inFlightById.delete(ev.id); // that rejected child will not fill; other children are still working
      for (const cb of this.rejectCbs) cb(ev.id, ev.reason);
      return;
    }
    if (ev.t === 'order-ack') {
      if (TERMINAL_ACK.has(ev.status.toLowerCase())) this.inFlightById.delete(ev.id);
      if (ev.id === this.entryId && ev.status === 'modified') this.stopBeforeMove = undefined;
      if (ev.id === this.entryId && ev.status === STOP_MODIFY_REJECTED) {
        // The stop at the broker did not move: never show (or trail from) a stop that is not there.
        const prev = this.stopBeforeMove;
        this.stopBeforeMove = undefined;
        if (this.position && prev !== undefined) this.position.stop = prev;
        this.d.refused?.('stop move', `the broker did not apply the stop change${prev !== undefined ? ` — the last confirmed stop is ${prev}` : ''}; check the stop at the broker`);
        return;
      }
      // An entry that ended without (completely) filling — expired DAY / FOK order, cancelled at the broker — is no
      // longer working; otherwise every later entry would be refused as "already open". Fills arrive as fill events.
      if (this.pending && ev.id === this.pending.id && TERMINAL_ACK.has(ev.status.toLowerCase())) this.endPending();
      // "filled": the broker filled what it accepted — possibly less than asked (the adapter rounded the size down to
      // the lot step), so the filled-qty check alone would leave the entry pending forever and refuse every later one.
      else if (this.pending && ev.id === this.pending.id && ev.status.toLowerCase() === 'filled') {
        if (this.netQty !== 0) this.pending = undefined; // the fill was already booked (with its stop / target)
        else this.pending.filledAck = true; // the fill follows: it clears the entry after using its stop / target
      }
      return;
    }
    if (ev.t === 'fill') {
      if (ev.account !== this.d.account || ev.symbol !== this.d.symbol) return;
      this.applyFill(ev);
      return;
    }
    if (ev.t === 'position') {
      if (ev.account !== this.d.account || ev.symbol !== this.d.symbol) return;
      // Polled brokers can report the flat position before the fill that closed it: remember what was open so that
      // late SL / TP / exit fill is booked as its exit (P&L for the risk gate) instead of a phantom new entry.
      if (!ev.qty && this.netQty) this.lastClosed = { netQty: this.netQty, avg: this.avg, risk: this.position?.risk ?? 0, owner: this.owner, at: this.d.now() };
      const before = this.netQty;
      this.noteCovered(before, ev.qty);
      this.netQty = ev.qty;
      this.avg = ev.avg;
      this.upnl = ev.qty && ev.upnl !== undefined && Number.isFinite(ev.upnl) ? ev.upnl : undefined;
      if (!ev.qty) {
        this.position = undefined;
        this.owner = undefined;
        this.initialStop = undefined;
      } else if (this.position) {
        this.position.side = ev.qty > 0 ? 'long' : 'short';
        this.position.qty = Math.abs(ev.qty);
        this.position.entry = ev.avg;
        this.position.risk = Math.abs(ev.avg - (this.initialStop ?? this.position.stop));
      } else {
        const side = ev.qty > 0 ? 'long' : 'short';
        const p = this.pending?.side === side ? this.pending : undefined;
        // Our own entry, seen in the position before its fill was reported; else a position opened outside TradeMax
        // (or before this session): track it, owner unknown.
        if (p) {
          this.position = { side, qty: Math.abs(ev.qty), entry: ev.avg, stop: p.stop, target: p.target, risk: Math.abs(ev.avg - p.stop), openedAt: this.d.now(), tag: p.tag };
          this.owner = p.source;
        } else this.position = { side, qty: Math.abs(ev.qty), entry: ev.avg, stop: ev.avg, risk: 0, openedAt: this.d.now(), tag: 'external' };
      }
      // A market entry never rests: once the position stands still, what is left of it was not sent (the broker rounded
      // the size down to its step), so it must not block later entries.
      if (this.pending && this.pending.limit === undefined && ev.qty && ev.qty === before && !this.covered && this.lastFillAt && this.d.now() - this.lastFillAt > 5000) this.pending = undefined;
    }
  }

  /** A snapshot moved the position in the direction of an entry whose fill was not reported yet. */
  private noteCovered(before: number, after: number): void {
    const now = this.d.now();
    if (!after || now - this.coveredAt > 60_000) this.covered = 0;
    const delta = after - before;
    const p = this.pending;
    const left = p ? Math.max(0, p.qty - Math.abs(before)) * (p.side === 'long' ? 1 : -1) : this.inFlight;
    if (!delta || !left || Math.sign(delta) !== Math.sign(left) || Math.sign(after) !== Math.sign(left)) return;
    this.covered = Math.sign(left) * Math.min(Math.abs(left), Math.abs(this.covered + delta));
    this.coveredAt = now;
  }

  private applyFill(ev: Extract<ExecEvent, { t: 'fill' }>): void {
    if (!(ev.qty > 0) || !Number.isFinite(ev.price)) return; // a zero / malformed fill would make avg NaN
    const delta = ev.side === 'buy' ? ev.qty : -ev.qty;
    this.useInFlight(ev.id, delta);
    this.lastFillAt = this.d.now();
    this.upnl = undefined; // the reported open P&L was for the position before this fill
    // A protective / exit fill while flat closes what a position snapshot already zeroed — never a new position
    // (SL / TP / exit orders are reduce-only). Book it against the remembered position, or drop it if none.
    if (this.netQty === 0 && ev.role !== 'entry') {
      const lc = this.lastClosed;
      if (lc && Math.sign(lc.netQty) !== Math.sign(delta) && this.d.now() - lc.at < 120_000) {
        const dir = lc.netQty > 0 ? 1 : -1;
        const closed = Math.min(ev.qty, Math.abs(lc.netQty));
        // A multi-lot exit can arrive as several fills: book each against what is left, clear only when all closed.
        const left = Math.abs(lc.netQty) - closed;
        if (left > 1e-9) lc.netQty = dir * left;
        else this.lastClosed = undefined;
        const kind: Fill['kind'] = ev.role === 'sl' ? 'stop' : ev.role === 'tp' ? 'target' : 'flatten';
        this.emit(
          { kind, side: dir > 0 ? 'long' : 'short', price: ev.price, qty: closed, ts: ev.ts, points: (ev.price - lc.avg) * dir * closed, r: lc.risk > 0 ? ((ev.price - lc.avg) * dir) / lc.risk : 0, reason: ev.role === 'exit' ? 'bridge exit' : undefined },
          lc.owner ?? this.pending?.source,
        );
      } else this.lastClosed = undefined;
      return;
    }
    const prev = this.netQty;
    const prevAvg = this.avg;
    const source = this.owner ?? this.pending?.source;
    if (prev === 0 || Math.sign(prev) === Math.sign(delta)) {
      // The part a position snapshot already showed is in netQty / avg.
      const inside = this.covered && Math.sign(this.covered) === Math.sign(delta) && this.d.now() - this.coveredAt <= 60_000 ? Math.min(Math.abs(this.covered), ev.qty) : 0;
      this.covered = Math.abs(this.covered) - inside > 1e-9 ? this.covered - Math.sign(delta) * inside : 0;
      const add = ev.qty - inside;
      const next = prev + Math.sign(delta) * add;
      if (add > 1e-9) this.avg = (Math.abs(prev) * prevAvg + add * ev.price) / Math.abs(next);
      this.netQty = next;
      const p = this.pending ?? (this.ended?.id === ev.id ? this.ended : undefined);
      const side: 'long' | 'short' = delta > 0 ? 'long' : 'short';
      if (!this.position) {
        const stop = p?.stop ?? ev.price;
        this.position = { side, qty: Math.abs(next), entry: this.avg, stop, target: p?.target, risk: Math.abs(this.avg - stop), openedAt: ev.ts, tag: p?.tag ?? 'external' };
        this.owner = p?.source;
      } else {
        this.position.qty = Math.abs(next);
        this.position.entry = this.avg;
        this.position.risk = Math.abs(this.avg - (this.initialStop ?? this.position.stop));
      }
      if (p && (Math.abs(next) >= p.qty || p.filledAck)) this.pending = undefined;
      this.emit({ kind: 'entry', side, price: ev.price, qty: ev.qty, ts: ev.ts, reason: p?.tag }, source ?? this.owner);
      return;
    }
    // Reducing (or flipping) fill.
    const closed = Math.min(ev.qty, Math.abs(prev));
    const dir = prev > 0 ? 1 : -1;
    const pos = this.position;
    const risk = pos?.risk ?? 0;
    const points = (ev.price - prevAvg) * dir * closed;
    const r = risk > 0 ? ((ev.price - prevAvg) * dir) / risk : 0;
    const kind: Fill['kind'] = ev.role === 'sl' ? 'stop' : ev.role === 'tp' ? 'target' : 'flatten';
    this.netQty = prev + delta;
    if (this.netQty === 0 || Math.sign(this.netQty) !== Math.sign(prev)) {
      this.position = undefined;
      this.entryId = this.netQty === 0 ? undefined : this.entryId;
      if (this.netQty === 0) this.initialStop = undefined;
    } else if (pos) pos.qty = Math.abs(this.netQty);
    this.emit({ kind, side: dir > 0 ? 'long' : 'short', price: ev.price, qty: closed, ts: ev.ts, points, r, reason: ev.role === 'exit' ? 'bridge exit' : undefined }, source);
    if (!this.position) this.owner = undefined;
    const rest = ev.qty - closed;
    if (rest > 0) {
      // Flip: the remainder opens the opposite side.
      this.netQty = 0;
      this.avg = 0;
      this.applyFill({ ...ev, qty: rest, role: 'entry' });
    }
  }

  /**
   * A fill uses up in-flight child qty (same direction), never past zero: its own order's; a fill whose id is not a
   * tracked child (bridge did not echo it) uses up the oldest same-direction children.
   */
  private useInFlight(id: string, delta: number): void {
    let left = Math.abs(delta);
    const take = (oid: string, q: number) => {
      if (left <= 0 || Math.sign(q) !== Math.sign(delta)) return;
      const used = Math.min(left, Math.abs(q));
      left -= used;
      const rest = Math.abs(q) - used;
      if (rest > 1e-9) this.inFlightById.set(oid, Math.sign(q) * rest);
      else this.inFlightById.delete(oid);
    };
    const own = this.inFlightById.get(id);
    if (own !== undefined) return take(id, own);
    for (const [oid, q] of [...this.inFlightById]) take(oid, q);
  }

  private emit(f: Fill, source: string | undefined): void {
    for (const cb of this.fillCbs) cb(f, source);
  }
}
