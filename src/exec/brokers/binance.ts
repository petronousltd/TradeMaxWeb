import type { BridgeCommand, CancelCommand, FlattenCommand, ModifyCommand, OrderCommand } from '../../feeds/bridgeProtocol';
import { STOP_MODIFY_REJECTED } from '../liveBroker';
import { Lookup, lookupOrder, outcomeUnknown, unknownText } from './outcome';
import type { BrokerAdapter, BrokerContext, BrokerKind, BrokerRequest } from './types';

/**
 * Binance USDⓈ-M futures trading through the user's own API key (signed in the desktop main process by
 * electron/brokers/binance-usdm.cjs; the renderer never sees the key). Written from the official REST docs
 * https://developers.binance.com/docs/derivatives/usds-margined-futures :
 *
 *   GET    /fapi/v1/exchangeInfo                  PRICE_FILTER.tickSize, LOT_SIZE / MARKET_LOT_SIZE stepSize + minQty,
 *                                                  MIN_NOTIONAL.notional → qty / price rounding and checks
 *   GET    /fapi/v3/account                       totalWalletBalance / totalMarginBalance (USDT, single-asset mode)
 *   POST   /fapi/v1/order                         MARKET / LIMIT GTC entries (newClientOrderId = TradeMax order id)
 *   POST   /fapi/v1/algoOrder (algoType CONDITIONAL) STOP_MARKET entries and the protective STOP_MARKET /
 *                                                  TAKE_PROFIT_MARKET closePosition orders. Since 2025-12-09 conditional
 *                                                  types are rejected on /fapi/v1/order (-4120 STOP_ORDER_SWITCH_ALGO).
 *   DELETE /fapi/v1/algoOrder, /fapi/v1/order     cancel by clientAlgoId / origClientOrderId
 *   PUT    /fapi/v1/order                         re-price a working LIMIT entry
 *   GET    /fapi/v1/algoOrder                     actualOrderId = the regular order a triggered SL / TP became;
 *                                                  with GET /fapi/v1/order also the lookup by client id after a
 *                                                  timeout / 5xx (outcome unknown — not a rejection)
 *   DELETE /fapi/v1/allOpenOrders, /fapi/v1/algoOpenOrders   flatten: cancel everything on the symbol
 *   GET    /fapi/v1/userTrades, /fapi/v3/positionRisk          polled every ~2 s → fill / position events
 *
 * Assumes One-way position mode (positionSide BOTH). TradeMax 'day' orders are sent GTC (Binance has no DAY).
 *
 * SL / TP are independent closePosition orders: they close whatever position the symbol has when they trigger. So they
 * are placed only once the entry has filled (market: at once; limit / stop entries: on their first fill), and when one
 * of them fills or the position goes flat the sibling is cancelled — otherwise it would close a later position.
 */

const BROKER = 'binance-usdm';
const NAME = 'Binance USDⓈ-M';
const TESTNET_HOSTS = ['demo-fapi.binance.com', 'testnet.binancefuture.com'];

type Json = Record<string, unknown>;
type Role = 'entry' | 'sl' | 'tp' | 'exit';
type Result = { ok: true; data: unknown } | { ok: false; error: string; code?: number; unknown?: boolean };
/** Order states that will never fill (nothing to protect). */
const DEAD = new Set(['CANCELED', 'CANCELLED', 'EXPIRED', 'REJECTED', 'EXPIRED_IN_MATCH']);

export const num = (x: unknown): number => (typeof x === 'number' ? x : typeof x === 'string' && x.trim() !== '' ? Number(x) : NaN);
export const strOf = (x: unknown): string => (typeof x === 'string' ? x : typeof x === 'number' ? String(x) : '');

/** Decimal places of an exchange step / tick (0.001 → 3, 1e-8 → 8). */
export function decimalsOf(step: number): number {
  const s = String(step);
  const e = /e-(\d+)$/.exec(s);
  if (e) return Number(e[1]);
  const i = s.indexOf('.');
  return i < 0 ? 0 : s.length - i - 1;
}

