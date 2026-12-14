/**
 * DEX pool feed (GeckoTerminal): any on-chain pool as a main-chart feed.
 *  - Symbol: `network:poolAddress` with GeckoTerminal's network slug (solana:<pool>, eth:<pool>, bsc:<pool>, base:<pool>,
 *    polygon_pos:<pool> …). A GeckoTerminal pool URL is accepted too. Solana (base58) addresses are case-sensitive and
 *    kept verbatim; 0x hex addresses are lower-cased.
 *  - Live: polls networks/{net}/pools/{pool}/trades every ~6 s through src/coin/api.ts getJson (queued under the
 *    GeckoTerminal ~30 req/min limit and cached, so the Coin chart window polling the same pool shares the call),
 *    de-duplicated by tx_hash. Each swap becomes a Trade: price = the pool's BASE token in USD, size = base-token
 *    amount, side from GeckoTerminal's kind (buy = base bought). No depth (hasDepth false).
 *  - History: GeckoTerminal OHLCV (1m / 5m / 15m / 1h / 4h / 12h / 1d, up to 1000 candles, older pages by
 *    before_timestamp) — see dexPoolCandles, used by src/feeds/history.ts.
 * Keyless public API, read-only: nothing here trades or touches a wallet.
 */
import type { Trade } from '../core/types';
import { getJson } from '../coin/api';
import { parseGtOhlcv } from '../coin/parsers';
import { FeedBase } from './feed';

export const GT_API = 'https://api.geckoterminal.com/api/v2';
/** Raydium SOL / USDC (deep, busy pool) — the feed's default symbol. */
export const DEXPOOL_DEFAULT_SYMBOL = 'solana:58oQChx4yWmvKdwLLZzBi4ChoCc2fqCUWBkwMihLYQo2';
export const DEXPOOL_POLL_MS = 6_000;

type J = Record<string, unknown>;
const obj = (v: unknown): J | undefined => (v && typeof v === 'object' && !Array.isArray(v) ? (v as J) : undefined);
const arr = (v: unknown): unknown[] => (Array.isArray(v) ? v : []);
const str = (v: unknown): string => (typeof v === 'string' ? v : typeof v === 'number' ? String(v) : '');
const num = (v: unknown): number => {
  const n = typeof v === 'number' ? v : typeof v === 'string' && v.trim() !== '' ? Number(v) : NaN;
  return Number.isFinite(n) ? n : 0;
};

// ── Symbol ───────────────────────────────────────────────────────────────────

const normAddr = (a: string) => (/^0x[0-9a-f]+$/i.test(a) ? a.toLowerCase() : a);

/** `network:pool` (or `network/pool`, or a geckoterminal.com pool URL) → parts; undefined when it is not one. */
export function parseDexPoolSymbol(raw: string): { network: string; pool: string } | undefined {
  const s = raw.trim();
  const url = /geckoterminal\.com\/([a-z0-9_-]+)\/pools\/([A-Za-z0-9_.-]+)/i.exec(s);
  const m = url ?? /^([a-z0-9_-]+)[:/]([A-Za-z0-9_.-]{16,})$/i.exec(s);
  if (!m) return undefined;
  return { network: m[1].toLowerCase(), pool: normAddr(m[2]) };
}

/** Canonical `network:pool`; anything unparseable is returned trimmed (the feed then reports the error). */
export function normalizeDexPoolSymbol(raw: string): string {
  const p = parseDexPoolSymbol(raw);
  return p ? `${p.network}:${p.pool}` : raw.trim();
}

// ── Last known price per symbol (auto row size before the first trade) ────────

const lastPx = new Map<string, number>();
export function rememberDexPoolPrice(symbol: string, price: number): void {
  if (Number.isFinite(price) && price > 0) lastPx.set(normalizeDexPoolSymbol(symbol), price);
}
export const dexPoolPrice = (symbol: string): number | undefined => lastPx.get(normalizeDexPoolSymbol(symbol));

const poolUrl = (p: { network: string; pool: string }) => `${GT_API}/networks/${p.network}/pools/${encodeURIComponent(p.pool)}`;

/** Fetches the pool's base-token USD price (remembered for the auto row size). undefined when unknown / offline. */
export async function primeDexPoolPrice(symbol: string): Promise<number | undefined> {
  const p = parseDexPoolSymbol(symbol);
  if (!p) return undefined;
  const known = dexPoolPrice(symbol);
  if (known) return known;
  try {
    const px = num(obj(obj(obj(await getJson(poolUrl(p), 60_000))?.data)?.attributes)?.base_token_price_usd);
    if (px > 0) rememberDexPoolPrice(symbol, px);
    return px > 0 ? px : undefined;
  } catch {
    return undefined;
  }
}

// ── Trades ───────────────────────────────────────────────────────────────────

export interface DexPoolTrade extends Trade {
  txHash: string;
  usd: number;
}

