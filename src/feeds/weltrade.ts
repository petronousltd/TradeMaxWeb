import { FeedBase, ReconnectingSocket } from './feed';
import { publicFetch } from './publicRest';
import { TickRule } from './sideRules';

/**
 * Weltrade (weltrade.com/tools/charts → weltradecharts.com): the broker's public chart data, no account or key.
 * Endpoints (read from the chart app, verified live 2026-11-24):
 *  - symbols:  GET https://calc.sharewt.com/api/symbols → { data: { accountTypeList: { RAW_SPREAD: { symbols: { "EURUSD_r":
 *              { code, description, symbolGroup, pipSize, digits, contractSize, currencyBase, currencyProfit, bidLast, … } } },
 *              syntx: { … "BreakX 1200" … }, Cent, micro, premium, pro } } } (CORS open). The chart trades the RAW_SPREAD
 *              codes (suffix _r) and the SyntX synthetics; groups: Forex Majors / Minors, Metals, Commodities, Crypto,
 *              Indices CFDs, Stocks / CFD on US Stocks, Synthetics (shown as SyntX).
 *  - history:  GET https://weltradecharts.com/v1/charts/history?symbol=EURUSD_r&to=<unix s>&resolution=<1|5|15|30|60|240|1D>&limit=2000
 *              → { status: "success", data: [{ t (unix s, UTC), o, h, l, c }], timeZoneOffset } — bid candles, no volume,
 *              oldest first, bars opening before `to`. Paging: `to` = the oldest bar's time. Verified depth: 15m 3+ months,
 *              1m 40+ days. No CORS header → publicFetch (desktop main process / Vite proxy).
 *              RATE LIMITED: ~15 quick requests → HTTP 429 with Retry-After ≈ 300 s; every request goes through one paced queue.
 *  - live:     wss://ws.weltradecharts.com:9443/ws, JSON { event, data }: → {"event":"s","data":["EURUSD_r"]} (subscribe),
 *              "u" (unsubscribe); ← {"event":"t","data":{"s":"EURUSD_r","b":1.16207,"a":1.16219,"t":1795511175956,…}} ticks
 *              (bid / ask, ms), "qhb" heartbeats. The server checks the Origin: the desktop app sets it on the socket
 *              (electron/main.cjs), the dev server proxies /xws/weltrade (vite.config.ts).
 *
 * TICK-BASED: quotes, not trades (no volume, no aggressor). Each new bid is emitted as a size-1 tick with the side from
 * the tick rule, like the Deriv feed; candles are bid candles, the same as Weltrade's own chart.
 */
export const WELTRADE_SYMBOLS_URL = 'https://calc.sharewt.com/api/symbols';
export const WELTRADE_HISTORY_URL = 'https://weltradecharts.com/v1/charts/history';
export const WELTRADE_WS = 'wss://ws.weltradecharts.com:9443/ws';

/** Venue intervals (ms) → the history API's resolution codes. */
export const WELTRADE_RES: Record<number, string> = { 60_000: '1', 300_000: '5', 900_000: '15', 1_800_000: '30', 3_600_000: '60', 14_400_000: '240', 86_400_000: '1D' };

export interface WeltradeSpec {
  code: string;
  name: string;
  group: string;
  pip: number;
  digits: number;
  contractSize: number;
  base: string;
  quote: string;
  last?: number;
}

type Json = Record<string, unknown>;
const num = (v: unknown, d = NaN) => (typeof v === 'number' && Number.isFinite(v) ? v : typeof v === 'string' && v.trim() !== '' && Number.isFinite(Number(v)) ? Number(v) : d);

