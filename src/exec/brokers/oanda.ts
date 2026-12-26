import type { BridgeCommand, CancelCommand, FlattenCommand, ModifyCommand, OrderCommand } from '../../feeds/bridgeProtocol';
import { oandaError, oandaInstrument, oandaTime, parseJson } from '../../feeds/oanda';
import { STOP_MODIFY_REJECTED } from '../liveBroker';
import { Lookup, lookupOrder, outcomeUnknown, unknownText } from './outcome';
import type { BrokerAdapter, BrokerContext, BrokerKind, BrokerRequest, BrokerResponse } from './types';

/**
 * OANDA v20 REST trading (forex / CFDs). Docs: https://developer.oanda.com/rest-live-v20/introduction/
 *   account     GET  /v3/accounts/{id}/summary            → account {id, alias, currency, balance, NAV, unrealizedPL, lastTransactionID}
 *   precision   GET  /v3/accounts/{id}/instruments        → instruments[{name, displayPrecision, tradeUnitsPrecision}]
 *   order       POST /v3/accounts/{id}/orders  {order: {type MARKET|LIMIT|STOP, instrument, units (signed), price?,
 *                    timeInForce, positionFill, stopLossOnFill {price}, takeProfitOnFill {price}, clientExtensions {id},
 *                    tradeClientExtensions {id}}}
 *               201 {orderCreateTransaction, orderFillTransaction?, orderCancelTransaction?} · 400/404 {orderRejectTransaction?, errorMessage}
 *   fills       GET  /v3/accounts/{id}/transactions/sinceid?id=<last>   (polled every ~2 s) → ORDER_FILL, ORDER_CANCEL, *_REJECT
 *   positions   GET  /v3/accounts/{id}/openPositions      → positions[{instrument, long {units, averagePrice}, short {…}, unrealizedPL}]
 *   modify      PUT  /v3/accounts/{id}/trades/{tradeID | @clientTradeID}/orders {stopLoss {price}, takeProfit {price}}
 *               (a still-pending entry is replaced: PUT /orders/@{clientOrderID} with the full order spec)
 *   cancel      PUT  /v3/accounts/{id}/orders/@{clientOrderID}/cancel
 *   lookup      GET  /v3/accounts/{id}/orders/@{clientOrderID} → {order {state PENDING|FILLED|TRIGGERED|CANCELLED}} · 404
 *               after a timeout / 5xx on the order POST (outcome unknown — not a rejection; never re-sent)
 *   flatten     PUT  /v3/accounts/{id}/positions/{instrument}/close {longUnits, shortUnits: 'ALL' | 'NONE'}
 *               (+ cancels the instrument's pending entry orders; kill switch = every open position + every pending entry)
 *
 * Every order carries clientExtensions.id = tradeClientExtensions.id = the TradeMax order id, so the order and the trade
 * it opens can be addressed as "@<id>" (OrderSpecifier / TradeSpecifier). Do not use on MT4-linked accounts (OANDA:
 * client extensions must not be set there).
 */

type Json = Record<string, unknown>;
const num = (x: unknown): number => (typeof x === 'number' ? x : typeof x === 'string' && x !== '' ? Number(x) : NaN);
const str = (x: unknown): string | undefined => (typeof x === 'string' ? x : typeof x === 'number' ? String(x) : undefined);

const SL_REASONS = new Set(['STOP_LOSS_ORDER', 'GUARANTEED_STOP_LOSS_ORDER', 'TRAILING_STOP_LOSS_ORDER']);
const EXIT_REASONS = new Set(['MARKET_ORDER_TRADE_CLOSE', 'MARKET_ORDER_POSITION_CLOSEOUT', 'MARKET_ORDER_MARGIN_CLOSEOUT', 'MARKET_ORDER_DELAYED_TRADE_CLOSE']);
const ENTRY_ORDER_TYPES = new Set(['LIMIT', 'STOP', 'MARKET_IF_TOUCHED', 'MARKET']);

