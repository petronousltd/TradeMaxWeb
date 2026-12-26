import { OptionChainData, parseChain, RawDeribitInstrument, RawDeribitSummary } from '../../analysis/options';
import { FundingPoint, FundingQuote } from './funding';
import { FuturePoint } from './basis';
import { VenueQuote } from './crossExchange';
import { Bar } from './vol';

/**
 * Free public market data for the Arb & Vol desk (no API keys). Parsers are pure and exported for tests; fetchers
 * wrap them. Network notes (verified 2026-10-30):
 *  - Hyperliquid  POST https://api.hyperliquid.xyz/info (CORS ok). Funding is hourly.
 *  - OKX          REST https://www.okx.com/api/v5 (CORS ok); www.okx.cab is tried as a mirror if DNS fails. 8 h funding.
 *  - Deribit      REST lacks CORS → JSON-RPC over wss://www.deribit.com/ws/api/v2 (one shared socket here).
 *  - Bitstamp     REST ticker (CORS ok).
 *  - Binance / Bybit are DNS-blocked on some networks: fetchers exist but report `blocked` instead of throwing.
 * Default taker fees are base-tier retail fees in bps; the UI lets the user override them.
 */

export const DEFAULT_TAKER_BPS: Record<string, number> = {
  Hyperliquid: 4.5,
  'HL xyz': 4.5,
  OKX: 5,
  'OKX spot': 10,
  Deribit: 5,
  Bitstamp: 40,
  Binance: 5,
  Bybit: 5.5,
};

export class BlockedError extends Error {
  constructor(venue: string, detail?: string) {
    super(`${venue}: blocked on this network${detail ? ` (${detail})` : ''}`);
    this.name = 'BlockedError';
  }
}

/** True for DNS/connection failures (fetch TypeError, socket error) as opposed to HTTP/API errors. */
export function isNetworkBlock(e: unknown): boolean {
  if (e instanceof BlockedError) return true;
  const m = e instanceof Error ? `${e.name} ${e.message}` : String(e);
  return /TypeError|Failed to fetch|NetworkError|ENOTFOUND|ERR_NAME|socket error|Load failed|fetch failed/i.test(m);
}

export type FetchFn = typeof fetch;

async function getJson<T>(url: string, init: RequestInit = {}, timeoutMs = 8000, f: FetchFn = fetch): Promise<T> {
  const ctl = new AbortController();
  const timer = setTimeout(() => ctl.abort(), timeoutMs);
  try {
    const r = await f(url, { ...init, signal: ctl.signal });
    if (!r.ok) throw new Error(`HTTP ${r.status}`);
    return (await r.json()) as T;
  } finally {
    clearTimeout(timer);
  }
}

/** Runs a venue fetch, converting network failures into BlockedError so the UI can say so. */
export async function guard<T>(venue: string, fn: () => Promise<T>): Promise<T> {
  try {
    return await fn();
  } catch (e) {
    if (isNetworkBlock(e)) throw new BlockedError(venue, e instanceof Error ? e.message : undefined);
    throw e;
  }
}

const num = (x: unknown): number => (x === null || x === undefined || x === '' ? NaN : Number(x));

// ── Hyperliquid ──────────────────────────────────────────────────────────────

export const HL_INFO = 'https://api.hyperliquid.xyz/info';
const hl = <T>(body: unknown, f?: FetchFn) => guard('Hyperliquid', () => getJson<T>(HL_INFO, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) }, 8000, f));

export interface HlAssetCtx {
  funding: string;
  markPx: string;
  midPx?: string | null;
  oraclePx: string;
  openInterest: string;
  dayNtlVlm: string;
  premium?: string | null;
}
export type HlMetaAndCtxs = [{ universe: Array<{ name: string; isDelisted?: boolean }> }, HlAssetCtx[]];

