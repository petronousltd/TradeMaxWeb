import { BookSnapshot, Side, Trade } from '../../core/types';
import { BridgeCandle, BridgeFeedLike, BridgeLink } from '../bridgeProtocol';
import { FeedBase, FeedStatus } from '../feed';
import { quoteRule, TickRule } from '../sideRules';

/**
 * Shared plumbing of the native broker / data-vendor connectors (Interactive Brokers, IQFeed, dxFeed, Exante).
 *
 * Networking lives in the Electron main process (electron/vendorNet.cjs): raw TCP to the local TWS / IB Gateway /
 * IQConnect, the dxLink WebSocket and the Exante HTTP streams. The renderer only sees a `VendorTransport`; it never
 * receives the user's secrets — it writes `{{token}}`-style placeholders that the main process fills in for that
 * vendor's own connection only (see vendorNet.cjs). Credentials are stored in the main process's userData folder.
 *
 * Each connector translates its vendor protocol into the TradeMax bridge protocol v2 (hello → hbars/hticks →
 * history-end, then live trade/book frames) through a `BridgeLink`, so the app's existing exact-replay backfill
 * (app.ts wireBridge → finishBackfill) handles vendor history exactly like the NT8 / ATAS bridges.
 */

export type VendorChannel = 'api' | 'l1' | 'l2' | 'hist' | 'admin' | 'ws' | 'stream' | 'fix';

export interface VendorConnHandlers {
  onData(d: Uint8Array | string): void;
  onState(s: 'open' | 'closed' | 'error', detail?: string): void;
}

export interface VendorConn {
  write(d: string | Uint8Array): void;
  close(): void;
}

export interface VendorHttpResult {
  status: number;
  body: string;
}

/** What the connectors need from the transport (desktop IPC in the app, a fake in tests). */
export interface VendorTransport {
  /** Opens a connection to the vendor's configured endpoint / local gateway. `path` is used by HTTP streams. */
  open(vendor: string, channel: VendorChannel, h: VendorConnHandlers, opts?: { path?: string }): VendorConn;
  /** One HTTP GET to the vendor's configured base URL (Exante). */
  request(vendor: string, path: string): Promise<VendorHttpResult>;
  /** Non-secret stored settings of a vendor (host, port, client id…); secrets appear only as "set" flags. */
  settings?(vendor: string): Promise<Record<string, string | number | boolean | undefined>>;
}

/** Non-secret view of the stored connection settings (secrets only as "set" flags). */
export interface VendorConfigView {
  [vendor: string]: Record<string, string | number | boolean | undefined>;
}

interface DesktopVendorApi {
  open(id: string, vendor: string, channel: string, opts?: { path?: string }): Promise<{ ok: boolean; error?: string }>;
  write(id: string, data: string | Uint8Array): void;
  close(id: string): void;
  request(vendor: string, path: string): Promise<VendorHttpResult>;
  onData(cb: (id: string, data: Uint8Array | string) => void): () => void;
  onState(cb: (id: string, state: 'open' | 'closed' | 'error', detail?: string) => void): () => void;
  getConfig(): Promise<VendorConfigView>;
  saveConfig(vendor: string, patch: Record<string, unknown>): Promise<{ ok: boolean; error?: string; config?: VendorConfigView }>;
}

/** The desktop app's vendor IPC (preload `trademaxDesktop.vendor`), or undefined in a plain browser. */
export function desktopVendorApi(): DesktopVendorApi | undefined {
  if (typeof window === 'undefined') return undefined;
  return (window as unknown as { trademaxDesktop?: { vendor?: DesktopVendorApi } }).trademaxDesktop?.vendor;
}

let connSeq = 0;
let desktopTransport: VendorTransport | undefined;

/** Transport over the Electron main process (one shared instance; demultiplexes IPC events by connection id). */
export function desktopVendorTransport(): VendorTransport | undefined {
  if (desktopTransport) return desktopTransport;
  const api = desktopVendorApi();
  if (!api) return undefined;
  const conns = new Map<string, VendorConnHandlers>();
  api.onData((id, d) => conns.get(id)?.onData(d));
  api.onState((id, s, detail) => {
    const h = conns.get(id);
    if (!h) return;
    if (s !== 'open') conns.delete(id);
    h.onState(s, detail);
  });
  desktopTransport = {
    open(vendor, channel, h, opts) {
      const id = `v${Date.now().toString(36)}_${++connSeq}`;
      conns.set(id, h);
      void api.open(id, vendor, channel, opts).then(
        (r) => {
          if (!r.ok && conns.delete(id)) h.onState('error', r.error ?? 'cannot open');
        },
        (e) => {
          if (conns.delete(id)) h.onState('error', String(e));
        },
      );
      return {
        write: (d) => api.write(id, d),
        close: () => {
          conns.delete(id);
          api.close(id);
        },
      };
    },
    request: (vendor, path) => api.request(vendor, path),
    settings: async (vendor) => (await api.getConfig())[vendor] ?? {},
  };
  return desktopTransport;
}