export const OANDA_SETUP =
  'OANDA: Tools → Connections → OANDA — environment practice (fxTrade Practice, start here) or live, your v20 account id (e.g. 101-004-1234567-001, shown in the OANDA hub) and a personal access token (My Account → Manage API Access). ' +
  'Trades the OANDA feed symbols (EUR_USD, XAU_USD, NAS100_USD …). Not for MT4-linked accounts.';

export interface OandaBrokerOptions {
  /** Transactions / positions poll interval (default 2000 ms). */
  pollMs?: number;
  /** Base delay between order lookups after an unknown send outcome (default 500 ms). */
  retryMs?: number;
}

interface Precision {
  price: number;
  units: number;
}

export class OandaBroker implements BrokerAdapter {
  readonly broker = 'oanda';
  readonly label = 'OANDA';
  private ctx?: BrokerContext;
  accountId = '';
  private env: 'practice' | 'live' = 'practice';
  private ready = false;
  private stopped = true;
  private timer?: ReturnType<typeof setInterval>;
  private polling = false;
  private pollCount = 0;
  private lastTx?: string;
  private readonly precision = new Map<string, Precision>();
  /** TradeMax ids of orders sent from this session. */
  private readonly ours = new Set<string>();
  /** Pending (not yet filled) entry orders: TradeMax id → order spec (for replace on modify). */
  private readonly pending = new Map<string, Json>();
  /** OANDA trade id → TradeMax id of the entry that opened it. */
  private readonly tradeCmd = new Map<string, string>();
  /** TradeMax id → OANDA trade id. */
  private readonly cmdTrade = new Map<string, string>();
  /** Transactions already reported (POST responses and the sinceid poll overlap). */
  private readonly seenTx = new Set<string>();
  private readonly cancelRequested = new Set<string>();
  private posInstruments = new Set<string>();
  private chain: Promise<void> = Promise.resolve();
  /** Orders whose send outcome is still unknown (looked up again on every poll; never re-sent). */
  private readonly unresolved = new Map<string, OrderCommand>();
  /** Resolves when start() finished its first account / position load (tests). */
  ready$: Promise<void> = Promise.resolve();

  constructor(private readonly o: OandaBrokerOptions = {}) {}

  start(ctx: BrokerContext): void {
    this.ctx = ctx;
    this.stopped = false;
    this.ready$ = this.init().catch((e) => ctx.status('error', String((e as Error)?.message ?? e)));
  }

  stop(): void {
    this.stopped = true;
    this.ready = false;
    clearInterval(this.timer);
    this.timer = undefined;
  }

  private req(r: BrokerRequest): Promise<BrokerResponse> {
    return this.ctx!.transport.request('oanda', r);
  }

  private path(p: string): string {
    return `/v3/accounts/${this.accountId}${p}`;
  }

  private emit(m: Record<string, unknown>): void {
    if (!this.stopped) this.ctx?.emit(m);
  }

  private async init(): Promise<void> {
    const ctx = this.ctx!;
    const s = await ctx.transport.settings('oanda');
    this.env = s.environment === 'live' ? 'live' : 'practice';
    this.accountId = typeof s.accountId === 'string' ? s.accountId.trim() : '';
    if (!s.hasToken || !this.accountId) {
      ctx.status('error', `account id / access token not set. ${OANDA_SETUP}`);
      return;
    }
    if (!(await this.refreshAccount(true))) return;
    await this.loadPrecision([oandaInstrument(ctx.symbol)]);
    await this.refreshPositions();
    this.ready = true;
    ctx.status('info', `connected · ${this.env === 'practice' ? 'practice (demo)' : 'LIVE fxTrade'} account ${this.accountId}`);
    clearInterval(this.timer);
    this.timer = setInterval(() => void this.poll(), this.o.pollMs ?? 2000);
  }