/** `x` on the exchange grid as a decimal string: 'floor' for quantities (never more than asked), 'round' for prices. */
export function toStep(x: number, step: number, mode: 'floor' | 'round'): string {
  if (!(step > 0)) return String(x);
  const n = mode === 'floor' ? Math.floor(x / step + 1e-9) : Math.round(x / step);
  return (n * step).toFixed(decimalsOf(step));
}

export interface SymbolFilters {
  tick: number;
  step: number;
  marketStep: number;
  minQty: number;
  minNotional: number;
}

/** Filters of one symbol from a /fapi/v1/exchangeInfo response. */
export function binanceFilters(info: unknown, symbol: string): SymbolFilters | undefined {
  const list = (info as { symbols?: unknown })?.symbols;
  if (!Array.isArray(list)) return undefined;
  const s = list.find((x) => (x as Json)?.symbol === symbol) as Json | undefined;
  if (!s || !Array.isArray(s.filters)) return undefined;
  const f = (type: string) => (s.filters as Json[]).find((x) => x?.filterType === type) ?? {};
  const step = num(f('LOT_SIZE').stepSize);
  const mStep = num(f('MARKET_LOT_SIZE').stepSize);
  return {
    tick: num(f('PRICE_FILTER').tickSize) || 0,
    step: step || 0,
    marketStep: mStep > 0 ? mStep : step || 0,
    minQty: num(f('LOT_SIZE').minQty) || 0,
    minNotional: num(f('MIN_NOTIONAL').notional) || 0,
  };
}

interface Protective {
  cid: string;
  price: number;
}

interface Tracked {
  id: string;
  symbol: string;
  side: 'BUY' | 'SELL';
  type: OrderCommand['type'];
  qty: string;
  /** Entry is an algo (STOP_MARKET) order. */
  algo: boolean;
  sl?: Protective;
  tp?: Protective;
  /** SL / TP levels to place once the entry fills. */
  want: { sl?: number; tp?: number };
  /** Protection placed (or attempted, or no longer wanted). */
  armed: boolean;
  seq: number;
}

export class BinanceUsdmBroker implements BrokerAdapter {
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
  /** Binance orderId → TradeMax order id + fill role. */
  private readonly byOrderId = new Map<string, { id: string; role: Role }>();
  private readonly lastTradeId = new Map<string, number>();
  /** clientAlgoIds whose triggered order id is known. */
  private readonly resolved = new Set<string>();
  /** Client ids already used for a stop / target. */
  private readonly usedCids = new Set<string>();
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

  /** Queues one poll of fills / positions (/ account every 5th poll). */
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

  private async call(method: BrokerRequest['method'], path: string, query?: BrokerRequest['query']): Promise<Result> {
    const ctx = this.ctx!;
    const r = await ctx.transport.request(BROKER, { method, path, query });
    let data: unknown;
    try {
      data = r.body ? JSON.parse(r.body) : undefined;
    } catch {
      data = undefined;
    }
    const code = data && typeof data === 'object' && !Array.isArray(data) ? num((data as Json).code) : NaN;
    if (r.status >= 200 && r.status < 300 && !(code < 0)) return { ok: true, data };
    // -1007 "execution status unknown" / -1001 internal disconnect: Binance itself does not know yet.
    const unknown = outcomeUnknown(r) || code === -1007 || code === -1001;
    if (data && typeof data === 'object' && (data as Json).msg !== undefined) return { ok: false, error: `${strOf((data as Json).code)} ${strOf((data as Json).msg)}`.trim(), code, unknown };
    return { ok: false, error: r.status ? `HTTP ${r.status}${r.body ? ` ${r.body.slice(0, 160)}` : ''}` : r.body || 'request not sent', code, unknown };
  }

  // ───────────────────────────── lifecycle ─────────────────────────────

  private async boot(): Promise<void> {
    const ctx = this.ctx!;
    const s = await ctx.transport.settings(BROKER);
    try {
      this.demo = TESTNET_HOSTS.includes(new URL(String(s.baseUrl ?? 'https://fapi.binance.com')).hostname);
    } catch {
      this.demo = false;
    }
    if (s.hasApiKey === false || s.hasApiSecret === false) {
      const reason = 'API key / secret not set (Tools → Connections → Binance USDⓈ-M)';
      ctx.emit({ t: 'account', id: BROKER, name: NAME, currency: 'USDT', ordersAllowed: false, reason, demo: this.demo });
      ctx.status('error', reason);
      return;
    }
    this.bootTs = ctx.now();
    if (!(await this.ensureFilters(ctx.symbol))) ctx.status('warn', `${ctx.symbol} is not a USDⓈ-M futures symbol (exchangeInfo)`);
    await this.account();
    await this.seedTrades(ctx.symbol);
    await this.positions();
    if (this.stopped) return;
    ctx.status('info', `connected${this.demo ? ' (testnet)' : ''}`);
    this.timer = setInterval(() => void this.pollNow(), this.pollMs);
  }

