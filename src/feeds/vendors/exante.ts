import { BookLevel, Trade } from '../../core/types';
import { BridgeCandle } from '../bridgeProtocol';
import { LineReader } from './iqfeed';
import { QuoteSideInference, VendorConn, VendorFeed, VendorTransport } from './common';
import { rootOfVendorSymbol, rootSpecs, vendorSymbol } from './vendorSymbols';

/**
 * EXANTE — HTTP API 3.0 market data with the user's own application id + access key (Basic auth, added by the
 * desktop main process; never in a URL). Written from EXANTE's official API reference
 * https://api-live.exante.eu/api-docs/ (OpenAPI: /api-docs/swagger.json) and https://api.exante.eu/http-api/ :
 *
 *   GET /md/3.0/feed/trades/{symbolIds}   Accept: application/x-json-stream → new-line delimited
 *       {timestamp, symbolId, price, size} | {event: subscription_start | subscription_stop, symbolId, reason?}
 *   GET /md/3.0/feed/{symbolIds}?level=best_price|market_depth (x-json-stream) →
 *       {timestamp, symbolId, bid: [{price, size}], ask: [{price, size}]}; {event: 'heartbeat'} keeps it alive
 *   GET /md/3.0/ohlc/{symbolId}/{duration}?size&type=trades → [{timestamp, open, high, low, close, volume}]
 *   GET /md/3.0/ticks/{symbolId}?size&type=trades|quotes → [{timestamp, symbolId, price, size}] / [{…, bid, ask}]
 *   GET /md/3.0/symbols/{symbolId}                       → instrument (used to validate the symbol)
 *   Live data: https://api-live.exante.eu, demo: https://api-demo.exante.eu (configurable in Tools → Connections).
 *
 * Aggressor side: the trade stream has no aggressor field, so prints are classified by the quote rule against the
 * quote stream (history: the quote ticks). Futures symbols: NQ.CME.Z2026, ES.CME.Z2026, GC.COMEX.Z2026, CL.NYMEX.F2027.
 */

const num = (x: unknown) => (typeof x === 'number' ? x : typeof x === 'string' && x !== '' ? Number(x) : NaN);

export type ExanteLine =
  | { k: 'trade'; symbolId: string; ts: number; price: number; size: number }
  | { k: 'quote'; symbolId: string; ts: number; bids: BookLevel[]; asks: BookLevel[] }
  | { k: 'event'; event: string; symbolId?: string; reason?: string }
  | { k: 'other' };

function levels(x: unknown): BookLevel[] {
  if (!Array.isArray(x)) return [];
  const out: BookLevel[] = [];
  for (const l of x) {
    const p = num((l as { price?: unknown })?.price);
    const s = num((l as { size?: unknown })?.size);
    if (p > 0 && s >= 0) out.push([p, s]);
  }
  return out;
}

/** Parses one line of an Exante x-json-stream (trades or quotes). */
export function parseExanteLine(line: string): ExanteLine {
  let o: Record<string, unknown>;
  try {
    o = JSON.parse(line);
  } catch {
    return { k: 'other' };
  }
  if (!o || typeof o !== 'object') return { k: 'other' };
  if (typeof o.event === 'string') return { k: 'event', event: o.event, symbolId: o.symbolId as string | undefined, reason: o.reason as string | undefined };
  const ts = num(o.timestamp);
  const symbolId = String(o.symbolId ?? '');
  if (Array.isArray(o.bid) || Array.isArray(o.ask)) {
    const bids = levels(o.bid).sort((a, b) => b[0] - a[0]);
    const asks = levels(o.ask).sort((a, b) => a[0] - b[0]);
    return { k: 'quote', symbolId, ts, bids, asks };
  }
  const price = num(o.price);
  const size = num(o.size);
  if (price > 0 && size > 0 && ts > 0) return { k: 'trade', symbolId, ts, price, size };
  return { k: 'other' };
}

