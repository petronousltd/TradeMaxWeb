import { FootprintBar, PriceGrid } from '../core/types';
import { MarketFeed } from './feed';
import { BinanceFuturesFeed } from './binance';
import { BybitLinearFeed } from './bybit';
import { ccxtCandles, CcxtFeed } from './ccxtFeed';
import { BitgetFeed, CoinbaseFeed, DeribitFeed, HyperliquidFeed, KrakenFuturesFeed, krakenInverse, OkxFeed } from './exchanges';
import { fetchVestKlines, fetchVestTrades, vestCandles, VestFeed, VEST_KLINE_INTERVALS } from './vest';
import { BitstampFeed } from './bitstamp';
import { DerivFeed, DERIV_PUBLIC_WS } from './deriv';
import { prefetchWeltrade, WeltradeFeed, weltradeLatest, weltradeOlder, WELTRADE_RES } from './weltrade';
import { TradingViewPresetFeed } from './tradingview';
import { BitfinexFeed, bitmexToBase, BitmexFeed, PhemexFeed, WhitebitFeed } from './moreCrypto';
import { publicFetch } from './publicRest';
import { MT5_INTERVALS_MS, mt5Rates } from './mt5Data';
import { AlpacaIexFeed, alpacaClass, alpacaSymbol, isUsRth } from './alpaca';
import { FinnhubFeed } from './finnhub';
import { IS_WEB } from '../web/flags';
import { feedKey } from './keyStore';
import { dexPoolCandles, DexPoolFeed, DEXPOOL_INTERVALS } from './dexPool';
import { isCalendarTf, TF_MONTH, TF_WEEK, tfBucketStart } from '../core/timeframes';

/**
 * Chart history backfill. Live feeds only stream trades from the moment they connect, so without this
 * a fresh connection shows a single forming bar. On connect we pull recent OHLCV candles from the
 * venue's public REST API and turn them into approximate footprint bars:
 *  - volume is spread evenly over the rows between low and high (real per-price volume is unknown);
 *  - buy/sell split uses the venue's taker-buy volume when it publishes one (Binance), otherwise a
 *    body-direction heuristic. Such bars carry `approx: true` so the UI can tell them apart.
 * Live trades build exact bars from the first trade on; history only fills the time before that.
 */

export interface Candle {
  /** Open time, ms. */
  t: number;
  o: number;
  h: number;
  l: number;
  c: number;
  /** Base-unit volume (same unit as the feed's trade sizes). */
  v: number;
  /** Taker-buy volume when the venue publishes it. */
  buy?: number;
  trades?: number;
}

interface Source {
  /** Native candle intervals in ms. */
  intervals: number[];
  /** Max candles per request. */
  max: number;
  fetch(intervalMs: number, count: number, signal: AbortSignal): Promise<Candle[]>;
  /** Older pages: up to `count` candles that open before `beforeTs` (venues capping one request below the bars wanted). */
  older?(intervalMs: number, count: number, beforeTs: number, signal: AbortSignal): Promise<Candle[]>;
  /** Most candles one `older` page returns, when below `max`. */
  olderMax?: number;
  /**
   * The chart paints from the first answer and pages older candles in the background (deepenCandleHistory): for a
   * rate-limited venue each extra page is a ~2 s wait in its queue.
   */
  quickFirst?: boolean;
}

const S = 1000;
const M = 60_000;
const H = 60 * M;
const D = 24 * H;

const num = (x: unknown) => Number(x);

async function getJson<T>(url: string, signal: AbortSignal, init?: RequestInit, fetchFn: (url: string, init?: RequestInit) => Promise<Response> = fetch): Promise<T> {
  const r = await fetchFn(url, { ...init, signal });
  if (!r.ok) throw new Error(`HTTP ${r.status}`);
  return (await r.json()) as T;
}

// ───────────────────────────── Databento Historical API ─────────────────────────────

/**
 * Databento Historical API (https://hist.databento.com, timeseries.get_range), used by the Databento live feed for
 * its backfill: `ohlcv-1m` candles + recent `trades` (exact aggressor side), JSON lines. The request itself runs in
 * the desktop main process (Basic auth with the stored key; the key never reaches this page) — this module only
 * builds the form and parses the answer. Databento bills historical requests per byte returned: keep ranges short.
 */
export interface DatabentoRange {
  dataset: string;
  symbol: string;
  stypeIn: 'raw_symbol' | 'continuous' | 'parent' | 'instrument_id';
  schema: 'ohlcv-1m' | 'trades';
  startMs: number;
  endMs: number;
  limit?: number;
}

const msToNs = (ms: number) => (BigInt(Math.floor(ms)) * 1_000_000n).toString();

/** `/v0/timeseries.get_range?<form>` for the main process (form fields go into the POST body there). */
export function databentoRangePath(r: DatabentoRange): string {
  const q = new URLSearchParams({
    dataset: r.dataset,
    symbols: r.symbol,
    stype_in: r.stypeIn,
    schema: r.schema,
    start: msToNs(r.startMs),
    end: msToNs(r.endMs),
    encoding: 'json',
    pretty_px: 'true',
    pretty_ts: 'false',
    map_symbols: 'false',
  });
  if (r.limit) q.set('limit', String(Math.floor(r.limit)));
  return `/v0/timeseries.get_range?${q.toString()}`;
}

const DB_UNDEF_PX = '9223372036854775807';

/** ns (number / digit string) or ISO-8601 with up to 9 fractional digits → epoch ms. */
export function databentoTsMs(v: unknown): number {
  if (typeof v === 'number') return v > 1e17 ? v / 1e6 : v;
  const s = String(v ?? '').trim();
  if (/^\d{16,}$/.test(s)) return Number(BigInt(s) / 1000n) / 1000;
  const m = /^(.*T\d{2}:\d{2}:\d{2})(?:\.(\d+))?(Z|[+-]\d{2}:?\d{2})?$/.exec(s);
  if (m) return Date.parse(`${m[1]}${m[3] ?? 'Z'}`) + (m[2] ? Number(`0.${m[2]}`) * 1000 : 0);
  return NaN;
}

/** pretty_px decimal string, or a 1e-9 fixed-point integer (pretty_px off). 0 = undefined price. */
export function databentoPx(v: unknown): number {
  const s = String(v ?? '').trim();
  if (!s || s === 'null' || s === DB_UNDEF_PX) return 0;
  if (/^-?\d{12,}$/.test(s)) return Number(BigInt(s)) / 1e9;
  const n = Number(s);
  return Number.isFinite(n) ? n : 0;
}

function dbJsonLines(text: string): Array<Record<string, unknown>> {
  const out: Array<Record<string, unknown>> = [];
  for (const line of text.split(/\r?\n/)) {
    if (!line.trim()) continue;
    try {
      const r = JSON.parse(line) as unknown;
      if (r && typeof r === 'object') out.push(r as Record<string, unknown>);
    } catch {
      /* skip a broken line */
    }
  }
  return out;
}

