import type { Side } from '../../core/types';
import type { BridgeCommand, CancelCommand, FlattenCommand, ModifyCommand, OrderCommand } from '../../feeds/bridgeProtocol';
import type { VendorConn } from '../../feeds/vendors/common';
import { STOP_MODIFY_REJECTED } from '../liveBroker';
import { unknownText } from './outcome';
import type { BrokerAdapter, BrokerContext, BrokerKind } from './types';

/**
 * Deriv — real trading of Deriv MULTIPLIER contracts (MULTUP / MULTDOWN) on the symbol of the running Deriv feed
 * (R_75, 1HZ100V, BOOM1000, frxEURUSD …). Written from Deriv's API reference at https://developers.deriv.com
 * (api.deriv.com redirects there): /llms/authentication.md, /llms/get-accounts.md, /llms/websocket.md (OTP),
 * /llms/proposal.md, /llms/buy.md, /llms/proposal-open-contract.md, /llms/contract-update.md, /llms/sell.md,
 * /llms/portfolio.md, /llms/balance.md, /llms/errors.md and the request / response JSON schemas they link.
 *
 * Connect (api 'v1', the documented flow; electron/brokers/deriv.cjs adds the token in the main process):
 *   REST GET  /trading/v1/options/accounts           → pick the configured account, else the first active DEMO account
 *   REST POST /trading/v1/options/accounts/{id}/otp  → { data: { url } }  — 403 = token without the `trade` scope
 *   WS   channel `otp:<url>` (already authenticated)  → {balance:1, subscribe:1}, {portfolio:1}, {ping:1} every 30 s
 * Connect (api 'legacy'): WS channel 'trade' = wss://ws.derivws.com/websockets/v3?app_id=…; the main process sends
 *   {authorize: <token>, req_id: 1} first; ← {msg_type:'authorize', authorize:{loginid, balance, currency, scopes}}.
 *
 * Orders (market only; limit / stop are rejected):
 *   → {proposal:1, amount: stake, basis:'stake', contract_type: MULTUP|MULTDOWN, currency, underlying_symbol, multiplier,
 *      limit_order:{stop_loss, take_profit}}   (no duration: multipliers run until sold / stopped out)
 *   ← {msg_type:'proposal', proposal:{id, ask_price, …}}
 *   → {buy: proposal.id, price: stake}         ← {msg_type:'buy', buy:{contract_id, buy_price, …}}  → order-ack
 *   → {proposal_open_contract:1, contract_id, subscribe:1}
 *   ← {msg_type:'proposal_open_contract', proposal_open_contract:{contract_id, entry_spot, is_sold, exit_spot, profit, …}}
 *      entry_spot → fill 'entry' + position; is_sold = 1 → fill 'sl' | 'tp' | 'exit' at exit_spot + position.
 *   Modify → {contract_update:1, contract_id, limit_order:{stop_loss, take_profit}}; flatten → {sell: contract_id, price: 0}.
 *
 * IMPORTANT — SIZE IS THE STAKE: a Deriv multiplier has no lot size. The order's `qty` (the Live panel's size) is the
 * STAKE in account currency (qty 10 = 10 USD at risk at most), and every fill / position reports the stake as qty
 * (+stake long / −stake short). Exposure = stake × multiplier.
 *
 * IMPORTANT — SL / TP ARE CONVERTED TO CURRENCY AMOUNTS (approximation): Deriv's limit_order takes a loss / profit
 * AMOUNT, not a price. The multiplier P/L is ≈ stake × multiplier × (exit − entry) / entry (before commission), so the
 * amount at a price level p is  stake × multiplier × |entry − p| / entry, rounded to cents, at least 0.10. On a new
 * order the entry is estimated from the feed's last price (the fill can differ by a tick or two, and Deriv's commission
 * is not included), so the contract closes NEAR, not exactly at, the chart price. Modify uses the real entry spot.
 * Deriv's own limits (validation_params.stop_loss / take_profit min / max, stop-out at a 100 % loss of the stake) still
 * apply: an amount outside them is rejected by Deriv and reported as an order-reject.
 */

