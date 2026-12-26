import { BookLevel, Trade } from '../../core/types';
import { BridgeCandle } from '../bridgeProtocol';
import { FUTURES_EXCHANGE } from '../futuresSpecs';
import { QuoteSideInference, VendorConn, VendorFeed, VendorTransport } from './common';
import { FuturesContract, rootSpecs, vendorSymbol } from './vendorSymbols';
import { minOf } from '../../core/arrayStats';

/**
 * Interactive Brokers — minimal TWS API socket client (TWS or IB Gateway on this PC, the user's own IB account and
 * market-data subscriptions). Written from IBKR's official TWS API documentation:
 *   - Message structure / connection handshake: https://www.interactivebrokers.com/campus/ibkr-api-page/twsapi-doc/#api-introduction
 *     ("API\0" prefix, then length-prefixed "v<min>..<max>"; afterwards every message is a 4-byte big-endian length
 *     followed by null-terminated ASCII fields; the server answers with its version and connection time).
 *   - Contract details:      https://www.interactivebrokers.com/campus/ibkr-api-page/twsapi-doc/#request-contract-details
 *   - Tick-by-tick data:      https://www.interactivebrokers.com/campus/ibkr-api-page/twsapi-doc/#tick-by-tick  ("AllLast", "BidAsk")
 *   - Market depth (L2):      https://www.interactivebrokers.com/campus/ibkr-api-page/twsapi-doc/#market-depth
 *   - Historical bars:        https://www.interactivebrokers.com/campus/ibkr-api-page/twsapi-doc/#historical-bars
 *   - Historical time & sales: https://www.interactivebrokers.com/campus/ibkr-api-page/twsapi-doc/#historical-time-and-sales
 *   - Message ids / field order per server version: the official TWS API reference distribution (EClient / EDecoder),
 *     https://interactivebrokers.github.io/ — consulted for the wire layout only; no code is copied.
 *
 * The client announces protocol versions v100..157, so TWS answers in the pre-"fractional size" text format
 * (no protobuf, contract data still carries its version field). Data only: no order messages are implemented.
 *
 * Aggressor side: IB's tick-by-tick "AllLast" prints carry no aggressor flag, so each print is classified with the
 * quote rule against the latest "BidAsk" tick-by-tick quote (tick rule inside the spread). History uses
 * reqHistoricalTicks TRADES + BID_ASK the same way. The data-quality badge says so.
 */

export const IB_MIN_VERSION = 100;
export const IB_MAX_VERSION = 157;

/** Server-version thresholds used below (TWS API server_versions). */
export const IB_SV = {
  SYNT_REALTIME_BARS: 124,
  HISTORICAL_TICKS: 130,
  TICK_BY_TICK: 137,
  TICK_BY_TICK_IGNORE_SIZE: 140,
  SMART_DEPTH: 146,
  MKT_DEPTH_PRIM_EXCHANGE: 149,
  MD_SIZE_MULTIPLIER: 110,
  ADVANCED_ORDER_REJECT: 166,
  SIZE_RULES: 164,
  BOND_ISSUERID: 176,
} as const;

/** Outgoing / incoming message ids (TWS API). */
export const IB_OUT = {
  REQ_CONTRACT_DATA: 9,
  REQ_MKT_DEPTH: 10,
  CANCEL_MKT_DEPTH: 11,
  REQ_HISTORICAL_DATA: 20,
  START_API: 71,
  REQ_HISTORICAL_TICKS: 96,
  REQ_TICK_BY_TICK_DATA: 97,
  CANCEL_TICK_BY_TICK_DATA: 98,
} as const;
export const IB_IN = {
  ERR_MSG: 4,
  NEXT_VALID_ID: 9,
  CONTRACT_DATA: 10,
  MARKET_DEPTH: 12,
  MARKET_DEPTH_L2: 13,
  MANAGED_ACCTS: 15,
  HISTORICAL_DATA: 17,
  CONTRACT_DATA_END: 52,
  HISTORICAL_TICKS_BID_ASK: 97,
  HISTORICAL_TICKS_LAST: 98,
  TICK_BY_TICK: 99,
} as const;

// ───────────────────────────── Framing ─────────────────────────────

type Field = string | number | boolean | undefined | null;

const enc = new TextEncoder();
const dec = new TextDecoder();