/** OHLC 3.0 response → candles (ascending). */
export function parseExanteOhlc(body: string): BridgeCandle[] {
  let a: unknown;
  try {
    a = JSON.parse(body);
  } catch {
    return [];
  }
  if (!Array.isArray(a)) return [];
  const out: BridgeCandle[] = [];
  for (const r of a as Array<Record<string, unknown>>) {
    const [t, o, h, l, c, v] = [r.timestamp, r.open, r.high, r.low, r.close, r.volume].map(num);
    if (t > 0 && [o, h, l, c].every((x) => x > 0) && h >= l) out.push({ t, o, h, l, c, v: v > 0 ? v : 0 });
  }
  return out.sort((x, y) => x.t - y.t);
}

/** Ticks 3.0 (trades + quotes) → classified trades (quote rule, tick rule before the first quote). */
export function exanteHistoryTrades(tradesBody: string, quotesBody: string): Trade[] {
  const parse = (b: string): Array<Record<string, unknown>> => {
    try {
      const a = JSON.parse(b);
      return Array.isArray(a) ? a : [];
    } catch {
      return [];
    }
  };
  const quotes = parse(quotesBody)
    .map((q) => ({ ts: num(q.timestamp), bid: levels(q.bid)[0]?.[0], ask: levels(q.ask)[0]?.[0] }))
    .filter((q) => q.ts > 0)
    .sort((a, b) => a.ts - b.ts);
  const prints = parse(tradesBody)
    .map((t) => ({ ts: num(t.timestamp), price: num(t.price), size: num(t.size) }))
    .filter((t) => t.ts > 0 && t.price > 0 && t.size > 0)
    .sort((a, b) => a.ts - b.ts);
  const inf = new QuoteSideInference();
  const out: Trade[] = [];
  let j = 0;
  for (const p of prints) {
    while (j < quotes.length && quotes[j].ts <= p.ts) inf.quote(quotes[j].bid, quotes[j++].ask);
    out.push({ ...p, side: inf.side(p.price) });
  }
  return out;
}

export const EXANTE_SETUP =
  'Exante setup: Client Area → API → create an application (Market data / Feed permissions) and copy its Application ID and Access key into Tools → Connections → Exante; ' +
  'live data uses https://api-live.exante.eu (demo: https://api-demo.exante.eu). Your account needs the exchange data subscription (CME etc.). Symbols: NQ.CME.Z2026 or type NQ for the front month.';

/** Exante feed: trades stream + quote stream (market depth if permitted) + OHLC / ticks history. */
export class ExanteFeed extends VendorFeed {
  private trades?: VendorConn;
  private quotes?: VendorConn;
  private readonly inf = new QuoteSideInference();
  readonly exSymbol: string;
  private readonly root?: string;
  private depthLevel: 'market_depth' | 'best_price' = 'market_depth';

  constructor(symbol: string, rowSizeHint: number, transport: VendorTransport | undefined, private readonly opts: { now?: () => number } = {}) {
    super('Exante', 'exante', symbol, rowSizeHint, transport);
    const v = vendorSymbol('exante', symbol, opts.now?.());
    this.exSymbol = v.symbol;
    this.root = v.root ?? rootOfVendorSymbol(v.symbol);
  }

  protected setupHint(): string {
    return EXANTE_SETUP;
  }

  private now(): number {
    return this.opts.now?.() ?? Date.now();
  }

  private get path(): string {
    return encodeURIComponent(this.exSymbol);
  }

  protected connect(gen: number): void {
    this.inf.reset();
    this.transport!.request('exante', `/md/3.0/symbols/${this.path}`).then(
      (r) => {
        if (gen !== this.gen) return;
        if (r.status === 401 || r.status === 403) return this.fatal(gen, `Exante: HTTP ${r.status} — check the application id / access key and its permissions in Tools → Connections.`);
        if (r.status === 404) return this.fatal(gen, `Exante: symbol ${this.exSymbol} not found — use e.g. NQ.CME.Z2026.`);
        if (r.status !== 200) return this.fail(gen, `Exante: HTTP ${r.status}`);
        const spec = rootSpecs(this.root);
        this.hello(gen, { exchange: `Exante ${this.exSymbol}`, tickSize: spec.tickSize, pointValue: spec.pointValue });
        this.openQuotes(gen);
        this.openTrades(gen);
        void this.loadHistory(gen);
      },
      (e) => this.fail(gen, `Exante: ${String(e)}`),
    );
  }