type Json = Record<string, unknown>;

export const DERIV_PING_MS = 30_000;
const RECONNECT_MS = [1_000, 2_000, 5_000, 10_000, 30_000];
const AUTH_ERRORS = new Set(['InvalidToken', 'Unauthorized', 'AuthorizationRequired', 'InvalidAppID']);
const LEGACY_REQ_AUTHORIZE = 1;

const num = (x: unknown): number | undefined => {
  const n = typeof x === 'number' ? x : typeof x === 'string' && x.trim() !== '' ? Number(x) : NaN;
  return Number.isFinite(n) ? n : undefined;
};
const round2 = (x: number) => Math.round(x * 100) / 100;

/**
 * Deriv limit_order amount (account currency) for a stop / target at `price`, for a stake bought around `entry`:
 * stake × multiplier × |entry − price| / entry, rounded to 2 decimals, minimum 0.10. Undefined when not computable.
 */
export function derivLimitAmount(stake: number, multiplier: number, entry: number | undefined, price: number | undefined): number | undefined {
  if (price === undefined || entry === undefined || !(entry > 0) || !(price > 0) || !(stake > 0) || !(multiplier > 0)) return undefined;
  return Math.max(0.1, round2((stake * multiplier * Math.abs(entry - price)) / entry));
}

/** Deriv error envelope → message (Deriv's own text), or undefined. */
export function derivErrorMessage(m: Json): string | undefined {
  const e = m.error as Json | undefined;
  if (!e) return undefined;
  return typeof e.message === 'string' && e.message ? e.message : String(e.code ?? 'error');
}

interface DerivContract {
  id: number;
  /** TradeMax order id when bought in this session (external contracts have none). */
  orderId?: string;
  side: Side;
  stake: number;
  multiplier: number;
  entry?: number;
  opened: boolean;
  sold: boolean;
  /** Sold by TradeMax (flatten / kill switch) → exit role 'exit'. */
  closing: boolean;
}

interface PendingOrder {
  cmd: OrderCommand;
  stake: number;
  cancelled: boolean;
  /** The buy request was written: if the connection drops now, the contract may exist (outcome unknown). */
  buySent?: boolean;
}

interface DerivAccount {
  id: string;
  name: string;
  balance?: number;
  currency?: string;
  ordersAllowed: boolean;
  reason?: string;
  demo?: boolean;
}

export class DerivBroker implements BrokerAdapter {
  readonly broker = 'deriv';
  readonly label = 'Deriv';
  private ctx?: BrokerContext;
  private conn?: VendorConn;
  private open = false;
  private running = false;
  /** Bumped on every (re)connect / stop: late callbacks of an old connection are ignored. */
  private gen = 0;
  private reqSeq = LEGACY_REQ_AUTHORIZE;
  private readonly handlers = new Map<number, (m: Json) => void>();
  private readonly pendingOrders = new Map<string, PendingOrder>();
  /** Contracts on ctx.symbol (multipliers), by contract id. */
  private readonly contracts = new Map<number, DerivContract>();
  private readonly byOrder = new Map<string, number>();
  /** Every open contract id on the account (any symbol / type) seen in portfolio or bought here — for the kill switch. */
  private readonly accountOpen = new Set<number>();
  private readonly selling = new Set<number>();
  private account?: DerivAccount;
  private api: 'v1' | 'legacy' = 'v1';
  private multiplier = 100;
  private accountId = '';
  private ping?: ReturnType<typeof setInterval>;
  private retry?: ReturnType<typeof setTimeout>;
  private attempts = 0;

  start(ctx: BrokerContext): void {
    this.ctx = ctx;
    this.running = true;
    void this.connect();
  }

  stop(): void {
    this.running = false;
    this.gen++;
    this.teardown();
  }

