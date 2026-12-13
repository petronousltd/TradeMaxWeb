import { Side, Trade } from '../../core/types';
import { BridgeCandle } from '../bridgeProtocol';
import { QuoteSideInference, VendorConn, VendorFeed, VendorTransport } from './common';
import { rootOfVendorSymbol, rootSpecs, vendorSymbol } from './vendorSymbols';

/**
 * dxFeed — minimal dxLink WebSocket client (the user's own dxFeed token, or the dxFeed credentials of a reseller /
 * prop firm such as DataFeed Prime, DPrimeVU or TheTradingPit). Written from dxFeed's public dxLink protocol
 * specification: https://github.com/dxFeed/dxLink (dxlink-specification/asyncapi.yml) and the interactive protocol
 * page https://demo.dxfeed.com/dxlink-ws/debug/#/protocol ; event fields from the dxFeed Java API docs
 * (https://docs.dxfeed.com/dxfeed/api/com/dxfeed/event/market/TimeAndSale.html, Quote.html, Order.html,
 * candle/Candle.html, and IndexedEvent / eventFlags).
 *
 *   client → SETUP {version, keepaliveTimeout, acceptKeepaliveTimeout}           (channel 0)
 *   server → SETUP, AUTH_STATE {state: UNAUTHORIZED | AUTHORIZED}
 *   client → AUTH {token}                                                         (channel 0)
 *   client → CHANNEL_REQUEST {service: 'FEED', parameters: {contract: 'AUTO'}}     (channel 1)
 *   server → CHANNEL_OPENED
 *   client → FEED_SETUP {acceptAggregationPeriod, acceptDataFormat: 'COMPACT', acceptEventFields}
 *   server → FEED_CONFIG {aggregationPeriod, dataFormat, eventFields}
 *   client → FEED_SUBSCRIPTION {add: [{type, symbol, fromTime?, source?}]}
 *   server → FEED_DATA {data: ['TimeAndSale', [flat values…], 'Quote', [...]]}   (COMPACT)
 *   both  → KEEPALIVE; server → ERROR {error, message}
 *
 * The token is never in the URL: the AUTH frame carries the placeholder "{{token}}", which the desktop main process
 * replaces with the stored token on that vendor's own WebSocket only.
 *
 * Aggressor side: TimeAndSale.aggressorSide (BUY / SELL) — a real exchange-reported side; UNDEFINED falls back to the
 * quote rule against the TimeAndSale's own bidPrice / askPrice. History: Candle "{=1m}" with fromTime and
 * TimeAndSale with fromTime (snapshot via eventFlags SNAPSHOT_BEGIN … SNAPSHOT_END / SNAPSHOT_SNIP).
 */

export const DX_FLAGS = { TX_PENDING: 0x01, REMOVE_EVENT: 0x02, SNAPSHOT_BEGIN: 0x04, SNAPSHOT_END: 0x08, SNAPSHOT_SNIP: 0x10 } as const;

export const DX_FIELDS: Record<string, string[]> = {
  TimeAndSale: ['eventType', 'eventSymbol', 'eventFlags', 'time', 'price', 'size', 'bidPrice', 'askPrice', 'aggressorSide', 'type', 'validTick'],
  Quote: ['eventType', 'eventSymbol', 'bidPrice', 'bidSize', 'askPrice', 'askSize'],
  Candle: ['eventType', 'eventSymbol', 'eventFlags', 'time', 'open', 'high', 'low', 'close', 'volume'],
  Order: ['eventType', 'eventSymbol', 'eventFlags', 'index', 'source', 'orderSide', 'price', 'size'],
};