  /** Account summary → account event. Returns false when the account could not be read. */
  async refreshAccount(first = false): Promise<boolean> {
    const r = await this.req({ method: 'GET', path: this.path('/summary') });
    const a = r.status === 200 ? (parseJson(r)?.account as Json | undefined) : undefined;
    if (!a) {
      this.ctx?.status(first ? 'error' : 'warn', `account summary: ${oandaError(r)}${r.status === 401 ? ' — check the access token' : ''}`);
      if (first) this.emit({ t: 'account', id: this.accountId, name: `OANDA ${this.accountId}`, ordersAllowed: false, reason: oandaError(r), demo: this.env === 'practice' });
      return false;
    }
    if (first || this.lastTx === undefined) this.lastTx = str(a.lastTransactionID) ?? str(parseJson(r)?.lastTransactionID);
    this.emit({
      t: 'account',
      id: str(a.id) ?? this.accountId,
      name: `OANDA ${this.env} ${typeof a.alias === 'string' && a.alias ? a.alias : this.accountId}`,
      balance: num(a.balance),
      equity: num(a.NAV),
      upnl: num(a.unrealizedPL),
      currency: str(a.currency),
      ordersAllowed: true,
      demo: this.env === 'practice',
    });
    return true;
  }

  private async loadPrecision(instruments: string[]): Promise<void> {
    const need = instruments.filter((i) => /^[A-Z0-9]+_[A-Z0-9]+$/.test(i) && !this.precision.has(i));
    if (!need.length) return;
    const r = await this.req({ method: 'GET', path: this.path('/instruments'), query: { instruments: need.join(',') } });
    const arr = r.status === 200 ? ((parseJson(r)?.instruments as Json[] | undefined) ?? []) : [];
    for (const x of arr) {
      const name = str(x.name);
      const p = num(x.displayPrecision);
      const u = num(x.tradeUnitsPrecision);
      if (name && Number.isInteger(p)) this.precision.set(name, { price: p, units: Number.isInteger(u) ? u : 0 });
    }
  }

  private fmtPrice(instrument: string, p: number): string {
    const d = this.precision.get(instrument)?.price;
    return d !== undefined ? p.toFixed(d) : String(Number(p.toPrecision(10)));
  }

  private fmtUnits(instrument: string, qty: number): string | undefined {
    const d = this.precision.get(instrument)?.units ?? 0;
    const f = 10 ** d;
    const q = Math.floor(qty * f + 1e-9) / f;
    return q > 0 ? q.toFixed(d) : undefined;
  }

  /** One poll cycle: new transactions → fills / rejects; positions after fills; account every ~10 s. Public for tests. */
  async poll(): Promise<void> {
    if (this.polling || this.stopped || !this.accountId) return;
    this.polling = true;
    try {
      if (this.unresolved.size) await this.recheckUnresolved();
      if (this.lastTx === undefined) {
        await this.refreshAccount();
      } else {
        const r = await this.req({ method: 'GET', path: this.path('/transactions/sinceid'), query: { id: this.lastTx } });
        const j = r.status === 200 ? parseJson(r) : undefined;
        if (!j) this.ctx?.status('warn', `transactions: ${oandaError(r)}`);
        else {
          let fills = 0;
          for (const tx of (j.transactions as Json[] | undefined) ?? []) if (this.onTransaction(tx)) fills++;
          this.lastTx = str(j.lastTransactionID) ?? this.lastTx;
          if (fills) await this.refreshPositions();
        }
      }
      if (++this.pollCount % 5 === 0) {
        await this.refreshAccount();
        await this.refreshPositions();
      }
    } finally {
      this.polling = false;
    }
  }

  /** Handles one transaction; returns true for a fill. Public for tests. */
  onTransaction(tx: Json): boolean {
    const id = str(tx.id);
    if (id && this.seenTx.has(id)) return false;
    if (id) {
      this.seenTx.add(id);
      if (this.seenTx.size > 5000) this.seenTx.delete(this.seenTx.values().next().value as string);
    }
    const type = str(tx.type) ?? '';
    if (type === 'ORDER_FILL') return this.onFill(tx);
    if (type === 'ORDER_CANCEL') {
      const cid = str(tx.clientOrderID);
      const reason = str(tx.reason) ?? 'cancelled';
      if (!cid || !this.pending.has(cid) || reason === 'CLIENT_REQUEST_REPLACED') return false; // replaced by our modify
      this.pending.delete(cid);
      if (reason === 'CLIENT_REQUEST' || this.cancelRequested.delete(cid)) this.emit({ t: 'order-ack', id: cid, account: this.accountId, status: 'cancelled', brokerId: str(tx.orderID) });
      else this.emit({ t: 'order-reject', id: cid, account: this.accountId, reason: `cancelled by OANDA: ${reason}` });
      return false;
    }
    if (type.endsWith('_ORDER_REJECT')) {
      const cid = str((tx.clientExtensions as Json | undefined)?.id);
      if (cid && this.ours.has(cid)) {
        this.pending.delete(cid);
        this.unresolved.delete(cid); // the reject settles an unknown send outcome
        this.emit({ t: 'order-reject', id: cid, account: this.accountId, reason: str(tx.rejectReason) ?? 'rejected' });
      }
    }
    return false;
  }