  /** Size is the stake: P&L per 1 price unit per 1 unit of stake ≈ multiplier / price (for the LIVE risk gate). */
  pointValue(price: number): number | undefined {
    return price > 0 && this.multiplier > 0 ? this.multiplier / price : undefined;
  }

  command(cmd: BridgeCommand): boolean {
    switch (cmd.t) {
      case 'order':
        return this.order(cmd);
      case 'modify':
        return this.modify(cmd);
      case 'cancel':
        return this.cancel(cmd);
      case 'flatten':
        return this.flatten(cmd);
      default:
        return true;
    }
  }

  // ── connection ──

  private async connect(): Promise<void> {
    const ctx = this.ctx;
    if (!ctx || !this.running) return;
    const gen = ++this.gen;
    let s: Record<string, string | number | boolean | undefined> = {};
    try {
      s = await ctx.transport.settings(this.broker);
    } catch {
      s = {};
    }
    if (gen !== this.gen) return;
    this.api = s.api === 'legacy' ? 'legacy' : 'v1';
    const mult = num(s.multiplier);
    this.multiplier = mult !== undefined && mult > 0 ? mult : 100;
    this.accountId = typeof s.accountId === 'string' ? s.accountId : '';
    if (s.hasToken === false) return this.fatal('API token not set (Tools → Connections → Deriv)');
    if (this.api === 'legacy') return this.openSocket(gen, 'trade');

    // v1: account list → OTP → authenticated socket.
    const acc = await this.rest(gen, 'GET', '/trading/v1/options/accounts');
    if (!acc) return;
    if (acc.status === 401 || acc.status === 403) return this.fatal(`authentication failed (HTTP ${acc.status}) — check the token and app ID`);
    if (acc.status !== 200) return this.retryLater(gen, `account list failed (${acc.status ? `HTTP ${acc.status}` : acc.body})`);
    const list = (acc.json?.data as Json[] | undefined) ?? [];
    const chosen = this.accountId
      ? list.find((a) => a.account_id === this.accountId)
      : list.find((a) => a.account_type === 'demo' && a.status !== 'inactive');
    if (!chosen) {
      return this.fatal(this.accountId ? `account ${this.accountId} not found for this token` : 'no active demo account — set Account ID in Tools → Connections to trade a real account');
    }
    const id = String(chosen.account_id);
    this.account = {
      id,
      name: id,
      balance: num(chosen.balance),
      currency: typeof chosen.currency === 'string' ? chosen.currency : undefined,
      ordersAllowed: true,
      demo: chosen.account_type === 'demo',
    };
    const otp = await this.rest(gen, 'POST', `/trading/v1/options/accounts/${encodeURIComponent(id)}/otp`);
    if (!otp) return;
    if (otp.status === 403) {
      this.account.ordersAllowed = false;
      this.account.reason = 'Deriv token lacks the trade scope';
      this.emitAccount();
      return this.fatal('token lacks the trade scope (HTTP 403 on the trading OTP)');
    }
    if (otp.status === 401) return this.fatal('authentication failed (HTTP 401) — check the token and app ID');
    const url = (otp.json?.data as Json | undefined)?.url;
    if (otp.status !== 200 || typeof url !== 'string') return this.retryLater(gen, `trading OTP failed (${otp.status ? `HTTP ${otp.status}` : otp.body})`);
    this.openSocket(gen, `otp:${url}`);
  }

  private async rest(gen: number, method: 'GET' | 'POST', path: string): Promise<{ status: number; body: string; json?: Json } | undefined> {
    let r: { status: number; body: string };
    try {
      r = await this.ctx!.transport.request(this.broker, { method, path });
    } catch (e) {
      r = { status: 0, body: String((e as Error)?.message ?? e) };
    }
    if (gen !== this.gen) return undefined;
    let json: Json | undefined;
    try {
      json = JSON.parse(r.body) as Json;
    } catch {
      json = undefined;
    }
    return { ...r, json };
  }