export const dxMsg = {
  setup: (keepalive = 60) => ({ type: 'SETUP', channel: 0, version: '0.1-TradeMax/1.0', keepaliveTimeout: keepalive, acceptKeepaliveTimeout: keepalive }),
  /** The token is a placeholder; the desktop main process fills it in. */
  auth: () => ({ type: 'AUTH', channel: 0, token: '{{token}}' }),
  keepalive: () => ({ type: 'KEEPALIVE', channel: 0 }),
  channelRequest: (channel = 1) => ({ type: 'CHANNEL_REQUEST', channel, service: 'FEED', parameters: { contract: 'AUTO' } }),
  feedSetup: (channel = 1, fields = DX_FIELDS) => ({ type: 'FEED_SETUP', channel, acceptAggregationPeriod: 0.1, acceptDataFormat: 'COMPACT', acceptEventFields: fields }),
  subscribe: (channel: number, add: Array<{ type: string; symbol: string; fromTime?: number; source?: string }>) => ({ type: 'FEED_SUBSCRIPTION', channel, reset: true, add }),
};

export type DxEvent = Record<string, unknown> & { eventType: string };

/** FEED_DATA → events. COMPACT: ['Type', [flat values of n events…], …] using the negotiated field lists; FULL: objects. */
export function parseDxFeedData(data: unknown, fields: Record<string, string[]>): DxEvent[] {
  if (!Array.isArray(data)) return [];
  const out: DxEvent[] = [];
  if (data.length && typeof data[0] === 'object' && data[0] !== null && !Array.isArray(data[0])) {
    for (const o of data) if (o && typeof o === 'object' && typeof (o as DxEvent).eventType === 'string') out.push(o as DxEvent);
    return out;
  }
  for (let i = 0; i + 1 < data.length; i += 2) {
    const type = data[i];
    const values = data[i + 1];
    const f = typeof type === 'string' ? fields[type] : undefined;
    if (!f || !Array.isArray(values) || !f.length) continue;
    for (let j = 0; j + f.length <= values.length; j += f.length) {
      const e: DxEvent = { eventType: type as string };
      for (let k = 0; k < f.length; k++) e[f[k]] = values[j + k];
      e.eventType = type as string;
      out.push(e);
    }
  }
  return out;
}

const dnum = (x: unknown) => (typeof x === 'number' ? x : typeof x === 'string' && x !== '' ? Number(x) : NaN);

/** TimeAndSale → trade; side from aggressorSide, else quote rule on the event's bid/ask. Undefined if not a valid new print. */
export function dxTimeAndSaleToTrade(e: DxEvent, inf: QuoteSideInference): Trade | undefined {
  const flags = dnum(e.eventFlags) || 0;
  if (flags & DX_FLAGS.REMOVE_EVENT) return undefined;
  if (e.type !== undefined && e.type !== 'NEW') return undefined;
  if (e.validTick === false || e.validTick === 'false') return undefined;
  const price = dnum(e.price);
  const size = dnum(e.size);
  const ts = dnum(e.time);
  if (!(price > 0) || !(size > 0) || !(ts > 0)) return undefined;
  const ag = String(e.aggressorSide ?? '').toUpperCase();
  const side: Side = ag === 'BUY' ? 'buy' : ag === 'SELL' ? 'sell' : inf.side(price, dnum(e.bidPrice) > 0 ? dnum(e.bidPrice) : undefined, dnum(e.askPrice) > 0 ? dnum(e.askPrice) : undefined);
  return { ts, price, size, side };
}

export function dxCandle(e: DxEvent): BridgeCandle | undefined {
  const flags = dnum(e.eventFlags) || 0;
  if (flags & DX_FLAGS.REMOVE_EVENT) return undefined;
  const [t, o, h, l, c, v] = [e.time, e.open, e.high, e.low, e.close, e.volume].map(dnum);
  if (!(t > 0) || ![o, h, l, c].every((x) => x > 0)) return undefined;
  return { t, o, h, l, c, v: v > 0 ? v : 0 };
}

/** Snapshot state of one indexed/time-series subscription. */
export class DxSnapshot {
  inSnapshot = false;
  done = false;

  /** Feeds the event's flags; returns 'history' while the snapshot is running, else 'live'. */
  track(flags: number): 'history' | 'live' {
    if (this.done) return 'live';
    if (flags & DX_FLAGS.SNAPSHOT_BEGIN) this.inSnapshot = true;
    if (!this.inSnapshot) {
      this.done = true; // no snapshot announced: everything is live
      return 'live';
    }
    if (flags & (DX_FLAGS.SNAPSHOT_END | DX_FLAGS.SNAPSHOT_SNIP)) {
      this.done = true;
      this.inSnapshot = false;
    }
    return 'history';
  }
}

