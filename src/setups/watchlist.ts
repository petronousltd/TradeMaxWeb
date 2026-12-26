/**
 * Multi-symbol / multi-timeframe setup scanner. Each row (venue + symbol + timeframe) polls the venue's candle
 * history once per bar (just after the bar closes — no websocket per row) and feeds the closed bars to the
 * SetupEngine. Rows matching the live chart (same venue, symbol and timeframe) are skipped: the live chart stream
 * already feeds the engine with exact bars. Every row handles its own errors (DNS-blocked venues, bad symbols…).
 */
import { normalizeSymbol } from '../feeds/registry';
import { loadHistory } from './backtest';
import { browserKV, KV, SetupEngine } from './engine';
import { SBar } from './types';
import { barAfter, TIMEFRAMES, tfNextStart } from '../core/timeframes';

export interface WatchRow {
  id: string;
  venue: string;
  symbol: string;
  tfMs: number;
  on: boolean;
}

export interface RowStatus {
  state: 'idle' | 'loading' | 'ok' | 'error' | 'live' | 'off';
  msg?: string;
  lastPoll?: number;
  nextPoll?: number;
  bars?: number;
  lastClose?: number;
  approx?: boolean;
  errors: number;
}

/** Venues reachable on this network (others are DNS-blocked here but kept selectable). */
export const REACHABLE_VENUES = ['hyperliquid', 'energy', 'okx', 'deribit', 'bitstamp', 'deriv', 'weltrade'];
export const OTHER_VENUES = ['binance', 'bybit', 'bitget', 'kraken', 'coinbase'];

/** Every timeframe (core/timeframes), as [label, ms]. */
export const TF_CHOICES: Array<[string, number]> = TIMEFRAMES.map(([ms, l]) => [l, ms]);

/** A correlated pair for SMT-style divergence: each side's detectors get the other side's bars as ctx.peer. */
export interface PeerPair {
  venue: string;
  a: string;
  b: string;
}

export const DEFAULT_PEERS: PeerPair[] = [
  { venue: 'hyperliquid', a: 'xyz:SP500', b: 'BTC' },
  { venue: 'hyperliquid', a: 'xyz:EUR', b: 'xyz:GBP' },
  { venue: 'hyperliquid', a: 'BTC', b: 'ETH' },
  { venue: 'hyperliquid', a: 'xyz:GOLD', b: 'xyz:SILVER' },
];

/** Hyperliquid-backed venues share one candle source. */
const venueFamily = (v: string) => (v === 'energy' ? 'hyperliquid' : v);

export function rowKey(venue: string, symbol: string, tfMs: number): string {
  return `${venue}|${symbol}|${tfMs}`;
}

export type HistoryFetcher = (venue: string, symbol: string, tfMs: number, count: number, signal: AbortSignal) => Promise<{ bars: SBar[]; tick: number; symbol: string }>;

const defaultFetcher: HistoryFetcher = async (venue, symbol, tfMs, count, signal) => {
  const r = await loadHistory(venue, symbol, tfMs, count, signal);
  return { bars: r.bars, tick: r.tick, symbol: r.feed.symbol };
};

const K_ROWS = 'trademax.setups.watchlist.v1';
const K_PEERS = 'trademax.setups.peers.v1';

export interface WatchlistOptions {
  kv?: KV;
  tz: () => string;
  /** True when the row is the live chart stream (skipped). */
  isLive: (key: string) => boolean;
  fetcher?: HistoryFetcher;
  bars?: number;
  maxConcurrent?: number;
  now?: () => number;
}

export class Watchlist {
  rows: WatchRow[];
  readonly status = new Map<string, RowStatus>();
  /** Last closed bars per stream key (for per-symbol backtested edge). */
  readonly lastBars = new Map<string, { bars: SBar[]; tick: number; symbol: string }>();
  private timer?: ReturnType<typeof setInterval>;
  private readonly inflight = new Map<string, AbortController>();
  private readonly kv?: KV;
  private readonly fetcher: HistoryFetcher;
  private readonly now: () => number;
  /** Bumped on status changes (UI polls it). */
  version = 0;
  peers: PeerPair[];
  /** Peer bars cache: `${venue}|${symbol}|${tf}` → bars + the bar-close time they are valid until. */
  private readonly peerCache = new Map<string, { bars: SBar[]; symbol: string; until: number; loading?: boolean; error?: string }>();

