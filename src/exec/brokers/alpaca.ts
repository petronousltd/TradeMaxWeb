import type { BridgeCommand, CancelCommand, FlattenCommand, ModifyCommand, OrderCommand } from '../../feeds/bridgeProtocol';
import { parseRfc3339Ms } from '../../feeds/alpaca';
import { Lookup, lookupOrder, outcomeUnknown, unknownText } from './outcome';
import type { BrokerAdapter, BrokerContext, BrokerKind, BrokerRequest, BrokerResponse } from './types';
import { STOP_MODIFY_REJECTED } from '../liveBroker';

/**
 * Alpaca Trading API v2 (US stocks). Docs: https://docs.alpaca.markets/reference
 *   account     GET    /v2/account                      → {id, account_number, status, currency, cash, equity, trading_blocked, …}
 *   order       POST   /v2/orders {symbol, qty, side, type, time_in_force, limit_price?, stop_price?, client_order_id,
 *                      order_class 'bracket' {take_profit {limit_price}, stop_loss {stop_price}} | 'oto' {stop_loss}}
 *               200 Order · 403 (buying power / shares) · 422 (bad input) {code, message}
 *   orders      GET    /v2/orders?status=all&nested=true&after=… (legs under the parent) — maps leg ids to sl / tp
 *   fills       GET    /v2/account/activities/FILL?direction=asc&page_token=<last id>   (polled every ~2 s)
 *   positions   GET    /v2/positions                    → [{symbol, qty, side, avg_entry_price, unrealized_pl}]
 *   modify      PATCH  /v2/orders/{stop-leg id} {stop_price} / {take-profit-leg id} {limit_price} / {parent id} {limit_price|stop_price}
 *   cancel      GET    /v2/orders:by_client_order_id?client_order_id=… → DELETE /v2/orders/{id}
 *   lookup      GET    /v2/orders:by_client_order_id after a timeout / 5xx on POST /v2/orders (outcome unknown —
 *                      not a rejection; never re-sent)
 *   flatten     cancel the symbol's open orders (bracket legs hold the shares), then DELETE /v2/positions/{symbol}
 *   kill        DELETE /v2/positions?cancel_orders=true
 *
 * Alpaca limits (docs "Orders at Alpaca"): bracket / OTO need time_in_force day or gtc, whole shares, no extended
 * hours; OTO orders cannot be replaced, so moving the stop of an OTO (order sent without a target) cancels the stop leg
 * and places a new stop order. Crypto has no stop orders → not supported here (stocks only).
 */

type Json = Record<string, unknown>;
const num = (x: unknown): number => (typeof x === 'number' ? x : typeof x === 'string' && x !== '' ? Number(x) : NaN);
const str = (x: unknown): string | undefined => (typeof x === 'string' ? x : typeof x === 'number' ? String(x) : undefined);

const DONE = new Set(['filled', 'canceled', 'expired', 'replaced', 'rejected', 'done_for_day', 'stopped', 'suspended']);

export const ALPACA_SETUP =
  'Alpaca: Tools → Connections → Alpaca — environment paper (start here) or live, and the API key id + secret key of THAT environment (Alpaca dashboard → API keys; paper and live keys differ). ' +
  'Trades the Alpaca feed symbols (US stocks, whole shares; every entry is a bracket / OTO order with its stop).';

function parse(r: BrokerResponse): unknown {
  try {
    return JSON.parse(r.body) as unknown;
  } catch {
    return undefined;
  }
}

/** Error text of a failed Alpaca response ({code, message}); never contains credentials. */
export function alpacaError(r: BrokerResponse): string {
  const j = parse(r) as Json | undefined;
  const msg = j && typeof j === 'object' && typeof j.message === 'string' ? j.message : r.status === 0 ? r.body : '';
  return r.status ? `HTTP ${r.status}${msg ? `: ${msg}` : ''}` : msg || 'not sent';
}

