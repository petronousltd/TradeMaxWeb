import { BridgeCommand, BridgeLink, ExecEvent } from '../feeds/bridgeProtocol';
import { LiveBroker } from './liveBroker';
import { DEFAULT_LIVE_LIMITS, GateResult, LiveLimits, LiveRiskGate, OrderIntent, PropGuard, sanitizeLimits } from './liveRisk';
import { Broker, Fill, PaperBroker, Position } from './paper';
import { IS_WEB, WEB_NO_LIVE } from '../web/flags';

/**
 * Order routing PAPER ↔ LIVE and the LIVE safety controller.
 *
 * Every order source asks the router for its broker (`router.for('creamer')`, `'tm'`, `'algo'`, `'tv'`,
 * `'setups:<detector>'`, `'manual'`). The returned SourceBroker sends to the paper broker unless LiveTrading
 * routes that source live:
 *  - PAPER (default, every app start): nothing is live.
 *  - LIVE MANUAL: only the 'manual' source (Buy/Sell/Flatten, Setups "Trade" buttons) — each order needs a
 *    confirmation unless the user ticked "skip for this session".
 *  - LIVE AUTO: manual as above + the automatic sources the user enabled one by one (all off by default).
 * Arming needs a connected v2 bridge, an account the bridge reported with orders allowed, and the account name
 * typed as confirmation. Nothing about the mode or the enabled sources is persisted.
 */

export type LiveMode = 'paper' | 'live-manual' | 'live-auto';
export const MANUAL_SOURCE = 'manual';
export const AUTO_SOURCES: Record<string, string> = {
  creamer: 'TM Creamer strategy',
  tm: 'Trade manager',
  algo: 'Exec algos',
  tv: 'TradingView alerts',
  autotrade: 'Report auto-trade (Optimizer daily pick)',
};
export const PROP_WARNING =
  'Many prop firms (including Apex) restrict or prohibit fully automated trading on funded/PA accounts; check your firm’s rules — violations can forfeit the account.';

export interface KV {
  get(k: string): string | null;
  set(k: string, v: string): void;
}

/** localStorage with an in-memory fallback (tests, blocked storage). */
export function defaultKV(): KV {
  const mem = new Map<string, string>();
  return {
    get(k) {
      try {
        if (typeof localStorage !== 'undefined') return localStorage.getItem(k);
      } catch {
        /* blocked */
      }
      return mem.get(k) ?? null;
    },
    set(k, v) {
      try {
        if (typeof localStorage !== 'undefined') return localStorage.setItem(k, v);
      } catch {
        /* blocked */
      }
      mem.set(k, v);
    },
  };
}

export function memoryKV(init: Record<string, string> = {}): KV {
  const m = new Map(Object.entries(init));
  return { get: (k) => m.get(k) ?? null, set: (k, v) => void m.set(k, v) };
}

export const K_LIMITS = 'trademax.live.limits.v1';
export const K_LOCK = 'trademax.live.lock.v1';
export const K_AUDIT = 'trademax.live.audit.v1';
export const K_PROP_ACCOUNTS = 'trademax.live.propAccounts.v1';

export interface AuditEntry {
  ts: number;
  kind: 'mode' | 'order' | 'ack' | 'reject' | 'fill' | 'gate' | 'kill' | 'alert' | 'position' | 'account';
  text: string;
}

/** Persistent, capped audit trail of everything LIVE. */
export class AuditLog {
  entries: AuditEntry[] = [];
  private readonly cbs: Array<(e: AuditEntry) => void> = [];
  constructor(
    private readonly kv: KV,
    private readonly cap = 2000,
  ) {
    try {
      const v = JSON.parse(kv.get(K_AUDIT) ?? '[]') as AuditEntry[];
      if (Array.isArray(v)) this.entries = v.slice(-cap);
    } catch {
      /* corrupt → start empty */
    }
  }
  onAdd(cb: (e: AuditEntry) => void): void {
    this.cbs.push(cb);
  }
  add(ts: number, kind: AuditEntry['kind'], text: string): AuditEntry {
    const e = { ts, kind, text };
    this.entries.push(e);
    if (this.entries.length > this.cap) this.entries.splice(0, this.entries.length - this.cap);
    this.kv.set(K_AUDIT, JSON.stringify(this.entries));
    for (const cb of this.cbs) cb(e);
    return e;
  }
  toCsv(): string {
    const q = (s: string) => `"${s.replace(/"/g, '""')}"`;
    return ['time_utc,kind,text', ...this.entries.map((e) => `${new Date(e.ts).toISOString()},${e.kind},${q(e.text)}`)].join('\n');
  }
}

