import { FeedBase } from './feed';
import type { Candle } from './history';
import type { SymbolInfo } from './symbols';

/**
 * Extra crypto venues through CCXT (MIT, github.com/ccxt/ccxt), run in the desktop app's main process
 * (electron/ccxtFeeds.cjs) because CCXT's REST calls are CORS-blocked in a page. Each venue was checked live for a
 * real taker side on every public trade plus WebSocket trades and order book (docs/research/CCXT_Exchange_Evaluation.md).
 * Symbols are CCXT unified symbols: BTC/USDT:USDT = USDT-margined perpetual, BTC/KRW = spot; BTCUSDT also resolves.
 */
export interface CcxtVenue {
  kind: string;
  id: string;
  label: string;
  symbol: string;
  /** Forex venue (fiat currency pairs): pip row sizes, not grouped with crypto. */
  fx?: boolean;
}

export const CCXT_VENUES: CcxtVenue[] = [
  { kind: 'cx-gate', id: 'gate', label: 'Gate', symbol: 'BTC/USDT:USDT' },
  { kind: 'cx-mexc', id: 'mexc', label: 'MEXC', symbol: 'BTC/USDT:USDT' },
  { kind: 'cx-htx', id: 'htx', label: 'HTX', symbol: 'BTC/USDT:USDT' },
  { kind: 'cx-kucoin', id: 'kucoin', label: 'KuCoin', symbol: 'BTC/USDT' },
  { kind: 'cx-kucoinfutures', id: 'kucoinfutures', label: 'KuCoin Futures', symbol: 'BTC/USDT:USDT' },
  { kind: 'cx-cryptocom', id: 'cryptocom', label: 'Crypto.com', symbol: 'BTC/USD:USD' },
  { kind: 'cx-bingx', id: 'bingx', label: 'BingX', symbol: 'BTC/USDT:USDT' },
  { kind: 'cx-dydx', id: 'dydx', label: 'dYdX', symbol: 'BTC/USDC:USDC' },
  { kind: 'cx-lighter', id: 'lighter', label: 'Lighter', symbol: 'BTC/USDC:USDC' },
  { kind: 'cx-aster', id: 'aster', label: 'Aster', symbol: 'BTC/USDT:USDT' },
  { kind: 'cx-apex', id: 'apex', label: 'ApeX', symbol: 'BTC/USDT:USDT' },
  { kind: 'cx-backpack', id: 'backpack', label: 'Backpack', symbol: 'BTC/USDC:USDC' },
  { kind: 'cx-upbit', id: 'upbit', label: 'Upbit (KRW)', symbol: 'BTC/KRW' },
  { kind: 'cx-bithumb', id: 'bithumb', label: 'Bithumb (KRW)', symbol: 'BTC/KRW' },
  { kind: 'cx-coinone', id: 'coinone', label: 'Coinone (KRW)', symbol: 'BTC/KRW' },
  { kind: 'cx-coincheck', id: 'coincheck', label: 'Coincheck (JPY)', symbol: 'BTC/JPY' },
  { kind: 'cx-bitvavo', id: 'bitvavo', label: 'Bitvavo (EUR)', symbol: 'BTC/EUR' },
  { kind: 'cx-gemini', id: 'gemini', label: 'Gemini (USD)', symbol: 'BTC/USD' },
  { kind: 'cx-kraken', id: 'kraken', label: 'Kraken FX', symbol: 'EUR/USD', fx: true },
];

const BY_KIND = new Map(CCXT_VENUES.map((v) => [v.kind, v]));
export const isCcxtKind = (kind: string): boolean => BY_KIND.has(kind);
export const ccxtVenue = (kind: string): CcxtVenue | undefined => BY_KIND.get(kind);

type Wire =
  | { sid: string; k: 'trades'; t: Array<[number, number, number, number]> }
  | { sid: string; k: 'book'; ts: number; bids: Array<[number, number]>; asks: Array<[number, number]> }
  | { sid: string; k: 'market'; symbol: string; tick?: number; spot?: boolean }
  | { sid: string; k: 'status'; s: 'live' | 'reconnecting' | 'error'; d?: string };

interface CcxtApi {
  start(req: { sid: string; exchange: string; symbol: string }): Promise<{ ok?: boolean; error?: string }>;
  stop(req: { sid: string }): Promise<unknown>;
  symbols(req: { exchange: string }): Promise<{ symbols?: SymbolInfo[]; error?: string }>;
  ohlcv(req: { exchange: string; symbol: string; tfMs: number; limit: number }): Promise<{ candles?: Candle[]; error?: string }>;
  trades(req: { exchange: string; symbol: string; since: number; maxTrades: number; deadlineMs: number }): Promise<{ trades?: Array<[number, number, number, number, string]>; error?: string }>;
  onData(cb: (p: Wire) => void): () => void;
}