function fieldText(v: Field): string {
  if (v === undefined || v === null) return '';
  if (typeof v === 'boolean') return v ? '1' : '0';
  if (typeof v === 'number') return Number.isFinite(v) ? String(v) : '';
  return v;
}

function withLength(payload: Uint8Array): Uint8Array {
  const out = new Uint8Array(4 + payload.length);
  new DataView(out.buffer).setUint32(0, payload.length, false);
  out.set(payload, 4);
  return out;
}

/** One API message: 4-byte big-endian length + every field null-terminated. */
export function ibEncode(fields: Field[]): Uint8Array {
  return withLength(enc.encode(fields.map((f) => fieldText(f) + '\0').join('')));
}

/** Connection start: "API\0" + length-prefixed "v<min>..<max>" (no terminator on the version string). */
export function ibHandshake(min = IB_MIN_VERSION, max = IB_MAX_VERSION): Uint8Array {
  const v = withLength(enc.encode(`v${min}..${max}`));
  const out = new Uint8Array(4 + v.length);
  out.set(enc.encode('API\0'), 0);
  out.set(v, 4);
  return out;
}

/** Reassembles length-prefixed messages from TCP chunks into field arrays. */
export class IbFrameReader {
  private buf = new Uint8Array(0);

  push(chunk: Uint8Array): string[][] {
    const merged = new Uint8Array(this.buf.length + chunk.length);
    merged.set(this.buf, 0);
    merged.set(chunk, this.buf.length);
    const out: string[][] = [];
    let off = 0;
    while (merged.length - off >= 4) {
      const len = new DataView(merged.buffer, merged.byteOffset + off, 4).getUint32(0, false);
      if (len > 16_000_000) throw new Error(`IB frame too large (${len})`);
      if (merged.length - off - 4 < len) break;
      const text = dec.decode(merged.subarray(off + 4, off + 4 + len));
      const fields = text.split('\0');
      if (fields.length && fields[fields.length - 1] === '') fields.pop();
      out.push(fields);
      off += 4 + len;
    }
    this.buf = merged.slice(off);
    return out;
  }
}

// ───────────────────────────── Requests ─────────────────────────────

export interface IbContract {
  conId?: number;
  symbol: string;
  secType: string;
  lastTradeDateOrContractMonth?: string;
  multiplier?: string;
  exchange: string;
  primaryExchange?: string;
  currency: string;
  localSymbol?: string;
  tradingClass?: string;
}

const contractFields = (c: IbContract): Field[] => [c.conId ?? 0, c.symbol, c.secType, c.lastTradeDateOrContractMonth ?? '', 0, '', c.multiplier ?? '', c.exchange];

export function ibStartApi(clientId: number): Uint8Array {
  return ibEncode([IB_OUT.START_API, 2, clientId, '']);
}

export function ibReqContractDetails(reqId: number, c: IbContract, sv: number): Uint8Array {
  const f: Field[] = [IB_OUT.REQ_CONTRACT_DATA, 8, reqId, ...contractFields(c), c.primaryExchange ?? '', c.currency, c.localSymbol ?? '', c.tradingClass ?? '', false, '', ''];
  if (sv >= IB_SV.BOND_ISSUERID) f.push('');
  return ibEncode(f);
}

export function ibReqTickByTick(reqId: number, c: IbContract, tickType: 'AllLast' | 'BidAsk' | 'Last', sv: number): Uint8Array {
  const f: Field[] = [IB_OUT.REQ_TICK_BY_TICK_DATA, reqId, ...contractFields(c), c.primaryExchange ?? '', c.currency, c.localSymbol ?? '', c.tradingClass ?? '', tickType];
  if (sv >= IB_SV.TICK_BY_TICK_IGNORE_SIZE) f.push(0, false);
  return ibEncode(f);
}

export function ibCancelTickByTick(reqId: number): Uint8Array {
  return ibEncode([IB_OUT.CANCEL_TICK_BY_TICK_DATA, reqId]);
}

export function ibReqMktDepth(reqId: number, c: IbContract, rows: number, sv: number): Uint8Array {
  const f: Field[] = [IB_OUT.REQ_MKT_DEPTH, 5, reqId, ...contractFields(c)];
  if (sv >= IB_SV.MKT_DEPTH_PRIM_EXCHANGE) f.push(c.primaryExchange ?? '');
  f.push(c.currency, c.localSymbol ?? '', c.tradingClass ?? '', rows);
  if (sv >= IB_SV.SMART_DEPTH) f.push(false);
  f.push('');
  return ibEncode(f);
}

