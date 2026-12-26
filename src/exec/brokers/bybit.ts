import type { BridgeCommand, CancelCommand, FlattenCommand, ModifyCommand, OrderCommand } from '../../feeds/bridgeProtocol';
import { STOP_MODIFY_REJECTED } from '../liveBroker';
import { num, strOf, SymbolFilters, toStep } from './binance';
import { Lookup, lookupOrder, outcomeUnknown, unknownText } from './outcome';
import type { BrokerAdapter, BrokerContext, BrokerKind } from './types';

/**
 * Bybit v5 linear USDT perpetuals through the user's own API key (signed in the desktop main process by
 * electron/brokers/bybit.cjs; the renderer never sees the key). Written from https://bybit-exchange.github.io/docs/v5/intro :
 *
 *   GET  /v5/market/instruments-info   priceFilter.tickSize, lotSizeFilter.qtyStep / minOrderQty / minNotionalValue
 *   GET  /v5/account/wallet-balance    accountType UNIFIED → totalWalletBalance / totalEquity (USD)
 *   POST /v5/order/create              entry with attached stopLoss / takeProfit (tpslMode Full), orderLinkId = TradeMax id;
 *                                      stop entries are conditional Market orders (triggerPrice + triggerDirection)
 *   POST /v5/order/amend               re-price / new SL-TP while the entry is still working
 *   POST /v5/position/trading-stop     new SL / TP once the position is open
 *   POST /v5/order/cancel              by orderLinkId
 *   POST /v5/order/cancel-all          flatten (symbol, or settleCoin USDT for the kill switch)
 *   GET  /v5/execution/list, /v5/position/list   polled every ~2 s → fill / position events
 *                                      (stopOrderType StopLoss / TakeProfit marks the protective executions)
 *   GET  /v5/order/realtime, /v5/order/history   find an order by orderLinkId after a timeout / 5xx on create
 *                                      (outcome unknown — not a rejection; never re-sent)
 * Every response carries retCode (0 = OK) and retMsg.
 */

const BROKER = 'bybit';
const NAME = 'Bybit (USDT perpetuals)';
const DEMO_HOSTS = ['api-testnet.bybit.com', 'api-demo.bybit.com'];
const CATEGORY = 'linear';

type Json = Record<string, unknown>;
type Role = 'entry' | 'sl' | 'tp' | 'exit';
type Result = { ok: true; data: Json } | { ok: false; error: string; unknown?: boolean };
/** Order states that will never fill. */
const DEAD = new Set(['Rejected', 'Cancelled', 'Deactivated']);

/** Filters of one symbol from a /v5/market/instruments-info response. */
export function bybitFilters(info: unknown, symbol: string): SymbolFilters | undefined {
  const list = ((info as Json)?.result as Json | undefined)?.list;
  if (!Array.isArray(list)) return undefined;
  const s = list.find((x) => (x as Json)?.symbol === symbol) as Json | undefined;
  if (!s) return undefined;
  const pf = (s.priceFilter ?? {}) as Json;
  const lf = (s.lotSizeFilter ?? {}) as Json;
  const step = num(lf.qtyStep) || 0;
  return { tick: num(pf.tickSize) || 0, step, marketStep: step, minQty: num(lf.minOrderQty) || 0, minNotional: num(lf.minNotionalValue) || 0 };
}

interface Tracked {
  id: string;
  symbol: string;
  type: OrderCommand['type'];
}

export class BybitBroker implements BrokerAdapter {
  readonly broker = BROKER;
  readonly label = NAME;

  private ctx?: BrokerContext;
  private timer?: ReturnType<typeof setInterval>;
  private stopped = true;
  private demo = false;
  private chain: Promise<void> = Promise.resolve();
  private pollQueued = false;
  private polls = 0;
  private bootTs = 0;
  private readonly filters = new Map<string, SymbolFilters>();
  private readonly orders = new Map<string, Tracked>();
  /** Bybit orderId of our flatten orders (role 'exit'). */
  private readonly exitOrders = new Set<string>();
  private readonly seenExec = new Set<string>();
  private readonly lastExecTs = new Map<string, number>();
  private readonly lastPos = new Map<string, string>();
  private readonly symbols = new Set<string>();
  /** Orders whose send outcome is still unknown (looked up again on every poll; never re-sent). */
  private readonly unresolved = new Map<string, OrderCommand>();