export function parseHlFunding(raw: HlMetaAndCtxs, venue = 'Hyperliquid'): Array<FundingQuote & { oi: number; volUsd: number }> {
  const [meta, ctxs] = raw;
  const out: Array<FundingQuote & { oi: number; volUsd: number }> = [];
  meta.universe.forEach((u, i) => {
    const c = ctxs[i];
    if (!c || u.isDelisted) return;
    const rate = num(c.funding);
    if (!Number.isFinite(rate)) return;
    const coin = u.name.includes(':') ? u.name.split(':')[1] : u.name;
    const mark = num(c.markPx);
    out.push({ venue, coin, instrument: u.name, rate, intervalHours: 1, takerBps: DEFAULT_TAKER_BPS[venue] ?? 4.5, mark, oi: num(c.openInterest) * mark, volUsd: num(c.dayNtlVlm) });
  });
  return out;
}

export async function fetchHlFunding(dex = '', f?: FetchFn) {
  const raw = await hl<HlMetaAndCtxs>(dex ? { type: 'metaAndAssetCtxs', dex } : { type: 'metaAndAssetCtxs' }, f);
  return parseHlFunding(raw, dex ? `HL ${dex}` : 'Hyperliquid');
}

type HlPredicted = Array<[string, Array<[string, { fundingRate: string; nextFundingTime: number; fundingIntervalHours?: number } | null]>]>;

/** Hyperliquid's predictedFundings also carries Binance/Bybit predicted rates — a reachable window on blocked venues. */
export function parseHlPredicted(raw: HlPredicted): FundingQuote[] {
  const names: Record<string, string> = { BinPerp: 'Binance', BybitPerp: 'Bybit' };
  const out: FundingQuote[] = [];
  for (const [coin, venues] of raw)
    for (const [v, d] of venues) {
      const venue = names[v];
      if (!venue || !d) continue;
      out.push({
        venue,
        coin,
        instrument: `${coin}USDT`,
        rate: num(d.fundingRate),
        intervalHours: d.fundingIntervalHours ?? 8,
        takerBps: DEFAULT_TAKER_BPS[venue],
        nextFundingTime: d.nextFundingTime,
        predicted: true,
        note: 'predicted, via Hyperliquid predictedFundings',
      });
    }
  return out;
}

export const fetchHlPredicted = async (f?: FetchFn) => parseHlPredicted(await hl<HlPredicted>({ type: 'predictedFundings' }, f));

export async function fetchHlFundingHistory(coin: string, days = 14, f?: FetchFn): Promise<FundingPoint[]> {
  const r = await hl<Array<{ fundingRate: string; time: number }>>({ type: 'fundingHistory', coin, startTime: Date.now() - days * 86_400_000 }, f);
  return r.map((x) => ({ ts: x.time, rate: num(x.fundingRate) }));
}

export async function fetchHlBook(coin: string, f?: FetchFn): Promise<VenueQuote> {
  const r = await hl<{ time: number; levels: [Array<{ px: string }>, Array<{ px: string }>] }>({ type: 'l2Book', coin }, f);
  return { venue: 'Hyperliquid', kind: 'perp·USDC', instrument: coin, bid: num(r.levels[0][0]?.px), ask: num(r.levels[1][0]?.px), takerBps: DEFAULT_TAKER_BPS.Hyperliquid, ts: r.time };
}

export async function fetchHlCandles(coin: string, interval: string, startTime: number, f?: FetchFn): Promise<Array<Bar & { v: number }>> {
  const r = await hl<Array<{ t: number; o: string; h: string; l: string; c: string; v: string }>>({ type: 'candleSnapshot', req: { coin, interval, startTime, endTime: Date.now() } }, f);
  return r.map((k) => ({ t: k.t, o: num(k.o), h: num(k.h), l: num(k.l), c: num(k.c), v: num(k.v) }));
}

// ── OKX ──────────────────────────────────────────────────────────────────────

const OKX_HOSTS = ['https://www.okx.com', 'https://www.okx.cab'];
let okxHost: string | undefined;