export function ibCancelMktDepth(reqId: number, sv: number): Uint8Array {
  return ibEncode(sv >= IB_SV.SMART_DEPTH ? [IB_OUT.CANCEL_MKT_DEPTH, 1, reqId, false] : [IB_OUT.CANCEL_MKT_DEPTH, 1, reqId]);
}

export function ibReqHistoricalData(
  reqId: number,
  c: IbContract,
  o: { end: string; duration: string; barSize: string; whatToShow: string; useRth: boolean },
  sv: number,
): Uint8Array {
  const f: Field[] = [IB_OUT.REQ_HISTORICAL_DATA];
  if (sv < IB_SV.SYNT_REALTIME_BARS) f.push(6);
  f.push(reqId, ...contractFields(c), c.primaryExchange ?? '', c.currency, c.localSymbol ?? '', c.tradingClass ?? '', false, o.end, o.barSize, o.duration, o.useRth, o.whatToShow, 2);
  if (sv >= IB_SV.SYNT_REALTIME_BARS) f.push(false);
  f.push('');
  return ibEncode(f);
}

export function ibReqHistoricalTicks(
  reqId: number,
  c: IbContract,
  o: { start: string; end: string; count: number; whatToShow: 'TRADES' | 'BID_ASK'; useRth: boolean },
): Uint8Array {
  return ibEncode([
    IB_OUT.REQ_HISTORICAL_TICKS,
    reqId,
    ...contractFields(c),
    c.primaryExchange ?? '',
    c.currency,
    c.localSymbol ?? '',
    c.tradingClass ?? '',
    false,
    o.start,
    o.end,
    o.count,
    o.whatToShow,
    o.useRth,
    false,
    '',
  ]);
}

/** UTC "yyyymmdd-hh:mm:ss" (the API's UTC date-time form). */
export function ibUtcTime(ms: number): string {
  const d = new Date(ms);
  const p = (n: number) => String(n).padStart(2, '0');
  return `${d.getUTCFullYear()}${p(d.getUTCMonth() + 1)}${p(d.getUTCDate())}-${p(d.getUTCHours())}:${p(d.getUTCMinutes())}:${p(d.getUTCSeconds())}`;
}

// ───────────────────────────── Decoding ─────────────────────────────

export interface IbContractDetails {
  reqId: number;
  contract: IbContract & { conId: number };
  marketName: string;
  minTick: number;
  /** yyyymmdd of the last trade date. */
  lastTradeDate: string;
}

export type IbMessage =
  | { k: 'error'; reqId: number; code: number; text: string }
  | { k: 'nextValidId'; orderId: number }
  | { k: 'managedAccounts'; accounts: string[] }
  | { k: 'contract'; details: IbContractDetails }
  | { k: 'contractEnd'; reqId: number }
  | { k: 'last'; reqId: number; ts: number; price: number; size: number }
  | { k: 'bidAsk'; reqId: number; ts: number; bid: number; ask: number; bidSize: number; askSize: number }
  | { k: 'depth'; reqId: number; position: number; operation: number; side: number; price: number; size: number }
  | { k: 'histTicksLast'; reqId: number; ticks: Array<{ ts: number; price: number; size: number }>; done: boolean }
  | { k: 'histTicksBidAsk'; reqId: number; ticks: Array<{ ts: number; bid: number; ask: number }>; done: boolean }
  | { k: 'histBars'; reqId: number; bars: BridgeCandle[] }
  | { k: 'other'; id: number };

const N = (s: string | undefined) => (s === undefined || s === '' ? NaN : Number(s));

