import { FeedBase, ReconnectingSocket } from './feed';
import { TickRule } from './sideRules';

/**
 * Deriv official WebSocket API — free, public market data, no account or key needed.
 * Forex (frxEURUSD), stock indices (OTC_NDX), commodities (frxXAUUSD), crypto (cryBTCUSD) and Deriv's
 * own synthetic indices (R_100, 1HZ100V, BOOM1000, CRASH500, JD10, stpRNG …).
 *
 * Endpoint: Deriv's current public market-data gateway `wss://api.derivws.com/trading/v1/options/ws/public`
 * (developers.deriv.com/llms/api-overview.md). The legacy `wss://ws.derivws.com/websockets/v3?app_id=…`
 * endpoint (public demo app_id 1089) returned Cloudflare HTTP 520 when tested on 2026-10-29, so it is only
 * used when an app_id is configured explicitly.
 *
 * Messages (recorded live, see tests/fixtures/feeds/recorded.json):
 *  → {"ticks_history":"R_100","style":"ticks","count":1000,"end":"latest","adjust_start_time":1,"subscribe":1}
 *  ← {"msg_type":"history","history":{"prices":[567.26,…],"times":[1793305824,…]},"pip_size":2,…}
 *  ← {"msg_type":"tick","tick":{"ask":567.03,"bid":566.83,"epoch":1793305832,"quote":566.93,"symbol":"R_100",…}}
 *  ← {"msg_type":"ticks","error":{"code":"InvalidSymbol","message":"Invalid symbol."}}
 *
 * IMPORTANT — TICK-BASED APPROXIMATION: Deriv publishes quotes (ticks), not trades. There is no volume and
 * no aggressor. Each tick is emitted as size 1 ("tick volume") with the side inferred by the tick rule
 * (uptick = buy, downtick = sell, unchanged = previous side). Footprint cells, delta and CVD on this feed
 * therefore count up/down ticks, not traded contracts. There is no depth (hasDepth = false).
 */
export const DERIV_PUBLIC_WS = 'wss://api.derivws.com/trading/v1/options/ws/public';
export const derivLegacyWs = (appId: string | number) => `wss://ws.derivws.com/websockets/v3?app_id=${encodeURIComponent(String(appId))}`;

export interface DerivOptions {
  /** Use the legacy v3 endpoint with this app_id (e.g. 1089) instead of the public gateway. */
  appId?: string | number;
  /** Full URL override (takes precedence over appId). */
  url?: string;
  /** Ticks of history to backfill on connect (max 5000 per Deriv; default 1000). */
  backfill?: number;
}

type Json = Record<string, unknown>;

/** Deriv symbols are case-sensitive: lowercase prefixes frx/cry/stp, the rest uppercase (frxEURUSD, stpRNG2, R_100). */
export function normalizeDerivSymbol(raw: string): string {
  const s = raw.trim();
  const m = /^(frx|cry|stp)(.*)$/i.exec(s);
  return m ? m[1].toLowerCase() + m[2].toUpperCase() : s.toUpperCase();
}

export interface DerivTick {
  ts: number;
  price: number;
  symbol?: string;
  bid?: number;
  ask?: number;
}

/** `tick` stream frame → tick (ms timestamp), or undefined for any other frame. */
export function parseDerivTick(msg: unknown): DerivTick | undefined {
  const m = msg as Json;
  if (m?.msg_type !== 'tick' || !m.tick) return undefined;
  const t = m.tick as Json;
  const price = Number(t.quote);
  const ts = Number(t.epoch) * 1000;
  if (!Number.isFinite(price) || !Number.isFinite(ts)) return undefined;
  return { ts, price, symbol: t.symbol as string | undefined, bid: t.bid === undefined ? undefined : Number(t.bid), ask: t.ask === undefined ? undefined : Number(t.ask) };
}

/** `history` response (style ticks) → ticks oldest→newest. */
export function parseDerivHistory(msg: unknown): DerivTick[] {
  const m = msg as Json;
  if (m?.msg_type !== 'history' || !m.history) return [];
  const h = m.history as { prices?: number[]; times?: number[] };
  const out: DerivTick[] = [];
  const n = Math.min(h.prices?.length ?? 0, h.times?.length ?? 0);
  for (let i = 0; i < n; i++) {
    const price = Number(h.prices![i]);
    const ts = Number(h.times![i]) * 1000;
    if (Number.isFinite(price) && Number.isFinite(ts)) out.push({ ts, price });
  }
  return out.sort((a, b) => a.ts - b.ts);
}

/** Error code of an error envelope (e.g. MarketIsClosed), or undefined. */
export function derivErrorCode(msg: unknown): string | undefined {
  const e = (msg as Json)?.error as Json | undefined;
  return e ? String(e.code ?? 'Error') : undefined;
}

/** Reopen time (ms, UTC) from a MarketIsClosed message ("… Market will open at 2026-11-02 00:00:00."), or undefined. */
export function derivReopenAt(message: string): number | undefined {
  const m = /(\d{4}-\d{2}-\d{2})[ T](\d{2}:\d{2}(?::\d{2})?)/.exec(message);
  if (!m) return undefined;
  const t = Date.parse(`${m[1]}T${m[2].length === 5 ? m[2] + ':00' : m[2]}Z`);
  return Number.isFinite(t) ? t : undefined;
}

/** Error envelope → "Code: message", or undefined. */
export function parseDerivError(msg: unknown): string | undefined {
  const e = (msg as Json)?.error as Json | undefined;
  return e ? `${String(e.code ?? 'Error')}: ${String(e.message ?? '')}` : undefined;
}