/** GET an OKX v5 path, trying the mirror host when the main one fails at the network level. */
export async function okxGet<T>(path: string, f?: FetchFn): Promise<T> {
  const hosts = okxHost ? [okxHost, ...OKX_HOSTS.filter((h) => h !== okxHost)] : OKX_HOSTS;
  let last: unknown;
  for (const h of hosts) {
    try {
      const body = await getJson<{ code: string; msg?: string; data: T }>(`${h}/api/v5${path}`, {}, 8000, f);
      if (body.code !== '0') throw new Error(`OKX ${body.code} ${body.msg ?? ''}`);
      okxHost = h;
      return body.data;
    } catch (e) {
      last = e;
      if (!isNetworkBlock(e)) throw e;
    }
  }
  throw new BlockedError('OKX', last instanceof Error ? last.message : undefined);
}

type OkxFunding = Array<{ instId: string; fundingRate: string; fundingTime: string; nextFundingTime?: string; prevFundingTime?: string }>;

export function parseOkxFunding(rows: OkxFunding): FundingQuote[] {
  return rows
    .filter((r) => r.instId.endsWith('-USDT-SWAP') || r.instId.endsWith('-USD-SWAP'))
    .map((r) => {
      const ft = num(r.fundingTime);
      const nft = num(r.nextFundingTime);
      const pft = num(r.prevFundingTime);
      const iv = Number.isFinite(nft) && nft > ft ? (nft - ft) / 3_600_000 : Number.isFinite(pft) && ft > pft ? (ft - pft) / 3_600_000 : 8;
      return { venue: 'OKX', coin: r.instId.split('-')[0], instrument: r.instId, rate: num(r.fundingRate), intervalHours: Math.round(iv) || 8, takerBps: DEFAULT_TAKER_BPS.OKX, nextFundingTime: ft };
    })
    .filter((q) => Number.isFinite(q.rate) && q.instrument.endsWith('-USDT-SWAP'));
}

export const fetchOkxFunding = async (f?: FetchFn) => parseOkxFunding(await okxGet<OkxFunding>('/public/funding-rate?instId=ANY', f));

export async function fetchOkxFundingHistory(instId: string, f?: FetchFn): Promise<FundingPoint[]> {
  const r = await okxGet<Array<{ fundingTime: string; realizedRate?: string; fundingRate: string }>>(`/public/funding-rate-history?instId=${instId}&limit=100`, f);
  return r.map((x) => ({ ts: num(x.fundingTime), rate: num(x.realizedRate ?? x.fundingRate) }));
}

type OkxTicker = { instId: string; instType: string; bidPx: string; askPx: string; last: string; ts: string };

export async function fetchOkxTickers(instType: 'SWAP' | 'SPOT' | 'FUTURES', extra = '', f?: FetchFn): Promise<OkxTicker[]> {
  return okxGet<OkxTicker[]>(`/market/tickers?instType=${instType}${extra}`, f);
}

export async function fetchOkxTicker(instId: string, f?: FetchFn): Promise<VenueQuote> {
  const [t] = await okxGet<OkxTicker[]>(`/market/ticker?instId=${instId}`, f);
  const spot = !instId.endsWith('SWAP');
  return { venue: spot ? 'OKX spot' : 'OKX', kind: `${spot ? 'spot' : 'perp'}·${instId.split('-')[1]}`, instrument: instId, bid: num(t.bidPx), ask: num(t.askPx), takerBps: DEFAULT_TAKER_BPS[spot ? 'OKX spot' : 'OKX'], ts: num(t.ts) };
}

/** "BTC-USD-261225" → 2026-12-25 08:00 UTC. */
export function parseOkxExpiry(instId: string): number | undefined {
  const m = /-(\d{2})(\d{2})(\d{2})$/.exec(instId);
  return m ? Date.UTC(2000 + Number(m[1]), Number(m[2]) - 1, Number(m[3]), 8) : undefined;
}