/** Alpaca sub-penny rule: ≥ $1 → 2 decimals, < $1 → 4 decimals. */
export function alpacaPrice(p: number): string {
  return p >= 1 ? p.toFixed(2) : p.toFixed(4);
}

export interface AlpacaBrokerOptions {
  pollMs?: number;
  /** Delay between flatten retries while cancels settle (default 700 ms). */
  retryMs?: number;
}

interface OrderRef {
  cmdId: string;
  role: 'entry' | 'sl' | 'tp' | 'exit';
}

export class AlpacaBroker implements BrokerAdapter {
  readonly broker = 'alpaca';
  readonly label = 'Alpaca';
  private ctx?: BrokerContext;
  accountId = '';
  private env: 'paper' | 'live' = 'paper';
  private ready = false;
  private stopped = true;
  private timer?: ReturnType<typeof setInterval>;
  private polling = false;
  private pollCount = 0;
  private startIso = '';
  /** Last FILL activity id seen (page_token cursor). */
  private cursor?: string;
  /** Alpaca order id → TradeMax id + role. */
  private readonly orders = new Map<string, OrderRef>();
  /** TradeMax ids sent this session → parent Alpaca order id. */
  private readonly ours = new Map<string, string | undefined>();
  private readonly reported = new Set<string>();
  private readonly seenFills = new Set<string>();
  private readonly cancelRequested = new Set<string>();
  private posSymbols = new Set<string>();
  private net = new Map<string, number>();
  private slSeq = 0;
  /** TradeMax id → Alpaca id of the standalone stop that replaced its OTO stop leg (later stop moves replace it). */
  private readonly replacedStops = new Map<string, string>();
  private chain: Promise<void> = Promise.resolve();
  /** Orders whose send outcome is still unknown (looked up again on every poll; never re-sent). */
  private readonly unresolved = new Set<string>();
  ready$: Promise<void> = Promise.resolve();

  constructor(private readonly o: AlpacaBrokerOptions = {}) {}

  start(ctx: BrokerContext): void {
    this.ctx = ctx;
    this.stopped = false;
    this.startIso = new Date(ctx.now()).toISOString();
    this.ready$ = this.init().catch((e) => ctx.status('error', String((e as Error)?.message ?? e)));
  }

  stop(): void {
    this.stopped = true;
    this.ready = false;
    clearInterval(this.timer);
    this.timer = undefined;
  }

  private req(r: BrokerRequest): Promise<BrokerResponse> {
    return this.ctx!.transport.request('alpaca', r);
  }

  private emit(m: Record<string, unknown>): void {
    if (!this.stopped) this.ctx?.emit(m);
  }

  private async init(): Promise<void> {
    const ctx = this.ctx!;
    const s = await ctx.transport.settings('alpaca');
    this.env = s.environment === 'live' ? 'live' : 'paper';
    if (!s.hasKeyId || !s.hasSecretKey) {
      ctx.status('error', `API key id / secret key not set. ${ALPACA_SETUP}`);
      return;
    }
    if (!(await this.refreshAccount(true))) return;
    const ar = await this.req({ method: 'GET', path: '/v2/account/activities/FILL', query: { direction: 'desc', page_size: 1 } });
    const last = ar.status === 200 ? (parse(ar) as Json[] | undefined) : undefined;
    if (Array.isArray(last) && last[0]) this.cursor = str(last[0].id);
    await this.refreshPositions();
    this.ready = true;
    ctx.status('info', `connected · ${this.env === 'paper' ? 'paper (demo)' : 'LIVE'} account ${this.accountId}`);
    clearInterval(this.timer);
    this.timer = setInterval(() => void this.poll(), this.o.pollMs ?? 2000);
  }