  private streamState(gen: number, what: string, s: 'open' | 'closed' | 'error', detail?: string): void {
    if (s === 'open') return;
    const code = /HTTP (\d{3})/.exec(detail ?? '')?.[1];
    if (code === '401') return this.fatal(gen, `Exante ${what}: HTTP 401 — check the application id / access key.`);
    if (code === '402') return this.fatal(gen, `Exante ${what}: HTTP 402 — your account has no real-time feed subscription for ${this.exSymbol}.`);
    if (code === '403' && what === 'quotes' && this.depthLevel === 'market_depth') {
      this.depthLevel = 'best_price'; // no depth permission: fall back to best bid/ask
      return this.openQuotes(gen);
    }
    if (code === '403' || code === '404') return this.fatal(gen, `Exante ${what}: HTTP ${code} ${detail ?? ''}`);
    this.fail(gen, `Exante ${what} stream ${s}${detail ? ` (${detail})` : ''}`);
  }

  private openTrades(gen: number): void {
    const reader = new LineReader();
    this.trades = this.transport!.open(
      'exante',
      'stream',
      {
        onState: (s, d) => this.streamState(gen, 'trades', s, d),
        onData: (d) => {
          if (gen !== this.gen) return;
          for (const line of reader.push(d)) {
            const m = parseExanteLine(line);
            if (m.k === 'trade') this.trade(gen, { ts: m.ts, price: m.price, size: m.size, side: this.inf.side(m.price) });
            else if (m.k === 'event' && m.event === 'subscription_stop') this.fail(gen, `Exante trades stopped: ${m.reason ?? ''}`);
          }
        },
      },
      { path: `/md/3.0/feed/trades/${this.path}` },
    );
  }

  private openQuotes(gen: number): void {
    const reader = new LineReader();
    this.quotes?.close();
    this.quotes = this.transport!.open(
      'exante',
      'stream',
      {
        onState: (s, d) => this.streamState(gen, 'quotes', s, d),
        onData: (d) => {
          if (gen !== this.gen) return;
          for (const line of reader.push(d)) {
            const m = parseExanteLine(line);
            if (m.k !== 'quote') continue;
            this.inf.quote(m.bids[0]?.[0], m.asks[0]?.[0]);
            this.book(gen, { ts: m.ts > 0 ? m.ts : this.now(), bids: m.bids, asks: m.asks });
          }
        },
      },
      { path: `/md/3.0/feed/${this.path}?level=${this.depthLevel}` },
    );
  }

  private async loadHistory(gen: number): Promise<void> {
    const now = this.now();
    const q = (type: string, size: number) => `?from=${now - 2 * 3_600_000}&to=${now}&size=${size}&type=${type}`;
    const safe = (p: Promise<{ status: number; body: string }>) => p.then((r) => (r.status === 200 ? r.body : '[]')).catch(() => '[]');
    const [ohlc, trades, quotes] = await Promise.all([
      safe(this.transport!.request('exante', `/md/3.0/ohlc/${this.path}/60?from=${now - 2 * 86_400_000}&to=${now}&size=2880&type=trades`)),
      safe(this.transport!.request('exante', `/md/3.0/ticks/${this.path}${q('trades', 5000)}`)),
      safe(this.transport!.request('exante', `/md/3.0/ticks/${this.path}${q('quotes', 10000)}`)),
    ]);
    this.history(gen, parseExanteOhlc(ohlc), 60_000, 'open', exanteHistoryTrades(trades, quotes));
  }

  protected disconnect(): void {
    this.trades?.close();
    this.quotes?.close();
    this.trades = this.quotes = undefined;
  }
}

/** Test button: one authenticated request (accounts list), reporting only the HTTP outcome. */
export async function testExante(transport: VendorTransport): Promise<string> {
  try {
    const r = await transport.request('exante', '/md/3.0/accounts');
    if (r.status === 200) return 'OK — Exante accepted the application id / key';
    if (r.status === 401) return 'HTTP 401 — application id / access key rejected';
    if (r.status === 403) return 'HTTP 403 — the key lacks the needed permission (enable Feed / Accounts for the application)';
    return `HTTP ${r.status}`;
  } catch (e) {
    return `request failed: ${String((e as Error)?.message ?? e)}`;
  }
}