export interface ArmParams {
  mode: Exclude<LiveMode, 'paper'>;
  link: BridgeLink;
  account: string;
  /** What the user typed to confirm (must equal the account name). */
  typed: string;
  symbol: string;
  feedKind: string;
  pointValue: number;
  /**
   * Point value at a price, when it moves with the price (direct broker links: USD_JPY on a USD account = 1 ÷ price).
   * `pointValue` stays the fallback.
   */
  pointValueAt?: (price: number) => number | undefined;
  tick: number;
  lastPrice(): number | undefined;
  /** User acknowledged the prop-firm warning (required for LIVE AUTO on apex / prop accounts). */
  propAck?: boolean;
  /** Setups prop-tracker rules to enforce (apex / prop accounts). */
  prop?: PropGuard;
}

export interface LiveFillEvent {
  fill: Fill;
  source: string;
  /** Exit P&L in account currency. */
  pnl?: number;
  account: string;
  symbol: string;
}

/** The LIVE safety controller (one per app). */
export class LiveTrading {
  mode: LiveMode = 'paper';
  /** Automatic sources allowed to trade live in LIVE AUTO (never persisted; all off at start). */
  readonly sources = new Set<string>();
  /** Session-only: skip the manual order confirmation. */
  skipConfirm = false;
  /** Synchronous confirmation dialog for manual live orders (UI sets it; default refuses). */
  confirmFn: (text: string) => boolean = () => false;
  readonly gate: LiveRiskGate;
  readonly audit: AuditLog;
  /** Last logged position (qty @ avg) per account | symbol: P&L-only updates are not logged. */
  private readonly lastPosLog = new Map<string, string>();
  broker?: LiveBroker;
  link?: BridgeLink;
  account?: string;
  symbol = '';
  feedKind = '';
  private armId = 0;
  private pv = 0;
  private pvAt?: (price: number) => number | undefined;
  private lastPrice: () => number | undefined = () => undefined;
  private offExec?: () => void;
  private readonly changeCbs: Array<() => void> = [];
  private readonly alertCbs: Array<(level: 'warn' | 'info' | 'trade', text: string) => void> = [];
  private readonly fillCbs: Array<(e: LiveFillEvent) => void> = [];
  private readonly sourceFillCbs = new Map<string, Array<(f: Fill) => void>>();

  constructor(
    private readonly kv: KV = defaultKV(),
    readonly now: () => number = () => Date.now(),
  ) {
    let limits: Partial<LiveLimits> = {};
    try {
      limits = JSON.parse(kv.get(K_LIMITS) ?? '{}') as Partial<LiveLimits>;
    } catch {
      /* defaults */
    }
    this.gate = new LiveRiskGate({ ...DEFAULT_LIVE_LIMITS, ...limits });
    try {
      this.gate.restoreLock(JSON.parse(kv.get(K_LOCK) ?? 'null') ?? undefined, now());
    } catch {
      /* no lock */
    }
    this.audit = new AuditLog(kv);
  }

  get armed(): boolean {
    return this.mode !== 'paper';
  }

  onChange(cb: () => void): void {
    this.changeCbs.push(cb);
  }
  onAlert(cb: (level: 'warn' | 'info' | 'trade', text: string) => void): void {
    this.alertCbs.push(cb);
  }
  onLiveFill(cb: (e: LiveFillEvent) => void): void {
    this.fillCbs.push(cb);
  }
  /** SourceBroker subscription to live fills of positions that source opened. */
  onSourceFill(source: string, cb: (f: Fill) => void): () => void {
    const l = this.sourceFillCbs.get(source) ?? [];
    l.push(cb);
    this.sourceFillCbs.set(source, l);
    return () => {
      const i = l.indexOf(cb);
      if (i >= 0) l.splice(i, 1);
    };
  }