  async refreshAccount(first = false): Promise<boolean> {
    const r = await this.req({ method: 'GET', path: '/v2/account' });
    const a = r.status === 200 ? (parse(r) as Json | undefined) : undefined;
    if (!a || typeof a !== 'object') {
      this.ctx?.status(first ? 'error' : 'warn', `account: ${alpacaError(r)}${r.status === 401 || r.status === 403 ? ` — check the ${this.env} API keys` : ''}`);
      if (first) this.emit({ t: 'account', id: this.accountId || 'alpaca', name: `Alpaca ${this.env}`, ordersAllowed: false, reason: alpacaError(r), demo: this.env === 'paper' });
      return false;
    }
    this.accountId = str(a.account_number) ?? str(a.id) ?? 'alpaca';
    const blocked = a.trading_blocked === true ? 'trading blocked' : a.account_blocked === true ? 'account blocked' : a.trade_suspended_by_user === true ? 'trading suspended by user' : a.status !== undefined && a.status !== 'ACTIVE' ? `account status ${String(a.status)}` : undefined;
    this.emit({
      t: 'account',
      id: this.accountId,
      name: `Alpaca ${this.env} ${this.accountId}`,
      balance: num(a.cash),
      equity: num(a.equity),
      currency: str(a.currency) ?? 'USD',
      ordersAllowed: !blocked,
      reason: blocked,
      demo: this.env === 'paper',
    });
    return true;
  }

  /** Positions → one event per symbol (+ zero for the chart symbol / closed ones). */
  async refreshPositions(): Promise<void> {
    const r = await this.req({ method: 'GET', path: '/v2/positions' });
    const arr = r.status === 200 ? parse(r) : undefined;
    if (!Array.isArray(arr)) {
      this.ctx?.status('warn', `positions: ${alpacaError(r)}`);
      return;
    }
    const now = new Set<string>();
    const net = new Map<string, number>();
    for (const p of arr as Json[]) {
      const symbol = str(p.symbol);
      const q = Math.abs(num(p.qty));
      if (!symbol || !(q > 0)) continue;
      const qty = p.side === 'short' || num(p.qty) < 0 ? -q : q;
      now.add(symbol);
      net.set(symbol, qty);
      this.emit({ t: 'position', account: this.accountId, symbol, qty, avg: num(p.avg_entry_price) || 0, upnl: num(p.unrealized_pl) });
    }
    const chart = this.ctx!.symbol.trim().toUpperCase();
    for (const s of new Set([...this.posSymbols, chart])) if (!now.has(s)) this.emit({ t: 'position', account: this.accountId, symbol: s, qty: 0, avg: 0 });
    this.posSymbols = now;
    this.net = net;
  }

  /** Learns order ids (parent = entry, stop leg = sl, limit leg = tp) and reports rejected / cancelled entries. */
  private learn(o: Json): void {
    const id = str(o.id);
    const cid = str(o.client_order_id);
    if (!id) return;
    const known = this.orders.get(id);
    const ourId = cid && this.ours.has(cid) ? cid : undefined;
    if (ourId) {
      this.orders.set(id, { cmdId: ourId, role: 'entry' });
      this.ours.set(ourId, id);
      const st = str(o.status) ?? '';
      if ((st === 'rejected' || st === 'canceled' || st === 'expired') && !(num(o.filled_qty) > 0) && !this.reported.has(ourId)) {
        this.reported.add(ourId);
        if (st === 'canceled' && this.cancelRequested.has(ourId)) this.emit({ t: 'order-ack', id: ourId, account: this.accountId, status: 'cancelled', brokerId: id });
        else this.emit({ t: 'order-reject', id: ourId, account: this.accountId, reason: `order ${st}` });
      }
    }
    const parent = ourId ? { cmdId: ourId } : known && known.role === 'entry' ? known : undefined;
    for (const leg of (o.legs as Json[] | undefined) ?? []) {
      const lid = str(leg.id);
      if (!lid || !parent) continue;
      const t = str(leg.type);
      this.orders.set(lid, { cmdId: parent.cmdId, role: t === 'stop' || t === 'stop_limit' || t === 'trailing_stop' ? 'sl' : 'tp' });
    }
  }