/**
 * networks/{net}/pools/{pool}/trades (newest first) → base-token trades, oldest first. GeckoTerminal's kind is relative to
 * the pool's base token: a buy swaps quote → base (base = the "to" leg), a sell swaps base → quote (base = "from").
 * Anomalous (flagged) swaps and rows without a price / amount / time are dropped.
 */
export function parseDexPoolTrades(raw: unknown): DexPoolTrade[] {
  const out: DexPoolTrade[] = [];
  for (const it of arr(obj(raw)?.data)) {
    const a = obj(obj(it)?.attributes);
    if (!a || a.is_anomalous === true) continue;
    const txHash = str(a.tx_hash);
    const side = str(a.kind) === 'sell' ? 'sell' : 'buy';
    const price = side === 'buy' ? num(a.price_to_in_usd) : num(a.price_from_in_usd);
    const size = side === 'buy' ? num(a.to_token_amount) : num(a.from_token_amount);
    const ts = Date.parse(str(a.block_timestamp)) || 0;
    if (!txHash || !(price > 0) || !(size > 0) || !(ts > 0)) continue;
    out.push({ txHash, ts, price, size, side, usd: num(a.volume_in_usd) || price * size });
  }
  return out.sort((x, y) => x.ts - y.ts);
}

/** tx_hash de-duplication across polls (bounded memory). */
export class TxDedupe {
  private seen = new Set<string>();
  private order: string[] = [];
  constructor(private readonly cap = 4000) {}
  /** True the first time a hash is seen. */
  add(h: string): boolean {
    if (this.seen.has(h)) return false;
    this.seen.add(h);
    this.order.push(h);
    if (this.order.length > this.cap) for (const x of this.order.splice(0, this.order.length - this.cap)) this.seen.delete(x);
    return true;
  }
  get size(): number {
    return this.seen.size;
  }
}

export interface DexPoolFeedOpts {
  pollMs?: number;
  /** Test hook (default: coin/api getJson, ttl just under the poll interval). */
  fetchJson?: (url: string) => Promise<unknown>;
}

/** One GeckoTerminal pool as a trade feed (polling, no depth). */
export class DexPoolFeed extends FeedBase {
  readonly name = 'DEX pool · GeckoTerminal';
  readonly hasDepth = false;
  readonly network: string;
  readonly pool: string;
  private readonly dedupe = new TxDedupe();
  private timer: ReturnType<typeof setInterval> | undefined;
  private running = false;
  /** stop() was called: polls still in flight must not emit. */
  private halted = false;
  private busy = false;
  private primed = false;
  private fails = 0;
  private lastTs = 0;
  private readonly pollMs: number;
  private readonly fetchJson: (url: string) => Promise<unknown>;

  constructor(
    readonly symbol: string,
    readonly rowSizeHint: number,
    opts: DexPoolFeedOpts = {},
  ) {
    super();
    const p = parseDexPoolSymbol(symbol);
    this.network = p?.network ?? '';
    this.pool = p?.pool ?? '';
    this.pollMs = Math.max(5_000, Math.min(8_000, opts.pollMs ?? DEXPOOL_POLL_MS));
    this.fetchJson = opts.fetchJson ?? ((u) => getJson(u, this.pollMs - 1_000));
  }

  get tradesUrl(): string {
    return `${poolUrl(this)}/trades`;
  }

  start(): void {
    this.stop(true);
    if (!this.network || !this.pool) {
      this.emitStatus('error', `Not a DEX pool symbol: "${this.symbol}" — use network:poolAddress (e.g. ${DEXPOOL_DEFAULT_SYMBOL})`);
      return;
    }
    this.running = true;
    this.halted = false;
    this.emitStatus('connecting', 'GeckoTerminal pool trades');
    void this.poll();
    this.timer = setInterval(() => void this.poll(), this.pollMs);
  }

  stop(quiet = false): void {
    if (this.timer) clearInterval(this.timer);
    this.timer = undefined;
    const was = this.running;
    this.running = false;
    if (!quiet) this.halted = true;
    if (was && !quiet) this.emitStatus('stopped');
  }