export async function fetchOkxFutures(coin: string, f?: FetchFn): Promise<{ futures: FuturePoint[]; index: number }> {
  const [rows, idx] = await Promise.all([
    fetchOkxTickers('FUTURES', `&instFamily=${coin}-USD`, f),
    okxGet<Array<{ idxPx: string }>>(`/market/index-tickers?instId=${coin}-USD`, f),
  ]);
  const futures = rows
    .map((r) => ({ venue: 'OKX', instrument: r.instId, expiry: parseOkxExpiry(r.instId) ?? NaN, price: (num(r.bidPx) + num(r.askPx)) / 2 || num(r.last) }))
    .filter((x) => Number.isFinite(x.expiry) && x.price > 0);
  return { futures, index: num(idx[0]?.idxPx) };
}

// ── Deribit (JSON-RPC over WebSocket) ───────────────────────────────────────

export const DERIBIT_WS = 'wss://www.deribit.com/ws/api/v2';

/** One shared Deribit socket: requests are multiplexed by id; the socket closes after 60 s idle. */
export class DeribitRpc {
  private ws?: WebSocket;
  private opening?: Promise<WebSocket>;
  private id = 1;
  private readonly waiting = new Map<number, { res: (v: unknown) => void; rej: (e: Error) => void; timer: ReturnType<typeof setTimeout> }>();
  private idle?: ReturnType<typeof setTimeout>;

  constructor(private readonly url = DERIBIT_WS) {}

  private open(): Promise<WebSocket> {
    if (this.ws && this.ws.readyState === WebSocket.OPEN) return Promise.resolve(this.ws);
    if (this.opening) return this.opening;
    this.opening = new Promise<WebSocket>((resolve, reject) => {
      let ws: WebSocket;
      try {
        ws = new WebSocket(this.url);
      } catch (e) {
        this.opening = undefined;
        reject(new BlockedError('Deribit', e instanceof Error ? e.message : undefined));
        return;
      }
      const t = setTimeout(() => {
        this.opening = undefined;
        reject(new BlockedError('Deribit', 'connect timeout'));
        try {
          ws.close();
        } catch {
          /* ignore */
        }
      }, 8000);
      ws.onopen = () => {
        clearTimeout(t);
        this.ws = ws;
        this.opening = undefined;
        resolve(ws);
      };
      ws.onerror = () => {
        clearTimeout(t);
        this.opening = undefined;
        reject(new BlockedError('Deribit', 'socket error'));
      };
      ws.onclose = () => {
        if (this.ws === ws) this.ws = undefined;
        for (const [, w] of this.waiting) {
          clearTimeout(w.timer);
          w.rej(new Error('Deribit socket closed'));
        }
        this.waiting.clear();
      };
      ws.onmessage = (e) => {
        const m = JSON.parse(String(e.data)) as { id?: number; result?: unknown; error?: { message?: string } };
        if (m.id === undefined) return;
        const w = this.waiting.get(m.id);
        if (!w) return;
        this.waiting.delete(m.id);
        clearTimeout(w.timer);
        if (m.error) w.rej(new Error(`Deribit: ${m.error.message ?? 'error'}`));
        else w.res(m.result);
      };
    });
    return this.opening;
  }

  async call<T>(method: string, params: Record<string, unknown> = {}): Promise<T> {
    const ws = await this.open();
    clearTimeout(this.idle);
    this.idle = setTimeout(() => this.close(), 60_000);
    const id = this.id++;
    return new Promise<T>((res, rej) => {
      const timer = setTimeout(() => {
        this.waiting.delete(id);
        rej(new Error(`Deribit ${method}: timeout`));
      }, 15_000);
      this.waiting.set(id, { res: res as (v: unknown) => void, rej, timer });
      ws.send(JSON.stringify({ jsonrpc: '2.0', id, method, params }));
    });
  }

  close(): void {
    clearTimeout(this.idle);
    try {
      this.ws?.close();
    } catch {
      /* ignore */
    }
    this.ws = undefined;
  }
}

export const deribit = new DeribitRpc();