export const DXFEED_SETUP =
  'dxFeed setup: Tools → Connections → dxFeed: enter the dxLink WebSocket endpoint (wss://…) and the token your dxFeed account or data provider issued (DataFeed Prime, DPrimeVU, TheTradingPit… — ask them for the dxLink endpoint and token). ' +
  'Symbols: /NQZ26:XCME, /ESZ26:XCME, /GCZ26:XCEC, /CLZ26:XNYM (or type NQ / ES / GC / CL for the front month).';

/** dxFeed via dxLink. `vendor` is the connection preset ('dxfeed', 'dxfeed:dfprime', …) whose endpoint/token is used. */
export class DxFeedFeed extends VendorFeed {
  private ws?: VendorConn;
  private fields: Record<string, string[]> = DX_FIELDS;
  private keepalive?: ReturnType<typeof setInterval>;
  private histTimer?: ReturnType<typeof setTimeout>;
  private authSent = false;
  private readonly inf = new QuoteSideInference();
  private tsSnap = new DxSnapshot();
  private candleSnap = new DxSnapshot();
  private histTicks: Trade[] = [];
  private histCandles = new Map<number, BridgeCandle>();
  private historyDone = false;
  private orders = new Map<string, { side: 'buy' | 'sell'; price: number; size: number }>();
  private orderBook = false;
  private bookTimer?: ReturnType<typeof setTimeout>;
  readonly dxSymbol: string;
  private readonly root?: string;

  constructor(
    readonly vendor: string,
    label: string,
    symbol: string,
    rowSizeHint: number,
    transport: VendorTransport | undefined,
    private readonly opts: { now?: () => number; orderSource?: string; hasToken?: boolean } = {},
  ) {
    super(label, vendor, symbol, rowSizeHint, transport);
    const v = vendorSymbol('dxfeed', symbol, opts.now?.());
    this.dxSymbol = v.symbol;
    this.root = v.root ?? rootOfVendorSymbol(v.symbol);
  }

  protected setupHint(): string {
    return DXFEED_SETUP;
  }

  private now(): number {
    return this.opts.now?.() ?? Date.now();
  }

  private send(o: unknown): void {
    this.ws?.write(JSON.stringify(o));
  }

  protected connect(gen: number): void {
    this.authSent = false;
    this.fields = DX_FIELDS;
    this.inf.reset();
    this.tsSnap = new DxSnapshot();
    this.candleSnap = new DxSnapshot();
    this.histTicks = [];
    this.histCandles = new Map();
    this.historyDone = false;
    this.orders.clear();
    this.orderBook = false;
    const settings = this.opts.hasToken !== undefined || !this.transport!.settings ? Promise.resolve({ hasToken: this.opts.hasToken, orderSource: this.opts.orderSource }) : this.transport!.settings(this.vendor);
    settings.then(
      (s) => {
        if (gen === this.gen) this.openWs(gen, !!s.hasToken, typeof s.orderSource === 'string' ? s.orderSource.trim() : '');
      },
      (e) => this.fail(gen, `dxFeed settings: ${String(e)}`),
    );
  }

  private openWs(gen: number, hasToken: boolean, orderSource: string): void {
    this.ws = this.transport!.open(this.vendor, 'ws', {
      onState: (s, detail) => {
        if (s === 'open') {
          this.send(dxMsg.setup());
          clearInterval(this.keepalive);
          this.keepalive = setInterval(() => this.send(dxMsg.keepalive()), 30_000);
        } else this.fail(gen, s === 'error' ? `dxFeed: cannot connect to the dxLink endpoint (${detail ?? 'error'})` : 'dxFeed: endpoint closed the connection');
      },
      onData: (d) => {
        if (gen !== this.gen) return;
        let m: Record<string, unknown>;
        try {
          m = JSON.parse(typeof d === 'string' ? d : new TextDecoder().decode(d));
        } catch {
          return;
        }
        this.onMessage(gen, m, hasToken, orderSource);
      },
    });
  }