/** The chart's universe from /api/symbols: RAW_SPREAD (…_r) and SyntX, with their groups. */
export function parseWeltradeSymbols(json: unknown): WeltradeSpec[] {
  const acc = ((json as Json)?.data as Json | undefined)?.accountTypeList as Record<string, { symbols?: Record<string, Json> }> | undefined;
  if (!acc) return [];
  const out: WeltradeSpec[] = [];
  const seen = new Set<string>();
  for (const type of ['RAW_SPREAD', 'syntx']) {
    for (const [code, s] of Object.entries(acc[type]?.symbols ?? {})) {
      if (seen.has(code)) continue;
      seen.add(code);
      const group = String(s.symbolGroup ?? (type === 'syntx' ? 'Synthetics' : ''));
      const pip = num(s.pipSize, 0);
      out.push({
        code,
        name: String(s.description ?? code),
        group: group === 'Synthetics' ? 'SyntX' : group,
        pip,
        digits: num(s.digits, pip > 0 ? Math.max(0, Math.round(-Math.log10(pip))) : 2),
        contractSize: num(s.contractSize, 1),
        base: String(s.currencyBase ?? code.replace(/_r$/, '')),
        quote: String(s.currencyProfit ?? ''),
        last: Number.isFinite(num(s.bidLast)) ? num(s.bidLast) : undefined,
      });
    }
  }
  return out;
}

/** Symbol → spec, filled when the symbol list loads (row size, categories, the report's market groups). */
const specs = new Map<string, WeltradeSpec>();
export const weltradeSpec = (code: string): WeltradeSpec | undefined => specs.get(code);
export function rememberWeltradeSpecs(list: readonly WeltradeSpec[]): void {
  for (const s of list) specs.set(s.code, s);
}

/** Bare names (EURUSD, xauusd) → the chart's RAW_SPREAD code (EURUSD_r); SyntX names stay as they are. */
export function normalizeWeltradeSymbol(raw: string): string {
  const s = raw.trim();
  if (!s) return 'EURUSD_r';
  if (specs.has(s)) return s;
  const up = s.toUpperCase().replace(/[/\s-]/g, '');
  if (specs.has(`${up}_r`)) return `${up}_r`;
  for (const k of specs.keys()) if (k.toUpperCase() === s.toUpperCase()) return k;
  if (/\s/.test(s)) return s;
  if (/_r$/i.test(s)) return `${s.slice(0, -2).toUpperCase()}_r`;
  return `${up}_r`;
}

/**
 * Loads Weltrade's symbol list once (CORS-open) so a feed can check its symbol. Resolves false when it cannot be
 * loaded: the caller then connects anyway rather than block on the list.
 */
let specsLoad: Promise<boolean> | undefined;
export function ensureWeltradeSpecs(fetchFn: (url: string) => Promise<Response> = (u) => fetch(u)): Promise<boolean> {
  if (specs.size) return Promise.resolve(true);
  specsLoad ??= fetchFn(WELTRADE_SYMBOLS_URL)
    .then((r) => (r.ok ? r.json() : Promise.reject(new Error(`HTTP ${r.status}`))))
    .then((j) => {
      rememberWeltradeSpecs(parseWeltradeSymbols(j));
      return specs.size > 0;
    })
    .catch(() => {
      specsLoad = undefined;
      return false;
    });
  return specsLoad;
}

/** Why a symbol gets no prices on Weltrade, with real alternatives (SyntX ones for Deriv-style names). */
export function weltradeUnknownMessage(raw: string, code: string): string {
  const deriv = /^(R_\d+|1HZ\d+V|BOOM|CRASH|stpRNG|JD\d+|RDBEAR|RDBULL|frx|cry)/i.test(raw.trim());
  const pick = (re: RegExp) => [...specs.keys()].filter((k) => re.test(k)).slice(0, 4);
  const alt = deriv ? pick(/^(FX-Vol|GainX|PainX|BreakX)/i) : pick(/^(EURUSD|XAUUSD|BTCUSD|US30)/i);
  const what = raw.trim() && raw.trim() !== code ? `“${raw.trim()}” (${code})` : `“${code}”`;
  return `${what} is not a Weltrade symbol, so it has no prices${deriv ? ' (it is a Deriv name; Weltrade’s synthetics are SyntX)' : ''}. Pick one from the Weltrade list${alt.length ? `, e.g. ${alt.join(', ')}` : ''}.`;
}