  async poll(): Promise<void> {
    if (this.polling || this.stopped || !this.accountId) return;
    this.polling = true;
    try {
      if (this.unresolved.size) await this.recheckUnresolved();
      const or = await this.req({ method: 'GET', path: '/v2/orders', query: { status: 'all', nested: true, limit: 200, after: this.startIso, direction: 'asc' } });
      const orders = or.status === 200 ? parse(or) : undefined;
      if (Array.isArray(orders)) for (const o of orders as Json[]) this.learn(o);
      const q: Record<string, string | number> = { direction: 'asc', page_size: 100 };
      if (this.cursor) q.page_token = this.cursor;
      else q.after = this.startIso;
      const ar = await this.req({ method: 'GET', path: '/v2/account/activities/FILL', query: q });
      const acts = ar.status === 200 ? parse(ar) : undefined;
      if (!Array.isArray(acts)) this.ctx?.status('warn', `fills: ${alpacaError(ar)}`);
      else {
        let fills = 0;
        for (const a of acts as Json[]) {
          if (this.onActivity(a)) fills++;
          this.cursor = str(a.id) ?? this.cursor;
        }
        if (fills) await this.refreshPositions();
      }
      if (++this.pollCount % 5 === 0) {
        await this.refreshAccount();
        await this.refreshPositions();
      }
    } finally {
      this.polling = false;
    }
  }

  /** One FILL activity → fill event (public for tests). */
  onActivity(a: Json): boolean {
    const aid = str(a.id);
    if (!aid || this.seenFills.has(aid)) return false;
    this.seenFills.add(aid);
    const symbol = str(a.symbol);
    const qty = num(a.qty);
    const price = num(a.price);
    if (!symbol || !(qty > 0) || !(price > 0)) return false;
    const side = String(a.side ?? '').startsWith('buy') ? 'buy' : 'sell';
    const ref = this.orders.get(str(a.order_id) ?? '');
    let role: OrderRef['role'];
    if (ref) role = ref.role;
    else {
      const cur = this.net.get(symbol) ?? 0;
      role = cur !== 0 && Math.sign(cur) !== (side === 'buy' ? 1 : -1) ? 'exit' : 'entry';
    }
    const delta = side === 'buy' ? qty : -qty;
    this.net.set(symbol, (this.net.get(symbol) ?? 0) + delta);
    this.emit({
      t: 'fill',
      id: ref?.cmdId ?? `alpaca:${str(a.order_id) ?? aid}`,
      account: this.accountId,
      symbol,
      side,
      qty,
      price,
      ts: parseRfc3339Ms(String(a.transaction_time ?? '')) || this.ctx!.now(),
      role,
    });
    return true;
  }

  command(cmd: BridgeCommand): boolean {
    if (!this.ctx || this.stopped || !this.ready) return false;
    // One command at a time, in order: a kill-switch flatten must run after an in-flight order has landed (it would
    // otherwise miss the bracket that order opens), and a modify / cancel after the order it refers to.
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
    this.reported.add(id);
    this.emit({ t: 'order-reject', id, account: this.accountId, reason });
  }

  /** OrderCommand → POST /v2/orders body, or the refusal reason (public for tests). */
  orderBody(cmd: OrderCommand): Json | string {
    const symbol = cmd.symbol.trim().toUpperCase();
    if (symbol.includes('/')) return 'crypto is not supported (Alpaca has no stop / bracket orders for crypto)';
    if (!(cmd.sl! > 0)) return 'no stop-loss on the order (TradeMax sends every entry with its stop-loss)';
    if (!Number.isInteger(cmd.qty) || cmd.qty <= 0) return 'Alpaca bracket / OTO orders need whole shares';
    const body: Json = {
      symbol,
      qty: String(cmd.qty),
      side: cmd.side,
      type: cmd.type,
      time_in_force: cmd.tif === 'gtc' ? 'gtc' : 'day',
      client_order_id: cmd.id,
      order_class: cmd.tp! > 0 ? 'bracket' : 'oto',
      stop_loss: { stop_price: alpacaPrice(cmd.sl!) },
    };
    if (cmd.tp! > 0) body.take_profit = { limit_price: alpacaPrice(cmd.tp!) };
    if (cmd.type === 'limit') body.limit_price = alpacaPrice(cmd.price!);
    if (cmd.type === 'stop') body.stop_price = alpacaPrice(cmd.price!);
    return body;
  }