// ───────────────────────────── Time ─────────────────────────────

const nyFmt =
  typeof Intl !== 'undefined'
    ? new Intl.DateTimeFormat('en-US', { timeZone: 'America/New_York', hourCycle: 'h23', year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', second: '2-digit' })
    : undefined;
const offCache = new Map<number, number>();

/** America/New_York UTC offset (ms, negative) at a UTC instant. */
export function newYorkOffsetMs(utcMs: number): number {
  const hourKey = Math.floor(utcMs / 3_600_000);
  const hit = offCache.get(hourKey);
  if (hit !== undefined) return hit;
  let off = -5 * 3_600_000;
  if (nyFmt) {
    const p: Record<string, number> = {};
    for (const x of nyFmt.formatToParts(new Date(hourKey * 3_600_000))) if (x.type !== 'literal') p[x.type] = Number(x.value);
    off = Date.UTC(p.year, p.month - 1, p.day, p.hour % 24, p.minute, p.second) - hourKey * 3_600_000;
  }
  if (offCache.size > 5000) offCache.clear();
  offCache.set(hourKey, off);
  return off;
}

/** Wall-clock US Eastern time (IQFeed timestamps) → UTC epoch ms, DST-aware. */
export function easternToUtc(y: number, mo: number, d: number, h: number, mi: number, s: number, ms = 0): number {
  const wall = Date.UTC(y, mo - 1, d, h, mi, s, ms);
  let utc = wall - newYorkOffsetMs(wall + 5 * 3_600_000);
  const off2 = newYorkOffsetMs(utc);
  if (wall - off2 !== utc) utc = wall - off2;
  return utc;
}

// ───────────────────────────── Side inference ─────────────────────────────

/**
 * Quote-rule aggressor inference for vendors that do not publish the aggressor (IB AllLast, IQFeed, Exante):
 * a print at/above the prevailing ask is a buy, at/below the bid a sell, inside the spread → tick rule.
 */
export class QuoteSideInference {
  bid?: number;
  ask?: number;
  private readonly tick = new TickRule();

  quote(bid: number | undefined, ask: number | undefined): void {
    if (bid !== undefined && bid > 0) this.bid = bid;
    if (ask !== undefined && ask > 0) this.ask = ask;
  }

  side(price: number, bid = this.bid, ask = this.ask): Side {
    return quoteRule(price, bid, ask, this.tick);
  }

  reset(): void {
    this.bid = this.ask = undefined;
    this.tick.reset();
  }
}

// ───────────────────────────── Feed base ─────────────────────────────

export interface VendorContract {
  /** Feed label shown in the hello (never contains credentials). */
  exchange?: string;
  tickSize?: number;
  pointValue?: number;
}

/** Base of the vendor feeds: reconnect with backoff, hello/history/live through a BridgeLink. */
export abstract class VendorFeed extends FeedBase implements BridgeFeedLike {
  readonly hasDepth = true;
  readonly bridge = new BridgeLink('vendor', () => false);
  protected stopped = true;
  private retry?: ReturnType<typeof setTimeout>;
  private attempt = 0;
  /** The backoff starts over only after a connection held for a while (one that drops at once must keep backing off). */
  private stable?: ReturnType<typeof setTimeout>;
  /** Connection generation; async callbacks of an older connection are ignored. */
  protected gen = 0;
  /** First reconnect delay (doubles per attempt, up to 30 s). */
  protected retryBaseMs = 500;

  constructor(
    readonly name: string,
    kind: string,
    readonly symbol: string,
    readonly rowSizeHint: number,
    protected readonly transport: VendorTransport | undefined,
  ) {
    super();
    this.feedKind = kind;
  }

  /** Opens the vendor connection(s) for generation `gen`. */
  protected abstract connect(gen: number): void;
  /** Closes every connection of the current generation. */
  protected abstract disconnect(): void;
  /** Setup hint appended to connecting / error statuses. */
  protected abstract setupHint(): string;

  start(): void {
    this.stopped = false;
    this.attempt = 0;
    if (!this.transport) {
      this.emitStatus('error', `${this.name} needs the TradeMax desktop app (the connection runs in its main process). ${this.setupHint()}`);
      return;
    }
    // Restart-safe: a pending backoff retry or a live connection from an earlier start must not survive this one.
    clearTimeout(this.retry);
    this.retry = undefined;
    this.gen++;
    this.disconnect();
    this.open();
  }

  private open(): void {
    const gen = ++this.gen;
    this.emitStatus(this.attempt === 0 ? 'connecting' : 'reconnecting', this.setupHint());
    try {
      this.connect(gen);
    } catch (e) {
      this.fail(gen, String((e as Error)?.message ?? e));
    }
  }

  /** A connection of generation `gen` failed: tear down and retry with backoff (0.5 s → 30 s). */
  protected fail(gen: number, detail: string): void {
    if (gen !== this.gen || this.stopped) return;
    clearTimeout(this.stable);
    this.gen++;
    this.disconnect();
    this.bridge.setConnected(false, detail);
    const delay = Math.min(30_000, this.retryBaseMs * 2 ** this.attempt++);
    this.emitStatus('reconnecting', `${detail} — retry in ${Math.round(delay / 1000)}s. ${this.setupHint()}`);
    clearTimeout(this.retry);
    this.retry = setTimeout(() => {
      if (!this.stopped) this.open();
    }, delay);
  }

  /** Fatal (no retry): wrong symbol, permissions. */
  protected fatal(gen: number, detail: string): void {
    if (gen !== this.gen || this.stopped) return;
    this.gen++;
    this.disconnect();
    this.bridge.setConnected(false, detail);
    this.emitStatus('error', detail);
  }

  /** Contract known: announce it (opens the app's history backfill). */
  protected hello(gen: number, c: VendorContract): void {
    if (gen !== this.gen) return;
    clearTimeout(this.stable);
    this.stable = setTimeout(() => {
      if (gen === this.gen) this.attempt = 0;
    }, 30_000);
    this.bridge.handle({
      t: 'hello',
      v: 2,
      src: this.feedKind,
      symbol: this.symbol,
      tickSize: c.tickSize,
      pointValue: c.pointValue,
      exchange: c.exchange,
      mode: 'trade',
      orders: { allowed: false },
    });
    this.emitStatus('live', `${this.name} · ${this.symbol}${c.exchange ? ` (${c.exchange})` : ''}`);
  }

  /** Delivers the history (candles approximate, ticks replayed exactly) and closes it. */
  protected history(gen: number, candles: BridgeCandle[], candleTfMs: number, stamp: 'open' | 'close', ticks: Trade[]): void {
    if (gen !== this.gen) return;
    if (candles.length) this.bridge.handle({ t: 'hbars', tf: candleTfMs, stamp, d: candles.map((c) => [c.t, c.o, c.h, c.l, c.c, c.v]) });
    for (let i = 0; i < ticks.length; i += 5000)
      this.bridge.handle({ t: 'hticks', d: ticks.slice(i, i + 5000).map((t) => [t.ts, t.price, t.size, t.side === 'buy' ? 1 : -1]) });
    this.bridge.handle({ t: 'history-end', ticks: ticks.length, bars: candles.length });
  }

  protected trade(gen: number, t: Trade): void {
    if (gen !== this.gen || !(t.price > 0) || !(t.size > 0)) return;
    for (const o of this.bridge.handle({ t: 'trade', ts: t.ts, p: t.price, s: t.size, side: t.side })) if (o.k === 'trade') this.emitTrade(o.trade);
  }

  protected book(gen: number, b: BookSnapshot): void {
    if (gen !== this.gen) return;
    for (const o of this.bridge.handle({ t: 'book', ts: b.ts, bids: b.bids, asks: b.asks })) if (o.k === 'book') this.emitBook(o.book);
  }

  protected override emitStatus(s: FeedStatus, detail?: string): void {
    super.emitStatus(s, detail);
  }

  stop(): void {
    this.stopped = true;
    this.gen++;
    clearTimeout(this.retry);
    clearTimeout(this.stable);
    this.disconnect();
    this.bridge.setConnected(false, 'stopped');
    this.emitStatus('stopped');
  }
}

/** Sorted top-N book from price → size maps. */
export function bookFromMaps(ts: number, bids: Map<number, number>, asks: Map<number, number>, depth = 20): BookSnapshot {
  const b = [...bids].filter(([, s]) => s > 0).sort((x, y) => y[0] - x[0]).slice(0, depth);
  const a = [...asks].filter(([, s]) => s > 0).sort((x, y) => x[0] - y[0]).slice(0, depth);
  return { ts, bids: b, asks: a };
}
