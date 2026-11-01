/**
 * Direct broker-API trading connections (Deriv, Binance, Bybit, OANDA, Alpaca …).
 *
 * A broker adapter turns TradeMax bridge commands (order / modify / cancel / flatten, see bridgeProtocol.ts) into
 * calls to the broker's own API, and reports what happens as bridge execution messages (account, order-ack,
 * order-reject, fill, position). attachBroker() puts the adapter behind a BridgeLink of kind 'broker' on the running
 * market-data feed, so the existing LIVE safety controller (src/exec/routing.ts: PAPER by default, typed account
 * confirmation, stop-loss on every order, hard risk limits, audit log, kill switch) handles every broker the same way.
 *
 * Secrets (API keys, tokens) never reach the renderer: requests go through the desktop main process
 * (electron/vendorNet.cjs + electron/brokers/<broker>.cjs), which stores the keys OS-encrypted and signs requests.
 *
 * Execution messages an adapter emits (same wire shape the NT8 / MT5 bridges send):
 *   { t: 'account', id, name, balance?, equity?, currency?, ordersAllowed, reason?, demo? }
 *   { t: 'order-ack', id, account, status, brokerId? }        id = the TradeMax order id from the command
 *   { t: 'order-reject', id, account, reason }
 *   { t: 'fill', id, account, symbol, side: 'buy'|'sell', qty, price, ts, role: 'entry'|'sl'|'tp'|'exit' }
 *   { t: 'position', account, symbol, qty (signed: + long / − short), avg, upnl? }
 */
import type { BridgeCommand } from '../../feeds/bridgeProtocol';
import type { VendorConn, VendorConnHandlers } from '../../feeds/vendors/common';

export interface BrokerRequest {
  method: 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE';
  /** Path on the broker's configured base URL, e.g. '/fapi/v1/order'. Checked against the broker module's allow-list. */
  path: string;
  /** Query parameters (signed brokers add timestamp / signature in the main process). */
  query?: Record<string, string | number | boolean>;
  /** JSON body (POST / PUT / PATCH). */
  body?: Record<string, unknown> | unknown[];
}

export interface BrokerResponse {
  /** HTTP status; 0 = not sent (no keys, blocked path, network error — `body` says why). */
  status: number;
  body: string;
}

/** What adapters need from the desktop app (a fake in tests). */
export interface BrokerTransport {
  /** One authenticated REST request to the broker (signed / with the stored token in the main process). */
  request(broker: string, req: BrokerRequest): Promise<BrokerResponse>;
  /** A WebSocket (or stream) the main process opens and authenticates for this broker. */
  open(broker: string, channel: string, h: VendorConnHandlers): VendorConn;
  /** Non-secret stored settings (+ has<Secret> flags). */
  settings(broker: string): Promise<Record<string, string | number | boolean | undefined>>;
}

export interface BrokerContext {
  /** Chart symbol of the running feed (venue format, e.g. 'BTCUSDT', 'R_75', 'EUR_USD'). */
  symbol: string;
  transport: BrokerTransport;
  /** Report an execution message (see the header for the shapes). */
  emit(msg: Record<string, unknown>): void;
  /** Connection / status text for the Live panel ('error' also marks the link disconnected). */
  status(level: 'info' | 'warn' | 'error', text: string): void;
  lastPrice(): number | undefined;
  now(): number;
}

export interface BrokerAdapter {
  /** Connection id (also the vendorNet settings key), e.g. 'deriv', 'binance-usdm', 'bybit', 'oanda', 'alpaca'. */
  readonly broker: string;
  readonly label: string;
  /** Connect, authenticate, report the account(s) and current position for ctx.symbol. */
  start(ctx: BrokerContext): void;
  stop(): void;
  /** Execute one validated bridge command. Return false only when it could not be sent at all. */
  command(cmd: BridgeCommand): boolean;
  /**
   * Account-currency P&L per 1 price unit per 1 unit of order size, when it is not the chart's point value
   * (Deriv: size = stake, so multiplier / price). The LIVE risk gate and open-P&L checks use it.
   */
  pointValue?(price: number): number | undefined;
}

/** One broker connection the user can configure (Tools → Connections) and the feeds it trades on. */
export interface BrokerKind {
  broker: string;
  label: string;
  /** Feed kinds (as in the Feed menu) whose symbols this broker can trade. */
  feedKinds: string[];
  /** Setup text shown in Tools → Connections. */
  setup: string;
  create(): BrokerAdapter;
}