  private async order(cmd: OrderCommand): Promise<void> {
    const body = this.orderBody(cmd);
    if (typeof body === 'string') return this.reject(cmd.id, body);
    this.ours.set(cmd.id, undefined);
    const r = await this.req({ method: 'POST', path: '/v2/orders', body });
    let o = parse(r) as Json | undefined;
    if (outcomeUnknown(r)) {
      // Timeout / reset / 5xx: Alpaca may have the bracket (even filled). Find it by client id; never re-send.
      const l = await lookupOrder(() => this.lookup(cmd.id), 3, this.o.retryMs ?? 700);
      if (l.state === 'absent') return this.reject(cmd.id, `${alpacaError(r)} — order not found at Alpaca`);
      if (l.state === 'unknown') {
        this.unresolved.add(cmd.id);
        this.ctx?.status('error', unknownText(cmd.id, 'Alpaca', `${alpacaError(r)}; lookup: ${l.error}`));
        return;
      }
      o = l.order;
    } else if (r.status !== 200 || !o || typeof o !== 'object' || !o.id) return this.reject(cmd.id, alpacaError(r));
    this.acked(cmd.id, o);
  }

  private acked(cmdId: string, o: Json): void {
    this.learn(o); // reports a rejected / cancelled / expired order itself
    if (!this.reported.has(cmdId)) this.emit({ t: 'order-ack', id: cmdId, account: this.accountId, status: str(o.status) ?? 'accepted', brokerId: str(o.id) });
  }

  /** GET /v2/orders:by_client_order_id: 200 → found, 404 → absent, anything else → unknown. */
  private async lookup(cmdId: string): Promise<Lookup<Json>> {
    const r = await this.req({ method: 'GET', path: '/v2/orders:by_client_order_id', query: { client_order_id: cmdId } });
    const o = r.status === 200 ? (parse(r) as Json | undefined) : undefined;
    if (o && typeof o === 'object' && o.id) return { state: 'found', order: o };
    if (r.status === 404) return { state: 'absent' };
    return { state: 'unknown', error: alpacaError(r) };
  }

  /** Orders with an unknown outcome: one more lookup per poll until Alpaca says whether they exist. */
  private async recheckUnresolved(): Promise<void> {
    for (const id of [...this.unresolved]) {
      const l = await this.lookup(id);
      if (l.state === 'unknown') continue;
      this.unresolved.delete(id);
      if (l.state === 'absent') this.reject(id, 'order not found at Alpaca after an unknown send outcome');
      else {
        this.ctx?.status('info', `order ${id} found at Alpaca after an unknown send outcome — now tracked`);
        this.acked(id, l.order);
      }
    }
  }

  /** The parent order of a TradeMax id with its legs (nested). */
  private async findOrder(cmdId: string): Promise<Json | undefined> {
    const r = await this.req({ method: 'GET', path: '/v2/orders', query: { status: 'all', nested: true, limit: 200, after: this.startIso, direction: 'desc' } });
    const arr = r.status === 200 ? parse(r) : undefined;
    let found = Array.isArray(arr) ? (arr as Json[]).find((o) => o.client_order_id === cmdId) : undefined;
    if (!found) {
      const br = await this.req({ method: 'GET', path: '/v2/orders:by_client_order_id', query: { client_order_id: cmdId } });
      const o = br.status === 200 ? (parse(br) as Json | undefined) : undefined;
      if (o && typeof o === 'object' && o.id) found = o;
    }
    if (found) this.learn(found);
    return found;
  }