  private changed(): void {
    for (const cb of this.changeCbs) cb();
  }
  private alert(level: 'warn' | 'info' | 'trade', text: string): void {
    this.audit.add(this.now(), level === 'trade' ? 'fill' : 'alert', text);
    for (const cb of this.alertCbs) cb(level, text);
  }

  setLimits(p: Partial<LiveLimits>): LiveLimits {
    this.gate.limits = sanitizeLimits({ ...this.gate.limits, ...p });
    this.kv.set(K_LIMITS, JSON.stringify(this.gate.limits));
    this.audit.add(this.now(), 'gate', `limits changed: ${JSON.stringify(this.gate.limits)}`);
    this.changed();
    return this.gate.limits;
  }

  propAccounts(): string[] {
    try {
      const v = JSON.parse(this.kv.get(K_PROP_ACCOUNTS) ?? '[]') as string[];
      return Array.isArray(v) ? v : [];
    } catch {
      return [];
    }
  }
  setPropAccount(account: string, on: boolean): void {
    const s = new Set(this.propAccounts());
    if (on) s.add(account);
    else s.delete(account);
    this.kv.set(K_PROP_ACCOUNTS, JSON.stringify([...s]));
    this.changed();
  }
  isProp(feedKind: string, account: string): boolean {
    return feedKind === 'apex' || this.propAccounts().includes(account);
  }

  /** Why the bridge/account cannot be armed right now (undefined = it can). */
  canArm(link: BridgeLink | undefined, account: string | undefined): string | undefined {
    // Web version: only a broker link on the user's own account (never the server's shared keys, bridges or FIX).
    if (IS_WEB && !(link?.kind === 'broker' && link.ownAccount)) return WEB_NO_LIVE;
    if (!link) return 'the running feed has no trading connection (NT8 / Apex / MT5 bridge, or a broker account in Tools → Connections)';
    if (!link.connected) return 'bridge not connected';
    const h = link.hello;
    // Direct broker-API links (src/exec/brokers) carry no hello: the feed itself is the data source.
    if (link.kind !== 'broker' && (!h || h.v < 2)) return 'bridge is v1 (no hello) — install the v2 bridge (Tools → Bridges)';
    if (!account) return 'select an account reported by the bridge';
    const a = link.accounts.get(account);
    if (!a) return `account ${account} was not reported by the bridge`;
    if (!a.ordersAllowed) return `the bridge does not allow orders on ${a.name}${a.reason ? `: ${a.reason}` : ' (turn on "Allow order commands from TradeMax" in the bridge)'}`;
    try {
      // Another window may have tripped the lock since this one started (the lock key is shared by all windows).
      this.gate.restoreLock(JSON.parse(this.kv.get(K_LOCK) ?? 'null') ?? undefined, this.now());
    } catch {
      /* unreadable: keep the current lock state */
    }
    const lock = this.gate.lockedReason(this.now());
    if (lock) return `live trading is locked for today: ${lock}`;
    return undefined;
  }