const dbTs = (r: Record<string, unknown>) => databentoTsMs(((r.hd ?? {}) as Record<string, unknown>).ts_event ?? r.ts_event);

/** `ohlcv-1m` JSON lines → candles (open time), ascending. */
export function parseDatabentoBars(text: string): Candle[] {
  const out: Candle[] = [];
  for (const r of dbJsonLines(text)) {
    const k: Candle = { t: dbTs(r), o: databentoPx(r.open), h: databentoPx(r.high), l: databentoPx(r.low), c: databentoPx(r.close), v: Number(r.volume ?? 0) || 0 };
    if (Number.isFinite(k.t) && k.c > 0 && k.h >= k.l) out.push(k);
  }
  return out.sort((a, b) => a.t - b.t);
}

/** `trades` JSON lines → trades with Databento's aggressor side (B = buy, A = sell; N = dropped). */
export function parseDatabentoTrades(text: string): Array<{ ts: number; price: number; size: number; side: 'buy' | 'sell' }> {
  const out: Array<{ ts: number; price: number; size: number; side: 'buy' | 'sell' }> = [];
  for (const r of dbJsonLines(text)) {
    const side = String(r.side ?? '');
    if (side !== 'B' && side !== 'A') continue;
    const t = { ts: dbTs(r), price: databentoPx(r.price), size: Number(r.size ?? 0) || 0, side: side === 'B' ? ('buy' as const) : ('sell' as const) };
    if (Number.isFinite(t.ts) && t.price > 0 && t.size > 0) out.push(t);
  }
  return out.sort((a, b) => a.ts - b.ts);
}

/**
 * The latest end Databento says is available, from a 422 "end after available end" error body (ISO time in the
 * message), so the request can be retried once with that end.
 */
export function databentoAvailableEnd(body: string): number | undefined {
  if (!/available/i.test(body)) return undefined;
  let last: string | undefined;
  for (const x of body.matchAll(/(\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:?\d{2})?)/g)) last = x[1];
  if (!last) return undefined;
  const ms = databentoTsMs(last.replace(' ', 'T'));
  return Number.isFinite(ms) ? ms : undefined;
}

// ───────────────────────────── US stocks (Alpaca IEX, Finnhub) ─────────────────────────────

const ALPACA_TF: Record<number, string> = { [M]: '1Min', [5 * M]: '5Min', [15 * M]: '15Min', [30 * M]: '30Min', [H]: '1Hour', [4 * H]: '4Hour', [D]: '1Day', [TF_WEEK]: '1Week', [TF_MONTH]: '1Month' };

/**
 * Alpaca Market Data v2 stock bars, IEX feed (free with the user's own key; the API sends CORS headers, so the app
 * calls it directly — the key goes only to data.alpaca.markets). Bars are requested from a start far enough back to
 * cover nights and weekends (IEX trades ≈ 6.5 h a day), newest first, then returned oldest → newest.
 * https://docs.alpaca.markets/reference/stockbars
 */
export async function alpacaBars(symbol: string, ms: number, n: number, key: string, secret: string, signal: AbortSignal, fetchFn: typeof fetch = fetch, now = Date.now()): Promise<Candle[]> {
  const sym = alpacaSymbol(symbol);
  const cls = alpacaClass(sym);
  type RawBar = { t: string; o: number; h: number; l: number; c: number; v: number; n?: number };
  const toCandles = (bars: RawBar[] | undefined) => (bars ?? []).map((b) => ({ t: Date.parse(b.t), o: num(b.o), h: num(b.h), l: num(b.l), c: num(b.c), v: num(b.v), trades: b.n })).reverse();
  // Crypto trades 24/7 and its market data needs no key; option contracts trade sparsely (a wider window).
  if (cls !== 'stock') {
    if (cls === 'option' && (!key || !secret)) throw new Error('Alpaca key + secret needed for option history');
    const span = cls === 'crypto' ? n * ms * 1.3 + 2 * H : Math.max(n * ms * (24 / 6.5) * 3, 10 * D);
    const q = new URLSearchParams({ symbols: sym, timeframe: code(ALPACA_TF, ms), start: new Date(now - span).toISOString(), limit: String(Math.min(10_000, n)), sort: 'desc' });
    const path = cls === 'crypto' ? 'v1beta3/crypto/us/bars' : 'v1beta1/options/bars';
    const body = await getJson<{ bars?: Record<string, RawBar[]> }>(
      `https://data.alpaca.markets/${path}?${q}`,
      signal,
      key && secret ? { headers: { 'APCA-API-KEY-ID': key, 'APCA-API-SECRET-KEY': secret } } : {},
      fetchFn,
    );
    return toCandles(body.bars?.[sym]);
  }
  if (!key || !secret) throw new Error('Alpaca key + secret needed for history');
  const span = ms >= D ? n * ms * 1.6 : Math.max(n * ms * (24 / 6.5) * 1.6, 5 * D);
  const q = new URLSearchParams({ timeframe: code(ALPACA_TF, ms), start: new Date(now - span).toISOString(), limit: String(Math.min(10_000, n)), feed: 'iex', sort: 'desc', adjustment: 'raw' });
  const body = await getJson<{ bars?: Array<{ t: string; o: number; h: number; l: number; c: number; v: number; n?: number }> }>(
    `https://data.alpaca.markets/v2/stocks/${encodeURIComponent(symbol.toUpperCase())}/bars?${q}`,
    signal,
    { headers: { 'APCA-API-KEY-ID': key, 'APCA-API-SECRET-KEY': secret } },
    fetchFn,
  );
  return (body.bars ?? []).map((b) => ({ t: Date.parse(b.t), o: num(b.o), h: num(b.h), l: num(b.l), c: num(b.c), v: num(b.v), trades: b.n })).reverse();
}

const FINNHUB_RES: Record<number, string> = { [M]: '1', [5 * M]: '5', [15 * M]: '15', [30 * M]: '30', [H]: '60', [D]: 'D', [TF_WEEK]: 'W', [TF_MONTH]: 'M' };

/** The user's Alpaca keys (typed for the Alpaca feed; encrypted at rest in the desktop app), if any. */
function savedAlpacaKeys(): { key: string; secret: string } | undefined {
  const key = feedKey('alpacaKey');
  const secret = feedKey('alpacaSecret');
  return key && secret ? { key, secret } : undefined;
}

/**
 * Finnhub candles. /stock/candle is a premium endpoint (free keys get 403 "You don't have access to this resource"),
 * so a US stock falls back to Alpaca IEX bars when the user has saved Alpaca keys; otherwise the error says what is
 * needed. Forex symbols ("OANDA:EUR_USD") use /forex/candle (also premium).
 * https://finnhub.io/docs/api/stock-candles
 */