const api = (): CcxtApi | undefined => (typeof window !== 'undefined' ? (window as unknown as { trademaxDesktop?: { ccxt?: CcxtApi } }).trademaxDesktop?.ccxt : undefined);

/** Quote-currency scale for the row size before the symbol list (with prices) has loaded. */
export function ccxtQuoteScale(symbol: string): number {
  const quote = /\/([A-Z0-9]+)/.exec(symbol)?.[1] ?? '';
  return quote === 'KRW' ? 1400 : quote === 'JPY' ? 150 : 1;
}

const FIAT = new Set(['USD', 'EUR', 'GBP', 'JPY', 'CHF', 'CAD', 'AUD', 'NZD', 'SGD', 'HKD', 'MXN', 'BRL', 'ZAR', 'TRY', 'PLN', 'SEK', 'NOK', 'DKK']);

/** Footprint row for a fiat/fiat pair: one pip (0.01 for JPY quotes, 0.0001 otherwise); undefined for other symbols. */
export function ccxtFxRow(symbol: string): number | undefined {
  const m = /^([A-Z]{3})\/([A-Z]{3})$/.exec(symbol);
  if (!m || !FIAT.has(m[1]) || !FIAT.has(m[2])) return undefined;
  return m[2] === 'JPY' ? 0.01 : 0.0001;
}

let seq = 0;

export class CcxtFeed extends FeedBase {
  readonly name: string;
  readonly hasDepth = true;
  private readonly venue: CcxtVenue;
  private sid = '';
  private off?: () => void;

  constructor(
    kind: string,
    readonly symbol: string,
    readonly rowSizeHint: number,
  ) {
    super();
    const v = ccxtVenue(kind);
    if (!v) throw new Error(`not a CCXT venue: ${kind}`);
    this.venue = v;
    this.name = `${v.label} · CCXT`;
  }

  get exchange(): string {
    return this.venue.id;
  }

  start(): void {
    const a = api();
    if (!a) return this.emitStatus('error', `${this.venue.label} needs the TradeMax desktop app (CCXT runs in its main process)`);
    this.stop();
    const sid = (this.sid = `cx${++seq}-${Date.now()}`);
    this.emitStatus('connecting', `${this.venue.label} via CCXT`);
    this.off = a.onData((p) => {
      if (p.sid !== sid) return;
      if (p.k === 'trades') for (const [ts, price, size, side] of p.t) this.emitTrade({ ts, price, size, side: side > 0 ? 'buy' : 'sell' });
      else if (p.k === 'book') this.emitBook({ ts: p.ts, bids: p.bids, asks: p.asks });
      else if (p.k === 'status') this.emitStatus(p.s, p.d);
    });
    void a.start({ sid, exchange: this.venue.id, symbol: this.symbol }).then(
      (r) => {
        if (r.error && this.sid === sid) this.emitStatus('error', r.error);
      },
      (e) => {
        // IPC failure (main process gone / handler threw): report it instead of staying "connecting".
        if (this.sid === sid) this.emitStatus('error', `${this.venue.label}: ${e instanceof Error ? e.message : String(e)}`);
      },
    );
  }

  stop(): void {
    this.off?.();
    this.off = undefined;
    if (!this.sid) return;
    void api()?.stop({ sid: this.sid });
    this.sid = '';
    this.emitStatus('stopped');
  }
}

export async function ccxtSymbols(kind: string): Promise<SymbolInfo[]> {
  const a = api();
  const v = ccxtVenue(kind);
  if (!a || !v) throw new Error('CCXT venues need the TradeMax desktop app');
  const r = await a.symbols({ exchange: v.id });
  if (r.error || !r.symbols) throw new Error(r.error ?? 'no symbols');
  return r.symbols;
}

export async function ccxtCandles(feed: CcxtFeed, tfMs: number, limit: number, signal: AbortSignal): Promise<Candle[]> {
  const a = api();
  if (!a) throw new Error('CCXT venues need the TradeMax desktop app');
  const r = await a.ohlcv({ exchange: feed.exchange, symbol: feed.symbol, tfMs, limit });
  if (signal.aborted) throw new Error('aborted');
  if (r.error || !r.candles) throw new Error(r.error ?? 'no candles');
  return r.candles;
}

/** True when the desktop app can backfill this CCXT venue's recent real trades. */
export const ccxtHasTrades = (): boolean => !!api();

/** Recent real trades of a CCXT venue (oldest first, contiguous to now) as [ts, price, size, ±1, id]. */
export async function ccxtRecentTrades(feed: CcxtFeed, since: number, maxTrades: number, deadlineMs: number): Promise<Array<[number, number, number, number, string]>> {
  const a = api();
  if (!a) return [];
  const r = await a.trades({ exchange: feed.exchange, symbol: feed.symbol, since, maxTrades, deadlineMs });
  if (r.error) throw new Error(r.error);
  return r.trades ?? [];
}
