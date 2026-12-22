import type { Trade } from '../core/types';
import type { Candle } from './history';
import { isCalendarTf, TF_WEEK } from '../core/timeframes';

/**
 * MetaTrader 5 data API (bridge v3). TradeMax asks the TradeMaxBridge EA for real MT5 data over the same local link
 * the live feed uses (127.0.0.1:8766, forwarded by the desktop main process):
 *   {t:'symbols', id}                                  → symbols-res  rows [name, description, digits, point,
 *                                                          tickSize, tickValue, contractSize, quote, base, profit, path, bid]
 *   {t:'rates', id, symbol, tf:<s>, from?, to?, max?}  → rates-res    rows [t, o, h, l, c, v]   (open time, UTC ms)
 *   {t:'ticks', id, symbol, from?, to?, max?}          → ticks-res    rows [ts, price, size, dir(1 buy | -1 sell)]
 *   {t:'subscribe' | 'unsubscribe', symbols:'A,B'}     → live trade / book messages tagged with "sym"
 *   {t:'spec', id, symbol}                             → spec-res     one Mt5Spec: bid / ask, swap, margin, stop-out and
 *                                                          your average commission per lot from the account's own deals
 * Replies come in chunks with the request id; the last one has done:true (or an error). Everything here is
 * read-only: it never places, changes or cancels an order.
 */

export interface Mt5Symbol {
  symbol: string;
  description: string;
  digits: number;
  point: number;
  tickSize: number;
  tickValue: number;
  contractSize: number;
  /** Forex / CFD symbol without exchange prints: the EA streams bid changes as 1-unit quote ticks. */
  quote: boolean;
  base: string;
  profit: string;
  /** Market Watch folder path ("Forex\\Majors\\EURUSD"). */
  path: string;
  bid?: number;
}

interface DataApi {
  onMt5(cb: (line: string) => void): () => void;
  mt5Send?(line: string): Promise<boolean>;
  mt5Status?(): Promise<{ active?: { hello?: string } }>;
}

/** Trading conditions of one symbol on the connected MT5 account (EA "spec", read-only). Money is in `currency`. */
export interface Mt5Spec {
  symbol: string;
  ts: number;
  bid: number;
  ask: number;
  digits: number;
  point: number;
  tickSize: number;
  tickValue: number;
  contractSize: number;
  volMin: number;
  volStep: number;
  volMax: number;
  swapLong: number;
  swapShort: number;
  swapMode: number;
  /** Weekday (0 = Sunday) the swap is charged three times. */
  swap3Day: number;
  /** One lot, one night, in the deposit currency (negative = you pay). */
  swapLongMoney: number;
  swapShortMoney: number;
  /** Margin of one lot. */
  marginBuy: number;
  marginSell: number;
  /** Commission per lot per side from your own deals on this symbol (null = no deals in the last 180 days). */
  commPerLotSide: number | null;
  commDeals: number;
  leverage: number;
  soCall: number;
  soStop: number;
  soMode: 'percent' | 'money';
  currency: string;
  balance: number;
  equity: number;
  server: string;
  company: string;
  login: string;
  demo: boolean;
}

/** One spec-res row → Mt5Spec (undefined when the quote is missing). */
export function parseMt5Spec(r: unknown): Mt5Spec | undefined {
  const o = r as Record<string, unknown>;
  const n = (k: string) => Number(o?.[k]);
  if (!o || typeof o.symbol !== 'string' || !(n('bid') > 0) || !(n('ask') > 0)) return undefined;
  const c = o.commPerLotSide;
  return {
    symbol: o.symbol, ts: n('ts'), bid: n('bid'), ask: n('ask'), digits: n('digits'), point: n('point'), tickSize: n('tickSize'), tickValue: n('tickValue'), contractSize: n('contractSize'),
    volMin: n('volMin'), volStep: n('volStep'), volMax: n('volMax'), swapLong: n('swapLong'), swapShort: n('swapShort'), swapMode: n('swapMode'), swap3Day: n('swap3Day'),
    swapLongMoney: n('swapLongMoney'), swapShortMoney: n('swapShortMoney'), marginBuy: n('marginBuy'), marginSell: n('marginSell'),
    commPerLotSide: c === null || c === undefined || !Number.isFinite(Number(c)) ? null : Number(c), commDeals: n('commDeals') || 0,
    leverage: n('leverage'), soCall: n('soCall'), soStop: n('soStop'), soMode: o.soMode === 'money' ? 'money' : 'percent', currency: String(o.currency ?? ''),
    balance: n('balance'), equity: n('equity'), server: String(o.server ?? ''), company: String(o.company ?? ''), login: String(o.login ?? ''), demo: o.demo === true,
  };
}