export async function finnhubCandles(symbol: string, ms: number, n: number, token: string, signal: AbortSignal, fetchFn: typeof fetch = fetch, now = Date.now()): Promise<Candle[]> {
  const forex = symbol.includes(':');
  const to = Math.floor(now / 1000);
  const span = ms >= D ? n * ms * 1.6 : Math.max(n * ms * (forex ? 1.5 : (24 / 6.5) * 1.6), 5 * D);
  // Web build: the TradeMax server adds its key (server/finnhub.ts).
  const url = `${IS_WEB ? '/xrest/finnhub' : 'https://finnhub.io'}/api/v1/${forex ? 'forex' : 'stock'}/candle?symbol=${encodeURIComponent(symbol)}&resolution=${code(FINNHUB_RES, ms)}&from=${to - Math.floor(span / 1000)}&to=${to}${IS_WEB ? '' : `&token=${encodeURIComponent(token)}`}`;
  let premium = false;
  if (IS_WEB || token) {
    const r = await fetchFn(url, { signal });
    if (r.ok) {
      const j = (await r.json()) as { s?: string; t?: number[]; o?: number[]; h?: number[]; l?: number[]; c?: number[]; v?: number[] };
      if (j.s === 'ok' && j.t?.length) return j.t.map((t, i) => ({ t: t * 1000, o: num(j.o![i]), h: num(j.h![i]), l: num(j.l![i]), c: num(j.c![i]), v: num(j.v?.[i] ?? 0) })).slice(-n);
      if (j.s === 'no_data') return [];
    } else if (r.status === 401 || r.status === 403 || (IS_WEB && r.status === 409)) premium = true;
    else throw new Error(`HTTP ${r.status}`);
  }
  const alpaca = !forex ? savedAlpacaKeys() : undefined;
  if (alpaca && ALPACA_TF[ms]) return alpacaBars(symbol, ms, n, alpaca.key, alpaca.secret, signal, fetchFn, now);
  throw new Error(
    premium || !token
      ? `Finnhub candle history needs a paid Finnhub plan${forex ? '' : ' — or save free Alpaca keys (Feed → Alpaca IEX) and TradeMax loads the stock history from Alpaca'}`
      : 'no Finnhub history',
  );
}

/** Interval lookup: ms → venue code. */
function code(map: Record<number, string>, ms: number): string {
  const c = map[ms];
  if (!c) throw new Error(`unsupported interval ${ms}`);
  return c;
}