  private async ensureFilters(symbol: string): Promise<SymbolFilters | undefined> {
    const have = this.filters.get(symbol);
    if (have) return have;
    const r = await this.call('GET', '/fapi/v1/exchangeInfo');
    if (!r.ok) return undefined;
    const f = binanceFilters(r.data, symbol);
    if (f) this.filters.set(symbol, f);
    return f;
  }

  private async account(): Promise<void> {
    const ctx = this.ctx!;
    const r = await this.call('GET', '/fapi/v3/account');
    if (!r.ok) {
      ctx.emit({ t: 'account', id: BROKER, name: NAME, currency: 'USDT', ordersAllowed: false, reason: r.error, demo: this.demo });
      ctx.status('error', `account: ${r.error}`);
      return;
    }
    const a = r.data as Json;
    ctx.emit({
      t: 'account',
      id: BROKER,
      name: NAME,
      balance: num(a.totalWalletBalance),
      equity: num(a.totalMarginBalance),
      upnl: Number.isFinite(num(a.totalUnrealizedProfit)) ? num(a.totalUnrealizedProfit) : undefined,
      currency: 'USDT',
      ordersAllowed: true,
      demo: this.demo,
    });
  }

  private async poll(): Promise<void> {
    if (this.stopped) return;
    if (++this.polls % 5 === 0) await this.account();
    await this.recheckUnresolved();
    for (const s of this.symbols) await this.trades(s);
    await this.positions();
  }

  // ───────────────────────────── fills / positions ─────────────────────────────

  private async seedTrades(symbol: string): Promise<void> {
    const r = await this.call('GET', '/fapi/v1/userTrades', { symbol, limit: 1 });
    if (!r.ok || !Array.isArray(r.data)) return;
    const last = r.data[r.data.length - 1] as Json | undefined;
    if (last) this.lastTradeId.set(symbol, num(last.id));
  }

  private async trades(symbol: string): Promise<void> {
    const ctx = this.ctx!;
    const last = this.lastTradeId.get(symbol);
    const r = await this.call('GET', '/fapi/v1/userTrades', last !== undefined ? { symbol, fromId: last + 1, limit: 100 } : { symbol, startTime: this.bootTs, limit: 100 });
    if (!r.ok || !Array.isArray(r.data)) return;
    const list = (r.data as Json[]).slice().sort((a, b) => num(a.id) - num(b.id));
    for (const t of list) {
      const tid = num(t.id);
      const cur = this.lastTradeId.get(symbol);
      if (cur !== undefined && tid <= cur) continue;
      this.lastTradeId.set(symbol, tid);
      const qty = num(t.qty);
      const price = num(t.price);
      if (!(qty > 0) || !(price > 0)) continue;
      const m = await this.roleOf(symbol, strOf(t.orderId), num(t.realizedPnl));
      ctx.emit({ t: 'fill', id: m.id, account: BROKER, symbol, side: t.side === 'BUY' ? 'buy' : 'sell', qty, price, ts: num(t.time) || ctx.now(), role: m.role });
      const tr = this.orders.get(m.id);
      if (!tr) continue;
      if (m.role === 'entry') await this.arm(tr);
      else await this.cancelSiblings(tr, m.role);
    }
  }