  constructor(
    private readonly engine: SetupEngine,
    private readonly opts: WatchlistOptions,
  ) {
    this.kv = opts.kv ?? browserKV();
    this.fetcher = opts.fetcher ?? defaultFetcher;
    this.now = opts.now ?? (() => Date.now());
    let rows: WatchRow[] = [];
    try {
      rows = JSON.parse(this.kv?.get(K_ROWS) ?? '[]') as WatchRow[];
    } catch {
      rows = [];
    }
    this.rows = Array.isArray(rows) ? rows : [];
    let peers: PeerPair[] | null = null;
    try {
      peers = JSON.parse(this.kv?.get(K_PEERS) ?? 'null') as PeerPair[] | null;
    } catch {
      peers = null;
    }
    this.peers = Array.isArray(peers) ? peers : DEFAULT_PEERS.map((p) => ({ ...p }));
  }

  savePeers(): void {
    this.kv?.set(K_PEERS, JSON.stringify(this.peers));
    this.peerCache.clear();
    this.version++;
  }

  /** The configured partner of a market, if any (fetched on the pair's venue). */
  peerOf(venue: string, symbol: string): { venue: string; symbol: string } | undefined {
    const fam = venueFamily(venue);
    const sym = normalizeSymbol(fam, symbol);
    for (const p of this.peers) {
      if (venueFamily(p.venue) !== fam) continue;
      const a = normalizeSymbol(fam, p.a);
      const b = normalizeSymbol(fam, p.b);
      if (sym === a) return { venue: p.venue, symbol: b };
      if (sym === b) return { venue: p.venue, symbol: a };
    }
    return undefined;
  }

  /**
   * Cached peer bars for a market (closed bars only), refreshed once per bar in the background.
   * Returns what is cached now (possibly undefined the first time).
   */
  peerBars(venue: string, symbol: string, tfMs: number): { symbol: string; bars: SBar[] } | undefined {
    const peer = this.peerOf(venue, symbol);
    if (!peer) return undefined;
    const k = rowKey(peer.venue, peer.symbol, tfMs);
    const now = this.now();
    let c = this.peerCache.get(k);
    if (!c || (now >= c.until && !c.loading)) {
      c = c ?? { bars: [], symbol: peer.symbol, until: 0 };
      c.loading = true;
      this.peerCache.set(k, c);
      const entry = c;
      const ac = new AbortController();
      this.fetcher(peer.venue, peer.symbol, tfMs, this.opts.bars ?? 400, ac.signal)
        .then((r) => {
          const t = this.now();
          entry.bars = r.bars.filter((b) => barAfter(b.t, tfMs) <= t);
          entry.symbol = r.symbol || peer.symbol;
          entry.error = undefined;
          entry.until = tfNextStart(t, tfMs) + 3000;
        })
        .catch((e: unknown) => {
          entry.error = e instanceof Error ? e.message : String(e);
          entry.until = this.now() + Math.min(tfMs, 60_000);
        })
        .finally(() => {
          entry.loading = false;
          this.version++;
        });
    }
    return c.bars.length ? { symbol: c.symbol, bars: c.bars } : undefined;
  }

  /** Status line per pair side for the UI. */
  peerStatus(venue: string, symbol: string, tfMs: number): string {
    const k = rowKey(venue, normalizeSymbol(venueFamily(venue), symbol), tfMs);
    const c = this.peerCache.get(k);
    if (!c) return 'not loaded';
    if (c.error) return `error: ${c.error}`;
    return c.loading && !c.bars.length ? 'loading…' : `${c.bars.length} bars`;
  }

  private save(): void {
    this.kv?.set(K_ROWS, JSON.stringify(this.rows));
    this.version++;
  }

  add(venue: string, symbol: string, tfMs: number): WatchRow {
    const row: WatchRow = { id: `w${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`, venue, symbol: normalizeSymbol(venue, symbol), tfMs, on: true };
    this.rows.push(row);
    this.save();
    this.status.set(row.id, { state: 'idle', errors: 0, nextPoll: 0 });
    return row;
  }

  remove(id: string): void {
    this.inflight.get(id)?.abort();
    this.rows = this.rows.filter((r) => r.id !== id);
    this.status.delete(id);
    this.save();
  }