function sourceFor(feed: MarketFeed): Source | undefined {
  // MetaTrader 5: candles of any Market Watch symbol from your terminal, through the bridge EA's data API (v3).
  // (Duck-typed: importing Mt5BridgeFeed here would make an import cycle through bridgeProtocol.)
  if (feed.feedKind === 'mt5' || feed.name === 'MetaTrader 5 bridge') {
    const symbol = () => (feed as { bridge?: { hello?: { symbol?: string } } }).bridge?.hello?.symbol ?? feed.symbol;
    return { intervals: MT5_INTERVALS_MS, max: 20_000, fetch: (ms, n) => mt5Rates(symbol(), ms, { max: n }) };
  }
  // TradingView preset: history from whichever free source the symbol resolved to.
  if (feed instanceof TradingViewPresetFeed) return sourceFor(feed.inner);
  // CCXT venues: candles through the desktop main process (it aggregates when a venue lacks the timeframe).
  if (feed instanceof CcxtFeed) return { intervals: [M, 3 * M, 5 * M, 15 * M, 30 * M, H, 2 * H, 4 * H, 6 * H, 12 * H, D], max: 1000, fetch: (ms, n, s) => ccxtCandles(feed, ms, n, s) };
  // Vest Markets: its chart's candles (≈500 bars per interval, 1m … 1d; the recent bars are then rebuilt exactly from
  // the last 1000 trades by the trade backfill). Falls back to candles built from those trades if the chart API fails.
  if (feed instanceof VestFeed)
    return {
      intervals: Object.keys(VEST_KLINE_INTERVALS).map(Number),
      max: 500,
      fetch: async (ms, _n, s) => {
        try {
          return await fetchVestKlines(feed.symbol, ms, s);
        } catch (e) {
          if (s.aborted) throw e;
          return vestCandles(await fetchVestTrades(feed.symbol, s), ms);
        }
      },
    };
  // DEX pool: GeckoTerminal OHLCV (1m … 1d, up to 1000 candles in one request). No background paging of older
  // candles: GeckoTerminal allows ~30 calls a minute for the whole app, and the live trade poll needs most of them.
  if (feed instanceof DexPoolFeed)
    return {
      intervals: Object.keys(DEXPOOL_INTERVALS).map(Number),
      max: 1000,
      fetch: (ms, n) => dexPoolCandles(feed.network, feed.pool, ms, n),
    };
  const sym = encodeURIComponent(feed.symbol);
  if (feed instanceof BinanceFuturesFeed) {
    const rows = async (ms: number, n: number, extra: string, s: AbortSignal): Promise<Candle[]> =>
      (await getJson<Array<Array<string | number>>>(`https://fapi.binance.com/fapi/v1/klines?symbol=${sym}&interval=${code(map, ms)}&limit=${n}${extra}`, s)).map((k) => ({
        t: num(k[0]), o: num(k[1]), h: num(k[2]), l: num(k[3]), c: num(k[4]), v: num(k[5]), trades: num(k[8]), buy: num(k[9]),
      }));
    const map: Record<number, string> = { [M]: '1m', [3 * M]: '3m', [5 * M]: '5m', [15 * M]: '15m', [30 * M]: '30m', [H]: '1h', [2 * H]: '2h', [4 * H]: '4h', [6 * H]: '6h', [12 * H]: '12h', [D]: '1d', [TF_WEEK]: '1w', [TF_MONTH]: '1M' };
    return {
      intervals: Object.keys(map).map(Number),
      max: 1500,
      fetch: (ms, n, s) => rows(ms, n, '', s),
      // endTime = candles that open before `before` (older pages for the 6-month background history).
      older: (ms, n, before, s) => rows(ms, n, `&endTime=${before - 1}`, s),
    };
  }
  if (feed instanceof BybitLinearFeed) {
    // '1s' = 1-second candles (≥ 12 h back, verified 2026-11-10): the seconds charts (1s … 30s) are built from them.
    const map: Record<number, string> = { [S]: '1s', [M]: '1', [3 * M]: '3', [5 * M]: '5', [15 * M]: '15', [30 * M]: '30', [H]: '60', [2 * H]: '120', [4 * H]: '240', [6 * H]: '360', [12 * H]: '720', [D]: 'D', [TF_WEEK]: 'W', [TF_MONTH]: 'M' };
    const rows = async (url: string, s: AbortSignal) =>
      (await getJson<{ result: { list: string[][] } }>(url, s)).result.list.map((k) => ({
        t: num(k[0]), o: num(k[1]), h: num(k[2]), l: num(k[3]), c: num(k[4]), v: num(k[5]),
      }));
    const base = (ms: number, n: number) => `https://api.bybit.com/v5/market/kline?category=linear&symbol=${sym}&interval=${code(map, ms)}&limit=${Math.min(1000, n)}`;
    return {
      intervals: Object.keys(map).map(Number),
      max: 1000,
      fetch: (ms, n, s) => rows(base(ms, n), s),
      older: (ms, n, before, s) => rows(`${base(ms, n)}&end=${before - 1}`, s),
    };
  }
  if (feed instanceof OkxFeed) {
    // '1s' = 1-second candles (≥ 12 h back via history-candles, verified 2026-11-10) for the seconds charts.
    const map: Record<number, string> = { [S]: '1s', [M]: '1m', [3 * M]: '3m', [5 * M]: '5m', [15 * M]: '15m', [30 * M]: '30m', [H]: '1H', [2 * H]: '2H', [4 * H]: '4H', [D]: '1Dutc', [TF_WEEK]: '1Wutc', [TF_MONTH]: '1Mutc' };
    return {
      intervals: Object.keys(map).map(Number),
      max: 300,
      // [ts, o, h, l, c, vol(contracts), volCcy(base for SWAP), …], newest first
      fetch: async (ms, n, s) =>
        (await getJson<{ data: string[][] }>(`https://www.okx.com/api/v5/market/candles?instId=${sym}&bar=${code(map, ms)}&limit=${n}`, s)).data.map((k) => ({
          t: num(k[0]), o: num(k[1]), h: num(k[2]), l: num(k[3]), c: num(k[4]), v: num(k[6]),
        })),
      // `after` = candles older than that open time; /history-candles covers recent and old candles, 100 a page.
      older: async (ms, n, before, s) =>
        (await getJson<{ data: string[][] }>(`https://www.okx.com/api/v5/market/history-candles?instId=${sym}&bar=${code(map, ms)}&limit=${Math.min(100, n)}&after=${before}`, s)).data.map((k) => ({
          t: num(k[0]), o: num(k[1]), h: num(k[2]), l: num(k[3]), c: num(k[4]), v: num(k[6]),
        })),
      olderMax: 100,
    };
  }
  if (feed instanceof BitgetFeed) {
    const map: Record<number, string> = { [M]: '1m', [3 * M]: '3m', [5 * M]: '5m', [15 * M]: '15m', [30 * M]: '30m', [H]: '1H', [4 * H]: '4H', [6 * H]: '6Hutc', [12 * H]: '12Hutc', [D]: '1Dutc', [TF_WEEK]: '1Wutc', [TF_MONTH]: '1Mutc' };
    return {
      intervals: Object.keys(map).map(Number),
      max: 1000,
      fetch: async (ms, n, s) =>
        (await getJson<{ data: string[][] }>(`https://api.bitget.com/api/v2/mix/market/candles?symbol=${sym}&productType=USDT-FUTURES&granularity=${code(map, ms)}&limit=${n}`, s)).data.map((k) => ({
          t: num(k[0]), o: num(k[1]), h: num(k[2]), l: num(k[3]), c: num(k[4]), v: num(k[5]),
        })),
      // Paging back: `candles` with endTime (≤ 1000, recent months), then `history-candles` (≤ 200) for older spans.
      older: async (ms, n, before, s) => {
        const q = `symbol=${sym}&productType=USDT-FUTURES&granularity=${code(map, ms)}&endTime=${before - 1}`;
        const rows = (u: string) => getJson<{ data: string[][] }>(u, s).then((r) => (r.data ?? []).map((k) => ({ t: num(k[0]), o: num(k[1]), h: num(k[2]), l: num(k[3]), c: num(k[4]), v: num(k[5]) })));
        const a = await rows(`https://api.bitget.com/api/v2/mix/market/candles?${q}&limit=${Math.min(1000, n)}`).catch(() => []);
        return a.length ? a : rows(`https://api.bitget.com/api/v2/mix/market/history-candles?${q}&limit=${Math.min(200, n)}`);
      },
      olderMax: 1000,
    };
  }
  if (feed instanceof CoinbaseFeed) {
    const secs = [60, 300, 900, 3600, 21600, 86400];
    return {
      intervals: secs.map((x) => x * 1000),
      max: 300,
      // [time(s), low, high, open, close, volume], newest first
      fetch: async (ms, _n, s) =>
        (await getJson<number[][]>(`https://api.exchange.coinbase.com/products/${sym}/candles?granularity=${ms / 1000}`, s)).map((k) => ({
          t: k[0] * 1000, l: k[1], h: k[2], o: k[3], c: k[4], v: k[5],
        })),
      // start / end window (≤ 300 candles), ending just before the oldest candle held.
      older: async (ms, n, before, s) => {
        const end = new Date(before - 1).toISOString();
        const start = new Date(before - Math.min(300, n) * ms).toISOString();
        return (await getJson<number[][]>(`https://api.exchange.coinbase.com/products/${sym}/candles?granularity=${ms / 1000}&start=${start}&end=${end}`, s)).map((k) => ({
          t: k[0] * 1000, l: k[1], h: k[2], o: k[3], c: k[4], v: k[5],
        }));
      },
    };
  }
  if (feed instanceof KrakenFuturesFeed) {
    const map: Record<number, string> = { [M]: '1m', [5 * M]: '5m', [15 * M]: '15m', [30 * M]: '30m', [H]: '1h', [4 * H]: '4h', [12 * H]: '12h', [D]: '1d', [TF_WEEK]: '1w' };
    return {
      intervals: Object.keys(map).map(Number),
      max: 2000,
      fetch: (ms, n, s) => kr(ms, n, Date.now(), s),
      older: (ms, n, before, s) => kr(ms, n, before - 1000, s),
    };
    async function kr(ms: number, n: number, end: number, s: AbortSignal): Promise<Candle[]> {
      {
        const to = Math.floor(end / 1000);
        const from = to - Math.floor((ms / 1000) * n);
        // No CORS header on the charts API: publicFetch → desktop / dev proxy.
        const r = await getJson<{ candles: Array<Record<string, string | number>> }>(`https://futures.kraken.com/api/charts/v1/trade/${sym}/${code(map, ms)}?from=${from}&to=${to}`, s, undefined, publicFetch);
        // Inverse PI_/FI_ volume is in USD contracts; the live feed sizes in coins, so divide by the bar's mid price.
        const inverse = krakenInverse(feed.symbol);
        return r.candles.map((k) => {
          const o = num(k.open), c = num(k.close), v = num(k.volume);
          return { t: num(k.time), o, h: num(k.high), l: num(k.low), c, v: inverse && o + c > 0 ? v / ((o + c) / 2) : v };
        });
      }
    }
  }
  if (feed instanceof DeribitFeed) {
    const map: Record<number, string> = { [M]: '1', [3 * M]: '3', [5 * M]: '5', [10 * M]: '10', [15 * M]: '15', [30 * M]: '30', [H]: '60', [2 * H]: '120', [3 * H]: '180', [6 * H]: '360', [12 * H]: '720', [D]: '1D' };
    return {
      intervals: Object.keys(map).map(Number),
      max: 5000,
      // REST has no CORS header, so ask over the public JSON-RPC WebSocket (same method).
      fetch: (ms, n, s) => db(ms, n, Date.now(), s),
      older: (ms, n, before, s) => db(ms, n, before - 1, s),
    };
    async function db(ms: number, n: number, end: number, s: AbortSignal): Promise<Candle[]> {
      {
        const params = { instrument_name: feed.symbol, start_timestamp: end - ms * n, end_timestamp: end, resolution: code(map, ms) };
        const x = await wsRequest<{ ticks: number[]; open: number[]; high: number[]; low: number[]; close: number[]; volume: number[] }>(
          'wss://www.deribit.com/ws/api/v2',
          { jsonrpc: '2.0', id: 7, method: 'public/get_tradingview_chart_data', params },
          (m) => (m as { id?: number; result?: unknown }).id === 7 ? (m as { result: never }).result : undefined,
          s,
        );
        // `volume` is in base currency (coins), matching the feed's inverse-contract conversion.
        return x.ticks.map((t, i) => ({ t, o: x.open[i], h: x.high[i], l: x.low[i], c: x.close[i], v: x.volume[i] }));
      }
    }
  }
  if (feed instanceof HyperliquidFeed) {
    const map: Record<number, string> = { [M]: '1m', [3 * M]: '3m', [5 * M]: '5m', [15 * M]: '15m', [30 * M]: '30m', [H]: '1h', [2 * H]: '2h', [4 * H]: '4h', [8 * H]: '8h', [12 * H]: '12h', [D]: '1d', [TF_WEEK]: '1w', [TF_MONTH]: '1M' };
    return {
      intervals: Object.keys(map).map(Number),
      max: 5000,
      fetch: async (ms, n, s) => {
        const endTime = Date.now();
        const body = JSON.stringify({ type: 'candleSnapshot', req: { coin: feed.symbol, interval: code(map, ms), startTime: endTime - ms * n, endTime } });
        const r = await getJson<Array<{ t: number; o: string; h: string; l: string; c: string; v: string; n: number }>>('https://api.hyperliquid.xyz/info', s, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body,
        });
        return r.map((k) => ({ t: k.t, o: num(k.o), h: num(k.h), l: num(k.l), c: num(k.c), v: num(k.v), trades: k.n }));
      },
    };
  }
  if (feed instanceof BitstampFeed) {
    const secs = [60, 180, 300, 900, 1800, 3600, 7200, 14400, 21600, 43200, 86400];
    return {
      intervals: secs.map((x) => x * 1000),
      max: 1000,
      fetch: async (ms, n, s) =>
        (await getJson<{ data: { ohlc: Array<Record<string, string>> } }>(`https://www.bitstamp.net/api/v2/ohlc/${sym}/?step=${ms / 1000}&limit=${n}`, s)).data.ohlc.map((k) => ({
          t: num(k.timestamp) * 1000, o: num(k.open), h: num(k.high), l: num(k.low), c: num(k.close), v: num(k.volume),
        })),
      // Paging back: the `limit` candles ending at `end` (unix seconds, inclusive).
      older: async (ms, n, before, s) =>
        (await getJson<{ data: { ohlc: Array<Record<string, string>> } }>(`https://www.bitstamp.net/api/v2/ohlc/${sym}/?step=${ms / 1000}&limit=${Math.min(1000, n)}&end=${Math.floor((before - 1) / 1000)}`, s)).data.ohlc.map((k) => ({
          t: num(k.timestamp) * 1000, o: num(k.open), h: num(k.high), l: num(k.low), c: num(k.close), v: num(k.volume),
        })),
      olderMax: 1000,
    };
  }
  if (feed instanceof BitfinexFeed) {
    const map: Record<number, string> = { [M]: '1m', [5 * M]: '5m', [15 * M]: '15m', [30 * M]: '30m', [H]: '1h', [3 * H]: '3h', [6 * H]: '6h', [12 * H]: '12h', [D]: '1D', [TF_WEEK]: '1W', [TF_MONTH]: '1M' };
    return {
      intervals: Object.keys(map).map(Number),
      max: 10_000,
      // [MTS, OPEN, CLOSE, HIGH, LOW, VOLUME(base)] newest first. REST lacks CORS (publicFetch → desktop/dev proxy);
      // without either, the public socket's candle snapshot (~240 candles) is used.
      fetch: async (ms, n, s) => {
        const key = `trade:${code(map, ms)}:${feed.symbol}`;
        let rows: number[][];
        try {
          rows = await getJson<number[][]>(`https://api-pub.bitfinex.com/v2/candles/${encodeURIComponent(key)}/hist?limit=${n}&sort=-1`, s, undefined, publicFetch);
        } catch (e) {
          if (s.aborted) throw e;
          rows = await wsRequest<number[][]>(
            'wss://api-pub.bitfinex.com/ws/2',
            { event: 'subscribe', channel: 'candles', key },
            (m) => (Array.isArray(m) && Array.isArray(m[1]) && Array.isArray(m[1][0]) ? (m[1] as number[][]) : undefined),
            s,
          );
        }
        return parseBitfinexCandles(rows);
      },
    };
  }
  if (feed instanceof BitmexFeed) {
    const map: Record<number, string> = { [M]: '1m', [5 * M]: '5m', [H]: '1h', [D]: '1d' };
    return {
      intervals: Object.keys(map).map(Number),
      max: 1000,
      fetch: async (ms, n, s) =>
        parseBitmexBuckets(
          await getJson<Array<Record<string, unknown>>>(`https://www.bitmex.com/api/v1/trade/bucketed?binSize=${code(map, ms)}&partial=true&symbol=${sym}&count=${n}&reverse=true`, s, undefined, publicFetch),
          ms,
          feed.symbol,
        ),
    };
  }
  if (feed instanceof PhemexFeed) {
    const secs = [60, 300, 900, 1800, 3600, 14400, 86400];
    return {
      intervals: secs.map((x) => x * 1000),
      max: 1000,
      fetch: async (ms, n, s) => {
        const limit = [5, 10, 50, 100, 500, 1000].find((l) => l >= n) ?? 1000; // the only accepted limits
        try {
          const j = await getJson<{ code?: number; msg?: string; data?: { rows?: unknown[][] } }>(
            `https://api.phemex.com/exchange/public/md/v2/kline/last?symbol=${sym}&resolution=${ms / 1000}&limit=${limit}`,
            s,
            undefined,
            publicFetch,
          );
          if (j.code) throw new Error(`Phemex ${j.code} ${j.msg ?? ''}`);
          return parsePhemexKlines(j.data?.rows ?? []);
        } catch (e) {
          if (s.aborted) throw e;
          // No REST route (plain browser build): the kline_p subscription's snapshot (up to 300 candles).
          const rows = await wsRequest<unknown[][]>(
            'wss://ws.phemex.com',
            { id: 7, method: 'kline_p.subscribe', params: [feed.symbol, ms / 1000] },
            (m) => {
              const x = m as { kline_p?: unknown[][]; type?: string };
              return x.type === 'snapshot' && Array.isArray(x.kline_p) ? x.kline_p : undefined;
            },
            s,
          );
          return parsePhemexKlines(rows);
        }
      },
      // Paging back: kline/list over [from, to) in seconds (≤ 1000 rows), same row shape as kline/last.
      older: async (ms, n, before, s) => {
        const to = Math.floor((before - 1) / 1000);
        const from = to - Math.min(1000, n) * (ms / 1000);
        const j = await getJson<{ code?: number; msg?: string; data?: { rows?: unknown[][] } }>(
          `https://api.phemex.com/exchange/public/md/v2/kline/list?symbol=${sym}&resolution=${ms / 1000}&from=${from}&to=${to}&limit=1000`,
          s,
          undefined,
          publicFetch,
        );
        if (j.code) throw new Error(`Phemex ${j.code} ${j.msg ?? ''}`);
        return parsePhemexKlines(j.data?.rows ?? []).filter((k) => k.t < before);
      },
      olderMax: 1000,
    };
  }
  if (feed instanceof WhitebitFeed) {
    // 1 = 1-second candles (≥ 10 h back, verified 2026-11-10) for the seconds charts.
    const secs = [1, 60, 180, 300, 900, 1800, 3600, 7200, 14400, 21600, 43200, 86400];
    // REST lacks CORS; the public socket answers the same query (≤ ~1000 candles per request).
    const req = async (ms: number, n: number, end: number, s: AbortSignal) => {
      const rows = await wsRequest<unknown[][]>(
        'wss://api.whitebit.com/ws',
        { id: 7, method: 'candles_request', params: [feed.symbol, end - (ms / 1000) * Math.min(1000, n), end, ms / 1000] },
        (m) => ((m as { id?: number; result?: unknown }).id === 7 ? ((m as { result?: unknown[][] }).result ?? []) : undefined),
        s,
      );
      return parseWhitebitCandles(rows);
    };
    return {
      intervals: secs.map((x) => x * 1000),
      max: 1000,
      fetch: (ms, n, s) => req(ms, n, Math.floor(Date.now() / 1000), s),
      older: (ms, n, before, s) => req(ms, n, Math.floor(before / 1000) - 1, s),
    };
  }
  if (feed instanceof AlpacaIexFeed) {
    const k = feed as unknown as { key: string; secret: string };
    return {
      intervals: Object.keys(ALPACA_TF).map(Number),
      max: 10_000,
      // Regular hours only: ask for ~2.5× the bars (IEX bars run 04:00–20:00 ET, 16 h vs 6.5 h) and keep 09:30–16:00.
      fetch: async (ms, n, s) =>
        feed.rthOnly && ms < D ? (await alpacaBars(feed.symbol, ms, Math.min(10_000, Math.ceil(n * 2.5)), k.key, k.secret, s)).filter((b) => isUsRth(b.t)).slice(-n) : alpacaBars(feed.symbol, ms, n, k.key, k.secret, s),
    };
  }
  if (feed instanceof FinnhubFeed) {
    const token = (feed as unknown as { apiKey: string }).apiKey;
    return {
      intervals: Object.keys(FINNHUB_RES).map(Number),
      max: 5000,
      fetch: (ms, n, s) => finnhubCandles(feed.symbol, ms, n, token, s),
    };
  }
  if (feed instanceof WeltradeFeed) {
    // Bid candles, no volume: v = the candle's seconds (a tick-volume stand-in, as for Deriv) so VWAP / profiles still weight bars.
    const toC = (ms: number) => (b: { t: number; o: number; h: number; l: number; c: number }): Candle => ({ ...b, v: ms / 1000 });
    // `limit` is a time window (limit × interval), not a bar count: a window inside a weekend or holiday comes back
    // empty, so step further back — at most ~4 days (the longest market closure), then conclude there is no history.
    // Through the history cache (weltrade.ts): repeat requests come from memory, only new candles are fetched.
    // Each request is paced ~2 s apart (rate limit), so ask for a window wide enough to hold the candles wanted even
    // across a weekend: 1.5× the count for the first load (no top-up page needed), the full 2000 when paging back.
    const back = async (ms: number, n: number, before: number | undefined, s: AbortSignal): Promise<Candle[]> => {
      if (before === undefined) {
        const win = Math.min(2000, Math.max(n, Math.ceil(n * 1.5)));
        const bars = (await weltradeLatest(feed.symbol, ms, win, s)).slice(-n);
        prefetchWeltrade(feed.symbol, ms);
        if (bars.length) return bars.map(toC(ms));
        before = Date.now() + ms;
      }
      let to = before;
      const steps = 1 + Math.min(4, Math.ceil((4 * 86_400_000) / (2000 * ms)));
      for (let k = 0; k < steps; k++) {
        const bars = (await weltradeOlder(feed.symbol, ms, 2000, to, s)).slice(-n);
        if (bars.length) return bars.map(toC(ms));
        to -= 2000 * ms;
      }
      return [];
    };
    return {
      intervals: Object.keys(WELTRADE_RES).map(Number),
      max: 2000,
      olderMax: 2000,
      quickFirst: true,
      fetch: (ms, n, s) => back(ms, n, undefined, s),
      older: (ms, n, before, s) => back(ms, n, before, s),
    };
  }
  if (feed instanceof DerivFeed) {
    const secs = [60, 120, 180, 300, 600, 900, 1800, 3600, 7200, 14400, 28800, 86400];
    return {
      intervals: secs.map((x) => x * 1000),
      max: 5000,
      fetch: (ms, n, s) => derivCandles(feed.symbol, ms / 1000, n, s),
    };
  }
  return undefined;
}