/** Footprint row size: 10 pips (from the symbol list), else a guess from the code. */
export function weltradeRowSize(code: string): number {
  const sp = specs.get(code);
  if (sp?.pip && sp.pip > 0) return Number((sp.pip * 10).toPrecision(6));
  if (/JPY/i.test(code)) return 0.01;
  if (/^XAU/i.test(code)) return 0.1;
  if (/^[A-Z]{6}_r$/i.test(code)) return 0.0001;
  return 0.1;
}

// ── History: one paced queue for every caller (the API rate-limits hard) ────────────────────────────────────

/** Minimum gap between two history requests; a 429 pauses the queue for the server's Retry-After. */
export const WELTRADE_GAP_MS = 2200;
let chain: Promise<unknown> = Promise.resolve();
let nextAt = 0;
let pausedUntil = 0;
const waitCbs = new Set<(untilMs: number) => void>();
/** Notified when the rate limit pauses the queue (UI shows "waiting …"). Returns the unsubscribe. */
export function onWeltradeWait(cb: (untilMs: number) => void): () => void {
  waitCbs.add(cb);
  return () => waitCbs.delete(cb);
}
export const weltradePausedUntil = (): number => pausedUntil;
/** Tests: reset the queue state. */
export function resetWeltradeQueue(): void {
  chain = Promise.resolve();
  nextAt = 0;
  pausedUntil = 0;
}

const sleep = (ms: number, signal?: AbortSignal) =>
  new Promise<void>((res, rej) => {
    if (signal?.aborted) return rej(new Error('aborted'));
    const t = setTimeout(res, ms);
    signal?.addEventListener('abort', () => (clearTimeout(t), rej(new Error('aborted'))), { once: true });
  });

export interface WeltradeBar {
  t: number;
  o: number;
  h: number;
  l: number;
  c: number;
}

/** History reply → bars (ms, oldest first); [] for "no data". Throws on a malformed reply. */
export function parseWeltradeHistory(json: unknown): WeltradeBar[] {
  const j = json as { status?: string; data?: unknown };
  if (j?.status === 'error') return [];
  if (!Array.isArray(j?.data)) throw new Error('unexpected Weltrade history reply');
  const out: WeltradeBar[] = [];
  for (const r of j.data as Json[]) {
    const t = num(r.t) * 1000;
    const o = num(r.o);
    const h = num(r.h);
    const l = num(r.l);
    const c = num(r.c);
    if (Number.isFinite(t) && Number.isFinite(c) && h >= l) out.push({ t, o: Number.isFinite(o) ? o : c, h, l, c });
  }
  return out.sort((a, b) => a.t - b.t);
}

/** Up to `limit` (≤ 2000) bars of `resolutionMs` opening before `beforeMs`, through the paced queue. */
export function weltradeHistory(symbol: string, resolutionMs: number, beforeMs: number, limit: number, signal?: AbortSignal, fetchFn: (url: string, init?: RequestInit) => Promise<Response> = publicFetch, gapMs = WELTRADE_GAP_MS): Promise<WeltradeBar[]> {
  const res = WELTRADE_RES[resolutionMs];
  if (!res) return Promise.reject(new Error(`Weltrade has no ${resolutionMs / 60_000}-minute candles`));
  const url = `${WELTRADE_HISTORY_URL}?symbol=${encodeURIComponent(symbol)}&to=${Math.floor(beforeMs / 1000)}&resolution=${res}&limit=${Math.max(1, Math.min(2000, Math.floor(limit)))}`;
  const run = async (): Promise<WeltradeBar[]> => {
    for (let attempt = 0; attempt < 4; attempt++) {
      const wait = Math.max(nextAt, pausedUntil) - Date.now();
      if (wait > 0) await sleep(wait, signal);
      nextAt = Date.now() + gapMs;
      const r = await fetchFn(url, { signal });
      if (r.status === 429) {
        const ra = num(r.headers.get('retry-after'), 60);
        pausedUntil = Date.now() + Math.min(600, Math.max(5, ra)) * 1000;
        for (const cb of waitCbs) cb(pausedUntil);
        continue;
      }
      if (!r.ok) throw new Error(`Weltrade history HTTP ${r.status}`);
      return parseWeltradeHistory(await r.json());
    }
    throw new Error('Weltrade rate limit: try again in a few minutes');
  };
  const p = chain.then(run, run);
  chain = p.catch(() => undefined);
  return p;
}