  arm(p: ArmParams): { ok: true } | { ok: false; reason: string } {
    const why = this.canArm(p.link, p.account);
    if (why) return { ok: false, reason: why };
    const acct = p.link.accounts.get(p.account)!;
    // The confirmation must name THIS account exactly (case-sensitive): its name or its id/login. Leading/trailing
    // spaces and invisible characters (from copy-paste) are ignored.
    const typed = p.typed.replace(/[​-‍﻿]/g, '').trim();
    if (!typed || (typed !== acct.name && typed !== acct.id))
      return { ok: false, reason: `type "${acct.id !== acct.name ? acct.id : acct.name}" to arm` };
    if (!(p.pointValue > 0)) return { ok: false, reason: 'point value unknown' };
    if (!p.symbol) return { ok: false, reason: 'no chart symbol' };
    const prop = this.isProp(p.feedKind, p.account);
    if (p.mode === 'live-auto' && prop && !p.propAck) return { ok: false, reason: `prop account: acknowledge the warning first — ${PROP_WARNING}` };
    // The previous broker (kept after disarm to audit late events) knows the open position on this account:
    // a fresh one would start flat and let a second full entry past the max-position / "already open" checks.
    const prev = this.broker;
    this.detach();
    const id = ++this.armId;
    this.mode = p.mode;
    this.link = p.link;
    this.account = p.account;
    this.symbol = p.symbol;
    this.feedKind = p.feedKind;
    this.pv = p.pointValue;
    this.pvAt = p.pointValueAt;
    this.lastPrice = p.lastPrice;
    this.gate.chartSymbol = p.symbol;
    this.gate.prop = prop ? p.prop : undefined;
    this.sources.clear();
    const broker = new LiveBroker({
      send: (c) => this.sendCmd(c),
      account: p.account,
      symbol: p.symbol,
      approve: (i) => this.approve(i),
      sent: (c, i) => this.sent(c, i),
      pointValue: () => this.pointValue(this.lastPrice()),
      lastPrice: () => this.lastPrice(),
      tick: () => p.tick,
      algoStopTicks: () => this.gate.limits.algoStopTicks,
      now: this.now,
      refused: (what, why) => {
        this.alert('warn', `LIVE ${what} NOT DONE on ${p.symbol}: ${why}`);
      },
    });
    broker.onSourceFill((f, source) => this.onBrokerFill(f, source ?? 'external'));
    broker.onReject((oid, reason) => this.alert('warn', `LIVE order ${oid} rejected by the bridge: ${reason}`));
    if (prev) broker.adoptFrom(prev);
    // What the broker itself reported last wins: a position open before arming, or one closed while disconnected.
    const reported = p.link.positions.get(`${p.account}|${p.symbol}`);
    if (reported) broker.onExec(reported);
    this.broker = broker;
    this.offExec = p.link.onExec((ev) => {
      if (id === this.armId) this.onExec(ev);
    });
    p.link.onConnection((c) => {
      if (id === this.armId && !c && this.armed) this.disarm('bridge disconnected — positions keep their bridge-side SL/TP');
    });
    this.audit.add(this.now(), 'mode', `ARMED ${p.mode.toUpperCase()} on ${acct.name}${acct.demo === false ? ' (REAL account)' : acct.demo ? ' (demo/sim)' : ''} · ${p.symbol} · point value ${p.pointValue}${prop ? ' · prop rules enforced' : ''}`);
    this.changed();
    return { ok: true };
  }

  /** Point value at `price` (the price-dependent one when the link has it), else the armed value. */
  pointValue(price: number | undefined): number {
    const v = price !== undefined && price > 0 ? this.pvAt?.(price) : undefined;
    return v !== undefined && v > 0 && Number.isFinite(v) ? v : this.pv;
  }

  private detach(): void {
    this.offExec?.();
    this.offExec = undefined;
  }

  /**
   * Back to PAPER: no source routes live any more, so no new live orders. Live positions stay with their
   * bridge-side SL/TP; the last armed account's events (e.g. the kill switch's exit fills) keep being audited,
   * ledgered and risk-checked until the next arm.
   */
  disarm(reason: string): void {
    if (!this.armed) return;
    this.mode = 'paper';
    this.sources.clear();
    this.alert('warn', `LIVE disarmed → PAPER: ${reason}`);
    this.audit.add(this.now(), 'mode', `DISARMED (${reason})`);
    this.changed();
  }

  /** Kill switch: flatten every position + cancel working orders on the account, then PAPER. */
  kill(reason = 'kill switch'): boolean {
    const sent = this.flattenAll(reason);
    this.disarm(reason);
    return sent;
  }