  private openSocket(gen: number, channel: string): void {
    const ctx = this.ctx!;
    this.conn = ctx.transport.open(this.broker, channel, {
      onData: (d) => {
        if (gen !== this.gen) return;
        const text = typeof d === 'string' ? d : new TextDecoder().decode(d);
        let m: Json;
        try {
          m = JSON.parse(text) as Json;
        } catch {
          return;
        }
        if (m && typeof m === 'object') this.onMessage(m);
      },
      onState: (st, detail) => {
        if (gen !== this.gen) return;
        if (st === 'open') {
          this.open = true;
          // v1: the OTP socket is already authenticated. Legacy: wait for the authorize answer.
          if (this.api === 'v1') this.ready();
          return;
        }
        this.open = false;
        this.retryLater(gen, `connection ${st}${detail ? `: ${detail}` : ''}`);
      },
    });
  }

  /** Authenticated socket: subscribe balance, load open contracts, keepalive. */
  private ready(): void {
    this.attempts = 0;
    const a = this.account;
    this.ctx!.status('info', `connected · ${a?.id ?? ''}${a?.demo ? ' (demo)' : a?.demo === false ? ' (REAL)' : ''}`);
    if (a) this.emitAccount();
    this.send({ balance: 1, subscribe: 1 });
    this.loadPortfolio(false);
    // Contracts known from before a reconnect: their stream died with the old socket.
    for (const c of this.contracts.values()) if (!c.sold) this.watch(c.id);
    clearInterval(this.ping);
    this.ping = setInterval(() => this.open && this.send({ ping: 1 }), DERIV_PING_MS);
  }

  private retryLater(gen: number, why: string): void {
    if (gen !== this.gen || !this.running) return;
    this.teardown();
    const ms = RECONNECT_MS[Math.min(this.attempts, RECONNECT_MS.length - 1)];
    this.attempts++;
    this.ctx?.status('warn', `${why} — reconnecting in ${Math.round(ms / 1000)} s`);
    this.retry = setTimeout(() => {
      if (gen === this.gen && this.running) void this.connect();
    }, ms);
  }

  /** Unrecoverable (bad token / missing scope / no account): report and stay disconnected. */
  private fatal(text: string): void {
    this.running = false;
    this.gen++;
    this.teardown();
    this.ctx?.status('error', text);
  }

  private teardown(): void {
    clearInterval(this.ping);
    clearTimeout(this.retry);
    this.ping = undefined;
    this.retry = undefined;
    this.open = false;
    this.handlers.clear();
    this.selling.clear();
    for (const [id, p] of this.pendingOrders) {
      // Unknown ≠ rejected: a buy already written may have executed; the portfolio after reconnect shows it.
      if (p.buySent) this.ctx?.status('error', unknownText(id, 'Deriv', 'connection lost after the buy request was sent'));
      else this.reject(id, p.cmd.account, 'Deriv: connection lost before the contract was bought');
    }
    this.pendingOrders.clear();
    const c = this.conn;
    this.conn = undefined;
    try {
      c?.close();
    } catch {
      /* already closed */
    }
  }

  private send(msg: Json, onReply?: (m: Json) => void): number | undefined {
    if (!this.conn || !this.open) return undefined;
    const req_id = ++this.reqSeq;
    if (onReply) this.handlers.set(req_id, onReply);
    this.conn.write(JSON.stringify({ ...msg, req_id }));
    return req_id;
  }

  // ── inbound ──