  private onFill(tx: Json): boolean {
    const instrument = str(tx.instrument);
    const units = num(tx.units);
    const price = num(tx.price) > 0 ? num(tx.price) : num(tx.fullVWAP);
    if (!instrument || !Number.isFinite(units) || units === 0 || !(price > 0)) return false;
    const reason = str(tx.reason) ?? '';
    const opened = tx.tradeOpened as Json | undefined;
    const closed = [...((tx.tradesClosed as Json[] | undefined) ?? []), ...(tx.tradeReduced ? [tx.tradeReduced as Json] : [])];
    const clientOrderId = str(tx.clientOrderID);
    if (opened) {
      const tid = str(opened.tradeID);
      const cid = clientOrderId ?? str((opened.clientExtensions as Json | undefined)?.id);
      if (tid && cid) {
        this.tradeCmd.set(tid, cid);
        this.cmdTrade.set(cid, tid);
      }
    }
    if (clientOrderId) this.pending.delete(clientOrderId);
    let role: 'entry' | 'sl' | 'tp' | 'exit';
    if (SL_REASONS.has(reason)) role = 'sl';
    else if (reason === 'TAKE_PROFIT_ORDER') role = 'tp';
    else if (EXIT_REASONS.has(reason)) role = 'exit';
    else role = opened ? 'entry' : 'exit';
    let cmdId = role === 'entry' ? clientOrderId : undefined;
    if (!cmdId)
      for (const c of closed) {
        const tid = str(c.tradeID);
        const cid = (tid && this.tradeCmd.get(tid)) ?? str(c.clientTradeID);
        if (cid) {
          cmdId = cid;
          break;
        }
      }
    this.emit({
      t: 'fill',
      id: cmdId ?? clientOrderId ?? `oanda:${str(tx.orderID) ?? str(tx.id) ?? ''}`,
      account: this.accountId,
      symbol: instrument,
      side: units > 0 ? 'buy' : 'sell',
      qty: Math.abs(units),
      price,
      ts: oandaTime(tx.time) || this.ctx!.now(),
      role,
    });
    return true;
  }

  /** openPositions → one position event per instrument (+ zero for the chart symbol / closed ones). Public for tests. */
  async refreshPositions(): Promise<void> {
    const r = await this.req({ method: 'GET', path: this.path('/openPositions') });
    const j = r.status === 200 ? parseJson(r) : undefined;
    if (!j) {
      this.ctx?.status('warn', `positions: ${oandaError(r)}`);
      return;
    }
    const now = new Set<string>();
    for (const p of (j.positions as Json[] | undefined) ?? []) {
      const instrument = str(p.instrument);
      if (!instrument) continue;
      const long = (p.long as Json | undefined) ?? {};
      const short = (p.short as Json | undefined) ?? {};
      const lu = num(long.units) || 0;
      const su = num(short.units) || 0; // negative
      const qty = lu + su;
      if (!qty) continue;
      now.add(instrument);
      const avg = qty > 0 ? num(long.averagePrice) : num(short.averagePrice);
      this.emit({ t: 'position', account: this.accountId, symbol: instrument, qty, avg: avg > 0 ? avg : 0, upnl: num(p.unrealizedPL) });
    }
    const chart = oandaInstrument(this.ctx!.symbol);
    for (const s of new Set([...this.posInstruments, chart])) if (!now.has(s)) this.emit({ t: 'position', account: this.accountId, symbol: s, qty: 0, avg: 0 });
    this.posInstruments = now;
  }