  /**
   * Account-wide flatten (no symbol: every position + working order), sent even while the link reports itself
   * disconnected — a momentary drop must not swallow it. Audited either way.
   */
  private flattenAll(reason: string): boolean {
    const link = this.link;
    let sent = false;
    if (link && this.account) {
      sent = link.send({ t: 'flatten', account: this.account });
      this.broker?.clearPending();
      this.audit.add(this.now(), 'kill', `FLATTEN ALL + cancel working orders on ${this.account} (${reason}) — ${sent ? 'sent' : 'NOT SENT: bridge not connected'}`);
    } else this.audit.add(this.now(), 'kill', `kill switch (${reason}) — no live account armed`);
    return sent;
  }

  /** Does `source` currently trade live? */
  routesLive(source: string): boolean {
    if (this.mode === 'paper' || !this.broker) return false;
    if (source === MANUAL_SOURCE) return true;
    return this.mode === 'live-auto' && this.sources.has(source);
  }

  setSource(source: string, on: boolean): void {
    if (on && this.mode !== 'live-auto') return;
    if (on) this.sources.add(source);
    else this.sources.delete(source);
    this.audit.add(this.now(), 'mode', `LIVE AUTO source ${source} ${on ? 'ENABLED' : 'disabled'}`);
    this.changed();
  }

  /** Gate + manual confirmation + audit for one new order. */
  approve(i: OrderIntent & { tag: string }): GateResult {
    const now = this.now();
    if (!this.routesLive(i.source)) return this.refuse(i, `source ${i.source} is not routed live`);
    const g = this.gate.check(i, now);
    if (!g.ok) return this.refuse(i, g.reason);
    if (i.source === MANUAL_SOURCE && !this.skipConfirm) {
      const text =
        `LIVE ORDER — ${this.account}\n\nSymbol: ${i.symbol}\nSide: ${i.side.toUpperCase()}\nQty: ${i.qty}\nStop-loss: ${i.stop}\nTake-profit: ${i.target ?? '—'}\n` +
        `Risk: $${g.riskUsd.toFixed(2)} (point value ${i.pointValue})\n\nSend this REAL order?`;
      if (!this.confirmFn(text)) return this.refuse(i, 'not confirmed by the user');
    }
    this.audit.add(now, 'gate', `ALLOW ${i.source} ${i.side} ${i.qty} ${i.symbol} SL ${i.stop} TP ${i.target ?? '—'} risk $${g.riskUsd.toFixed(2)}`);
    return g;
  }

  private refuse(i: OrderIntent, reason: string): GateResult {
    this.audit.add(this.now(), 'gate', `REJECT ${i.source} ${i.side} ${i.qty} ${i.symbol}: ${reason}`);
    for (const cb of this.alertCbs) cb('warn', `LIVE order refused (${i.source}): ${reason}`);
    return { ok: false, reason };
  }

  private sendCmd(c: BridgeCommand): boolean {
    return !!this.link && this.link.connected && this.link.send(c);
  }

  private sent(c: BridgeCommand, i?: OrderIntent): void {
    const now = this.now();
    if (c.t === 'order') this.gate.recordOrder(now);
    this.audit.add(now, 'order', `SENT ${JSON.stringify(c)}${i ? ` (${i.source})` : ''}`);
  }