/** Decodes one incoming message (fields after framing) for negotiated server version `sv`. */
export function ibDecode(f: string[], sv: number): IbMessage {
  const id = Number(f[0]);
  let i = 1;
  const next = () => f[i++];
  switch (id) {
    case IB_IN.ERR_MSG: {
      next(); // version
      return { k: 'error', reqId: N(next()), code: N(next()), text: next() ?? '' };
    }
    case IB_IN.NEXT_VALID_ID:
      next();
      return { k: 'nextValidId', orderId: N(next()) };
    case IB_IN.MANAGED_ACCTS:
      next();
      return { k: 'managedAccounts', accounts: (next() ?? '').split(',').filter(Boolean) };
    case IB_IN.CONTRACT_DATA: {
      let version = 8;
      if (sv < IB_SV.SIZE_RULES) version = N(next());
      const reqId = version >= 3 ? N(next()) : -1;
      const symbol = next();
      const secType = next();
      const ltd = (next() ?? '').split(/[\s-]/)[0];
      next(); // strike
      next(); // right
      const exchange = next();
      const currency = next();
      const localSymbol = next();
      const marketName = next() ?? '';
      const tradingClass = next();
      const conId = N(next());
      const minTick = N(next());
      if (sv >= IB_SV.MD_SIZE_MULTIPLIER && sv < IB_SV.SIZE_RULES) next(); // mdSizeMultiplier (unused)
      const multiplier = next();
      return {
        k: 'contract',
        details: {
          reqId,
          marketName,
          minTick,
          lastTradeDate: ltd,
          contract: { conId, symbol, secType, lastTradeDateOrContractMonth: ltd, exchange, currency, localSymbol, tradingClass, multiplier },
        },
      };
    }
    case IB_IN.CONTRACT_DATA_END:
      next();
      return { k: 'contractEnd', reqId: N(next()) };
    case IB_IN.TICK_BY_TICK: {
      const reqId = N(next());
      const type = N(next());
      const ts = N(next()) * 1000;
      if (type === 1 || type === 2) return { k: 'last', reqId, ts, price: N(next()), size: N(next()) };
      if (type === 3) return { k: 'bidAsk', reqId, ts, bid: N(next()), ask: N(next()), bidSize: N(next()), askSize: N(next()) };
      return { k: 'other', id };
    }
    case IB_IN.MARKET_DEPTH: {
      next();
      return { k: 'depth', reqId: N(next()), position: N(next()), operation: N(next()), side: N(next()), price: N(next()), size: N(next()) };
    }
    case IB_IN.MARKET_DEPTH_L2: {
      next();
      const reqId = N(next());
      const position = N(next());
      next(); // market maker
      return { k: 'depth', reqId, position, operation: N(next()), side: N(next()), price: N(next()), size: N(next()) };
    }
    case IB_IN.HISTORICAL_TICKS_LAST: {
      const reqId = N(next());
      const n = N(next());
      const ticks: Array<{ ts: number; price: number; size: number }> = [];
      for (let k = 0; k < n; k++) {
        const ts = N(next()) * 1000;
        next(); // tick attrib mask
        const price = N(next());
        const size = N(next());
        next(); // exchange
        next(); // special conditions
        ticks.push({ ts, price, size });
      }
      const dn = next();
      return { k: 'histTicksLast', reqId, ticks, done: dn === '1' || dn === 'true' };
    }
    case IB_IN.HISTORICAL_TICKS_BID_ASK: {
      const reqId = N(next());
      const n = N(next());
      const ticks: Array<{ ts: number; bid: number; ask: number }> = [];
      for (let k = 0; k < n; k++) {
        const ts = N(next()) * 1000;
        next(); // mask
        const bid = N(next());
        const ask = N(next());
        next(); // bid size
        next(); // ask size
        ticks.push({ ts, bid, ask });
      }
      const dn = next();
      return { k: 'histTicksBidAsk', reqId, ticks, done: dn === '1' || dn === 'true' };
    }
    case IB_IN.HISTORICAL_DATA: {
      if (sv < IB_SV.SYNT_REALTIME_BARS) next();
      const reqId = N(next());
      next(); // start date
      next(); // end date
      const n = N(next());
      const bars: BridgeCandle[] = [];
      for (let k = 0; k < n; k++) {
        const date = next() ?? '';
        const o = N(next());
        const h = N(next());
        const l = N(next());
        const c = N(next());
        const v = N(next());
        next(); // WAP
        if (sv < IB_SV.SYNT_REALTIME_BARS) next(); // hasGaps
        next(); // bar count
        const t = /^\d{9,}$/.test(date) ? Number(date) * 1000 : NaN;
        if (Number.isFinite(t) && [o, h, l, c].every(Number.isFinite)) bars.push({ t, o, h, l, c, v: Math.max(0, v || 0) });
      }
      return { k: 'histBars', reqId, bars };
    }
    default:
      return { k: 'other', id };
  }
}