  /**
   * One poll. The first one only seeds the de-dupe set (those swaps are already inside the history candles); later
   * polls emit the unseen swaps oldest first. Block times can arrive slightly out of order across polls: a swap older
   * than the last one emitted is stamped with that time so bars only ever move forward.
   */
  async poll(): Promise<DexPoolTrade[]> {
    if (this.busy) return [];
    this.busy = true;
    try {
      const trades = parseDexPoolTrades(await this.fetchJson(this.tradesUrl));
      if (this.halted) return [];
      this.fails = 0;
      const fresh: DexPoolTrade[] = [];
      for (const t of trades) if (this.dedupe.add(t.txHash)) fresh.push(t);
      const last = trades[trades.length - 1];
      if (last) rememberDexPoolPrice(this.symbol, last.price);
      if (!this.primed) {
        this.primed = true;
        this.lastTs = last?.ts ?? 0;
        this.emitStatus('live', trades.length ? `polling every ${Math.round(this.pollMs / 1000)}s · last swap ${new Date(last!.ts).toISOString().slice(11, 19)} UTC` : 'no recent swaps in this pool');
        return [];
      }
      for (const t of fresh) {
        const ts = Math.max(t.ts, this.lastTs);
        this.lastTs = ts;
        this.emitTrade({ ts, price: t.price, size: t.size, side: t.side });
      }
      this.emitStatus('live');
      return fresh;
    } catch (e) {
      this.fails++;
      const msg = e instanceof Error ? e.message : String(e);
      const status = (e as { status?: number }).status;
      if (status === 404) this.emitStatus('error', `GeckoTerminal does not know pool ${this.network}:${this.pool}`);
      else this.emitStatus(this.fails >= 3 ? 'error' : 'reconnecting', `GeckoTerminal: ${msg}${this.fails >= 3 ? '' : ' — retrying'}`);
      return [];
    } finally {
      this.busy = false;
    }
  }
}

// ── History (OHLCV) ──────────────────────────────────────────────────────────

const MIN = 60_000;
/** Native GeckoTerminal OHLCV intervals: ms → [timeframe, aggregate]. */
export const DEXPOOL_INTERVALS: Record<number, ['minute' | 'hour' | 'day', number]> = {
  [MIN]: ['minute', 1],
  [5 * MIN]: ['minute', 5],
  [15 * MIN]: ['minute', 15],
  [60 * MIN]: ['hour', 1],
  [240 * MIN]: ['hour', 4],
  [720 * MIN]: ['hour', 12],
  [1440 * MIN]: ['day', 1],
};

/** GeckoTerminal OHLCV URL for an interval (before = candles opening before this ms time). */
export function dexPoolOhlcvUrl(network: string, pool: string, intervalMs: number, count: number, beforeMs?: number): string {
  const iv = DEXPOOL_INTERVALS[intervalMs];
  if (!iv) throw new Error(`unsupported interval ${intervalMs}`);
  const before = beforeMs !== undefined ? `&before_timestamp=${Math.floor((beforeMs - 1) / 1000)}` : '';
  return `${GT_API}/networks/${network}/pools/${encodeURIComponent(pool)}/ohlcv/${iv[0]}?aggregate=${iv[1]}&limit=${Math.max(1, Math.min(1000, Math.round(count)))}&currency=usd${before}`;
}

/**
 * Candles for the history backfill, oldest first. GeckoTerminal's volume is in USD: it is converted to base-token units
 * (÷ the candle's typical price) so it matches the feed's trade sizes.
 */
export async function dexPoolCandles(
  network: string,
  pool: string,
  intervalMs: number,
  count: number,
  beforeMs?: number,
  fetchJson: (url: string) => Promise<unknown> = (u) => getJson(u, 20_000),
): Promise<Array<{ t: number; o: number; h: number; l: number; c: number; v: number }>> {
  const rows = parseGtOhlcv(await fetchJson(dexPoolOhlcvUrl(network, pool, intervalMs, count, beforeMs)));
  return rows
    .filter((k) => beforeMs === undefined || k.t < beforeMs)
    .map((k) => {
      const typ = (k.h + k.l + k.c) / 3;
      return { t: k.t, o: k.o, h: Math.max(k.h, k.o, k.c), l: Math.min(k.l, k.o, k.c), c: k.c, v: typ > 0 ? k.v / typ : 0 };
    });
}

// ── Symbol picker (trending pools) ─────────────────────────────────────────────

/** GeckoTerminal trending pools across networks as picker entries (symbol = network:pool). */
export async function dexPoolPickerSymbols(): Promise<Array<{ symbol: string; base: string; quote: string; last?: number; quoteVolume?: number; name?: string; market?: string }>> {
  const raw = await getJson(`${GT_API}/networks/trending_pools?page=1`, 5 * MIN);
  const out: Array<{ symbol: string; base: string; quote: string; last?: number; quoteVolume?: number; name?: string; market?: string }> = [];
  for (const it of arr(obj(raw)?.data)) {
    const o = obj(it);
    const a = obj(o?.attributes);
    const net = str(obj(obj(obj(o?.relationships)?.network)?.data)?.id);
    const pool = str(a?.address);
    if (!a || !net || !pool) continue;
    const name = str(a.name);
    const [base, quote] = name.split(' / ');
    const symbol = `${net}:${normAddr(pool)}`;
    const last = num(a.base_token_price_usd);
    if (last > 0) rememberDexPoolPrice(symbol, last);
    out.push({ symbol, base: base || name || pool.slice(0, 6), quote: quote ?? '', last: last || undefined, quoteVolume: num(obj(a.volume_usd)?.h24) || undefined, name: name || undefined, market: net });
  }
  return out;
}