  private onMessage(m: Json): void {
    const type = m.msg_type;
    if (type === 'authorize') return this.onAuthorize(m);
    const reqId = num(m.req_id);
    const h = reqId !== undefined ? this.handlers.get(reqId) : undefined;
    if (h && type !== 'proposal_open_contract' && type !== 'balance') {
      this.handlers.delete(reqId!);
      return h(m);
    }
    const err = derivErrorMessage(m);
    if (err) {
      const code = String((m.error as Json).code ?? '');
      if (AUTH_ERRORS.has(code)) return this.fatal(`${code}: ${err}`);
      if (type === 'ping') return;
      this.ctx?.status('warn', `${String(type ?? 'request')}: ${err}`);
      return;
    }
    if (type === 'balance') return this.onBalance(m.balance as Json | undefined);
    if (type === 'proposal_open_contract') return this.onContract(m.proposal_open_contract as Json | undefined);
  }

  private onAuthorize(m: Json): void {
    const err = derivErrorMessage(m);
    if (err) return this.fatal(`authorization failed: ${err}`);
    const a = (m.authorize ?? {}) as Json;
    const loginid = String(a.loginid ?? '');
    const scopes = Array.isArray(a.scopes) ? (a.scopes as unknown[]).map(String) : [];
    const canTrade = scopes.includes('trade');
    this.account = {
      id: loginid,
      name: loginid,
      balance: num(a.balance),
      currency: typeof a.currency === 'string' ? a.currency : undefined,
      ordersAllowed: canTrade,
      reason: canTrade ? undefined : 'Deriv token lacks the Trade scope',
      demo: loginid.startsWith('VR'),
    };
    this.ready();
  }

  private onBalance(b: Json | undefined): void {
    if (!b || !this.account) return;
    const bal = num(b.balance);
    if (bal !== undefined) this.account.balance = bal;
    if (typeof b.currency === 'string' && b.currency) this.account.currency = b.currency;
    this.emitAccount();
  }

  private emitAccount(): void {
    const a = this.account;
    if (!a) return;
    this.ctx?.emit({ t: 'account', id: a.id, name: a.name, balance: a.balance, currency: a.currency, ordersAllowed: a.ordersAllowed, reason: a.reason, demo: a.demo });
  }

  /** portfolio → track open contracts; subscribe the multipliers on ctx.symbol. sellAll = kill switch. */
  private loadPortfolio(sellAll: boolean): void {
    this.send({ portfolio: 1 }, (m) => {
      const err = derivErrorMessage(m);
      if (err) return this.ctx?.status('warn', `portfolio: ${err}`);
      const list = (((m.portfolio as Json | undefined)?.contracts as Json[] | undefined) ?? []).filter((c) => num(c.contract_id) !== undefined);
      let mine = 0;
      for (const p of list) {
        const id = num(p.contract_id)!;
        this.accountOpen.add(id);
        const type = p.contract_type;
        if ((type === 'MULTUP' || type === 'MULTDOWN') && p.underlying_symbol === this.ctx?.symbol) {
          mine++;
          if (!this.contracts.has(id)) {
            this.contracts.set(id, { id, side: type === 'MULTUP' ? 'buy' : 'sell', stake: num(p.buy_price) ?? 0, multiplier: this.multiplier, opened: false, sold: false, closing: sellAll });
            this.watch(id);
          }
        }
        if (sellAll) this.sell(id);
      }
      if (!mine && !this.hasOpen()) this.emitPosition();
    });
  }

  private watch(contractId: number): void {
    this.send({ proposal_open_contract: 1, contract_id: contractId, subscribe: 1 });
  }