/** Informational codes TWS sends as "errors" (farm connection status etc.). */
export function ibIsInfo(code: number): boolean {
  return code === 2104 || code === 2106 || code === 2107 || code === 2108 || code === 2158 || code === 2119 || code === 2100 || code === 2150 || code === 2168 || code === 2169 || (code >= 2100 && code < 2200);
}

/** Market-data permission problems (no retry; tell the user what to subscribe). */
export function ibIsPermission(code: number): boolean {
  return code === 354 || code === 10089 || code === 10090 || code === 10167 || code === 10168 || code === 10186 || code === 10197;
}

/** Picks the front month: nearest last-trade date that has not passed (or the typed month). */
export function pickIbFrontMonth(list: IbContractDetails[], now = Date.now(), want?: FuturesContract): IbContractDetails | undefined {
  const today = new Date(now).toISOString().slice(0, 10).replace(/-/g, '');
  const sorted = list.filter((d) => /^\d{8}$/.test(d.lastTradeDate)).sort((a, b) => a.lastTradeDate.localeCompare(b.lastTradeDate));
  if (want?.explicit) {
    const ym = `${want.year}${String(want.month).padStart(2, '0')}`;
    return sorted.find((d) => (d.contract.localSymbol ?? '').length > 0 && d.lastTradeDate.startsWith(ym)) ?? sorted.find((d) => d.lastTradeDate >= ym);
  }
  return sorted.find((d) => d.lastTradeDate >= today);
}

/** Applies one market-depth operation (0 insert, 1 update, 2 delete) to a side array. */
export function ibApplyDepth(levels: BookLevel[], position: number, operation: number, price: number, size: number): void {
  if (position < 0 || position > 200) return;
  if (operation === 0) levels.splice(position, 0, [price, size]);
  else if (operation === 1) levels[position] = [price, size];
  else if (operation === 2) levels.splice(position, 1);
  if (levels.length > 50) levels.length = 50;
}

/** Quote-rule classification of historical prints against the historical bid/ask timeline. */
export function ibClassifyHistory(prints: Array<{ ts: number; price: number; size: number }>, quotes: Array<{ ts: number; bid: number; ask: number }>): Trade[] {
  const q = [...quotes].sort((a, b) => a.ts - b.ts);
  const inf = new QuoteSideInference();
  const out: Trade[] = [];
  let j = 0;
  for (const p of [...prints].sort((a, b) => a.ts - b.ts)) {
    while (j < q.length && q[j].ts <= p.ts) inf.quote(q[j].bid, q[j++].ask);
    if (p.price > 0 && p.size > 0) out.push({ ts: p.ts, price: p.price, size: p.size, side: inf.side(p.price) });
  }
  return out;
}

// ───────────────────────────── Feed ─────────────────────────────

export const IB_SETUP =
  'IB setup: start TWS or IB Gateway and log in; TWS → Global Configuration → API → Settings: enable "ActiveX and Socket Clients", port 7497 (paper) / 7496 (live) — IB Gateway 4002 / 4001 — and add 127.0.0.1 to Trusted IPs; ' +
  'your IB account needs CME real-time market data subscriptions (Account Management → Settings → Market Data Subscriptions). Set host / port / client id in Tools → Connections.';

const REQ = { CONTRACT: 1, BIDASK: 2, LAST: 3, DEPTH: 4, BARS: 5, TICKS: 100 } as const;

/** Interactive Brokers TWS / IB Gateway feed for CME futures. */
export class IbFeed extends VendorFeed {
  private conn?: VendorConn;
  private sv = 0;
  private details: IbContractDetails[] = [];
  private contract?: IbContractDetails;
  private readonly inference = new QuoteSideInference();
  private bids: BookLevel[] = [];
  private asks: BookLevel[] = [];
  private depthOn = false;
  private bookTimer?: ReturnType<typeof setTimeout>;
  private histTimer?: ReturnType<typeof setTimeout>;
  private hist?: {
    bars: BridgeCandle[];
    prints: Array<{ ts: number; price: number; size: number }>;
    quotes: Array<{ ts: number; bid: number; ask: number }>;
    pending: number;
    pages: number;
    quotePages: number;
    oldest?: number;
    done: boolean;
  };
  private reqSeq = REQ.TICKS;

  constructor(symbol: string, rowSizeHint: number, transport: VendorTransport | undefined, private readonly opts: { clientId?: number; now?: () => number } = {}) {
    super('Interactive Brokers', 'ib', symbol, rowSizeHint, transport);
  }