/** Bitfinex candles [MTS, OPEN, CLOSE, HIGH, LOW, VOLUME] (note: close before high/low). */
export function parseBitfinexCandles(rows: unknown[][]): Candle[] {
  return rows.map((k) => ({ t: num(k[0]), o: num(k[1]), c: num(k[2]), h: num(k[3]), l: num(k[4]), v: num(k[5]) }));
}

/**
 * BitMEX /trade/bucketed rows. `timestamp` is the bucket CLOSE time → open = timestamp − bin. Volume: `homeNotional`
 * (base units, as the live feed) or contracts converted like the feed when absent.
 */
export function parseBitmexBuckets(rows: Array<Record<string, unknown>>, binMs: number, symbol: string): Candle[] {
  return rows.map((k) => {
    const c = num(k.close);
    const home = k.homeNotional;
    return {
      t: Date.parse(String(k.timestamp)) - binMs,
      o: num(k.open),
      h: num(k.high),
      l: num(k.low),
      c,
      v: home === undefined || home === null ? bitmexToBase(num(k.volume), num(k.vwap ?? c), undefined, symbol) : num(home),
      trades: k.trades === undefined ? undefined : num(k.trades),
    };
  });
}

/** Phemex hedged-contract klines [ts(s), interval, lastCloseRp, openRp, highRp, lowRp, closeRp, volumeRq(base), turnoverRv, …]. */
export function parsePhemexKlines(rows: unknown[][]): Candle[] {
  return rows.map((k) => ({ t: num(k[0]) * 1000, o: num(k[3]), h: num(k[4]), l: num(k[5]), c: num(k[6]), v: num(k[7]) }));
}

