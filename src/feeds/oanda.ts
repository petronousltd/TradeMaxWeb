import type { BrokerRequest, BrokerResponse, BrokerTransport } from '../exec/brokers/types';
import { parseRfc3339Ms } from './alpaca';
import { BridgeCandle } from './bridgeProtocol';
import { QuoteSideInference, VendorFeed, VendorTransport } from './vendors/common';

/**
 * OANDA v20 market data (forex / CFDs) with the USER'S OWN personal access token, through the desktop main process
 * (electron/brokers/oanda.cjs signs every request; the token never reaches the renderer).
 * Docs: https://developer.oanda.com/rest-live-v20/introduction/ (account-ep, pricing-ep, instrument-df).
 *
 *   instrument   GET /v3/accounts/{id}/instruments?instruments=EUR_USD → instruments[{name, pipLocation,
 *                displayPrecision, tradeUnitsPrecision, …}]
 *   history      GET /v3/accounts/{id}/instruments/{instrument}/candles?price=M&granularity=M1&count=N
 *                → candles[{time, volume, complete, mid:{o,h,l,c}}]; volume = number of price updates (tick volume)
 *   live         GET /v3/accounts/{id}/pricing?instruments=EUR_USD, polled every ~1 s
 *                → prices[{instrument, time, bids:[{price, liquidity}], asks:[…], closeoutBid, closeoutAsk, status}]
 *
 * OANDA is a market maker: there are NO trades and no exchange volume. Every new quote becomes one ESTIMATED print of
 * size 1 at the mid price, its side from the quote rule against the previous quote (mid ≥ previous ask → buy,
 * ≤ previous bid → sell, else tick rule). Footprint / delta on this feed are quote-activity estimates, not order flow.
 * Depth = top of book (one level per side, sizes = OANDA's quoted liquidity).
 *
 * Polling instead of the chunked /pricing/stream: the desktop vendor transport only streams HTTP for Exante, and the
 * broker module contract (vendorNet.cjs) offers WebSockets only. 1 request/s is far below OANDA's 120 requests/s.
 */

export const OANDA_DEFAULT_SYMBOL = 'EUR_USD';

/** Common OANDA instruments (forex majors / crosses, metals, index and commodity CFDs). Availability depends on the account's region. */
export const OANDA_SYMBOL_PRESETS: Array<{ symbol: string; label: string }> = [
  { symbol: 'EUR_USD', label: 'EUR/USD' },
  { symbol: 'GBP_USD', label: 'GBP/USD' },
  { symbol: 'USD_JPY', label: 'USD/JPY' },
  { symbol: 'AUD_USD', label: 'AUD/USD' },
  { symbol: 'USD_CAD', label: 'USD/CAD' },
  { symbol: 'USD_CHF', label: 'USD/CHF' },
  { symbol: 'NZD_USD', label: 'NZD/USD' },
  { symbol: 'EUR_GBP', label: 'EUR/GBP' },
  { symbol: 'EUR_JPY', label: 'EUR/JPY' },
  { symbol: 'GBP_JPY', label: 'GBP/JPY' },
  { symbol: 'XAU_USD', label: 'Gold' },
  { symbol: 'XAG_USD', label: 'Silver' },
  { symbol: 'NAS100_USD', label: 'US Nas 100' },
  { symbol: 'SPX500_USD', label: 'US SPX 500' },
  { symbol: 'US30_USD', label: 'US Wall St 30' },
  { symbol: 'DE30_EUR', label: 'Germany 30' },
  { symbol: 'UK100_GBP', label: 'UK 100' },
  { symbol: 'JP225_USD', label: 'Japan 225' },
  { symbol: 'WTICO_USD', label: 'WTI Crude Oil' },
  { symbol: 'BCO_USD', label: 'Brent Crude Oil' },
];

/** Normalizes user input ('eur/usd', 'EURUSD', 'OANDA:EURUSD') to the OANDA instrument name (EUR_USD). */
export function oandaInstrument(raw: string): string {
  let s = raw.trim().toUpperCase().replace(/^OANDA:/, '').replace(/[/\-\s]/g, '_');
  if (!s.includes('_') && /^[A-Z]{6}$/.test(s)) s = `${s.slice(0, 3)}_${s.slice(3)}`;
  return s;
}