  command(cmd: BridgeCommand): boolean {
    if (!this.ctx || this.stopped || !this.ready) return false;
    // One command at a time, in order: a kill-switch flatten must run after an in-flight order has landed (it would
    // otherwise miss the position that order opens), and a modify / cancel after the order it refers to.
    switch (cmd.t) {
      case 'order':
        this.enqueue(() => this.order(cmd));
        return true;
      case 'modify':
        this.enqueue(() => this.modify(cmd));
        return true;
      case 'cancel':
        this.enqueue(() => this.cancel(cmd));
        return true;
      case 'flatten':
        this.enqueue(() => this.flatten(cmd));
        return true;
      default:
        return true;
    }
  }

  private enqueue(fn: () => Promise<void>): void {
    this.chain = this.chain.then(fn).catch((e) => this.ctx?.status('warn', String((e as Error)?.message ?? e)));
  }

  /** Resolves when every queued command has finished (tests, shutdown). */
  idle(): Promise<void> {
    return this.chain;
  }

  private reject(id: string, reason: string): void {
    this.emit({ t: 'order-reject', id, account: this.accountId, reason });
  }

  /** OrderCommand → the v20 order request (public for tests). */
  orderSpec(cmd: OrderCommand): Json | string {
    const instrument = oandaInstrument(cmd.symbol);
    if (!(cmd.sl! > 0)) return 'no stop-loss on the order (TradeMax sends every entry with its stop-loss)';
    const units = this.fmtUnits(instrument, cmd.qty);
    if (!units) return `quantity ${cmd.qty} is below the instrument's unit precision`;
    const spec: Json = {
      type: cmd.type === 'market' ? 'MARKET' : cmd.type === 'limit' ? 'LIMIT' : 'STOP',
      instrument,
      units: cmd.side === 'buy' ? units : `-${units}`,
      timeInForce: cmd.type === 'market' ? 'FOK' : cmd.tif === 'gtc' ? 'GTC' : 'GFD',
      positionFill: 'DEFAULT',
      stopLossOnFill: { price: this.fmtPrice(instrument, cmd.sl!), timeInForce: 'GTC' },
      clientExtensions: { id: cmd.id, tag: 'TradeMax', comment: cmd.tag.slice(0, 120) },
      tradeClientExtensions: { id: cmd.id, tag: 'TradeMax' },
    };
    if (cmd.type !== 'market') spec.price = this.fmtPrice(instrument, cmd.price!);
    if (cmd.tp! > 0) spec.takeProfitOnFill = { price: this.fmtPrice(instrument, cmd.tp!), timeInForce: 'GTC' };
    return spec;
  }

  private async order(cmd: OrderCommand): Promise<void> {
    await this.loadPrecision([oandaInstrument(cmd.symbol)]);
    const spec = this.orderSpec(cmd);
    if (typeof spec === 'string') return this.reject(cmd.id, spec);
    this.ours.add(cmd.id);
    if (cmd.type !== 'market') this.pending.set(cmd.id, spec);
    const r = await this.req({ method: 'POST', path: this.path('/orders'), body: { order: spec } });
    const j = parseJson(r);
    if (outcomeUnknown(r)) {
      // Timeout / reset / 5xx: OANDA may have the order (even filled). Find it by client id; never re-send.
      const l = await lookupOrder(() => this.lookup(cmd.id), 3, this.o.retryMs ?? 500);
      if (l.state === 'absent') {
        this.pending.delete(cmd.id);
        return this.reject(cmd.id, `${oandaError(r)} — order not found at OANDA`);
      }
      if (l.state === 'unknown') {
        this.unresolved.set(cmd.id, cmd);
        this.ctx?.status('error', unknownText(cmd.id, 'OANDA', `${oandaError(r)}; lookup: ${l.error}`));
        return;
      }
      return this.found(cmd.id, l.order);
    }
    if (r.status !== 201 || !j) {
      this.pending.delete(cmd.id);
      const rej = (j?.orderRejectTransaction as Json | undefined) ?? undefined;
      if (rej?.id) this.seenTx.add(String(rej.id));
      const why = str(rej?.rejectReason) ?? str(j?.errorCode);
      return this.reject(cmd.id, `${why ? `${why}: ` : ''}${oandaError(r)}`);
    }
    const created = j.orderCreateTransaction as Json | undefined;
    const fill = j.orderFillTransaction as Json | undefined;
    const cancel = j.orderCancelTransaction as Json | undefined;
    if (created?.id) this.seenTx.add(String(created.id));
    if (cancel) {
      if (cancel.id) this.seenTx.add(String(cancel.id));
      this.pending.delete(cmd.id);
      return this.reject(cmd.id, `cancelled by OANDA: ${str(cancel.reason) ?? 'cancelled'}`);
    }
    this.emit({ t: 'order-ack', id: cmd.id, account: this.accountId, status: fill ? 'filled' : 'working', brokerId: str(created?.id) });
    if (fill && this.onTransaction(fill)) await this.refreshPositions();
  }