  private onExec(ev: ExecEvent): void {
    const now = this.now();
    if (ev.t === 'order-ack') this.audit.add(now, 'ack', `ACK ${ev.id} ${ev.status}${ev.brokerId ? ` #${ev.brokerId}` : ''}`);
    else if (ev.t === 'order-reject') this.audit.add(now, 'reject', `REJECT ${ev.id}: ${ev.reason}`);
    else if (ev.t === 'fill') this.audit.add(now, 'fill', `FILL ${ev.side} ${ev.qty} ${ev.symbol} @ ${ev.price} (${ev.role}) ${ev.account}`);
    else if (ev.t === 'position') {
      // Polled brokers re-send the position every ~2 s with a new open P&L: log only when size / price changes, or
      // the 2000-entry audit log fills with P&L noise and real events scroll away.
      const key = `${ev.account}|${ev.symbol}`;
      const sig = `${ev.qty}@${ev.avg}`;
      if (this.lastPosLog.get(key) !== sig) {
        this.lastPosLog.set(key, sig);
        this.audit.add(now, 'position', `POSITION ${ev.symbol} ${ev.qty} @ ${ev.avg}${ev.upnl !== undefined ? ` uPnL ${ev.upnl}` : ''}`);
      }
    }
    this.broker?.onExec(ev);
    if (ev.t === 'position' && ev.account === this.account && ev.symbol === this.symbol && ev.upnl !== undefined) this.checkLoss(this.gate.setUnrealized(ev.upnl, now));
    this.changed();
  }

  private onBrokerFill(f: Fill, source: string): void {
    const pnl = f.points === undefined ? undefined : f.points * this.pointValue(f.price);
    this.alert('trade', `LIVE ${f.kind} ${f.side} ${f.qty} ${this.symbol} @ ${f.price}${pnl !== undefined ? ` · ${pnl >= 0 ? '+' : ''}${pnl.toFixed(2)}` : ''} (${source})`);
    for (const cb of this.fillCbs) cb({ fill: f, source, pnl, account: this.account ?? '', symbol: this.symbol });
    for (const cb of this.sourceFillCbs.get(source) ?? []) cb(f);
    if (pnl === undefined) return;
    const left = Math.abs(this.broker?.netQty ?? 0);
    // The open P&L last reported covered the lots this exit just closed (now inside `pnl`): drop that share so the
    // closed part is not counted twice (flat → all of it).
    if (!left) this.gate.unrealized = 0;
    else this.gate.unrealized *= left / (left + f.qty);
    const closesTrade = !left && !this.broker?.closingPending;
    this.checkLoss(this.gate.onExit(pnl, f.qty, this.now(), closesTrade));
  }

  /**
   * A tripped daily-loss / consecutive-loss / prop limit: like the kill switch — flatten the whole account (the loss is
   * account-wide, not just the chart symbol), lock for the day, PAPER.
   */
  private checkLoss(lockReason: string | undefined): void {
    if (!lockReason) return;
    this.kv.set(K_LOCK, JSON.stringify(this.gate.lock ?? null));
    const sent = this.flattenAll(`risk lock: ${lockReason}`);
    this.alert(
      'warn',
      `LIVE locked for today: ${lockReason} — FLATTEN ALL positions + cancel working orders on ${this.account ?? '—'} ${sent ? 'sent' : 'NOT SENT (connection down) — flatten in the platform / at the broker NOW'}`,
    );
    this.disarm(`risk lock: ${lockReason}`);
  }

  /** Watchdog, call every ~500 ms: disconnect / stale data disarm, open-P&L daily-loss check. */
  tick(): void {
    if (!this.armed || !this.link) return;
    const now = this.now();
    if (!this.link.connected) return this.disarm('bridge disconnected — positions keep their bridge-side SL/TP');
    if (this.mode === 'live-auto') {
      const age = now - this.link.lastDataAt;
      if (age > this.gate.limits.staleSec * 1000) return this.disarm(`market data stale for ${Math.round(age / 1000)}s`);
    }
    // The broker's own open P&L (account currency, its own conversion) beats our point-value estimate.
    if (this.broker && this.broker.netQty) this.checkLoss(this.gate.setUnrealized(this.broker.upnl ?? this.broker.unrealized(this.lastPrice()), now));
    else this.gate.unrealized = 0; // closed by a position snapshot: no stale open P&L in the daily-loss check
  }
}

/**
 * The broker an order source uses. Same interface as the paper broker; routes to the live broker while
 * LiveTrading routes this source live, to the paper broker otherwise.
 */
/**
 * Which source opened the shared paper position (one PaperBroker per connect serves every source). Paper fills go only
 * to that source's listeners, so e.g. a manual paper stop no longer drives Creamer's session lock / trade management.
 * Unknown owner (direct PaperBroker use, two sources in one position) → every listener, as before.
 */
const paperOwner = new WeakMap<PaperBroker, string>();

export class SourceBroker implements Broker {
  private readonly offs: Array<() => void> = [];
  private disposed = false;
  constructor(
    readonly source: string,
    readonly paper: PaperBroker,
    private readonly live: LiveTrading,
  ) {}