  protected setupHint(): string {
    return IB_SETUP;
  }

  private now(): number {
    return this.opts.now?.() ?? Date.now();
  }

  private clientId = 0;

  protected connect(gen: number): void {
    if (this.opts.clientId !== undefined || !this.transport!.settings) {
      this.clientId = this.opts.clientId ?? 0;
      return this.openApi(gen);
    }
    this.transport!.settings('ib').then(
      (s) => {
        if (gen !== this.gen) return;
        this.clientId = Number(s.clientId) || 0;
        this.openApi(gen);
      },
      (e) => this.fail(gen, `IB settings: ${String(e)}`),
    );
  }

  private openApi(gen: number): void {
    this.sv = 0;
    this.details = [];
    this.contract = undefined;
    this.bids = [];
    this.asks = [];
    this.depthOn = false;
    this.inference.reset();
    const reader = new IbFrameReader();
    const want = vendorSymbol('ib', this.symbol, this.now());
    if (!want.contract) {
      this.fatal(gen, `IB: "${this.symbol}" is not a CME Group futures root — use NQ, ES, GC, CL, MNQ, MES, YM, RTY… or a month such as NQZ6 / NQ 202612.`);
      return;
    }
    const contract = want.contract;
    const exchange = FUTURES_EXCHANGE[contract.root] ?? 'CME';
    this.conn = this.transport!.open('ib', 'api', {
      onState: (s, detail) => {
        if (s === 'open') this.conn?.write(ibHandshake());
        else this.fail(gen, s === 'error' ? `IB: cannot reach TWS / IB Gateway (${detail ?? 'error'})` : 'IB: TWS / IB Gateway closed the connection');
      },
      onData: (d) => {
        if (gen !== this.gen) return;
        let msgs: string[][];
        try {
          msgs = reader.push(typeof d === 'string' ? enc.encode(d) : d);
        } catch (e) {
          return this.fail(gen, String(e));
        }
        for (const f of msgs) {
          if (!this.sv) {
            this.sv = Number(f[0]);
            if (!(this.sv >= IB_SV.TICK_BY_TICK_IGNORE_SIZE)) return this.fatal(gen, `IB: TWS / IB Gateway server version ${f[0]} is too old (tick-by-tick needs ≥ ${IB_SV.TICK_BY_TICK_IGNORE_SIZE}); update TWS.`);
            this.conn?.write(ibStartApi(this.clientId));
            continue;
          }
          this.onMessage(gen, ibDecode(f, this.sv), contract, exchange);
        }
      },
    });
  }

  private onMessage(gen: number, m: IbMessage, want: FuturesContract, exchange: string): void {
    if (gen !== this.gen) return;
    const sv = this.sv;
    switch (m.k) {
      case 'nextValidId':
        if (this.contract || this.details.length) return;
        this.conn?.write(ibReqContractDetails(REQ.CONTRACT, { symbol: want.root, secType: 'FUT', exchange, currency: 'USD', lastTradeDateOrContractMonth: want.explicit ? `${want.year}${String(want.month).padStart(2, '0')}` : '' }, sv));
        return;
      case 'contract':
        if (m.details.reqId === REQ.CONTRACT) this.details.push(m.details);
        return;
      case 'contractEnd': {
        if (m.reqId !== REQ.CONTRACT || this.contract) return;
        const d = pickIbFrontMonth(this.details, this.now(), want);
        if (!d) return this.fatal(gen, `IB: no live ${want.root} futures contract found on ${exchange}.`);
        this.contract = d;
        const spec = rootSpecs(want.root);
        const pv = Number(d.contract.multiplier);
        this.hello(gen, {
          exchange: `${d.contract.exchange} ${d.contract.localSymbol ?? ''} exp ${d.lastTradeDate}`.trim(),
          tickSize: d.minTick > 0 ? d.minTick : spec.tickSize,
          pointValue: pv > 0 ? pv : spec.pointValue,
        });
        const c = d.contract;
        this.conn?.write(ibReqTickByTick(REQ.BIDASK, c, 'BidAsk', sv));
        this.conn?.write(ibReqTickByTick(REQ.LAST, c, 'AllLast', sv));
        this.conn?.write(ibReqMktDepth(REQ.DEPTH, c, 10, sv));
        this.startHistory(gen, c);
        return;
      }
      case 'bidAsk':
        this.inference.quote(m.bid, m.ask);
        if (!this.depthOn) this.book(gen, { ts: m.ts || this.now(), bids: m.bid > 0 ? [[m.bid, m.bidSize]] : [], asks: m.ask > 0 ? [[m.ask, m.askSize]] : [] });
        return;
      case 'last':
        if (m.reqId === REQ.LAST) this.trade(gen, { ts: m.ts, price: m.price, size: m.size, side: this.inference.side(m.price) });
        return;
      case 'depth':
        if (m.reqId !== REQ.DEPTH) return;
        this.depthOn = true;
        ibApplyDepth(m.side === 1 ? this.bids : this.asks, m.position, m.operation, m.price, m.size);
        this.bookTimer ??= setTimeout(() => {
          this.bookTimer = undefined;
          this.book(gen, { ts: this.now(), bids: this.bids.filter((l) => l && l[1] > 0), asks: this.asks.filter((l) => l && l[1] > 0) });
        }, 50);
        return;
      case 'histBars':
      case 'histTicksLast':
      case 'histTicksBidAsk':
        this.onHistory(gen, m);
        return;
      case 'error':
        this.onError(gen, m);
        return;
    }
  }