/** Footprint row = one pip (10^pipLocation) as OANDA defines it; used until the instrument details arrive. */
export function oandaRowSize(symbol: string): number {
  const s = oandaInstrument(symbol);
  if (/_JPY$|^JPY_|_HUF$|^XAU_|_XAU$/.test(s)) return 0.01;
  if (/^(NAS100|SPX500|US30|US2000|DE30|DE40|UK100|JP225|FR40|EU50|AU200|HK33|CN50|NL25|CH20|ESPIX|SG30|IN50|TWIX)_/.test(s)) return 1;
  if (/^(WTICO|BCO|NATGAS|XPT|XPD|CORN|SOYBN|SUGAR|WHEAT|XCU)_/.test(s)) return 0.01;
  return 0.0001;
}

export const OANDA_SETUP =
  'OANDA setup: Tools → Connections → OANDA: choose practice or live, enter your account id (e.g. 101-004-1234567-001) and a personal access token (OANDA → My Account → Manage API Access). ' +
  'Symbols: EUR_USD, GBP_USD, USD_JPY, XAU_USD, NAS100_USD …';

type Json = Record<string, unknown>;
const num = (x: unknown): number => (typeof x === 'number' ? x : typeof x === 'string' && x !== '' ? Number(x) : NaN);

/** OANDA DateTime (RFC 3339 with up to nanoseconds, or UNIX seconds "1476212400.000000000") → epoch ms. */
export function oandaTime(x: unknown): number {
  if (typeof x === 'number') return x * 1000;
  const s = String(x ?? '');
  if (/^\d+(\.\d+)?$/.test(s)) return Math.round(Number(s) * 1000);
  return parseRfc3339Ms(s);
}

export function parseJson(r: BrokerResponse): Json | undefined {
  try {
    const j = JSON.parse(r.body) as unknown;
    return j && typeof j === 'object' && !Array.isArray(j) ? (j as Json) : undefined;
  } catch {
    return undefined;
  }
}

/** Error text of a failed OANDA response (errorMessage / transport reason); never contains credentials. */
export function oandaError(r: BrokerResponse): string {
  const j = parseJson(r);
  const msg = j && typeof j.errorMessage === 'string' ? j.errorMessage : r.status === 0 ? r.body : '';
  return r.status ? `HTTP ${r.status}${msg ? `: ${msg}` : ''}` : msg || 'not sent';
}

/** candles response → mid candles (open-stamped); skips malformed ones. */
export function oandaCandles(j: Json | undefined): BridgeCandle[] {
  const out: BridgeCandle[] = [];
  const arr = j && Array.isArray(j.candles) ? (j.candles as Json[]) : [];
  for (const c of arr) {
    const mid = c.mid as Json | undefined;
    if (!mid) continue;
    const t = oandaTime(c.time);
    const [o, h, l, cl] = [mid.o, mid.h, mid.l, mid.c].map(num);
    if (!(t > 0) || ![o, h, l, cl].every((x) => x > 0) || h < l) continue;
    const v = num(c.volume);
    out.push({ t, o, h, l, c: cl, v: v > 0 ? v : 0 });
  }
  return out.sort((a, b) => a.t - b.t);
}

export interface OandaQuote {
  ts: number;
  bid: number;
  ask: number;
  bidSize: number;
  askSize: number;
  tradeable: boolean;
}

/** pricing response → the instrument's top of book. */
export function oandaQuote(j: Json | undefined, instrument: string): OandaQuote | undefined {
  const arr = j && Array.isArray(j.prices) ? (j.prices as Json[]) : [];
  const p = arr.find((x) => x.instrument === instrument);
  if (!p) return undefined;
  const b0 = Array.isArray(p.bids) ? (p.bids[0] as Json | undefined) : undefined;
  const a0 = Array.isArray(p.asks) ? (p.asks[0] as Json | undefined) : undefined;
  const bid = num(b0?.price ?? p.closeoutBid);
  const ask = num(a0?.price ?? p.closeoutAsk);
  const ts = oandaTime(p.time);
  if (!(bid > 0) || !(ask > 0) || !(ts > 0)) return undefined;
  const tradeable = p.tradeable === true || p.status === 'tradeable' || (p.tradeable === undefined && p.status === undefined);
  return { ts, bid, ask, bidSize: num(b0?.liquidity) || 0, askSize: num(a0?.liquidity) || 0, tradeable };
}