  private onContract(p: Json | undefined): void {
    const id = p ? num(p.contract_id) : undefined;
    if (!p || id === undefined) return;
    const c = this.contracts.get(id);
    if (!c) return;
    const ctx = this.ctx!;
    const account = this.account?.id ?? '';
    const stake = num(p.buy_price);
    if (!(c.stake > 0) && stake !== undefined) c.stake = stake;
    const entry = num(p.entry_spot);
    let changed = false;
    if (!c.opened && entry !== undefined) {
      c.opened = true;
      c.entry = entry;
      changed = true;
      const ts = (num(p.entry_spot_time) ?? num(p.date_start) ?? 0) * 1000 || ctx.now();
      if (c.orderId) ctx.emit({ t: 'fill', id: c.orderId, account, symbol: ctx.symbol, side: c.side, qty: c.stake, price: entry, ts, role: 'entry' });
    }
    if (p.is_sold === 1 && !c.sold) {
      c.sold = true;
      this.accountOpen.delete(id);
      this.selling.delete(id);
      changed = true;
      if (c.opened) {
        const price = num(p.exit_spot) ?? num(p.current_spot) ?? c.entry ?? 0;
        const ts = (num(p.exit_spot_time) ?? num(p.sell_time) ?? 0) * 1000 || ctx.now();
        ctx.emit({ t: 'fill', id: c.orderId ?? '', account, symbol: ctx.symbol, side: c.side === 'buy' ? 'sell' : 'buy', qty: c.stake, price, ts, role: this.exitRole(c, p) });
      }
    }
    if (changed) this.emitPosition();
  }

  /** Why a contract closed: TradeMax sold it → 'exit'; profit at the take-profit amount → 'tp'; at the stop-loss amount or stopped out → 'sl'. */
  private exitRole(c: DerivContract, p: Json): 'sl' | 'tp' | 'exit' {
    if (c.closing) return 'exit';
    const profit = num(p.profit);
    if (profit === undefined) return 'exit';
    const lo = (p.limit_order ?? {}) as Json;
    const amount = (k: string) => {
      const o = lo[k] as Json | undefined;
      const a = o ? (num(o.order_amount) ?? num(o.display_order_amount)) : undefined;
      return a === undefined ? undefined : Math.abs(a);
    };
    const tp = amount('take_profit');
    const sl = amount('stop_loss');
    if (tp !== undefined && profit > 0 && profit >= tp * 0.98) return 'tp';
    if (profit < 0 && ((sl !== undefined && -profit >= sl * 0.98) || -profit >= c.stake * 0.95)) return 'sl';
    return 'exit';
  }

  private hasOpen(): boolean {
    for (const c of this.contracts.values()) if (c.opened && !c.sold) return true;
    return false;
  }

  /** Net of the open contracts on ctx.symbol: qty = Σ ±stake, avg = stake-weighted entry of the net side. */
  private emitPosition(): void {
    const ctx = this.ctx;
    if (!ctx || !this.account) return;
    let qty = 0;
    let w = 0;
    let wp = 0;
    for (const c of this.contracts.values()) {
      if (!c.opened || c.sold || c.entry === undefined) continue;
      qty += c.side === 'buy' ? c.stake : -c.stake;
    }
    for (const c of this.contracts.values()) {
      if (!c.opened || c.sold || c.entry === undefined) continue;
      if ((c.side === 'buy') === qty > 0) {
        w += c.stake;
        wp += c.stake * c.entry;
      }
    }
    qty = round2(qty);
    ctx.emit({ t: 'position', account: this.account.id, symbol: ctx.symbol, qty, avg: qty && w ? wp / w : 0 });
  }

  // ── commands ──

  private reject(id: string, account: string | undefined, reason: string): void {
    this.ctx?.emit({ t: 'order-reject', id, account: account ?? this.account?.id, reason });
  }