/** WhiteBIT candles [time(s), open, CLOSE, high, low, volume(base), deal(quote), market]. */
export function parseWhitebitCandles(rows: unknown[][]): Candle[] {
  return rows.map((k) => ({ t: num(k[0]) * 1000, o: num(k[1]), c: num(k[2]), h: num(k[3]), l: num(k[4]), v: num(k[5]) }));
}

/**
 * Sends one JSON request on a fresh WebSocket and resolves with the first reply `pick` accepts.
 * Used where a venue's REST API lacks CORS headers or only offers history over its socket API.
 */
export function wsRequest<T>(url: string, payload: unknown, pick: (msg: unknown) => T | undefined, signal: AbortSignal): Promise<T> {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(url);
    const done = (fn: () => void) => {
      clearTimeout(timer);
      signal.removeEventListener('abort', onAbort);
      try {
        ws.close();
      } catch {
        /* already closed */
      }
      fn();
    };
    const onAbort = () => done(() => reject(new Error('aborted')));
    // Generous: on slow (mobile) links the socket handshake alone can take several seconds.
    const timer = setTimeout(() => done(() => reject(new Error('timeout'))), 20_000);
    signal.addEventListener('abort', onAbort);
    ws.onopen = () => ws.send(JSON.stringify(payload));
    ws.onerror = () => done(() => reject(new Error('socket error')));
    ws.onmessage = (e) => {
      let m: { error?: { message?: string } };
      try {
        m = JSON.parse(String(e.data)) as { error?: { message?: string } };
      } catch {
        return; // non-JSON frame (plain-text pong / banner) — keep waiting for the reply
      }
      if (!m || typeof m !== 'object') return;
      if (m.error) return done(() => reject(new Error(m.error!.message ?? 'request failed')));
      const v = pick(m);
      if (v !== undefined) done(() => resolve(v));
    };
  });
}