  private lb(): LiveBroker | undefined {
    return this.live.routesLive(this.source) ? this.live.broker : undefined;
  }
  /** True when this source's orders go live right now. */
  get isLive(): boolean {
    return this.lb() !== undefined;
  }
  get position(): Position | undefined {
    const lb = this.lb();
    return lb ? lb.position : this.paper.position;
  }
  enter(side: 'long' | 'short', qty: number, stop: number, target: number | undefined, tag: string): void {
    const why = this.enterChecked(side, qty, stop, target, tag);
    if (why && this.isLive) this.live.broker?.reportRefusal('entry', `${this.source}: ${why}`);
  }
  /** Like enter, but returns why a live order was refused. */
  enterChecked(side: 'long' | 'short', qty: number, stop: number | undefined, target: number | undefined, tag: string, limit?: number): string | undefined {
    const lb = this.lb();
    if (lb) {
      // Switched to LIVE while this source's PAPER position / order is still open: it would look flat and a real
      // position would open on top of the paper one. Close the paper position first.
      const owner = paperOwner.get(this.paper);
      if ((this.paper.position || this.paper.hasPending) && (owner === this.source || owner === undefined))
        return 'a PAPER position / order of this source is still open — flatten it before trading live';
      return lb.enterFor(this.source, side, qty, stop, target, tag, limit);
    }
    if (stop === undefined) return 'stop required';
    this.claimPaper();
    this.paper.enter(side, qty, stop, target, tag);
    return undefined;
  }
  /** Flat → this source owns the coming paper position; joining another source's open position → owner unknown. */
  private claimPaper(): void {
    // A pending entry of another source makes this enter() a no-op in PaperBroker: ownership stays as it is.
    if (!this.paper.position && !this.paper.hasPending) paperOwner.set(this.paper, this.source);
    else if (paperOwner.get(this.paper) !== this.source && this.paper.position) paperOwner.delete(this.paper);
  }
  moveStop(price: number): void {
    const lb = this.lb();
    if (lb) lb.moveStop(price);
    else this.paper.moveStop(price);
  }
  setTarget(price: number | undefined): void {
    const lb = this.lb();
    if (lb) lb.setTarget(price);
    else this.paper.setTarget(price);
  }
  flatten(reason: string): void {
    const lb = this.lb();
    if (lb) return lb.flatten(reason);
    // Disarmed (PAPER) with a live position this source opened still open: Flatten must still reach the bridge.
    const live = this.live.broker;
    if (live && (live.netQty || live.hasPending) && live.owner === this.source) live.flatten(reason);
    this.paper.flatten(reason);
  }
  onFill(cb: (f: Fill) => void): void {
    this.paper.onFill((f) => {
      const owner = paperOwner.get(this.paper);
      if (owner === undefined || owner === this.source) cb(f);
    });
    if (!this.disposed) this.offs.push(this.live.onSourceFill(this.source, cb));
  }
  /** Stops live-fill delivery (the connect this broker belonged to is over). */
  dispose(): void {
    this.disposed = true;
    for (const off of this.offs.splice(0)) off();
  }
  marketChild(side: 'long' | 'short', qty: number, tag: string): boolean {
    const lb = this.lb();
    if (lb) return lb.marketChildFor(this.source, side, qty, tag);
    this.claimPaper();
    return this.paper.marketChild(side, qty, tag);
  }
}

/** Per-connect router: one SourceBroker per source over the connect's paper broker. */
export class OrderRouter {
  private readonly cache = new Map<string, SourceBroker>();
  constructor(
    readonly paper: PaperBroker,
    readonly live: LiveTrading,
  ) {}
  dispose(): void {
    for (const b of this.cache.values()) b.dispose();
  }
  for(source: string): SourceBroker {
    let b = this.cache.get(source);
    if (!b) {
      b = new SourceBroker(source, this.paper, this.live);
      this.cache.set(source, b);
    }
    return b;
  }
}