  /** A protective / exit fill of `tr`: the remaining closePosition order(s) must not outlive the position. */
  private async cancelSiblings(tr: Tracked, filled: Role): Promise<void> {
    if (filled === 'sl') tr.sl = undefined;
    if (filled === 'tp') tr.tp = undefined;
    tr.want = {};
    for (const kind of ['sl', 'tp'] as const) {
      const p = tr[kind];
      if (!p) continue;
      const r = await this.call('DELETE', '/fapi/v1/algoOrder', { clientAlgoId: p.cid });
      // Already gone (triggered / cancelled elsewhere) is fine; anything else must reach the user.
      if (!r.ok && r.code !== -2011 && r.code !== -2013)
        this.ctx!.status('warn', `could not cancel the ${kind === 'sl' ? 'stop-loss' : 'take-profit'} of ${tr.id} after its position closed (${r.error}) — cancel ${p.cid} on Binance, it can close a later position`);
      tr[kind] = undefined;
    }
  }

  /** Which TradeMax order (and role) a Binance orderId belongs to; triggered algo orders are looked up once. */
  private async roleOf(symbol: string, orderId: string, realizedPnl: number): Promise<{ id: string; role: Role }> {
    const known = this.byOrderId.get(orderId);
    if (known) return known;
    for (const tr of this.orders.values()) {
      if (tr.symbol !== symbol) continue;
      const cands: Array<[string, Role]> = [];
      if (tr.algo) cands.push([tr.id, 'entry']);
      if (tr.sl) cands.push([tr.sl.cid, 'sl']);
      if (tr.tp) cands.push([tr.tp.cid, 'tp']);
      for (const [cid, role] of cands) {
        if (this.resolved.has(cid)) continue;
        const r = await this.call('GET', '/fapi/v1/algoOrder', { clientAlgoId: cid });
        const actual = r.ok ? strOf((r.data as Json)?.actualOrderId) : '';
        if (actual) {
          this.byOrderId.set(actual, { id: tr.id, role });
          this.resolved.add(cid);
        }
      }
      const hit = this.byOrderId.get(orderId);
      if (hit) return hit;
    }
    return { id: orderId, role: realizedPnl !== 0 && Number.isFinite(realizedPnl) ? 'exit' : 'entry' };
  }

  private async positionRisk(): Promise<Json[] | undefined> {
    const r = await this.call('GET', '/fapi/v3/positionRisk');
    return r.ok && Array.isArray(r.data) ? (r.data as Json[]) : undefined;
  }

  private async positions(): Promise<void> {
    const ctx = this.ctx!;
    const list = await this.positionRisk();
    if (!list) return;
    const agg = new Map<string, { qty: number; avg: number; upnl: number }>();
    for (const p of list) {
      const sym = strOf(p.symbol);
      const qty = num(p.positionAmt);
      if (!sym || !qty) continue;
      const a = agg.get(sym) ?? { qty: 0, avg: 0, upnl: 0 };
      a.avg = num(p.entryPrice) || a.avg;
      a.qty += qty;
      a.upnl += num(p.unRealizedProfit) || 0;
      agg.set(sym, a);
      this.symbols.add(sym);
    }
    for (const sym of new Set([...this.symbols, ...agg.keys()])) {
      const a = agg.get(sym) ?? { qty: 0, avg: 0, upnl: 0 };
      const key = `${a.qty}|${a.avg}|${a.upnl}`;
      const prev = this.lastPos.get(sym);
      if (prev === key) continue;
      this.lastPos.set(sym, key);
      ctx.emit({ t: 'position', account: BROKER, symbol: sym, qty: a.qty, avg: a.avg, upnl: a.upnl });
      // Went flat (closed on Binance, liquidated, or a fill this poll did not attribute): drop the leftover SL / TP.
      if (!a.qty && prev && Number(prev.split('|')[0]))
        for (const tr of this.orders.values()) if (tr.symbol === sym && tr.armed && (tr.sl || tr.tp)) await this.cancelSiblings(tr, 'exit');
    }
  }

  // ───────────────────────────── commands ─────────────────────────────

  private reject(id: string, reason: string): void {
    this.ctx!.emit({ t: 'order-reject', id, account: BROKER, reason });
  }