// ── Live ticks ────────────────────────────────────────────────────────────────

export interface WeltradeTick {
  symbol: string;
  ts: number;
  bid: number;
  ask?: number;
}
/** {"event":"t","data":{s,b,a,t}} → tick; anything else → undefined. */
export function parseWeltradeTick(msg: unknown): WeltradeTick | undefined {
  const m = msg as { event?: string; data?: Json };
  if (m?.event !== 't' || !m.data) return undefined;
  const bid = num(m.data.b);
  const ts = num(m.data.t);
  if (!Number.isFinite(bid) || !Number.isFinite(ts)) return undefined;
  const ask = num(m.data.a);
  return { symbol: String(m.data.s ?? ''), ts, bid, ask: Number.isFinite(ask) ? ask : undefined };
}

/** The socket URL: direct in the desktop app (it sets the Origin), the Vite proxy in the dev server. */
export function weltradeWsUrl(): string {
  if (typeof window === 'undefined') return WELTRADE_WS;
  const desktop = !!(window as unknown as { trademaxDesktop?: unknown }).trademaxDesktop;
  if (!desktop && /^https?:$/.test(location.protocol) && /^(localhost|127\.0\.0\.1)$/.test(location.hostname)) return `${location.protocol === 'https:' ? 'wss' : 'ws'}://${location.host}/xws/weltrade/ws`;
  return WELTRADE_WS;
}

export class WeltradeFeed extends FeedBase {
  readonly name = 'Weltrade (tick data)';
  readonly hasDepth = false;
  readonly symbol: string;
  private readonly socket: ReconnectingSocket;
  private readonly rule = new TickRule();
  private lastBid = NaN;
  private lastTs = 0;
  private stopped = false;
  /** The symbol as asked for (before normalising), for messages. */
  private readonly raw: string;
  /** Last bid / ask (the spread). */
  bid?: number;
  ask?: number;

  constructor(
    symbol = 'EURUSD_r',
    readonly rowSizeHint = 0.0001,
  ) {
    super();
    this.raw = symbol;
    this.symbol = normalizeWeltradeSymbol(symbol);
    this.socket = new ReconnectingSocket(weltradeWsUrl, {
      onOpen: () => this.socket.send(JSON.stringify({ event: 's', data: [this.symbol] })),
      onMessage: (m) => this.onMessage(m),
      onStatus: (s, d) => this.emitStatus(s, d),
      // Heartbeats arrive even when the market is closed, so silence means a dead socket.
      idleMs: 120_000,
    });
  }

  start(): void {
    // Weltrade acknowledges a subscription to any name and then just sends heartbeats, so an unknown symbol (e.g. a
    // Deriv "R_50" carried over from another feed) would sit "live" with no prices. Check it against the symbol list.
    this.stopped = false;
    this.emitStatus('connecting', 'checking the Weltrade symbol list');
    void ensureWeltradeSpecs().then((known) => {
      if (this.stopped) return;
      if (known && !specs.has(this.symbol)) return this.emitStatus('error', weltradeUnknownMessage(this.raw, this.symbol));
      this.socket.start();
    });
  }

  stop(): void {
    this.stopped = true;
    this.socket.send(JSON.stringify({ event: 'u', data: [this.symbol] }));
    this.socket.stop();
    this.emitStatus('stopped');
  }

  /** Feeds a decoded frame (also used by tests). */
  onMessage(m: unknown): void {
    const t = parseWeltradeTick(m);
    if (!t || t.symbol !== this.symbol) return;
    this.bid = t.bid;
    this.ask = t.ask;
    // A tick only counts when the bid moves (ask-only updates are not prints); keep time monotonic.
    if (t.bid === this.lastBid) return;
    this.lastBid = t.bid;
    const ts = Math.max(t.ts, this.lastTs);
    this.lastTs = ts;
    this.emitTrade({ ts, price: t.bid, size: 1, side: this.rule.classify(t.bid) });
  }
}