/** Deriv candles on the public gateway (separate socket from the live tick stream). */
async function derivCandles(symbol: string, granularity: number, count: number, signal: AbortSignal): Promise<Candle[]> {
  type C = { epoch: number; open: number; high: number; low: number; close: number };
  const candles = await wsRequest<C[]>(
    DERIV_PUBLIC_WS,
    { ticks_history: symbol, style: 'candles', granularity, count, end: 'latest', adjust_start_time: 1 },
    (m) => ((m as { msg_type?: string }).msg_type === 'candles' ? (m as { candles?: C[] }).candles ?? [] : undefined),
    signal,
  );
  // Deriv has no volume: the live feed counts one unit per tick (~1 tick/s), so approximate that.
  return candles.map((k) => ({ t: k.epoch * 1000, o: num(k.open), h: num(k.high), l: num(k.low), c: num(k.close), v: granularity }));
}

/**
 * Merges native candles into `tfMs` buckets (open of first, close of last). Input must be ascending.
 * 1W / 1M: calendar buckets (Monday / 1st, 00:00 UTC), each candle placed by its midpoint (`nativeMs` / 2 after its
 * open), so daily candles in broker time (MT5 at UTC+2/+3) or a venue's Sunday-start weekly candle still land in
 * the right week / month.
 */
export function resample(candles: Candle[], tfMs: number, nativeMs = 0): Candle[] {
  const out: Candle[] = [];
  const cal = isCalendarTf(tfMs);
  const mid = cal ? Math.max(0, Math.min(nativeMs, tfMs)) / 2 : 0;
  for (const k of candles) {
    const t = cal ? tfBucketStart(k.t + mid, tfMs) : Math.floor(k.t / tfMs) * tfMs;
    const last = out[out.length - 1];
    if (last && last.t === t) {
      last.h = Math.max(last.h, k.h);
      last.l = Math.min(last.l, k.l);
      last.c = k.c;
      last.v += k.v;
      last.buy = last.buy !== undefined && k.buy !== undefined ? last.buy + k.buy : undefined;
      if (last.trades !== undefined && k.trades !== undefined) last.trades += k.trades;
    } else out.push({ ...k, t });
  }
  return out;
}

/** Most price levels one approximate (candle-built) footprint bar gets. */
export const MAX_APPROX_LEVELS = 120;

/** Approximate footprint bar from one candle (see module comment). */
export function candleToBar(k: Candle, grid: PriceGrid, maxLevels = MAX_APPROX_LEVELS): FootprintBar {
  const lo = grid.row(k.l);
  const hi = grid.row(k.h);
  const n = Math.max(1, hi - lo + 1);
  const range = k.h - k.l;
  const buyShare =
    k.buy !== undefined && k.v > 0 ? Math.min(1, Math.max(0, k.buy / k.v)) : range > 0 ? 0.5 + 0.25 * ((k.c - k.o) / range) : 0.5;
  // At most MAX_APPROX_LEVELS rows per bar: a candle spanning more rows (tiny tick vs. a wide range, e.g. an MT5
  // index with a 0.001 tick) spreads its volume over evenly spaced rows instead of one entry per row — one entry
  // per row made millions of cells and froze the app.
  const stride = Math.ceil(n / Math.max(1, maxLevels));
  const m = Math.ceil(n / stride);
  const per = k.v / m;
  const levels = new Map<number, { bid: number; ask: number }>();
  for (let r = lo; r <= hi; r += stride) levels.set(r, { bid: per * (1 - buyShare), ask: per * buyShare });
  const delta = k.v * (2 * buyShare - 1);
  return {
    start: k.t,
    open: k.o,
    high: k.h,
    low: k.l,
    close: k.c,
    volume: k.v,
    delta,
    maxDelta: Math.max(0, delta),
    minDelta: Math.min(0, delta),
    trades: k.trades ?? 0,
    levels,
    approx: true,
  };
}

/** True if this feed has a candle-history source. */
/** True when the feed's candle source pages older candles (else one request is all it gives). */
export function hasOlderPages(feed: MarketFeed): boolean {
  return !!sourceFor(feed)?.older;
}