  private async order(cmd: OrderCommand): Promise<void> {
    const ctx = this.ctx!;
    const f = await this.ensureFilters(cmd.symbol);
    if (!f) return this.reject(cmd.id, `${cmd.symbol}: no USDⓈ-M exchangeInfo filters`);
    const qty = toStep(cmd.qty, cmd.type === 'market' ? f.marketStep : f.step, 'floor');
    if (!(Number(qty) > 0) || Number(qty) < f.minQty) return this.reject(cmd.id, `quantity ${cmd.qty} below the minimum ${f.minQty}`);
    const refPx = cmd.price ?? ctx.lastPrice();
    if (f.minNotional > 0 && refPx && Number(qty) * refPx < f.minNotional) return this.reject(cmd.id, `order value ${(Number(qty) * refPx).toFixed(2)} below the minimum notional ${f.minNotional} USDT`);
    const side = cmd.side === 'buy' ? 'BUY' : 'SELL';
    let r: Result;
    if (cmd.type === 'stop') {
      r = await this.call('POST', '/fapi/v1/algoOrder', { algoType: 'CONDITIONAL', symbol: cmd.symbol, side, type: 'STOP_MARKET', quantity: qty, triggerPrice: toStep(cmd.price!, f.tick, 'round'), clientAlgoId: cmd.id });
    } else if (cmd.type === 'limit') {
      r = await this.call('POST', '/fapi/v1/order', { symbol: cmd.symbol, side, type: 'LIMIT', timeInForce: 'GTC', quantity: qty, price: toStep(cmd.price!, f.tick, 'round'), newClientOrderId: cmd.id });
    } else {
      r = await this.call('POST', '/fapi/v1/order', { symbol: cmd.symbol, side, type: 'MARKET', quantity: qty, newClientOrderId: cmd.id, newOrderRespType: 'RESULT' });
    }
    if (!r.ok && r.unknown) {
      // Timeout / reset / 5xx: Binance may have the order (even filled). Find it by client id; never re-send.
      const l = await lookupOrder(() => this.lookup(cmd), 3, this.retryMs);
      if (l.state === 'absent') return this.reject(cmd.id, `${r.error} — order not found at Binance`);
      if (l.state === 'unknown') {
        this.unresolved.set(cmd.id, cmd);
        ctx.status('error', unknownText(cmd.id, 'Binance', `${r.error}; lookup: ${l.error}`));
        return;
      }
      r = { ok: true, data: l.order };
    }
    if (!r.ok) return this.reject(cmd.id, r.error);
    await this.accepted(cmd, qty, r.data as Json | undefined);
  }

  /** The order exists at Binance: track it, ack, and protect it once it has filled. */
  private async accepted(cmd: OrderCommand, qty: string, d: Json | undefined): Promise<void> {
    const tr: Tracked = { id: cmd.id, symbol: cmd.symbol, side: cmd.side === 'buy' ? 'BUY' : 'SELL', type: cmd.type, qty, algo: cmd.type === 'stop', want: { sl: cmd.sl, tp: cmd.tp }, armed: false, seq: 0 };
    this.orders.set(cmd.id, tr);
    this.symbols.add(cmd.symbol);
    if (d?.orderId !== undefined) this.byOrderId.set(strOf(d.orderId), { id: cmd.id, role: 'entry' });
    const status = strOf(d?.status ?? d?.algoStatus ?? 'NEW').toUpperCase();
    this.ctx!.emit({ t: 'order-ack', id: cmd.id, account: BROKER, status: status.toLowerCase() || 'accepted', brokerId: strOf(d?.orderId ?? d?.algoId) || undefined });
    const executed = num(d?.executedQty) > 0;
    if (DEAD.has(status) && !executed) {
      tr.armed = true; // never fills: nothing to protect
      return;
    }
    if (cmd.type === 'market' || status === 'FILLED' || status === 'PARTIALLY_FILLED' || executed) await this.arm(tr);
  }

  /** Places the wanted SL (flattening if it is refused) and TP once the entry has filled. */
  private async arm(tr: Tracked): Promise<void> {
    if (tr.armed) return;
    tr.armed = true;
    const ctx = this.ctx!;
    const { sl, tp } = tr.want;
    if (sl !== undefined) {
      const e = await this.place(tr, 'sl', sl);
      if (e) {
        ctx.status('error', `stop-loss for ${tr.id} was refused (${e}) — flattening ${tr.symbol}`);
        await this.flatten({ t: 'flatten', account: BROKER, symbol: tr.symbol });
        return;
      }
    }
    if (tp !== undefined) {
      const e = await this.place(tr, 'tp', tp);
      if (e) ctx.status('warn', `take-profit for ${tr.id} was refused: ${e}`);
    }
  }