  private onError(gen: number, m: { reqId: number; code: number; text: string }): void {
    if (ibIsInfo(m.code)) return;
    const msg = `IB error ${m.code}: ${m.text}`;
    if (m.code === 326) return this.fail(gen, `${msg} — another program uses this client id; change it in Tools → Connections`);
    if (m.reqId === REQ.CONTRACT) return this.fatal(gen, `${msg} (contract lookup for ${this.symbol})`);
    if (m.reqId === REQ.DEPTH) {
      if (m.code === 317) {
        // Depth was reset by IB: the old levels are void, new ones follow.
        this.bids = [];
        this.asks = [];
        return;
      }
      this.depthOn = false; // no depth subscription / limit reached: top of book from BidAsk instead
      return;
    }
    if (m.reqId === REQ.BARS || m.reqId >= REQ.TICKS) {
      // A failed history request (no permission, pacing): finish with what arrived.
      if (this.hist && (m.reqId === REQ.BARS || m.reqId === this.reqSeq)) {
        this.hist.pending = Math.max(0, this.hist.pending - 1);
        this.maybeFinishHistory(gen);
      }
      return;
    }
    if ((m.reqId === REQ.LAST || m.reqId === REQ.BIDASK) && ibIsPermission(m.code))
      return this.fatal(gen, `${msg} — your IB account needs a real-time CME market data subscription for ${this.symbol} (Account Management → Market Data Subscriptions).`);
    if (m.code === 1100) this.emitStatus('reconnecting', `${msg} (TWS lost its connection to IB; waiting for it to restore)`);
    // 1101 = connection back but every data subscription lost: start again. 1102 = back with the data kept.
    else if (m.code === 1101) this.fail(gen, msg);
    else if (m.code === 1102) this.emitStatus('live', `${this.name} · ${this.symbol} (${m.text})`);
  }

  // ── history: 2 days of 1-min bars + recent ticks (TRADES + BID_ASK, paged backwards) ──
  private startHistory(gen: number, c: IbContract): void {
    this.hist = { bars: [], prints: [], quotes: [], pending: 2, pages: 0, quotePages: 0, done: false };
    this.conn?.write(ibReqHistoricalData(REQ.BARS, c, { end: '', duration: '2 D', barSize: '1 min', whatToShow: 'TRADES', useRth: false }, this.sv));
    this.conn?.write(ibReqHistoricalTicks(this.reqSeq = REQ.TICKS, c, { start: '', end: ibUtcTime(this.now()), count: 1000, whatToShow: 'TRADES', useRth: false }));
    clearTimeout(this.histTimer);
    // Below BridgeLink's 30 s history timeout: deliver what arrived.
    this.histTimer = setTimeout(() => this.finishHistory(gen), 25_000);
  }