export class DerivFeed extends FeedBase {
  readonly name = 'Deriv (tick data)';
  readonly hasDepth = false;
  readonly symbol: string;
  private readonly socket: ReconnectingSocket;
  private readonly rule = new TickRule();
  private lastTs = 0;
  /** Prices already emitted at `lastTs` (epochs are whole seconds, so one second can hold several quotes). */
  private seenPrices = new Set<number>();
  private ping?: ReturnType<typeof setInterval>;
  private ws?: WebSocket;
  /** Set while the market is closed: the history reply is shown as 'closed', not 'live'. */
  private closedNote?: string;
  private reopen?: ReturnType<typeof setTimeout>;

  constructor(
    symbol = 'R_100',
    readonly rowSizeHint = 0.1,
    private readonly opts: DerivOptions = {},
  ) {
    super();
    this.symbol = normalizeDerivSymbol(symbol);
    this.socket = new ReconnectingSocket(() => this.opts.url ?? (this.opts.appId !== undefined && this.opts.appId !== '' ? derivLegacyWs(this.opts.appId) : DERIV_PUBLIC_WS), {
      onOpen: (ws) => this.onOpen(ws),
      onMessage: (m) => this.onMessage(m),
      onStatus: (s, d) => this.emitStatus(s, d),
      idleMs: 95_000, // pings every 30 s keep frames flowing even when the market is closed
    });
  }

  start(): void {
    this.socket.start();
  }

  stop(): void {
    clearInterval(this.ping);
    clearTimeout(this.reopen);
    this.socket.stop();
    this.emitStatus('stopped');
  }

  private onOpen(ws: WebSocket): void {
    this.ws = ws;
    this.subscribe();
    clearInterval(this.ping);
    this.ping = setInterval(() => ws.readyState === WebSocket.OPEN && ws.send('{"ping":1}'), 30_000);
  }

  /** History + live in one subscription: no gap between backfill and the stream. */
  private subscribe(): void {
    clearTimeout(this.reopen);
    this.closedNote = undefined;
    this.send({ ticks_history: this.symbol, style: 'ticks', count: this.opts.backfill ?? 1000, end: 'latest', adjust_start_time: 1, subscribe: 1 });
  }

  private send(req: Json): void {
    if (this.ws?.readyState === WebSocket.OPEN) this.ws.send(JSON.stringify(req));
  }

  /**
   * Market closed (forex / commodities / indices at the weekend or on holidays): Deriv refuses the live
   * subscription. Load the last session's ticks without subscribing, report 'closed' (not an error, so no stale
   * alarm) and subscribe again when the market reopens (+ 5 s), or every 10 min when no reopen time is given.
   */
  private onClosed(message: string): void {
    const at = derivReopenAt(message);
    this.closedNote = `Market closed${at ? ` — opens ${new Date(at).toISOString().slice(0, 16).replace('T', ' ')} UTC` : ''} · showing the last session`;
    this.emitStatus('closed', this.closedNote);
    this.send({ ticks_history: this.symbol, style: 'ticks', count: this.opts.backfill ?? 1000, end: 'latest' });
    const wait = at ? Math.max(5_000, at - Date.now() + 5_000) : 600_000;
    clearTimeout(this.reopen);
    this.reopen = setTimeout(() => this.subscribe(), Math.min(wait, 2 ** 31 - 1));
  }

  private onMessage(msg: unknown): void {
    const err = parseDerivError(msg);
    if (err) {
      if (derivErrorCode(msg) === 'MarketIsClosed') return this.onClosed(String(((msg as Json).error as Json).message ?? ''));
      return this.emitStatus('error', err);
    }
    const hist = parseDerivHistory(msg);
    if (hist.length) {
      for (const t of hist) this.emit(t);
      if (this.closedNote) this.emitStatus('closed', `${this.closedNote} (${hist.length} ticks)`);
      else this.emitStatus('live', `backfilled ${hist.length} ticks · tick volume, tick-rule side (approximation)`);
      return;
    }
    const t = parseDerivTick(msg);
    if (t) this.emit(t);
  }

  /**
   * Emits ticks in time order, deduping history overlap after a reconnect. Older seconds are dropped; within the
   * last second a tick is a duplicate only at an already-emitted price, so two different quotes in one second both
   * pass. (`tick.id` is the subscription id — the same on every frame — so it cannot key the dedupe.)
   */
  private emit(t: DerivTick): void {
    if (t.ts < this.lastTs) return;
    if (t.ts > this.lastTs) {
      this.lastTs = t.ts;
      this.seenPrices.clear();
    } else if (this.seenPrices.has(t.price)) return;
    this.seenPrices.add(t.price);
    this.emitTrade({ ts: t.ts, price: t.price, size: 1, side: this.rule.classify(t.price) });
  }
}

/** Footprint row size for a Deriv symbol from its pip size (active_symbols `pip_size`, e.g. 0.00001). */
export function derivRowSize(symbol: string, pip?: number): number {
  if (pip && pip > 0) return Number((pip * 10).toPrecision(6));
  if (/^frx.*JPY$/i.test(symbol)) return 0.01;
  if (/^frx(XAU|XPT|XPD)/i.test(symbol)) return 0.1;
  if (/^frx/i.test(symbol)) return 0.0001;
  if (/^cryBTC/i.test(symbol)) return 5;
  if (/^OTC_/i.test(symbol)) return 1;
  return 0.1;
}