interface DeribitTicker {
  instrument_name: string;
  best_bid_price: number;
  best_ask_price: number;
  mark_price: number;
  index_price: number;
  funding_8h?: number;
  current_funding?: number;
  timestamp: number;
}

export async function fetchDeribitPerp(coin: 'BTC' | 'ETH', rpc = deribit): Promise<{ funding: FundingQuote; quote: VenueQuote; index: number }> {
  const t = await rpc.call<DeribitTicker>('public/ticker', { instrument_name: `${coin}-PERPETUAL` });
  return {
    funding: { venue: 'Deribit', coin, instrument: t.instrument_name, rate: t.funding_8h ?? NaN, intervalHours: 8, takerBps: DEFAULT_TAKER_BPS.Deribit, mark: t.mark_price, note: 'funding_8h (rolling 8 h, accrues continuously)' },
    quote: { venue: 'Deribit', kind: 'perp·USD', instrument: t.instrument_name, bid: t.best_bid_price, ask: t.best_ask_price, takerBps: DEFAULT_TAKER_BPS.Deribit, ts: t.timestamp },
    index: t.index_price,
  };
}

export async function fetchDeribitFundingHistory(coin: 'BTC' | 'ETH', days = 7, rpc = deribit): Promise<FundingPoint[]> {
  const end = Date.now();
  const r = await rpc.call<Array<{ timestamp: number; interest_1h: number }>>('public/get_funding_rate_history', { instrument_name: `${coin}-PERPETUAL`, start_timestamp: end - days * 86_400_000, end_timestamp: end });
  return r.map((x) => ({ ts: x.timestamp, rate: x.interest_1h }));
}

const MON: Record<string, number> = { JAN: 0, FEB: 1, MAR: 2, APR: 3, MAY: 4, JUN: 5, JUL: 6, AUG: 7, SEP: 8, OCT: 9, NOV: 10, DEC: 11 };

/** "BTC-29JAN27" → 2027-01-29 08:00 UTC; undefined for perpetuals/other names. */
export function parseDeribitFutureExpiry(name: string): number | undefined {
  const m = /-(\d{1,2})([A-Z]{3})(\d{2})$/.exec(name);
  return m && MON[m[2]] !== undefined ? Date.UTC(2000 + Number(m[3]), MON[m[2]], Number(m[1]), 8) : undefined;
}

export async function fetchDeribitFutures(coin: 'BTC' | 'ETH', rpc = deribit): Promise<{ futures: FuturePoint[]; index: number }> {
  const r = await rpc.call<Array<{ instrument_name: string; mark_price: number; mid_price?: number | null; estimated_delivery_price: number }>>('public/get_book_summary_by_currency', { currency: coin, kind: 'future' });
  const futures: FuturePoint[] = [];
  let index = NaN;
  for (const x of r) {
    if (!Number.isFinite(index) && x.estimated_delivery_price > 0) index = x.estimated_delivery_price;
    const exp = parseDeribitFutureExpiry(x.instrument_name);
    if (exp === undefined) continue;
    futures.push({ venue: 'Deribit', instrument: x.instrument_name, expiry: exp, price: x.mark_price });
  }
  return { futures, index };
}

export async function fetchDeribitChain(coin: 'BTC' | 'ETH', rpc = deribit): Promise<OptionChainData> {
  const [sums, inst] = await Promise.all([
    rpc.call<RawDeribitSummary[]>('public/get_book_summary_by_currency', { currency: coin, kind: 'option' }),
    rpc.call<RawDeribitInstrument[]>('public/get_instruments', { currency: coin, kind: 'option', expired: false }),
  ]);
  return parseChain(coin, sums, inst);
}

/** DVOL candles [t, open, high, low, close] → [t, close as fraction]. */
export async function fetchDvol(coin: 'BTC' | 'ETH', days = 400, resolution = '1D', rpc = deribit): Promise<Array<[number, number]>> {
  const end = Date.now();
  const r = await rpc.call<{ data: number[][] }>('public/get_volatility_index_data', { currency: coin, start_timestamp: end - days * 86_400_000, end_timestamp: end, resolution });
  return r.data.map((d) => [d[0], d[4] / 100] as [number, number]);
}