  private onMessage(gen: number, m: Record<string, unknown>, hasToken: boolean, orderSource: string): void {
    switch (m.type) {
      case 'AUTH_STATE':
        if (m.state === 'AUTHORIZED') {
          this.send(dxMsg.channelRequest(1));
        } else if (m.state === 'UNAUTHORIZED') {
          if (this.authSent) return this.fatal(gen, 'dxFeed: the endpoint rejected the token (UNAUTHORIZED) — check the token in Tools → Connections.');
          if (!hasToken) return; // some endpoints authorize without a token; otherwise their ERROR / timeout says so
          this.authSent = true;
          this.send(dxMsg.auth());
        }
        return;
      case 'CHANNEL_OPENED':
        if (m.channel === 1) this.send(dxMsg.feedSetup(1));
        return;
      case 'FEED_CONFIG': {
        const ef = m.eventFields as Record<string, string[]> | undefined;
        if (ef && typeof ef === 'object') this.fields = { ...DX_FIELDS, ...ef };
        if (this.historyDone || this.histTimer) return;
        const spec = rootSpecs(this.root);
        this.hello(gen, { exchange: `dxFeed ${this.dxSymbol}`, tickSize: spec.tickSize, pointValue: spec.pointValue });
        const now = this.now();
        const add: Array<{ type: string; symbol: string; fromTime?: number; source?: string }> = [
          { type: 'Quote', symbol: this.dxSymbol },
          { type: 'TimeAndSale', symbol: this.dxSymbol, fromTime: now - 30 * 60_000 },
          { type: 'Candle', symbol: `${this.dxSymbol}{=1m}`, fromTime: now - 2 * 86_400_000 },
        ];
        if (orderSource) add.push({ type: 'Order', symbol: this.dxSymbol, source: orderSource });
        this.send(dxMsg.subscribe(1, add));
        this.histTimer = setTimeout(() => this.finishHistory(gen), 20_000);
        return;
      }
      case 'FEED_DATA':
        for (const e of parseDxFeedData(m.data, this.fields)) this.onEvent(gen, e);
        return;
      case 'ERROR':
        if (m.error === 'UNAUTHORIZED') return this.fatal(gen, `dxFeed: ${String(m.message ?? 'unauthorized')} — check the token in Tools → Connections.`);
        this.emitStatus('live', `${this.name} · dxLink error ${String(m.error)}: ${String(m.message ?? '')}`);
        return;
      default:
        return;
    }
  }

  private onEvent(gen: number, e: DxEvent): void {
    const flags = dnum(e.eventFlags) || 0;
    switch (e.eventType) {
      case 'Quote': {
        const bid = dnum(e.bidPrice);
        const ask = dnum(e.askPrice);
        this.inf.quote(bid > 0 ? bid : undefined, ask > 0 ? ask : undefined);
        if (!this.orderBook && bid > 0 && ask > 0) this.book(gen, { ts: this.now(), bids: [[bid, dnum(e.bidSize) || 0]], asks: [[ask, dnum(e.askSize) || 0]] });
        return;
      }
      case 'TimeAndSale': {
        const phase = this.tsSnap.track(flags);
        const t = dxTimeAndSaleToTrade(e, this.inf);
        if (phase === 'history') {
          if (t) this.histTicks.push(t);
          if (this.tsSnap.done) this.maybeFinishHistory(gen);
        } else if (t) {
          if (!this.historyDone) this.histTicks.push(t); // arrives before the candles finished: part of the history
          else this.trade(gen, t);
        }
        return;
      }
      case 'Candle': {
        const phase = this.candleSnap.track(flags);
        if (phase !== 'history') return;
        const c = dxCandle(e);
        if (c) this.histCandles.set(c.t, c);
        if (this.candleSnap.done) this.maybeFinishHistory(gen);
        return;
      }
      case 'Order': {
        if (flags & DX_FLAGS.SNAPSHOT_BEGIN) this.orders.clear();
        const key = `${String(e.source)}:${String(e.index)}`;
        const price = dnum(e.price);
        const size = dnum(e.size);
        const side = String(e.orderSide).toUpperCase() === 'BUY' ? 'buy' : String(e.orderSide).toUpperCase() === 'SELL' ? 'sell' : undefined;
        if (flags & DX_FLAGS.REMOVE_EVENT || !(size > 0) || !(price > 0) || !side) this.orders.delete(key);
        else this.orders.set(key, { side, price, size });
        this.orderBook = true;
        if (flags & DX_FLAGS.TX_PENDING) return;
        this.bookTimer ??= setTimeout(() => {
          this.bookTimer = undefined;
          const bids = new Map<number, number>();
          const asks = new Map<number, number>();
          for (const o of this.orders.values()) (o.side === 'buy' ? bids : asks).set(o.price, ((o.side === 'buy' ? bids : asks).get(o.price) ?? 0) + o.size);
          this.book(gen, { ts: this.now(), bids: [...bids].sort((a, b) => b[0] - a[0]).slice(0, 20), asks: [...asks].sort((a, b) => a[0] - b[0]).slice(0, 20) });
        }, 50);
        return;
      }
    }
  }