export interface OandaFeedOptions {
  now?: () => number;
  /** Pricing poll interval (default 1000 ms). */
  pollMs?: number;
  /** M1 history candles to load (default 1500, OANDA max 5000). */
  historyCount?: number;
  /** Candle granularity for the history (default 'M1'). */
  granularity?: 'M1' | 'M2' | 'M5' | 'M15' | 'M30' | 'H1' | 'H4' | 'D';
}

/** Failed pricing polls in a row before the feed reconnects (instrument lookup + history again). */
export const OANDA_MAX_POLL_FAILURES = 5;

const GRAN_MS: Record<string, number> = { M1: 60_000, M2: 120_000, M5: 300_000, M15: 900_000, M30: 1_800_000, H1: 3_600_000, H4: 14_400_000, D: 86_400_000 };

/** OANDA forex / CFD feed (kind 'oanda') over the desktop broker transport. */
export class OandaFeed extends VendorFeed {
  readonly instrument: string;
  private accountId = '';
  private timer?: ReturnType<typeof setTimeout>;
  private readonly inf = new QuoteSideInference();
  private lastQuoteTs = 0;
  private failures = 0;
  /** Status detail shown while polls succeed (restored after a run of failed polls). */
  private liveDetail = '';

  constructor(
    symbol: string = OANDA_DEFAULT_SYMBOL,
    rowSizeHint: number = oandaRowSize(symbol),
    private readonly bt: BrokerTransport | undefined,
    private readonly opts: OandaFeedOptions = {},
  ) {
    super('OANDA', 'oanda', oandaInstrument(symbol), rowSizeHint, bt ? brokerAsVendorTransport(bt) : undefined);
    this.instrument = this.symbol;
  }

  protected setupHint(): string {
    return OANDA_SETUP;
  }

  private req(r: BrokerRequest): Promise<BrokerResponse> {
    return this.bt!.request('oanda', r);
  }

  private acct(p: string): string {
    return `/v3/accounts/${this.accountId}${p}`;
  }

  protected connect(gen: number): void {
    this.inf.reset();
    this.lastQuoteTs = 0;
    this.failures = 0;
    void this.run(gen).catch((e) => this.fail(gen, `OANDA: ${String((e as Error)?.message ?? e)}`));
  }

  private async run(gen: number): Promise<void> {
    const s = await this.bt!.settings('oanda');
    if (gen !== this.gen) return;
    const accountId = typeof s.accountId === 'string' ? s.accountId.trim() : '';
    if (!s.hasToken || !accountId) return this.fatal(gen, `OANDA: account id / access token not set. ${OANDA_SETUP}`);
    this.accountId = accountId;
    const env = s.environment === 'live' ? 'live' : 'practice';

    const ir = await this.req({ method: 'GET', path: this.acct('/instruments'), query: { instruments: this.instrument } });
    if (gen !== this.gen) return;
    if (ir.status === 401 || ir.status === 403) return this.fatal(gen, `OANDA: the token was rejected (${oandaError(ir)}) — check Tools → Connections.`);
    if (ir.status !== 200) return this.fail(gen, `OANDA instruments: ${oandaError(ir)}`);
    const inst = ((parseJson(ir)?.instruments as Json[] | undefined) ?? []).find((x) => x.name === this.instrument);
    if (!inst) return this.fatal(gen, `OANDA: ${this.instrument} is not tradeable on this account. ${OANDA_SETUP}`);
    const pipLoc = num(inst.pipLocation);
    const tickSize = Number.isFinite(pipLoc) ? Number((10 ** pipLoc).toPrecision(10)) : this.rowSizeHint;
    this.hello(gen, { exchange: `OANDA ${env}${typeof inst.displayName === 'string' ? ` · ${inst.displayName}` : ''}`, tickSize });

    const gran = this.opts.granularity ?? 'M1';
    const count = Math.max(1, Math.min(5000, Math.floor(this.opts.historyCount ?? 1500)));
    const cr = await this.req({ method: 'GET', path: this.acct(`/instruments/${this.instrument}/candles`), query: { price: 'M', granularity: gran, count } });
    if (gen !== this.gen) return;
    const candles = cr.status === 200 ? oandaCandles(parseJson(cr)) : [];
    if (cr.status !== 200) this.emitStatus('live', `${this.name} · ${this.instrument} · history unavailable (${oandaError(cr)})`);
    this.history(gen, candles, GRAN_MS[gran] ?? 60_000, 'open', []);
    this.liveDetail = `${this.name} ${env} · ${this.instrument} · quotes polled ~1/s · prints & side ESTIMATED from quotes (no exchange volume)`;
    this.emitStatus('live', this.liveDetail);
    this.schedule(gen, 0);
  }