  /** Finds an order of ours by client id (regular: origClientOrderId; STOP_MARKET entries: clientAlgoId). */
  private async lookup(cmd: OrderCommand): Promise<Lookup<Json>> {
    const r =
      cmd.type === 'stop'
        ? await this.call('GET', '/fapi/v1/algoOrder', { clientAlgoId: cmd.id })
        : await this.call('GET', '/fapi/v1/order', { symbol: cmd.symbol, origClientOrderId: cmd.id });
    if (r.ok) return r.data && typeof r.data === 'object' && !Array.isArray(r.data) ? { state: 'found', order: r.data as Json } : { state: 'unknown', error: 'empty lookup response' };
    if (r.code === -2013 || /does not exist|not found/i.test(r.error)) return { state: 'absent' };
    return { state: 'unknown', error: r.error };
  }

  /** Orders with an unknown outcome: one more lookup per poll until Binance says whether they exist. */
  private async recheckUnresolved(): Promise<void> {
    for (const [id, cmd] of [...this.unresolved]) {
      const l = await this.lookup(cmd);
      if (l.state === 'unknown') continue;
      this.unresolved.delete(id);
      if (l.state === 'absent') {
        this.reject(id, 'order not found at Binance after an unknown send outcome');
        continue;
      }
      this.ctx!.status('info', `order ${id} found at Binance after an unknown send outcome — now tracked`);
      const f = this.filters.get(cmd.symbol);
      await this.accepted(cmd, toStep(cmd.qty, cmd.type === 'market' ? (f?.marketStep ?? 0) : (f?.step ?? 0), 'floor'), l.order);
    }
  }

  /** Places the SL / TP algo order (closePosition, opposite side); returns an error text or undefined. */
  private async protect(tr: Tracked, kind: 'sl' | 'tp', price: number): Promise<string | undefined> {
    const f = this.filters.get(tr.symbol);
    tr.seq++;
    // A replaced stop gets its own id: a cancelled client id may not be used again.
    let cid = `${tr.id}-${kind}${tr.seq > 2 ? tr.seq : ''}`;
    if (this.usedCids.has(cid)) cid = `${tr.id}-${kind}${tr.seq}`;
    this.usedCids.add(cid);
    const r = await this.call('POST', '/fapi/v1/algoOrder', {
      algoType: 'CONDITIONAL',
      symbol: tr.symbol,
      side: tr.side === 'BUY' ? 'SELL' : 'BUY',
      type: kind === 'sl' ? 'STOP_MARKET' : 'TAKE_PROFIT_MARKET',
      triggerPrice: toStep(price, f?.tick ?? 0, 'round'),
      closePosition: 'true',
      clientAlgoId: cid,
    });
    if (!r.ok) return r.error;
    tr[kind] = { cid, price };
    return undefined;
  }

  /**
   * Protects a filled entry. The stops close the whole position, and Binance keeps only one per direction: an order
   * that adds to a position shares (or moves) the stop already working instead of having its own refused.
   */
  private async place(tr: Tracked, kind: 'sl' | 'tp', price: number): Promise<string | undefined> {
    const other = [...this.orders.values()].find((o) => o !== tr && o.symbol === tr.symbol && o.side === tr.side && o[kind]);
    if (!other) return this.protect(tr, kind, price);
    tr[kind] = other[kind];
    const tick = this.filters.get(tr.symbol)?.tick ?? 0;
    if (toStep(price, tick, 'round') === toStep(other[kind]!.price, tick, 'round')) return undefined;
    const r = await this.replace(tr, kind, price);
    if (!r) return undefined;
    if (r.lost) return r.error;
    this.ctx!.status('warn', `${kind === 'sl' ? 'stop-loss' : 'take-profit'} of ${tr.id} could not be moved to ${price} (${r.error}) — the position keeps the one at ${tr[kind]?.price}`);
    return undefined;
  }