  private order(cmd: OrderCommand): boolean {
    if (!this.open || !this.account) return false;
    if (cmd.type !== 'market') {
      this.reject(cmd.id, cmd.account, 'Deriv: only market orders');
      return true;
    }
    if (!this.account.ordersAllowed) {
      this.reject(cmd.id, cmd.account, this.account.reason ?? 'Deriv: orders not allowed');
      return true;
    }
    const stake = round2(cmd.qty);
    if (!(stake > 0)) {
      this.reject(cmd.id, cmd.account, 'Deriv: stake must be > 0');
      return true;
    }
    const entry = this.ctx!.lastPrice();
    if ((cmd.sl !== undefined || cmd.tp !== undefined) && entry === undefined) {
      this.reject(cmd.id, cmd.account, 'Deriv: no last price to convert SL / TP');
      return true;
    }
    const limit: Json = {};
    const sl = derivLimitAmount(stake, this.multiplier, entry, cmd.sl);
    const tp = derivLimitAmount(stake, this.multiplier, entry, cmd.tp);
    if (sl !== undefined) limit.stop_loss = sl;
    if (tp !== undefined) limit.take_profit = tp;
    const proposal: Json = {
      proposal: 1,
      amount: stake,
      basis: 'stake',
      contract_type: cmd.side === 'buy' ? 'MULTUP' : 'MULTDOWN',
      currency: this.account.currency ?? 'USD',
      underlying_symbol: cmd.symbol,
      multiplier: this.multiplier,
    };
    if (Object.keys(limit).length) proposal.limit_order = limit;
    const pending: PendingOrder = { cmd, stake, cancelled: false };
    this.pendingOrders.set(cmd.id, pending);
    const sent = this.send(proposal, (m) => {
      const err = derivErrorMessage(m);
      if (err) return this.finish(cmd, err);
      if (pending.cancelled) return this.finish(cmd, 'cancelled');
      const pid = (m.proposal as Json | undefined)?.id;
      if (typeof pid !== 'string') return this.finish(cmd, 'Deriv: no proposal id');
      const ok = this.send({ buy: pid, price: stake }, (b) => this.onBuy(cmd, pending, b));
      if (ok === undefined) this.finish(cmd, 'Deriv: connection lost before the contract was bought');
      else pending.buySent = true;
    });
    if (sent === undefined) {
      this.pendingOrders.delete(cmd.id);
      return false;
    }
    return true;
  }

  private finish(cmd: OrderCommand, rejectReason: string): void {
    this.pendingOrders.delete(cmd.id);
    this.reject(cmd.id, cmd.account, rejectReason);
  }

  private onBuy(cmd: OrderCommand, pending: PendingOrder, m: Json): void {
    const err = derivErrorMessage(m);
    if (err) return this.finish(cmd, err);
    this.pendingOrders.delete(cmd.id);
    const b = (m.buy ?? {}) as Json;
    const id = num(b.contract_id);
    if (id === undefined) return this.reject(cmd.id, cmd.account, 'Deriv: buy without contract id');
    const c: DerivContract = { id, orderId: cmd.id, side: cmd.side, stake: num(b.buy_price) ?? pending.stake, multiplier: this.multiplier, opened: false, sold: false, closing: false };
    this.contracts.set(id, c);
    this.byOrder.set(cmd.id, id);
    this.accountOpen.add(id);
    this.ctx!.emit({ t: 'order-ack', id: cmd.id, account: cmd.account, status: 'accepted', brokerId: String(id) });
    this.watch(id);
    // Flatten / cancel raced the buy: close it right away.
    if (pending.cancelled) {
      c.closing = true;
      this.sell(id);
    }
  }

  private modify(cmd: ModifyCommand): boolean {
    if (!this.open) return false;
    const id = this.byOrder.get(cmd.id);
    const c = id !== undefined ? this.contracts.get(id) : undefined;
    if (!c || c.sold) {
      this.ctx?.status('warn', `modify ${cmd.id}: no open Deriv contract for this order`);
      if (cmd.sl !== undefined) this.ctx?.emit({ t: 'order-ack', id: cmd.id, account: cmd.account, status: STOP_MODIFY_REJECTED });
      return true;
    }
    const entry = c.entry ?? this.ctx!.lastPrice();
    const limit: Json = {};
    const sl = derivLimitAmount(c.stake, c.multiplier, entry, cmd.sl);
    const tp = derivLimitAmount(c.stake, c.multiplier, entry, cmd.tp);
    if (sl !== undefined) limit.stop_loss = sl;
    if (tp !== undefined) limit.take_profit = tp;
    if (!Object.keys(limit).length) return true;
    const sent = this.send({ contract_update: 1, contract_id: c.id, limit_order: limit }, (m) => {
      const err = derivErrorMessage(m);
      if (err) {
        this.ctx?.status('warn', `stop / target update refused: ${err}`);
        if (sl !== undefined) this.ctx?.emit({ t: 'order-ack', id: cmd.id, account: cmd.account, status: STOP_MODIFY_REJECTED, brokerId: String(c.id) });
      } else this.ctx?.emit({ t: 'order-ack', id: cmd.id, account: cmd.account, status: 'modified', brokerId: String(c.id) });
    });
    return sent !== undefined;
  }