  private schedule(gen: number, delay: number): void {
    clearTimeout(this.timer);
    if (gen !== this.gen || this.stopped) return;
    // pollPricing never rejects; the catch is a last line of defence so polling can never die silently.
    this.timer = setTimeout(() => void this.pollPricing(gen).catch((e) => this.fail(gen, `OANDA pricing: ${String((e as Error)?.message ?? e)}`)), delay);
  }

  /**
   * One pricing poll (public for tests). A rejected transport call (IPC failure) counts like a failed HTTP poll:
   * status 'reconnecting' while it lasts, a full reconnect after OANDA_MAX_POLL_FAILURES in a row — and polling is
   * always rescheduled while the feed runs, so a lost request can never freeze a feed that still says live.
   */
  async pollPricing(gen = this.gen): Promise<void> {
    if (gen !== this.gen || this.stopped) return;
    let r: BrokerResponse;
    try {
      r = await this.req({ method: 'GET', path: this.acct('/pricing'), query: { instruments: this.instrument } });
    } catch (e) {
      r = { status: 0, body: `request failed (${String((e as Error)?.message ?? e)})` };
    }
    if (gen !== this.gen || this.stopped) return;
    const pollMs = this.opts.pollMs ?? 1000;
    if (r.status !== 200) {
      if (r.status === 401 || r.status === 403) return this.fatal(gen, `OANDA: the token was rejected (${oandaError(r)}) — check Tools → Connections.`);
      if (++this.failures >= OANDA_MAX_POLL_FAILURES) return this.fail(gen, `OANDA pricing: ${oandaError(r)}`);
      this.emitStatus('reconnecting', `OANDA pricing: ${oandaError(r)} — retrying (${this.failures}/${OANDA_MAX_POLL_FAILURES})`);
      return this.schedule(gen, pollMs * 2);
    }
    if (this.failures > 0) this.emitStatus('live', this.liveDetail);
    this.failures = 0;
    try {
      const q = oandaQuote(parseJson(r), this.instrument);
      if (q) this.onQuote(gen, q);
    } catch {
      /* an unexpected quote shape must not stop the poll loop */
    }
    this.schedule(gen, pollMs);
  }

  /** A polled quote → top-of-book book + (when it changed) one estimated print. */
  onQuote(gen: number, q: OandaQuote): void {
    if (q.ts <= this.lastQuoteTs) return; // same quote as last poll
    this.lastQuoteTs = q.ts;
    this.book(gen, { ts: q.ts, bids: [[q.bid, q.bidSize]], asks: [[q.ask, q.askSize]] });
    if (q.tradeable) {
      const mid = Number(((q.bid + q.ask) / 2).toPrecision(12));
      const side = this.inf.side(mid); // against the PREVIOUS quote, then tick rule
      this.trade(gen, { ts: q.ts, price: mid, size: 1, side });
    }
    this.inf.quote(q.bid, q.ask);
  }

  protected disconnect(): void {
    clearTimeout(this.timer);
    this.timer = undefined;
  }
}

/** VendorFeed only checks that a transport exists; OANDA traffic goes through the broker transport. */
function brokerAsVendorTransport(bt: BrokerTransport): VendorTransport {
  return {
    open: (vendor, channel, h) => bt.open(vendor, channel, h),
    request: async () => ({ status: 0, body: 'use the broker transport' }),
    settings: (vendor) => bt.settings(vendor),
  };
}