  private async modify(cmd: ModifyCommand): Promise<void> {
    const parent = await this.findOrder(cmd.id);
    if (!parent) {
      this.ctx?.status('warn', `modify ${cmd.id}: order not found`);
      return this.stopNotMoved(cmd);
    }
    const legs = ((parent.legs as Json[] | undefined) ?? []).filter((l) => !DONE.has(String(l.status)));
    const ok: string[] = [];
    /** PATCH (replace) an order; the replacement's Alpaca id, or undefined when refused. */
    const patch = async (orderId: string, body: Json, role: OrderRef['role']): Promise<string | undefined> => {
      const r = await this.req({ method: 'PATCH', path: `/v2/orders/${orderId}`, body });
      const o = parse(r) as Json | undefined;
      if (r.status === 200 && o?.id) {
        this.orders.set(String(o.id), { cmdId: cmd.id, role });
        return String(o.id);
      }
      this.ctx?.status('warn', `modify ${cmd.id}: ${alpacaError(r)}`);
      return undefined;
    };
    if (cmd.price! > 0 && !DONE.has(String(parent.status)) && !(num(parent.filled_qty) > 0)) {
      const key = parent.type === 'stop' ? 'stop_price' : 'limit_price';
      if (await patch(String(parent.id), { [key]: alpacaPrice(cmd.price!) }, 'entry')) ok.push('price');
    }
    if (cmd.sl! > 0) {
      const leg = legs.find((l) => l.type === 'stop' || l.type === 'stop_limit');
      const replaced = parent.order_class === 'oto' ? this.replacedStops.get(cmd.id) : undefined;
      if (replaced) {
        // The OTO stop leg was already swapped for a standalone stop (cancelled leg): move that stop instead.
        const nid = await patch(replaced, { stop_price: alpacaPrice(cmd.sl!) }, 'sl');
        if (nid) {
          this.replacedStops.set(cmd.id, nid);
          ok.push('sl');
        }
      } else if (!leg) this.ctx?.status('warn', `modify ${cmd.id}: no open stop-loss leg`);
      else if (parent.order_class !== 'oto') {
        if (await patch(String(leg.id), { stop_price: alpacaPrice(cmd.sl!) }, 'sl')) ok.push('sl');
      } else if (await this.replaceOtoStop(cmd.id, parent, leg, cmd.sl!)) ok.push('sl');
      if (!ok.includes('sl')) this.stopNotMoved(cmd);
    }
    if (cmd.tp! > 0) {
      const leg = legs.find((l) => l.type === 'limit');
      if (!leg) this.ctx?.status('warn', `modify ${cmd.id}: no take-profit leg (the order was sent without a target)`);
      else if (await patch(String(leg.id), { limit_price: alpacaPrice(cmd.tp!) }, 'tp')) ok.push('tp');
    }
    if (ok.length) this.emit({ t: 'order-ack', id: cmd.id, account: this.accountId, status: 'modified' });
  }

  /** OTO orders cannot be replaced (Alpaca docs): cancel the stop leg, then place a standalone stop for the filled qty. */
  private async replaceOtoStop(cmdId: string, parent: Json, leg: Json, sl: number): Promise<boolean> {
    if (!(num(parent.filled_qty) > 0)) {
      this.ctx?.status('warn', `modify ${cmdId}: an OTO stop cannot be changed before the entry fills (Alpaca does not replace OTO orders)`);
      return false;
    }
    const d = await this.req({ method: 'DELETE', path: `/v2/orders/${String(leg.id)}` });
    if (d.status !== 204 && d.status !== 200) {
      this.ctx?.status('warn', `modify ${cmdId}: cannot cancel the old stop (${alpacaError(d)})`);
      return false;
    }
    const body = { symbol: String(parent.symbol), qty: String(leg.qty ?? parent.filled_qty), side: String(leg.side), type: 'stop', stop_price: alpacaPrice(sl), time_in_force: 'gtc', client_order_id: `${cmdId}-sl${++this.slSeq}` };
    for (let i = 0; i < 3; i++) {
      const r = await this.req({ method: 'POST', path: '/v2/orders', body });
      const o = parse(r) as Json | undefined;
      if (r.status === 200 && o?.id) {
        this.orders.set(String(o.id), { cmdId, role: 'sl' });
        this.replacedStops.set(cmdId, String(o.id));
        return true;
      }
      if (i === 2) this.ctx?.status('error', `modify ${cmdId}: the old stop was cancelled but the new stop was refused (${alpacaError(r)}) — POSITION UNPROTECTED, flatten or set a stop at Alpaca`);
      else await this.sleep();
    }
    return false;
  }