  /** GET /orders/@<client id>: 200 → found, 404 → absent, anything else → unknown. */
  private async lookup(cid: string): Promise<Lookup<Json>> {
    const r = await this.req({ method: 'GET', path: this.path(`/orders/@${cid}`) });
    const o = r.status === 200 ? (parseJson(r)?.order as Json | undefined) : undefined;
    if (o) return { state: 'found', order: o };
    if (r.status === 404) return { state: 'absent' };
    return { state: 'unknown', error: oandaError(r) };
  }

  /**
   * An order found by its client id after an unknown send outcome. Its fill / cancel transactions were not in a POST
   * response, so the transactions poll reports them (fills with their SL / TP-on-fill already attached by OANDA).
   */
  private found(cid: string, o: Json): void {
    const state = str(o.state) ?? '';
    if (state === 'CANCELLED') {
      this.pending.delete(cid);
      return this.reject(cid, 'order cancelled at OANDA');
    }
    this.emit({ t: 'order-ack', id: cid, account: this.accountId, status: state === 'FILLED' ? 'filled' : 'working', brokerId: str(o.id) });
  }

  /** Orders with an unknown outcome: one more lookup per poll until OANDA says whether they exist. */
  private async recheckUnresolved(): Promise<void> {
    for (const id of [...this.unresolved.keys()]) {
      const l = await this.lookup(id);
      if (l.state === 'unknown' || !this.unresolved.has(id)) continue;
      this.unresolved.delete(id);
      if (l.state === 'absent') {
        this.pending.delete(id);
        this.reject(id, 'order not found at OANDA after an unknown send outcome');
      } else {
        this.ctx?.status('info', `order ${id} found at OANDA after an unknown send outcome — now tracked`);
        this.found(id, l.order);
      }
    }
  }

  private async modify(cmd: ModifyCommand): Promise<void> {
    const spec = this.pending.get(cmd.id);
    if (spec) {
      // Entry not filled yet: replace the order with the updated spec (OANDA: PUT /orders/{spec} cancels + recreates).
      const instrument = String(spec.instrument);
      const next: Json = { ...spec };
      if (cmd.price! > 0) next.price = this.fmtPrice(instrument, cmd.price!);
      if (cmd.sl! > 0) next.stopLossOnFill = { price: this.fmtPrice(instrument, cmd.sl!), timeInForce: 'GTC' };
      if (cmd.tp! > 0) next.takeProfitOnFill = { price: this.fmtPrice(instrument, cmd.tp!), timeInForce: 'GTC' };
      const r = await this.req({ method: 'PUT', path: this.path(`/orders/@${cmd.id}`), body: { order: next } });
      if (r.status === 201 || r.status === 200) {
        this.pending.set(cmd.id, next);
        this.emit({ t: 'order-ack', id: cmd.id, account: this.accountId, status: 'modified' });
      } else this.ctx?.status('warn', `modify ${cmd.id}: ${oandaError(r)}`);
      return;
    }
    const trade = this.cmdTrade.get(cmd.id) ?? `@${cmd.id}`;
    const instrument = oandaInstrument(this.ctx!.symbol);
    const body: Json = {};
    if (cmd.sl! > 0) body.stopLoss = { price: this.fmtPrice(instrument, cmd.sl!), timeInForce: 'GTC' };
    if (cmd.tp! > 0) body.takeProfit = { price: this.fmtPrice(instrument, cmd.tp!), timeInForce: 'GTC' };
    if (!Object.keys(body).length) return;
    const r = await this.req({ method: 'PUT', path: this.path(`/trades/${trade}/orders`), body });
    if (r.status === 200) this.emit({ t: 'order-ack', id: cmd.id, account: this.accountId, status: 'modified' });
    else {
      this.ctx?.status('warn', `modify ${cmd.id}: ${oandaError(r)}`);
      if (cmd.sl! > 0) this.emit({ t: 'order-ack', id: cmd.id, account: this.accountId, status: STOP_MODIFY_REJECTED });
    }
  }