export class Mt5DataError extends Error {}

export const MT5_REINSTALL =
  'Your MT5 bridge EA is an older version without the data API — reinstall it: Tools → Bridges → MetaTrader 5 → Reinstall + compile, then re-attach TradeMaxBridge to a chart.';

/** Candle lengths the EA can serve natively (MT5 timeframes), ms. */
export const MT5_INTERVALS_MS = [1, 2, 3, 4, 5, 6, 10, 12, 15, 20, 30, 60, 120, 180, 240, 360, 480, 720, 1440, 10080].map((m) => m * 60_000);

/**
 * Candle request for a chart timeframe: the largest native MT5 timeframe that divides it (M1 for second / tick
 * charts) and enough candles for about `bars` chart bars (500 … 20,000).
 */
export function mt5HistoryPlan(chartTfMs: number, bars = 1500): { tfMs: number; count: number } {
  // 1W: MT5's own W1 (re-bucketed to Monday UTC by its midpoint); 1M: D1 candles merged into calendar months.
  const native = isCalendarTf(chartTfMs)
    ? chartTfMs === TF_WEEK ? TF_WEEK : 1440 * 60_000
    : [...MT5_INTERVALS_MS].reverse().find((iv) => iv <= chartTfMs && chartTfMs % iv === 0) ?? 60_000;
  const count = Math.max(500, Math.min(20_000, Math.ceil((bars * Math.max(chartTfMs, 60_000)) / native)));
  return { tfMs: native, count };
}

const isNum = (x: unknown): x is number => typeof x === 'number' && Number.isFinite(x);
const str = (x: unknown) => (typeof x === 'string' ? x : '');

export function parseMt5Symbol(r: unknown): Mt5Symbol | undefined {
  if (!Array.isArray(r) || typeof r[0] !== 'string' || !r[0]) return undefined;
  const point = isNum(r[3]) && r[3] > 0 ? r[3] : 0;
  const tickSize = isNum(r[4]) && r[4] > 0 ? r[4] : point;
  return {
    symbol: r[0],
    description: str(r[1]),
    digits: isNum(r[2]) ? r[2] : 0,
    point,
    tickSize,
    tickValue: isNum(r[5]) ? r[5] : 0,
    contractSize: isNum(r[6]) ? r[6] : 0,
    quote: r[7] === true,
    base: str(r[8]),
    profit: str(r[9]),
    path: str(r[10]),
    bid: isNum(r[11]) && r[11] > 0 ? r[11] : undefined,
  };
}

export function parseMt5Candle(r: unknown): Candle | undefined {
  if (!Array.isArray(r)) return undefined;
  const [t, o, h, l, c, v] = r;
  if (![t, o, h, l, c, v].every(isNum) || h < l || v < 0) return undefined;
  return { t, o, h, l, c, v };
}

export function parseMt5Tick(r: unknown): Trade | undefined {
  if (!Array.isArray(r)) return undefined;
  const [ts, p, s, dir] = r;
  if (!isNum(ts) || !isNum(p) || p <= 0 || !isNum(s) || s <= 0) return undefined;
  return { ts, price: p, size: s, side: dir === -1 ? 'sell' : 'buy' };
}

/** Bridge version announced by an EA hello line (0 = none / unreadable). */
export function helloVersion(line: string | undefined): number {
  if (!line) return 0;
  try {
    const h = JSON.parse(line) as { t?: unknown; v?: unknown };
    return h.t === 'hello' && isNum(h.v) ? h.v : 2;
  } catch {
    return 0;
  }
}

interface Pending {
  rows: unknown[];
  meta: Record<string, unknown>;
  resolve(r: { rows: unknown[]; meta: Record<string, unknown> }): void;
  reject(e: Error): void;
  timer: ReturnType<typeof setTimeout>;
  idleMs: number;
}

/** Request / reply client over the MT5 bridge link (one per window). */
export class Mt5DataClient {
  private seq = 0;
  private readonly pending = new Map<string, Pending>();
  private off?: () => void;
  /** Version of the last EA hello seen (live lines or the listener status). */
  version = 0;
  private readonly prefix = `r${Math.random().toString(36).slice(2, 8)}`;