  /** A requested stop move did not happen: tell LiveBroker, which already showed the new stop. */
  private stopNotMoved(cmd: ModifyCommand): void {
    if (cmd.sl! > 0) this.emit({ t: 'order-ack', id: cmd.id, account: this.accountId, status: STOP_MODIFY_REJECTED });
  }

  private sleep(): Promise<void> {
    return new Promise((res) => setTimeout(res, this.o.retryMs ?? 700));
  }

  private async cancel(cmd: CancelCommand): Promise<void> {
    const parent = await this.findOrder(cmd.id);
    if (!parent) return this.ctx?.status('warn', `cancel ${cmd.id}: order not found`);
    this.cancelRequested.add(cmd.id);
    const r = await this.req({ method: 'DELETE', path: `/v2/orders/${String(parent.id)}` });
    if (r.status === 204 || r.status === 200) {
      this.reported.add(cmd.id);
      this.emit({ t: 'order-ack', id: cmd.id, account: this.accountId, status: 'cancelled', brokerId: String(parent.id) });
    } else this.ctx?.status('warn', `cancel ${cmd.id}: ${alpacaError(r)}`);
  }

  private async flatten(cmd: FlattenCommand): Promise<void> {
    if (!cmd.symbol) {
      // Kill switch: cancel every open order, then liquidate every position (207 multi-status per symbol).
      const r = await this.req({ method: 'DELETE', path: '/v2/positions', query: { cancel_orders: true } });
      const arr = parse(r);
      if (r.status !== 207 && r.status !== 200) this.ctx?.status('error', `kill switch: ${alpacaError(r)}`);
      if (Array.isArray(arr))
        for (const x of arr as Json[]) {
          const body = x.body as Json | undefined;
          if (body?.id) this.orders.set(String(body.id), { cmdId: 'flatten', role: 'exit' });
          if (num(x.status) >= 300) this.ctx?.status('error', `kill switch: ${String(x.symbol)} HTTP ${String(x.status)}`);
        }
      await this.refreshPositions();
      return;
    }
    const symbol = cmd.symbol.trim().toUpperCase();
    // Bracket legs hold the shares (and would outlive the position): cancel the symbol's open orders first.
    const or = await this.req({ method: 'GET', path: '/v2/orders', query: { status: 'open', symbols: symbol, nested: false, limit: 500 } });
    const open = or.status === 200 ? parse(or) : undefined;
    for (const o of (Array.isArray(open) ? (open as Json[]) : [])) {
      const cid = str(o.client_order_id);
      if (cid && this.ours.has(cid)) this.cancelRequested.add(cid);
      await this.req({ method: 'DELETE', path: `/v2/orders/${String(o.id)}` });
    }
    const hadOrders = Array.isArray(open) && open.length > 0;
    for (let i = 0; i < 4; i++) {
      const r = await this.req({ method: 'DELETE', path: `/v2/positions/${symbol}` });
      if (r.status === 200) {
        const o = parse(r) as Json | undefined;
        if (o?.id) this.orders.set(String(o.id), { cmdId: 'flatten', role: 'exit' });
        break;
      }
      if (r.status === 404) break; // no position
      if (i === 3 || !hadOrders) {
        this.ctx?.status('error', `flatten ${symbol}: ${alpacaError(r)}`);
        break;
      }
      await this.sleep(); // cancels still settling
    }
    await this.refreshPositions();
  }
}

export const ALPACA_BROKER: BrokerKind = {
  broker: 'alpaca',
  label: 'Alpaca (stocks)',
  feedKinds: ['alpaca'],
  setup: ALPACA_SETUP,
  create: () => new AlpacaBroker(),
};