  /** Market contracts fill at once; only an order still waiting for its proposal / buy can be cancelled. */
  private cancel(cmd: CancelCommand): boolean {
    const p = this.pendingOrders.get(cmd.id);
    if (p) p.cancelled = true;
    return true;
  }

  private flatten(cmd: FlattenCommand): boolean {
    if (!this.open) return false;
    for (const p of this.pendingOrders.values()) if (!cmd.symbol || p.cmd.symbol === cmd.symbol) p.cancelled = true;
    if (cmd.symbol && cmd.symbol !== this.ctx?.symbol) {
      // Another symbol of this account: only portfolio knows it.
      this.loadPortfolioFor(cmd.symbol);
      return true;
    }
    for (const c of this.contracts.values()) {
      if (c.sold) continue;
      c.closing = true;
      this.sell(c.id);
    }
    if (!cmd.symbol) {
      // Kill switch: every open contract on the account, including ones TradeMax did not open.
      for (const id of this.accountOpen) this.sell(id);
      this.loadPortfolio(true);
    }
    return true;
  }

  private loadPortfolioFor(symbol: string): void {
    this.send({ portfolio: 1 }, (m) => {
      const list = ((m.portfolio as Json | undefined)?.contracts as Json[] | undefined) ?? [];
      for (const p of list) {
        const id = num(p.contract_id);
        if (id !== undefined && p.underlying_symbol === symbol) this.sell(id);
      }
    });
  }

  private sell(contractId: number): void {
    if (this.selling.has(contractId)) return;
    this.selling.add(contractId);
    this.send({ sell: contractId, price: 0 }, (m) => {
      const err = derivErrorMessage(m);
      if (err) {
        this.selling.delete(contractId);
        this.ctx?.status('warn', `sell ${contractId}: ${err}`);
      }
      // Success: the contract's proposal_open_contract stream reports is_sold with the exit spot.
    });
  }
}

export const DERIV_BROKER: BrokerKind = {
  broker: 'deriv',
  label: 'Deriv',
  feedKinds: ['deriv'],
  setup: [
    'Trades Deriv MULTIPLIER contracts (MULTUP for buy, MULTDOWN for sell) on the chart symbol of the Deriv feed.',
    'SIZE = STAKE: the Live panel size is the stake in account currency (size 10 = 10 USD at risk at most), not lots.',
    'Exposure = stake × Multiplier (setting, default 100 — use a value Deriv offers for the symbol, see contracts_for).',
    'Stop-loss / take-profit prices are converted to Deriv loss / profit AMOUNTS (stake × multiplier × distance / entry),',
    'estimated from the last price, so Deriv closes the contract near — not exactly at — the chart level.',
    '',
    'Setup (start with a DEMO account):',
    '1. Register an application at developers.deriv.com and put its App ID here (needed with a personal token).',
    '2. Create a Personal Access Token / API token for your Deriv account with the Read and Trade scopes',
    '   (on the legacy site: app.deriv.com → Account settings → API token). Paste it as Token; it is stored',
    '   encrypted by the desktop app and never shown to the chart window.',
    '3. Leave Account ID empty to trade your demo account; enter a real account ID only when you are ready.',
    'API: "v1" (developers.deriv.com, default) or "legacy" (ws.derivws.com/websockets/v3 with a numeric app_id).',
  ].join('\n'),
  create: () => new DerivBroker(),
};