export function hasHistory(feed: MarketFeed): boolean {
  return sourceFor(feed) !== undefined;
}

/** The chart's first history load should not wait for older pages (they follow in the background). */
export function historyQuickFirst(feed: MarketFeed): boolean {
  return sourceFor(feed)?.quickFirst === true;
}

/**
 * Fetches about `bars` candles of `tfMs` ending now, as approximate footprint bars (ascending).
 * Uses the largest native interval that divides the timeframe, resampling when needed.
 * Returns [] when the feed has no history source or the timeframe cannot be built from the venue's intervals.
 */
export async function fetchHistoryBars(
  feed: MarketFeed,
  tfMs: number,
  grid: PriceGrid,
  bars = 400,
  signal = new AbortController().signal,
  /** Stop paging older candles after this long and return what is in (the chart waits for this call). */
  pageBudgetMs = 8000,
): Promise<FootprintBar[]> {
  const src = sourceFor(feed);
  if (!src) return [];
  const native = nativeFor(src, tfMs);
  if (!native) return [];
  const want = Math.max(1, Math.ceil((bars * tfMs) / native));
  const count = Math.min(src.max, want);
  const raw = (await withRetry(() => src.fetch(native, count, signal), signal)).filter(okCandle);
  raw.sort((a, b) => a.t - b.t);
  if (raw.length) raw.unshift(...(await pageOlder(src, native, raw[0].t, want - raw.length, signal, Date.now() + pageBudgetMs)));
  return toBars(raw, native, tfMs, grid);
}

/**
 * About `bars` candles of `tfMs` that open before `beforeTs` (aligned to tfMs), oldest first — used to extend a
 * chart backwards in the background (seconds charts from 1-second candles: OKX pages 100 at a time). [] when the
 * venue has no older pages for this timeframe.
 */
export async function fetchHistoryBarsBefore(feed: MarketFeed, tfMs: number, grid: PriceGrid, beforeTs: number, bars: number, signal: AbortSignal, budgetMs = 30_000, maxLevels = MAX_APPROX_LEVELS): Promise<FootprintBar[]> {
  const src = sourceFor(feed);
  const native = src && nativeFor(src, tfMs);
  if (!src || !native || !src.older) return [];
  const raw = await pageOlder(src, native, beforeTs, Math.ceil((bars * tfMs) / native), signal, Date.now() + budgetMs);
  const out = toBars(raw, native, tfMs, grid, maxLevels).filter((b) => b.start < beforeTs);
  // Resampled: the oldest bucket may hold only part of its candles — drop it rather than show a cut bar.
  return native !== tfMs && out.length > 1 ? out.slice(1) : out;
}

const okCandle = (k: Candle) => Number.isFinite(k.t) && Number.isFinite(k.c) && k.h >= k.l && k.v >= 0;

/**
 * The venue interval to build `tfMs` from: the largest native interval that divides it. 1W / 1M: the venue's own
 * weekly / monthly candle when it has one, else the largest interval that divides a day (daily candles).
 */
export function nativeFor(src: Pick<Source, 'intervals'>, tfMs: number): number | undefined {
  const desc = [...src.intervals].sort((a, b) => b - a);
  if (isCalendarTf(tfMs)) return desc.includes(tfMs) ? tfMs : desc.find((iv) => iv <= D && D % iv === 0);
  return desc.find((iv) => iv <= tfMs && tfMs % iv === 0 && !isCalendarTf(iv));
}

function toBars(raw: Candle[], native: number, tfMs: number, grid: PriceGrid, maxLevels = MAX_APPROX_LEVELS): FootprintBar[] {
  // Calendar candles are always re-bucketed: the bar starts on Monday / the 1st UTC whatever the venue's anchor.
  const candles = native === tfMs && !isCalendarTf(tfMs) ? raw : resample(raw, tfMs, native);
  return candles.map((k) => candleToBar(k, grid, maxLevels));
}

/**
 * Venues capping one request below the bars wanted: up to `want` candles older than `before`, oldest first
 * (seconds charts built from 1-second candles need up to 36 000 of them for 1200 × 30 s), until `deadline`.
 */
async function pageOlder(src: Source, native: number, before: number, want: number, signal: AbortSignal, deadline: number): Promise<Candle[]> {
  const older = src.older;
  if (!older || !(want > 0)) return [];
  const byT = new Map<number, Candle>();
  // Each page = the `per` candles older than its top, so PAGE_PARALLEL pages with tops one page-span apart are
  // independent and together cover a contiguous span (a sparse venue page simply reaches further back).
  const per = Math.min(src.olderMax ?? src.max, want);
  const span = per * native;
  let top = before;
  for (let batch = 0; byT.size < want && batch < 100 && Date.now() < deadline && !signal.aborted; batch++) {
    const n = Math.min(PAGE_PARALLEL, Math.ceil((want - byT.size) / per));
    const pages = await Promise.all(
      Array.from({ length: n }, (_, i) => {
        const t = top - i * span;
        // A page that still fails after retries ends the paging but keeps the pages above it (and the caller's first page).
        return withRetry(() => older(native, per, t, signal), signal).then(
          (r) => r.filter((k) => okCandle(k) && k.t < t),
          (e) => {
            if (signal.aborted) throw e;
            return undefined;
          },
        );
      }),
    );
    // Keep pages only while they join up: a page that returned fewer candles than asked (OKX history pages hold
    // 100, not 300) leaves a hole before the next page's top — drop the later pages and go on from where it ends.
    let next = top;
    let ended = false;
    for (let i = 0; i < pages.length; i++) {
      const p = pages[i];
      if (!p?.length) {
        ended = true; // the venue has nothing older (or the page failed)
        break;
      }
      const low = p.reduce((m, k) => Math.min(m, k.t), Infinity);
      if (i > 0 && p.reduce((m, k) => Math.max(m, k.t), -Infinity) < next - native) break; // not joined to the page above
      for (const k of p) byT.set(k.t, k);
      next = low;
    }
    if (ended || next >= top) break;
    top = next;
  }
  return [...byT.values()].sort((a, b) => a.t - b.t).slice(-want);
}

/** Older candle pages requested at once (OKX allows 20 history requests / 2 s). */
const PAGE_PARALLEL = 4;

/** Up to 3 attempts with a short back-off (venues occasionally drop a request or rate-limit a burst). */
async function withRetry<T>(f: () => Promise<T>, signal: AbortSignal, attempts = 3): Promise<T> {
  let last: unknown;
  for (let i = 0; i < attempts; i++) {
    if (signal.aborted) break;
    try {
      return await f();
    } catch (e) {
      last = e;
      if (signal.aborted) break;
      await new Promise((r) => setTimeout(r, 700 * (i + 1)));
    }
  }
  throw last instanceof Error ? last : new Error(String(last ?? 'history request failed'));
}