/** Deribit OHLC (TradingView chart data) for an instrument; resolution in minutes or "1D". */
export async function fetchDeribitBars(instrument: string, resolution: string, days: number, rpc = deribit): Promise<Array<Bar & { v: number }>> {
  const end = Date.now();
  const x = await rpc.call<{ ticks: number[]; open: number[]; high: number[]; low: number[]; close: number[]; volume: number[] }>('public/get_tradingview_chart_data', {
    instrument_name: instrument,
    start_timestamp: end - days * 86_400_000,
    end_timestamp: end,
    resolution,
  });
  return x.ticks.map((t, i) => ({ t, o: x.open[i], h: x.high[i], l: x.low[i], c: x.close[i], v: x.volume[i] }));
}

// ── Bitstamp / blocked venues ───────────────────────────────────────────────

/** The query param busts a CDN-cached copy that was observed to lack the CORS header for the bare URL. */
export async function fetchBitstamp(pair: string, f?: FetchFn): Promise<VenueQuote> {
  const t = await guard('Bitstamp', () => getJson<{ bid: string; ask: string; timestamp: string }>(`https://www.bitstamp.net/api/v2/ticker/${pair}/?t=${Math.floor(Date.now() / 1000)}`, {}, 8000, f));
  return { venue: 'Bitstamp', kind: `spot·${pair.slice(-3).toUpperCase()}`, instrument: pair.toUpperCase(), bid: num(t.bid), ask: num(t.ask), takerBps: DEFAULT_TAKER_BPS.Bitstamp, ts: num(t.timestamp) * 1000 };
}

export async function fetchBinanceFunding(f?: FetchFn): Promise<FundingQuote[]> {
  const r = await guard('Binance', () => getJson<Array<{ symbol: string; lastFundingRate: string; markPrice: string; nextFundingTime: number }>>('https://fapi.binance.com/fapi/v1/premiumIndex', {}, 6000, f));
  // Contracts that do not pay every 8 hours are listed by /fundingInfo.
  const info = await getJson<Array<{ symbol: string; fundingIntervalHours: number }>>('https://fapi.binance.com/fapi/v1/fundingInfo', {}, 6000, f).catch(() => []);
  const hours = new Map((Array.isArray(info) ? info : []).map((x) => [x.symbol, num(x.fundingIntervalHours)]));
  return r
    .filter((x) => x.symbol.endsWith('USDT'))
    .map((x) => ({ venue: 'Binance', coin: x.symbol.replace(/USDT$/, ''), instrument: x.symbol, rate: num(x.lastFundingRate), intervalHours: hours.get(x.symbol) || 8, takerBps: DEFAULT_TAKER_BPS.Binance, mark: num(x.markPrice), nextFundingTime: x.nextFundingTime }));
}

export async function fetchBybitFunding(f?: FetchFn): Promise<FundingQuote[]> {
  const r = await guard('Bybit', () => getJson<{ result: { list: Array<{ symbol: string; fundingRate: string; markPrice: string; nextFundingTime: string; fundingIntervalHour?: string }> } }>('https://api.bybit.com/v5/market/tickers?category=linear', {}, 6000, f));
  return r.result.list
    .filter((x) => x.symbol.endsWith('USDT') && x.fundingRate !== '')
    .map((x) => ({ venue: 'Bybit', coin: x.symbol.replace(/USDT$/, ''), instrument: x.symbol, rate: num(x.fundingRate), intervalHours: num(x.fundingIntervalHour ?? '') || 8, takerBps: DEFAULT_TAKER_BPS.Bybit, mark: num(x.markPrice), nextFundingTime: num(x.nextFundingTime) }));
}