  constructor(
    private readonly api: DataApi,
    private readonly opts: { idleTimeoutMs?: number } = {},
  ) {}

  private listen(): void {
    if (this.off) return;
    this.off = this.api.onMt5((line) => this.onLine(line));
  }

  /** Feeds one bridge line in (exposed for tests; normally the api subscription calls it). */
  onLine(line: string): void {
    if (line.startsWith('{"t":"hello"')) {
      this.version = helloVersion(line);
      return;
    }
    if (!line.includes('-res"')) return;
    let m: Record<string, unknown>;
    try {
      m = JSON.parse(line) as Record<string, unknown>;
    } catch {
      return;
    }
    const p = typeof m.id === 'string' ? this.pending.get(m.id) : undefined;
    if (!p) return; // another window's request (bridge lines go to every window)
    if (Array.isArray(m.d)) for (const r of m.d) p.rows.push(r);
    for (const k of ['tf', 'mode']) if (m[k] !== undefined) p.meta[k] = m[k];
    if (typeof m.error === 'string' && m.error) return this.finish(m.id as string, new Mt5DataError(m.error));
    if (m.done === true) return this.finish(m.id as string);
    this.arm(m.id as string);
  }

  private arm(id: string): void {
    const p = this.pending.get(id);
    if (!p) return;
    clearTimeout(p.timer);
    p.timer = setTimeout(() => this.finish(id, new Mt5DataError(`MT5 did not answer within ${Math.round(p.idleMs / 1000)} s (history still downloading, or the EA was removed)`)), p.idleMs);
  }

  private finish(id: string, err?: Error): void {
    const p = this.pending.get(id);
    if (!p) return;
    clearTimeout(p.timer);
    this.pending.delete(id);
    if (err) p.reject(err);
    else p.resolve({ rows: p.rows, meta: p.meta });
  }

  /** Throws unless a v3+ EA is connected. */
  async ready(): Promise<void> {
    this.listen();
    const st = await this.api.mt5Status?.();
    if (!st?.active) throw new Mt5DataError('MetaTrader 5 is not connected — attach TradeMaxBridge to any MT5 chart (Tools → Bridges → MetaTrader 5).');
    const v = helloVersion(st.active.hello) || this.version;
    if (v) this.version = v;
    if (this.version < 3) throw new Mt5DataError(MT5_REINSTALL);
  }

  async request(t: 'symbols' | 'rates' | 'ticks' | 'spec', params: Record<string, string | number> = {}, idleMs = this.opts.idleTimeoutMs ?? 25_000): Promise<{ rows: unknown[]; meta: Record<string, unknown> }> {
    await this.ready();
    const id = `${this.prefix}${++this.seq}`;
    const line = JSON.stringify({ t, id, ...params });
    return new Promise((resolve, reject) => {
      this.pending.set(id, { rows: [], meta: {}, resolve, reject, timer: setTimeout(() => undefined, 0), idleMs });
      this.arm(id);
      void (this.api.mt5Send?.(line) ?? Promise.resolve(false)).then(
        (ok) => {
          if (!ok) this.finish(id, new Mt5DataError('could not send the request to the MT5 EA'));
        },
        (e) => this.finish(id, new Mt5DataError(String((e as Error)?.message ?? e))),
      );
    });
  }

  async symbols(): Promise<Mt5Symbol[]> {
    const { rows } = await this.request('symbols');
    const out: Mt5Symbol[] = [];
    for (const r of rows) {
      const s = parseMt5Symbol(r);
      if (s) out.push(s);
    }
    rememberSymbols(out);
    return out;
  }

  /** Candles of `tfMs` (a native MT5 timeframe), ascending, newest `max` of the range. */
  async rates(symbol: string, tfMs: number, o: { from?: number; to?: number; max?: number; idleMs?: number } = {}): Promise<Candle[]> {
    if (!MT5_INTERVALS_MS.includes(tfMs)) throw new Mt5DataError(`MT5 has no ${tfMs / 60_000}-minute candles`);
    const p: Record<string, string | number> = { symbol, tf: tfMs / 1000, max: Math.max(1, Math.min(20_000, Math.round(o.max ?? 5000))) };
    if (o.from) p.from = Math.round(o.from);
    if (o.to) p.to = Math.round(o.to);
    const { rows } = await this.request('rates', p, o.idleMs);
    const out: Candle[] = [];
    for (const r of rows) {
      const c = parseMt5Candle(r);
      if (c) out.push(c);
    }
    return out.sort((a, b) => a.t - b.t);
  }