  /** Moves a working stop / target (cancel, then place). undefined = moved; `lost` = the old one could not be put back. */
  private async replace(tr: Tracked, kind: 'sl' | 'tp', price: number): Promise<{ error: string; lost: boolean } | undefined> {
    const old = tr[kind];
    const sharing = old ? [...this.orders.values()].filter((o) => o[kind]?.cid === old.cid) : [tr];
    const set = (v: Tracked['sl']) => {
      for (const o of sharing) o[kind] = v;
    };
    if (old) {
      const c = await this.call('DELETE', '/fapi/v1/algoOrder', { clientAlgoId: old.cid });
      if (!c.ok) return { error: `cancel failed (${c.error})`, lost: false };
      set(undefined);
    }
    const e = await this.protect(tr, kind, price);
    if (!e) {
      set(tr[kind]);
      return undefined;
    }
    if (!old) return { error: e, lost: true };
    const back = await this.protect(tr, kind, old.price);
    set(tr[kind]);
    return { error: e, lost: !!back };
  }

  private async modify(cmd: ModifyCommand): Promise<void> {
    const ctx = this.ctx!;
    const tr = this.orders.get(cmd.id);
    if (!tr) {
      ctx.status('warn', `modify ${cmd.id}: order not placed in this session`);
      return;
    }
    const f = this.filters.get(tr.symbol);
    if (cmd.price !== undefined) {
      const px = toStep(cmd.price, f?.tick ?? 0, 'round');
      let r: Result;
      if (tr.algo) {
        const del = await this.call('DELETE', '/fapi/v1/algoOrder', { clientAlgoId: tr.id });
        const gone = del.ok;
        r = del;
        if (gone) r = await this.call('POST', '/fapi/v1/algoOrder', { algoType: 'CONDITIONAL', symbol: tr.symbol, side: tr.side, type: 'STOP_MARKET', quantity: tr.qty, triggerPrice: px, clientAlgoId: tr.id });
        if (gone && !r.ok) {
          ctx.status('error', `modify price of ${cmd.id}: the old stop order was cancelled and the new one refused (${r.error}) — the entry is no longer working`);
          ctx.emit({ t: 'order-ack', id: cmd.id, account: BROKER, status: 'cancelled' });
          return;
        }
      } else {
        r = await this.call('PUT', '/fapi/v1/order', { symbol: tr.symbol, origClientOrderId: tr.id, side: tr.side, quantity: tr.qty, price: px });
      }
      if (!r.ok) ctx.status('warn', `modify price of ${cmd.id}: ${r.error}`);
    }
    let failed = false;
    for (const kind of ['sl', 'tp'] as const) {
      const price = cmd[kind];
      if (price === undefined) continue;
      if (!tr.armed) {
        tr.want[kind] = price; // entry not filled yet: placed at this level when it fills
        continue;
      }
      const r = await this.replace(tr, kind, price);
      if (!r) continue;
      failed = true;
      if (kind === 'tp') {
        ctx.status('error', `modify tp of ${cmd.id} refused: ${r.error}${r.lost ? ' — no take-profit is working now' : ' — the previous level still works'}`);
        continue;
      }
      ctx.emit({ t: 'order-ack', id: cmd.id, account: BROKER, status: STOP_MODIFY_REJECTED });
      if (!r.lost) {
        ctx.status('error', `modify sl of ${cmd.id} refused: ${r.error} — the previous stop still works`);
        continue;
      }
      ctx.status('error', `modify sl of ${cmd.id} refused (${r.error}) and the previous stop could not be put back — flattening ${tr.symbol}`);
      await this.flatten({ t: 'flatten', account: BROKER, symbol: tr.symbol });
      return;
    }
    if (failed) return;
    ctx.emit({ t: 'order-ack', id: cmd.id, account: BROKER, status: 'modified' });
  }

  private async cancel(cmd: CancelCommand): Promise<void> {
    const ctx = this.ctx!;
    const tr = this.orders.get(cmd.id);
    const r = tr?.algo
      ? await this.call('DELETE', '/fapi/v1/algoOrder', { clientAlgoId: cmd.id })
      : await this.call('DELETE', '/fapi/v1/order', { symbol: tr?.symbol ?? ctx.symbol, origClientOrderId: cmd.id });
    if (!r.ok) {
      ctx.status('warn', `cancel ${cmd.id}: ${r.error}`);
      return;
    }
    ctx.emit({ t: 'order-ack', id: cmd.id, account: BROKER, status: 'cancelled' });
    if (!tr) return;
    // Part of the entry may have filled before the cancel (Binance answers with executedQty): that part stays open, so
    // its stop / target stay, or are placed now.
    if (tr.sl || tr.tp) return;
    if (num((r.data as Json | undefined)?.executedQty) > 0) return this.arm(tr);
    if (tr.algo) return; // a stop entry that triggered meanwhile: its fill report still places the protection
    tr.want = {};
    tr.armed = true;
  }