  constructor(
    private readonly pollMs = 2000,
    /** Base delay between order lookups after an unknown send outcome. */
    private readonly retryMs = 500,
  ) {}

  start(ctx: BrokerContext): void {
    this.ctx = ctx;
    this.stopped = false;
    this.symbols.add(ctx.symbol);
    this.enqueue(() => this.boot());
  }

  stop(): void {
    this.stopped = true;
    clearInterval(this.timer);
    this.timer = undefined;
  }

  command(cmd: BridgeCommand): boolean {
    if (!this.ctx || this.stopped) return false;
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

  /** Resolves when every queued command / poll has finished (tests, shutdown). */
  idle(): Promise<void> {
    return this.chain;
  }

  /** Queues one poll of executions / positions (/ wallet every 5th poll). */
  pollNow(): Promise<void> {
    if (!this.pollQueued) {
      this.pollQueued = true;
      this.enqueue(async () => {
        this.pollQueued = false;
        await this.poll();
      });
    }
    return this.chain;
  }

  private enqueue(fn: () => Promise<void>): void {
    this.chain = this.chain.then(fn).catch((e) => this.ctx?.status('warn', String((e as Error)?.message ?? e)));
  }

  // ───────────────────────────── REST ─────────────────────────────

  private async call(method: 'GET' | 'POST', path: string, params: Record<string, string | number | boolean>): Promise<Result> {
    const r = await this.ctx!.transport.request(BROKER, method === 'GET' ? { method, path, query: params } : { method, path, body: params });
    let data: Json | undefined;
    try {
      data = r.body ? (JSON.parse(r.body) as Json) : undefined;
    } catch {
      data = undefined;
    }
    if (r.status >= 200 && r.status < 300 && data && data.retCode === 0) return { ok: true, data: (data.result ?? {}) as Json };
    // retCode 10000 "Server Timeout" / 10016 "Server error": Bybit may still have executed the request.
    const unknown = outcomeUnknown(r) || data?.retCode === 10000 || data?.retCode === 10016;
    if (data && data.retCode !== undefined) return { ok: false, error: `${strOf(data.retCode)} ${strOf(data.retMsg)}`.trim(), unknown };
    return { ok: false, error: r.status ? `HTTP ${r.status}${r.body ? ` ${r.body.slice(0, 160)}` : ''}` : r.body || 'request not sent', unknown };
  }

  // ───────────────────────────── lifecycle ─────────────────────────────

  private async boot(): Promise<void> {
    const ctx = this.ctx!;
    const s = await ctx.transport.settings(BROKER);
    try {
      this.demo = DEMO_HOSTS.includes(new URL(String(s.baseUrl ?? 'https://api.bybit.com')).hostname);
    } catch {
      this.demo = false;
    }
    if (s.hasApiKey === false || s.hasApiSecret === false) {
      const reason = 'API key / secret not set (Tools → Connections → Bybit)';
      ctx.emit({ t: 'account', id: BROKER, name: NAME, currency: 'USD', ordersAllowed: false, reason, demo: this.demo });
      ctx.status('error', reason);
      return;
    }
    this.bootTs = ctx.now();
    if (!(await this.ensureFilters(ctx.symbol))) ctx.status('warn', `${ctx.symbol} is not a Bybit linear contract (instruments-info)`);
    await this.account();
    await this.positions();
    if (this.stopped) return;
    ctx.status('info', `connected${this.demo ? ' (testnet / demo)' : ''}`);
    this.timer = setInterval(() => void this.pollNow(), this.pollMs);
  }

  private async ensureFilters(symbol: string): Promise<SymbolFilters | undefined> {
    const have = this.filters.get(symbol);
    if (have) return have;
    const r = await this.ctx!.transport.request(BROKER, { method: 'GET', path: '/v5/market/instruments-info', query: { category: CATEGORY, symbol } });
    let f: SymbolFilters | undefined;
    try {
      f = r.status === 200 ? bybitFilters(JSON.parse(r.body), symbol) : undefined;
    } catch {
      f = undefined;
    }
    if (f) this.filters.set(symbol, f);
    return f;
  }

  private async account(): Promise<void> {
    const ctx = this.ctx!;
    const r = await this.call('GET', '/v5/account/wallet-balance', { accountType: 'UNIFIED' });
    const a = r.ok && Array.isArray(r.data.list) ? (r.data.list[0] as Json | undefined) : undefined;
    if (!r.ok || !a) {
      const reason = r.ok ? 'no UNIFIED wallet' : r.error;
      ctx.emit({ t: 'account', id: BROKER, name: NAME, currency: 'USD', ordersAllowed: false, reason, demo: this.demo });
      ctx.status('error', `account: ${reason}`);
      return;
    }
    const upnl = num(a.totalPerpUPL);
    ctx.emit({
      t: 'account',
      id: BROKER,
      name: NAME,
      balance: num(a.totalWalletBalance),
      equity: num(a.totalEquity),
      upnl: Number.isFinite(upnl) ? upnl : undefined,
      currency: 'USD',
      ordersAllowed: true,
      demo: this.demo,
    });
  }

  private async poll(): Promise<void> {
    if (this.stopped) return;
    if (++this.polls % 5 === 0) await this.account();
    await this.recheckUnresolved();
    for (const s of this.symbols) await this.executions(s);
    await this.positions();
  }

  // ───────────────────────────── fills / positions ─────────────────────────────

  private async executions(symbol: string): Promise<void> {
    const ctx = this.ctx!;
    const since = Math.max(this.bootTs, (this.lastExecTs.get(symbol) ?? 0) - 5000);
    const r = await this.call('GET', '/v5/execution/list', { category: CATEGORY, symbol, startTime: since, limit: 100 });
    if (!r.ok || !Array.isArray(r.data.list)) return;
    const list = (r.data.list as Json[]).slice().sort((a, b) => num(a.execTime) - num(b.execTime));
    for (const e of list) {
      const execId = strOf(e.execId);
      if (!execId || this.seenExec.has(execId)) continue;
      this.seenExec.add(execId);
      const type = strOf(e.execType);
      if (type !== 'Trade' && type !== 'BustTrade' && type !== 'AdlTrade' && type !== 'BlockTrade') continue;
      const qty = num(e.execQty);
      const price = num(e.execPrice);
      if (!(qty > 0) || !(price > 0)) continue;
      const ts = num(e.execTime) || ctx.now();
      this.lastExecTs.set(symbol, Math.max(ts, this.lastExecTs.get(symbol) ?? 0));
      const link = strOf(e.orderLinkId);
      const stopType = strOf(e.stopOrderType);
      let role: Role;
      if (stopType === 'StopLoss' || stopType === 'PartialStopLoss') role = 'sl';
      else if (stopType === 'TakeProfit' || stopType === 'PartialTakeProfit') role = 'tp';
      else if (link && this.orders.has(link)) role = 'entry';
      else if (this.exitOrders.has(strOf(e.orderId)) || type !== 'Trade') role = 'exit';
      else role = num(e.closedSize) > 0 ? 'exit' : 'entry';
      ctx.emit({ t: 'fill', id: link || strOf(e.orderId), account: BROKER, symbol, side: e.side === 'Buy' ? 'buy' : 'sell', qty, price, ts, role });
    }
    if (this.seenExec.size > 5000) for (const k of [...this.seenExec].slice(0, 2500)) this.seenExec.delete(k);
  }

  private async positionList(symbol?: string): Promise<Json[] | undefined> {
    const r = await this.call('GET', '/v5/position/list', symbol ? { category: CATEGORY, symbol } : { category: CATEGORY, settleCoin: 'USDT' });
    return r.ok && Array.isArray(r.data.list) ? (r.data.list as Json[]) : undefined;
  }

  private async positions(): Promise<void> {
    const ctx = this.ctx!;
    const list = await this.positionList();
    if (!list) return;
    const agg = new Map<string, { qty: number; avg: number; upnl: number }>();
    for (const p of list) {
      const sym = strOf(p.symbol);
      const size = num(p.size);
      if (!sym || !size) continue;
      const a = agg.get(sym) ?? { qty: 0, avg: 0, upnl: 0 };
      a.qty += p.side === 'Sell' ? -size : size;
      a.avg = num(p.avgPrice) || a.avg;
      a.upnl += num(p.unrealisedPnl) || 0;
      agg.set(sym, a);
      this.symbols.add(sym);
    }
    for (const sym of new Set([...this.symbols, ...agg.keys()])) {
      const a = agg.get(sym) ?? { qty: 0, avg: 0, upnl: 0 };
      const key = `${a.qty}|${a.avg}|${a.upnl}`;
      if (this.lastPos.get(sym) === key) continue;
      this.lastPos.set(sym, key);
      ctx.emit({ t: 'position', account: BROKER, symbol: sym, qty: a.qty, avg: a.avg, upnl: a.upnl });
    }
  }

  // ───────────────────────────── commands ─────────────────────────────

  private reject(id: string, reason: string): void {
    this.ctx!.emit({ t: 'order-reject', id, account: BROKER, reason });
  }

  private async order(cmd: OrderCommand): Promise<void> {
    const ctx = this.ctx!;
    const f = await this.ensureFilters(cmd.symbol);
    if (!f) return this.reject(cmd.id, `${cmd.symbol}: no Bybit linear instrument info`);
    const qty = toStep(cmd.qty, f.step, 'floor');
    if (!(Number(qty) > 0) || Number(qty) < f.minQty) return this.reject(cmd.id, `quantity ${cmd.qty} below the minimum ${f.minQty}`);
    const refPx = cmd.price ?? ctx.lastPrice();
    if (f.minNotional > 0 && refPx && Number(qty) * refPx < f.minNotional) return this.reject(cmd.id, `order value ${(Number(qty) * refPx).toFixed(2)} below the minimum notional ${f.minNotional} USDT`);
    const px = (x: number) => toStep(x, f.tick, 'round');
    const body: Record<string, string | number | boolean> = {
      category: CATEGORY,
      symbol: cmd.symbol,
      side: cmd.side === 'buy' ? 'Buy' : 'Sell',
      orderType: cmd.type === 'limit' ? 'Limit' : 'Market',
      qty,
      orderLinkId: cmd.id,
      positionIdx: 0,
    };
    if (cmd.type === 'limit') {
      body.price = px(cmd.price!);
      body.timeInForce = 'GTC';
    } else if (cmd.type === 'stop') {
      body.triggerPrice = px(cmd.price!);
      body.triggerDirection = cmd.side === 'buy' ? 1 : 2; // buy stop: price rises to the trigger; sell stop: falls
      body.triggerBy = 'LastPrice';
    }
    if (cmd.sl !== undefined || cmd.tp !== undefined) body.tpslMode = 'Full';
    if (cmd.sl !== undefined) {
      body.stopLoss = px(cmd.sl);
      body.slTriggerBy = 'LastPrice';
    }
    if (cmd.tp !== undefined) {
      body.takeProfit = px(cmd.tp);
      body.tpTriggerBy = 'LastPrice';
    }
    const r = await this.call('POST', '/v5/order/create', body);
    if (!r.ok && r.unknown) {
      // The SL / TP travel with the order, so a found order is already protected; only its existence is in doubt.
      const l = await lookupOrder(() => this.lookup(cmd), 3, this.retryMs);
      if (l.state === 'absent') return this.reject(cmd.id, `${r.error} — order not found at Bybit`);
      if (l.state === 'unknown') {
        this.unresolved.set(cmd.id, cmd);
        ctx.status('error', unknownText(cmd.id, 'Bybit', `${r.error}; lookup: ${l.error}`));
        return;
      }
      return this.accepted(cmd, l.order);
    }
    if (!r.ok) return this.reject(cmd.id, r.error);
    this.accepted(cmd, r.data);
  }

  private accepted(cmd: OrderCommand, o: Json): void {
    this.orders.set(cmd.id, { id: cmd.id, symbol: cmd.symbol, type: cmd.type });
    this.symbols.add(cmd.symbol);
    const st = strOf(o.orderStatus);
    if (DEAD.has(st) && !(num(o.cumExecQty) > 0)) {
      this.reject(cmd.id, `order ${st.toLowerCase()} at Bybit${o.rejectReason && o.rejectReason !== 'EC_NoError' ? ` (${strOf(o.rejectReason)})` : ''}`);
      return;
    }
    this.ctx!.emit({ t: 'order-ack', id: cmd.id, account: BROKER, status: st ? st.toLowerCase() : 'accepted', brokerId: strOf(o.orderId) || undefined });
  }

  /** Finds an order of ours by orderLinkId: open / recent orders first, then the order history. */
  private async lookup(cmd: OrderCommand): Promise<Lookup<Json>> {
    for (const path of ['/v5/order/realtime', '/v5/order/history']) {
      const r = await this.call('GET', path, { category: CATEGORY, symbol: cmd.symbol, orderLinkId: cmd.id });
      if (!r.ok) return { state: 'unknown', error: r.error };
      const hit = (Array.isArray(r.data.list) ? (r.data.list as Json[]) : []).find((o) => o.orderLinkId === cmd.id);
      if (hit) return { state: 'found', order: hit };
    }
    return { state: 'absent' };
  }

  /** Orders with an unknown outcome: one more lookup per poll until Bybit says whether they exist. */
  private async recheckUnresolved(): Promise<void> {
    for (const [id, cmd] of [...this.unresolved]) {
      const l = await this.lookup(cmd);
      if (l.state === 'unknown') continue;
      this.unresolved.delete(id);
      if (l.state === 'absent') this.reject(id, 'order not found at Bybit after an unknown send outcome');
      else {
        this.ctx!.status('info', `order ${id} found at Bybit after an unknown send outcome — now tracked`);
        this.accepted(cmd, l.order);
      }
    }
  }

  private async modify(cmd: ModifyCommand): Promise<void> {
    const ctx = this.ctx!;
    const tr = this.orders.get(cmd.id);
    const symbol = tr?.symbol ?? ctx.symbol;
    const f = this.filters.get(symbol);
    const px = (x: number) => toStep(x, f?.tick ?? 0, 'round');
    const errors: string[] = [];
    if (cmd.price !== undefined) {
      const r = await this.call('POST', '/v5/order/amend', { category: CATEGORY, symbol, orderLinkId: cmd.id, ...(tr?.type === 'stop' ? { triggerPrice: px(cmd.price) } : { price: px(cmd.price) }) });
      if (!r.ok) errors.push(`price: ${r.error}`);
    }
    if (cmd.sl !== undefined || cmd.tp !== undefined) {
      const levels: Record<string, string> = {};
      if (cmd.sl !== undefined) levels.stopLoss = px(cmd.sl);
      if (cmd.tp !== undefined) levels.takeProfit = px(cmd.tp);
      const pos = (await this.positionList(symbol)) ?? [];
      const open = pos.some((p) => num(p.size) > 0);
      const r = open
        ? await this.call('POST', '/v5/position/trading-stop', { category: CATEGORY, symbol, tpslMode: 'Full', positionIdx: 0, ...levels })
        : await this.call('POST', '/v5/order/amend', { category: CATEGORY, symbol, orderLinkId: cmd.id, ...levels });
      if (!r.ok) errors.push(`sl/tp: ${r.error}`);
    }
    if (errors.length) {
      ctx.status('error', `modify ${cmd.id}: ${errors.join('; ')}`);
      if (cmd.sl !== undefined && errors.some((e) => e.startsWith('sl/tp'))) ctx.emit({ t: 'order-ack', id: cmd.id, account: BROKER, status: STOP_MODIFY_REJECTED });
    } else ctx.emit({ t: 'order-ack', id: cmd.id, account: BROKER, status: 'modified' });
  }

  private async cancel(cmd: CancelCommand): Promise<void> {
    const ctx = this.ctx!;
    const symbol = this.orders.get(cmd.id)?.symbol ?? ctx.symbol;
    const r = await this.call('POST', '/v5/order/cancel', { category: CATEGORY, symbol, orderLinkId: cmd.id });
    if (!r.ok) ctx.status('warn', `cancel ${cmd.id}: ${r.error}`);
    else ctx.emit({ t: 'order-ack', id: cmd.id, account: BROKER, status: 'cancelled' });
  }

  private async flatten(cmd: FlattenCommand): Promise<void> {
    const ctx = this.ctx!;
    const errors: string[] = [];
    // Positions must be known before anything is cancelled (a failed read must not strip the TP / SL of an open
    // position and report "flattened"). Retry, then refuse.
    let pos: Json[] | undefined;
    for (let attempt = 0; attempt < 3 && !pos; attempt++) {
      if (attempt) await new Promise((r) => setTimeout(r, 300 * attempt));
      pos = await this.positionList(cmd.symbol);
    }
    if (!pos) {
      ctx.status('error', 'flatten: cannot read positions from Bybit — nothing was cancelled or closed; your TP / SL are still in place. Close the position on Bybit if needed.');
      return;
    }
    // Cancel working orders (incl. conditional / TP-SL orders), so nothing re-opens the position.
    const c = await this.call('POST', '/v5/order/cancel-all', cmd.symbol ? { category: CATEGORY, symbol: cmd.symbol } : { category: CATEGORY, settleCoin: 'USDT' });
    if (!c.ok) errors.push(`cancel-all: ${c.error}`);
    const closed: string[] = [];
    for (const p of pos) {
      const symbol = strOf(p.symbol);
      if (!symbol || !(num(p.size) > 0) || (p.side !== 'Buy' && p.side !== 'Sell')) continue;
      this.symbols.add(symbol);
      const r = await this.call('POST', '/v5/order/create', {
        category: CATEGORY,
        symbol,
        side: p.side === 'Buy' ? 'Sell' : 'Buy',
        orderType: 'Market',
        qty: strOf(p.size),
        reduceOnly: true,
        positionIdx: num(p.positionIdx) || 0,
      });
      if (!r.ok) errors.push(`${symbol} close: ${r.error}`);
      else {
        closed.push(symbol);
        const oid = strOf(r.data.orderId);
        if (oid) this.exitOrders.add(oid);
      }
    }
    if (errors.length) ctx.status('error', `flatten: ${errors.join('; ')}`);
    else ctx.status('info', `flattened ${closed.join(', ') || 'nothing (no positions)'}`);
  }
}

export const BYBIT_BROKER: BrokerKind = {
  broker: BROKER,
  label: NAME,
  feedKinds: ['bybit'],
  setup:
    'Bybit USDT perpetuals (category linear, Unified Trading Account) with your own API key. Create a system-generated HMAC key at ' +
    'bybit.com → API: permissions "Contracts – Orders / Positions" (read-write), NO withdrawal / transfer, and bind it to your IP address. ' +
    'Try it first on testnet (https://api-testnet.bybit.com) or demo trading (https://api-demo.bybit.com) with keys created there. ' +
    'The account must be in One-way position mode; stop-loss / take-profit are attached to the order (tpslMode Full).',
  create: () => new BybitBroker(),
};