  /** Prints (or quote ticks for forex / CFDs) in [from, to], ascending, newest `max`. */
  async ticks(symbol: string, o: { from?: number; to?: number; max?: number; idleMs?: number } = {}): Promise<{ trades: Trade[]; mode: 'trade' | 'quote' }> {
    const p: Record<string, string | number> = { symbol, max: Math.max(1, Math.min(50_000, Math.round(o.max ?? 20_000))) };
    if (o.from) p.from = Math.round(o.from);
    if (o.to) p.to = Math.round(o.to);
    const { rows, meta } = await this.request('ticks', p, o.idleMs);
    const trades: Trade[] = [];
    for (const r of rows) {
      const t = parseMt5Tick(r);
      if (t) trades.push(t);
    }
    trades.sort((a, b) => a.ts - b.ts);
    return { trades, mode: meta.mode === 'quote' ? 'quote' : 'trade' };
  }

  /** Trading conditions of one symbol on this account (an EA without "spec" answers nothing: reinstall it). */
  async spec(symbol: string): Promise<Mt5Spec> {
    const { rows } = await this.request('spec', { symbol }, 8000).catch((e: Error) => {
      throw /did not answer/.test(e.message) ? new Mt5DataError(`${e.message} — an EA older than this app has no "spec" command: ${MT5_REINSTALL}`) : e;
    });
    const s = parseMt5Spec(rows[0]);
    if (!s) throw new Mt5DataError(`MT5 sent no quote for ${symbol}`);
    return s;
  }

  /** Live ticks / depth for extra symbols (refresh at least every 60 s; the EA drops them after 90 s). */
  subscribe(symbols: string[], on = true): void {
    const list = symbols.map((s) => s.trim()).filter((s) => s && !s.includes(',')).slice(0, 30);
    if (!list.length) return;
    void this.api.mt5Send?.(JSON.stringify({ t: on ? 'subscribe' : 'unsubscribe', symbols: list.join(',') }));
  }

  dispose(): void {
    this.off?.();
    this.off = undefined;
    for (const id of [...this.pending.keys()]) this.finish(id, new Mt5DataError('closed'));
  }
}

// ── Window-wide client + remembered Market Watch list ──

const SYMBOLS_KEY = 'trademax.mt5.symbols';
let known: Set<string> | undefined;

function rememberSymbols(list: Mt5Symbol[]): void {
  known = new Set(list.map((s) => s.symbol));
  try {
    localStorage.setItem(SYMBOLS_KEY, JSON.stringify([...known].slice(0, 5000)));
  } catch {
    /* storage unavailable */
  }
}

/** True if `symbol` was in the last Market Watch list MT5 sent (exact, case-sensitive like MT5). */
export function mt5KnownSymbol(symbol: string): boolean {
  if (!known) {
    try {
      const a = JSON.parse(localStorage.getItem(SYMBOLS_KEY) ?? '[]') as unknown;
      known = new Set(Array.isArray(a) ? a.filter((x): x is string => typeof x === 'string') : []);
    } catch {
      known = new Set();
    }
  }
  return known.has(symbol);
}

let client: Mt5DataClient | undefined;
let clientApi: DataApi | undefined;

/** The window's MT5 data client (desktop app only; rebuilt if the desktop API object changes). */
export function mt5Data(): Mt5DataClient | undefined {
  const api = typeof window === 'undefined' ? undefined : (window as unknown as { trademaxDesktop?: DataApi }).trademaxDesktop;
  if (!api?.onMt5 || !api.mt5Send) return undefined;
  if (client && api === clientApi) return client;
  client?.dispose();
  clientApi = api;
  return (client = new Mt5DataClient(api));
}

function need(): Mt5DataClient {
  const c = mt5Data();
  if (!c) throw new Mt5DataError('MT5 data needs the TradeMax desktop app');
  return c;
}

export const mt5Symbols = () => need().symbols();
export const mt5Rates = (symbol: string, tfMs: number, o?: { from?: number; to?: number; max?: number }) => need().rates(symbol, tfMs, o);
export const mt5Spec = (symbol: string) => need().spec(symbol);
export const mt5Ticks = (symbol: string, o?: { from?: number; to?: number; max?: number }) => need().ticks(symbol, o);