  private maybeFinishHistory(gen: number): void {
    if (this.tsSnap.done && this.candleSnap.done) this.finishHistory(gen);
  }

  private finishHistory(gen: number): void {
    if (this.historyDone || gen !== this.gen) return;
    this.historyDone = true;
    clearTimeout(this.histTimer);
    const candles = [...this.histCandles.values()].sort((a, b) => a.t - b.t);
    const ticks = this.histTicks.sort((a, b) => a.ts - b.ts);
    this.histTicks = [];
    this.history(gen, candles, 60_000, 'open', ticks);
  }

  protected disconnect(): void {
    clearInterval(this.keepalive);
    clearTimeout(this.histTimer);
    this.histTimer = undefined;
    clearTimeout(this.bookTimer);
    this.bookTimer = undefined;
    this.ws?.close();
    this.ws = undefined;
  }
}

/** Test button: SETUP + AUTH, reports AUTH_STATE. */
export function testDxFeed(transport: VendorTransport, vendor: string, hasToken: boolean, timeoutMs = 8000): Promise<string> {
  return new Promise((resolve) => {
    let done = false;
    let authSent = false;
    const finish = (s: string) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      conn.close();
      resolve(s);
    };
    const timer = setTimeout(() => finish('connected but no AUTH_STATE AUTHORIZED within the timeout'), timeoutMs);
    const conn = transport.open(vendor, 'ws', {
      onState: (s, d) => {
        if (s === 'open') conn.write(JSON.stringify(dxMsg.setup()));
        // An HTTP 4xx means the server refused the upgrade (dxFeed's public demo does this when it is down).
        else finish(/HTTP 4\d\d/.test(String(d)) ? `Server refused the connection (${d}). If this is dxFeed's public demo, it is down on their side. Otherwise check the URL and token.` : `Cannot connect: ${d ?? s}. Check the endpoint URL.`);
      },
      onData: (d) => {
        let m: Record<string, unknown>;
        try {
          m = JSON.parse(typeof d === 'string' ? d : new TextDecoder().decode(d));
        } catch {
          return;
        }
        if (m.type === 'AUTH_STATE' && m.state === 'AUTHORIZED') finish('OK — dxLink endpoint authorized this connection');
        else if (m.type === 'AUTH_STATE' && m.state === 'UNAUTHORIZED') {
          if (authSent) finish('the endpoint rejected the token (UNAUTHORIZED)');
          else if (!hasToken) finish('the endpoint needs a token — enter it and Save');
          else {
            authSent = true;
            conn.write(JSON.stringify(dxMsg.auth()));
          }
        } else if (m.type === 'ERROR') finish(`dxLink error ${String(m.error)}: ${String(m.message ?? '')}`);
      },
    });
  });
}