  patch(id: string, p: Partial<Omit<WatchRow, 'id'>>): void {
    const r = this.rows.find((x) => x.id === id);
    if (!r) return;
    Object.assign(r, p);
    if (p.symbol !== undefined || p.venue !== undefined) r.symbol = normalizeSymbol(r.venue, r.symbol);
    this.status.set(id, { state: 'idle', errors: 0, nextPoll: 0 });
    this.save();
  }

  keyOf(r: WatchRow): string {
    return rowKey(r.venue, r.symbol, r.tfMs);
  }

  start(intervalMs = 2000): void {
    this.stop();
    this.timer = setInterval(() => this.tick(), intervalMs);
    this.tick();
  }

  stop(): void {
    if (this.timer) clearInterval(this.timer);
    this.timer = undefined;
    for (const ac of this.inflight.values()) ac.abort();
    this.inflight.clear();
  }

  /** Polls every due row (bounded concurrency). Public for tests. */
  tick(): void {
    const now = this.now();
    const max = this.opts.maxConcurrent ?? 3;
    for (const r of this.rows) {
      const st = this.status.get(r.id) ?? { state: 'idle', errors: 0, nextPoll: 0 };
      this.status.set(r.id, st);
      if (!r.on) {
        if (st.state !== 'off') {
          st.state = 'off';
          this.version++;
        }
        continue;
      }
      if (this.opts.isLive(this.keyOf(r))) {
        if (st.state !== 'live') {
          st.state = 'live';
          st.msg = 'uses the live chart bars';
          this.version++;
        }
        continue;
      }
      if (st.state === 'off' || st.state === 'live') st.state = 'idle';
      if (this.inflight.has(r.id) || (st.nextPoll ?? 0) > now) continue;
      if (this.inflight.size >= max) break;
      void this.poll(r, st);
    }
  }

  async poll(r: WatchRow, st: RowStatus): Promise<void> {
    const ac = new AbortController();
    this.inflight.set(r.id, ac);
    st.state = 'loading';
    this.version++;
    try {
      const peer = this.peerOf(r.venue, r.symbol);
      const [res, peerRes] = await Promise.all([
        this.fetcher(r.venue, r.symbol, r.tfMs, this.opts.bars ?? 400, ac.signal),
        peer ? this.fetcher(peer.venue, peer.symbol, r.tfMs, this.opts.bars ?? 400, ac.signal).catch(() => undefined) : Promise.resolve(undefined),
      ]);
      if (ac.signal.aborted) return;
      const now = this.now();
      const closed = res.bars.filter((b) => barAfter(b.t, r.tfMs) <= now);
      if (!closed.length) throw new Error('no closed bars');
      this.lastBars.set(this.keyOf(r), { bars: closed, tick: res.tick, symbol: res.symbol || r.symbol });
      const peerBars = peerRes ? { symbol: peerRes.symbol || peer!.symbol, bars: peerRes.bars.filter((b) => barAfter(b.t, r.tfMs) <= now) } : undefined;
      this.engine.update({ key: this.keyOf(r), symbol: res.symbol || r.symbol, venue: r.venue, tfMs: r.tfMs, tick: res.tick, tz: this.opts.tz(), closed, now, source: 'history', peer: peerBars });
      st.msg = peer ? (peerBars ? `peer ${peerBars.symbol}: ${peerBars.bars.length} bars` : `peer ${peer.symbol}: unavailable`) : undefined;
      const last = closed[closed.length - 1];
      st.state = 'ok';
      st.errors = 0;
      st.lastPoll = now;
      st.bars = closed.length;
      st.lastClose = last.c;
      st.approx = true;
      // Next poll right after the next bar closes (+3 s for the venue to publish the candle).
      st.nextPoll = tfNextStart(now, r.tfMs) + 3000;
    } catch (e) {
      if (ac.signal.aborted) return;
      st.errors++;
      st.state = 'error';
      const msg = e instanceof Error ? e.message : String(e);
      st.msg = /Failed to fetch|NetworkError|ENOTFOUND|getaddrinfo/i.test(msg) ? `${msg} — venue unreachable from this network?` : msg;
      st.lastPoll = this.now();
      st.nextPoll = this.now() + Math.min(r.tfMs, 15_000 * 2 ** Math.min(4, st.errors - 1));
    } finally {
      this.inflight.delete(r.id);
      this.version++;
    }
  }
}