  private async flatten(cmd: FlattenCommand): Promise<void> {
    const ctx = this.ctx!;
    // Positions must be known before anything is cancelled: cancelling the closePosition SL / TP while the position
    // cannot be read would leave it open and unprotected. Retry, then refuse (the stops stay in place).
    let pos: Json[] | undefined;
    for (let attempt = 0; attempt < 3 && !pos; attempt++) {
      if (attempt) await new Promise((r) => setTimeout(r, 300 * attempt));
      pos = await this.positionRisk();
    }
    if (!pos) {
      ctx.status('error', 'flatten: cannot read positions from Binance — nothing was cancelled or closed; your stops are still in place. Close the position on Binance if needed.');
      return;
    }
    const syms = new Set<string>();
    if (cmd.symbol) syms.add(cmd.symbol);
    else {
      // Kill switch: every symbol with a position or a working order.
      for (const p of pos) if (num(p.positionAmt)) syms.add(strOf(p.symbol));
      for (const path of ['/fapi/v1/openOrders', '/fapi/v1/openAlgoOrders']) {
        const r = await this.call('GET', path);
        if (r.ok && Array.isArray(r.data)) for (const o of r.data as Json[]) if (o?.symbol) syms.add(strOf(o.symbol));
      }
      syms.delete('');
    }
    const errors: string[] = [];
    for (const symbol of syms) {
      this.symbols.add(symbol);
      for (const path of ['/fapi/v1/allOpenOrders', '/fapi/v1/algoOpenOrders']) {
        const r = await this.call('DELETE', path, { symbol });
        if (!r.ok) errors.push(`${symbol} cancel: ${r.error}`);
      }
      for (const tr of this.orders.values())
        if (tr.symbol === symbol) {
          tr.sl = tr.tp = undefined;
          tr.want = {};
          tr.armed = true; // flattened: nothing of these orders may re-arm
        }
      const legs = pos.filter((p) => strOf(p.symbol) === symbol && num(p.positionAmt));
      const net = legs.reduce((s, p) => s + num(p.positionAmt), 0);
      if (!net) continue;
      // Binance reports positionAmt already on the symbol's step grid; re-format only a summed amount.
      const qty = legs.length === 1 ? strOf(legs[0].positionAmt).replace(/^-/, '') : String(Number(Math.abs(net).toFixed(8)));
      const r = await this.call('POST', '/fapi/v1/order', { symbol, side: net > 0 ? 'SELL' : 'BUY', type: 'MARKET', quantity: qty, reduceOnly: 'true', newOrderRespType: 'RESULT' });
      if (!r.ok) errors.push(`${symbol} close: ${r.error}`);
      else {
        const oid = strOf((r.data as Json)?.orderId);
        if (oid) this.byOrderId.set(oid, { id: oid, role: 'exit' });
      }
    }
    if (errors.length) ctx.status('error', `flatten: ${errors.join('; ')}`);
    else ctx.status('info', `flattened ${[...syms].join(', ') || 'nothing (no positions)'}`);
  }
}

export const BINANCE_USDM_BROKER: BrokerKind = {
  broker: BROKER,
  label: NAME,
  feedKinds: ['binance'],
  setup:
    'Binance USDⓈ-M futures with your own API key (the Binance feed is the USDⓈ-M futures feed; orders go to the same symbol on USDⓈ-M). ' +
    'Create the key at binance.com → API Management: enable "Enable Futures" (trading), leave withdrawals OFF, and restrict it to your IP address. ' +
    'Try it first with demo-trading keys (base URL https://demo-fapi.binance.com). The account must be in One-way position mode and ' +
    'single-asset (USDT) margin mode. Stop-loss / take-profit are placed as closePosition algo orders; if the stop-loss is refused the position is flattened.',
  create: () => new BinanceUsdmBroker(),
};