  private async cancel(cmd: CancelCommand): Promise<void> {
    this.cancelRequested.add(cmd.id);
    const r = await this.req({ method: 'PUT', path: this.path(`/orders/@${cmd.id}/cancel`) });
    const j = parseJson(r);
    if (r.status === 200) {
      const tx = j?.orderCancelTransaction as Json | undefined;
      if (tx?.id) this.seenTx.add(String(tx.id));
      this.pending.delete(cmd.id);
      this.emit({ t: 'order-ack', id: cmd.id, account: this.accountId, status: 'cancelled', brokerId: str(tx?.orderID) });
    } else {
      this.cancelRequested.delete(cmd.id);
      this.ctx?.status('warn', `cancel ${cmd.id}: ${oandaError(r)}`);
    }
  }

  /** Cancels pending entry orders (of one instrument, or all), then closes the position(s). */
  private async flatten(cmd: FlattenCommand): Promise<void> {
    const only = cmd.symbol ? oandaInstrument(cmd.symbol) : undefined;
    const orq: Record<string, string | number> = { state: 'PENDING', count: 500 };
    if (only) orq.instrument = only;
    const or = await this.req({ method: 'GET', path: this.path('/orders'), query: orq });
    for (const o of ((or.status === 200 ? parseJson(or)?.orders : undefined) as Json[] | undefined) ?? []) {
      if (!ENTRY_ORDER_TYPES.has(String(o.type)) || o.tradeID !== undefined) continue;
      const oid = str(o.id);
      if (!oid) continue;
      const cid = str((o.clientExtensions as Json | undefined)?.id);
      if (cid) this.cancelRequested.add(cid);
      const cr = await this.req({ method: 'PUT', path: this.path(`/orders/${oid}/cancel`) });
      if (cr.status !== 200) this.ctx?.status('warn', `flatten: cancel order ${oid}: ${oandaError(cr)}`);
    }
    const pr = await this.req({ method: 'GET', path: this.path('/openPositions') });
    const positions = ((pr.status === 200 ? parseJson(pr)?.positions : undefined) as Json[] | undefined) ?? [];
    if (pr.status !== 200) this.ctx?.status('error', `flatten: cannot read positions (${oandaError(pr)})`);
    for (const p of positions) {
      const instrument = str(p.instrument);
      if (!instrument || (only && instrument !== only)) continue;
      const lu = num((p.long as Json | undefined)?.units) || 0;
      const su = num((p.short as Json | undefined)?.units) || 0;
      if (!lu && !su) continue;
      const r = await this.req({ method: 'PUT', path: this.path(`/positions/${instrument}/close`), body: { longUnits: lu ? 'ALL' : 'NONE', shortUnits: su ? 'ALL' : 'NONE' } });
      const j = parseJson(r);
      if (r.status !== 200) {
        this.ctx?.status('error', `flatten ${instrument}: ${oandaError(r)}`);
        continue;
      }
      for (const k of ['longOrderFillTransaction', 'shortOrderFillTransaction']) {
        const tx = j?.[k] as Json | undefined;
        if (tx) this.onTransaction(tx);
      }
    }
    await this.refreshPositions();
  }
}

export const OANDA_BROKER: BrokerKind = {
  broker: 'oanda',
  label: 'OANDA (v20 REST)',
  feedKinds: ['oanda'],
  setup: OANDA_SETUP,
  create: () => new OandaBroker(),
};