export async function fetchBinanceBook(symbol: string, f?: FetchFn): Promise<VenueQuote> {
  const t = await guard('Binance', () => getJson<{ bidPrice: string; askPrice: string; time: number }>(`https://fapi.binance.com/fapi/v1/ticker/bookTicker?symbol=${symbol}`, {}, 6000, f));
  return { venue: 'Binance', kind: 'perp·USDT', instrument: symbol, bid: num(t.bidPrice), ask: num(t.askPrice), takerBps: DEFAULT_TAKER_BPS.Binance, ts: t.time };
}

export async function fetchBybitBook(symbol: string, f?: FetchFn): Promise<VenueQuote> {
  const r = await guard('Bybit', () => getJson<{ time: number; result: { list: Array<{ bid1Price: string; ask1Price: string }> } }>(`https://api.bybit.com/v5/market/tickers?category=linear&symbol=${symbol}`, {}, 6000, f));
  const t = r.result.list[0];
  return { venue: 'Bybit', kind: 'perp·USDT', instrument: symbol, bid: num(t.bid1Price), ask: num(t.ask1Price), takerBps: DEFAULT_TAKER_BPS.Bybit, ts: r.time };
}

// ── Live trade streams for lead-lag (one-off subscriptions) ─────────────────

export type TradeVenue = 'Hyperliquid' | 'OKX' | 'Deribit' | 'Bitstamp';

/**
 * Opens a one-off public trade stream for `coin` and calls `onPrint(ts, price)` with the LOCAL receive time
 * (so both venues share one clock; exchange timestamps are not comparable across venues). Returns a stop function.
 */
export function streamTrades(venue: TradeVenue, coin: string, onPrint: (ts: number, price: number) => void, onError: (msg: string) => void): () => void {
  let url: string;
  let sub: unknown;
  let parse: (m: Record<string, unknown>) => number[];
  switch (venue) {
    case 'Hyperliquid':
      url = 'wss://api.hyperliquid.xyz/ws';
      sub = { method: 'subscribe', subscription: { type: 'trades', coin } };
      parse = (m) => (m.channel === 'trades' ? (m.data as Array<{ px: string }>).map((d) => num(d.px)) : []);
      break;
    case 'OKX':
      url = 'wss://ws.okx.com:8443/ws/v5/public';
      sub = { op: 'subscribe', args: [{ channel: 'trades', instId: `${coin}-USDT-SWAP` }] };
      parse = (m) => ((m.arg as { channel?: string } | undefined)?.channel === 'trades' && Array.isArray(m.data) ? (m.data as Array<{ px: string }>).map((d) => num(d.px)) : []);
      break;
    case 'Deribit':
      url = DERIBIT_WS;
      sub = { jsonrpc: '2.0', id: 1, method: 'public/subscribe', params: { channels: [`trades.${coin}-PERPETUAL.100ms`] } };
      parse = (m) => {
        const p = m.params as { data?: Array<{ price: number }> } | undefined;
        return m.method === 'subscription' && p?.data ? p.data.map((d) => d.price) : [];
      };
      break;
    case 'Bitstamp':
      url = 'wss://ws.bitstamp.net';
      sub = { event: 'bts:subscribe', data: { channel: `live_trades_${coin.toLowerCase()}usd` } };
      parse = (m) => (m.event === 'trade' ? [num((m.data as { price: number }).price)] : []);
      break;
  }
  let ws: WebSocket | undefined;
  let stopped = false;
  try {
    ws = new WebSocket(url);
  } catch {
    onError(`${venue}: blocked on this network`);
    return () => undefined;
  }
  ws.onopen = () => ws?.send(JSON.stringify(sub));
  ws.onerror = () => !stopped && onError(`${venue}: blocked on this network (socket failed) — pick another venue`);
  ws.onmessage = (e) => {
    let m: Record<string, unknown>;
    try {
      m = JSON.parse(String(e.data)) as Record<string, unknown>;
    } catch {
      return;
    }
    const now = performance.timeOrigin + performance.now();
    for (const px of parse(m)) if (px > 0) onPrint(now, px);
  };
  return () => {
    stopped = true;
    try {
      ws?.close();
    } catch {
      /* ignore */
    }
  };
}