  private onHistory(gen: number, m: Extract<IbMessage, { k: 'histBars' | 'histTicksLast' | 'histTicksBidAsk' }>): void {
    const h = this.hist;
    if (!h || h.done) return;
    if (m.k === 'histBars') {
      h.bars = m.bars;
      h.pending--;
      return this.maybeFinishHistory(gen);
    }
    if (m.reqId !== this.reqSeq) return;
    const c = this.contract!.contract;
    const windowStart = this.now() - 30 * 60_000;
    if (m.k === 'histTicksLast') {
      h.prints.push(...m.ticks);
      h.pages++;
      const oldest = m.ticks.length ? minOf(m.ticks.map((t) => t.ts)) : undefined;
      if (oldest !== undefined) h.oldest = oldest;
      if (oldest !== undefined && m.ticks.length >= 1000 && oldest > windowStart && h.pages < 10) {
        this.conn?.write(ibReqHistoricalTicks(++this.reqSeq, c, { start: '', end: ibUtcTime(oldest - 1000), count: 1000, whatToShow: 'TRADES', useRth: false }));
        return;
      }
      // Trades done → quotes for the same span (newest first, paged backwards).
      this.conn?.write(ibReqHistoricalTicks(++this.reqSeq, c, { start: '', end: ibUtcTime(this.now()), count: 1000, whatToShow: 'BID_ASK', useRth: false }));
      return;
    }
    h.quotes.push(...m.ticks);
    h.quotePages++;
    const oldest = m.ticks.length ? minOf(m.ticks.map((t) => t.ts)) : undefined;
    if (oldest !== undefined && m.ticks.length >= 1000 && h.oldest !== undefined && oldest > h.oldest && h.quotePages < 10) {
      this.conn?.write(ibReqHistoricalTicks(++this.reqSeq, c, { start: '', end: ibUtcTime(oldest - 1000), count: 1000, whatToShow: 'BID_ASK', useRth: false }));
      return;
    }
    h.pending--;
    this.maybeFinishHistory(gen);
  }

  private maybeFinishHistory(gen: number): void {
    if (this.hist && this.hist.pending <= 0) this.finishHistory(gen);
  }

  private finishHistory(gen: number): void {
    const h = this.hist;
    if (!h || h.done) return;
    h.done = true;
    clearTimeout(this.histTimer);
    const ticks = ibClassifyHistory(h.prints, h.quotes);
    this.history(gen, h.bars, 60_000, 'open', ticks);
  }

  protected disconnect(): void {
    clearTimeout(this.bookTimer);
    this.bookTimer = undefined;
    clearTimeout(this.histTimer);
    if (this.conn && this.sv && this.contract) {
      this.conn.write(ibCancelTickByTick(REQ.LAST));
      this.conn.write(ibCancelTickByTick(REQ.BIDASK));
      this.conn.write(ibCancelMktDepth(REQ.DEPTH, this.sv));
    }
    this.conn?.close();
    this.conn = undefined;
    this.hist = undefined;
  }
}

/** Test button: handshake + start API, then report the server version (no market data requested). */
export function testIb(transport: VendorTransport, clientId: number, timeoutMs = 8000): Promise<string> {
  return new Promise((resolve) => {
    const reader = new IbFrameReader();
    let sv = 0;
    let accounts = 0;
    let done = false;
    const finish = (s: string) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      conn.close();
      resolve(s);
    };
    const timer = setTimeout(() => finish(sv ? `connected (server v${sv}) but no API start confirmation — check "Enable ActiveX and Socket Clients" / Trusted IPs` : 'no answer from TWS / IB Gateway'), timeoutMs);
    const conn = transport.open('ib', 'api', {
      onState: (s, d) => {
        if (s === 'open') conn.write(ibHandshake());
        else finish(s === 'error' ? `cannot connect: ${d ?? 'error'} — is TWS / IB Gateway running with the API enabled on that port?` : 'TWS / IB Gateway closed the connection (client id in use or IP not trusted?)');
      },
      onData: (d) => {
        for (const f of reader.push(typeof d === 'string' ? enc.encode(d) : d)) {
          if (!sv) {
            sv = Number(f[0]);
            conn.write(ibStartApi(clientId));
            continue;
          }
          const m = ibDecode(f, sv);
          if (m.k === 'managedAccounts') accounts = m.accounts.length;
          else if (m.k === 'nextValidId') setTimeout(() => finish(`OK — TWS / IB Gateway API server v${sv}${accounts ? `, ${accounts} account(s)` : ''}`), 200);
          else if (m.k === 'error' && !ibIsInfo(m.code)) finish(`IB error ${m.code}: ${m.text}`);
        }
      },
    });
  });
}
