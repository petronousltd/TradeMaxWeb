import { FeedBase, ReconnectingSocket } from './feed';
import { loadCandles, saveCandlesSoon } from './candleStore';
import { publicFetch } from './publicRest';
import { TickRule } from './sideRules';
import { IS_WEB } from '../web/flags';

/**
 * Weltrade (weltrade.com/tools/charts → weltradecharts.com): the broker's public chart data, no account or key.
 * Endpoints (read from the chart app, verified live 2026-11-24):
 *  - symbols:  GET https://calc.sharewt.com/api/symbols → { data: { accountTypeList: { RAW_SPREAD: { symbols: { "EURUSD_r":
 *              { code, description, symbolGroup, pipSize, digits, contractSize, currencyBase, currencyProfit, bidLast, … } } },
 *              syntx: { … "BreakX 1200": { code: "BreakX-1200" } … }, Cent, micro, premium, pro } } } (CORS open). The chart trades the RAW_SPREAD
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
    for (const [key, s] of Object.entries(acc[type]?.symbols ?? {})) {
      // The stream and history name: SyntX keys are spaced ("FX Vol 60") but quoted as their code ("FX-Vol-60");
      // subscribing to the key is rejected (c: 1002) and never ticks.
      const code = String(s.code ?? key);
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

/**
 * Bare names (EURUSD, xauusd) → the chart's RAW_SPREAD code (EURUSD_r); SyntX names stay as they are. Once the symbol
 * list is loaded, names of other brokers are mapped to the closest one Weltrade has (pickWeltradeSymbol).
 */
export function normalizeWeltradeSymbol(raw: string): string {
  const s = raw.trim();
  if (!s) return 'EURUSD_r';
  if (specs.has(s)) return s;
  const up = s.toUpperCase().replace(/[/\s-]/g, '');
  if (specs.has(`${up}_r`)) return `${up}_r`;
  const bare = (x: string) => x.toUpperCase().replace(/[-_\s]+/g, '');
  for (const k of specs.keys()) if (bare(k) === bare(s)) return k;
  if (specs.size) return pickWeltradeSymbol(s);
  if (/\s/.test(s)) return s;
  if (/_r$/i.test(s)) return `${s.slice(0, -2).toUpperCase()}_r`;
  return `${up}_r`;
}

/** The list is loaded and does not hold this symbol (closed or no longer offered). */
export const weltradeUnlisted = (code: string): boolean => specs.size > 0 && !specs.has(code);
export const weltradeUnlistedNote = (code: string): string =>
  `Weltrade does not list ${code} right now (it hides some markets while they are closed): past candles still load if it has them, live prices may not come`;

/** The listed code of a family (e.g. FX-Vol-) whose number is nearest to n (ties go to the higher one). */
function nearestOf(prefix: string, n: number): string | undefined {
  let best: { k: string; d: number; v: number } | undefined;
  for (const k of specs.keys()) {
    // Compare with any separator (FX-Vol-60, FX Vol 60).
    const kk = k.toUpperCase().replace(/[-_\s]+/g, ' ');
    const pp = prefix.toUpperCase().replace(/[-_\s]+/g, ' ');
    if (!kk.startsWith(pp)) continue;
    const v = Number(kk.slice(pp.length));
    if (!Number.isFinite(v)) continue;
    const d = Math.abs(v - n);
    if (!best || d < best.d || (d === best.d && v > best.v)) best = { k, d, v };
  }
  return best?.k;
}

/**
 * A symbol Weltrade does not quote → the closest one it does: Deriv volatility indices (R_50, 1HZ75V) → the FX-Vol
 * index nearest in volatility; Boom (upward spikes) → GainX and Crash (drops) → PainX nearest in ticks per spike;
 * Deriv forex / crypto codes (frxEURUSD, cryBTCUSD), BTCUSDT and other bare pairs → their RAW_SPREAD code.
 * A real market is never swapped for a different one: Weltrade drops gold, silver and US indices from its list while
 * they are closed (seen 2026-12-26) but still serves their history, so an unlisted name keeps its own code
 * (XAUUSD → XAUUSD_r). Needs the symbol list loaded (ensureWeltradeSpecs).
 */
export function pickWeltradeSymbol(raw: string): string {
  const s = raw.trim();
  if (specs.has(s)) return s;
  const vol = /^(?:R_|1HZ)(\d+)V?$/i.exec(s);
  if (vol) return nearestOf('FX-Vol-', Number(vol[1])) ?? 'EURUSD_r';
  const boom = /^BOOM_?(\d+)/i.exec(s);
  if (boom) return nearestOf('GainX-', Number(boom[1])) ?? nearestOf('FX-Vol-', 60) ?? 'EURUSD_r';
  const crash = /^CRASH_?(\d+)/i.exec(s);
  if (crash) return nearestOf('PainX-', Number(crash[1])) ?? nearestOf('FX-Vol-', 60) ?? 'EURUSD_r';
  const bare = s.replace(/^(frx|cry|OTC_)/i, '').replace(/_r$/i, '').toUpperCase().replace(/[/\s-]/g, '');
  if (specs.has(`${bare}_r`)) return `${bare}_r`;
  const usd = bare.replace(/USD[TC]$/, 'USD');
  if (specs.has(`${usd}_r`)) return `${usd}_r`;
  for (const k of specs.keys()) if (k.toUpperCase() === `${bare}_R`) return k; // Apple → Apple_r
  if (/^(stpRNG|JD\d+|RDBEAR|RDBULL|STEP|RANGE)/i.test(s)) return nearestOf('FX-Vol-', 60) ?? 'EURUSD_r';
  if (!bare) return 'EURUSD_r';
  // Unlisted: a SyntX or stock name as typed (GainX-700, Tesla_r), a pair or index as its RAW_SPREAD code.
  if (/^(MAX|S?FX|Gain|Pain|Break|Switch|Trend|Flip|Fibo|Quad|Plus)[- ]?(X|Vol|GainX|PainX)\b/i.test(s) || (/_r$/.test(s) && /[a-z]/.test(s.slice(0, -2)) && /[A-Z]/.test(s))) return s;
  return `${bare}_r`;
}

// Weltrade's symbol server takes ~12 s for its 237 KB list and sends no cache headers. The parsed list is kept on the
// device: it is used at once on the next start (no wait to connect or to fill the symbol picker) and refreshed in the
// background once it is an hour old. One download is shared by every caller.
const SPECS_KEY = 'trademax.weltrade.specs.v1';
const SPECS_FRESH_MS = 60 * 60_000;
const SPECS_MAX_AGE_MS = 7 * 24 * 60 * 60_000;
let specsAt = 0;
function hydrateSpecs(): void {
  try {
    if (typeof localStorage === 'undefined') return;
    const v = JSON.parse(localStorage.getItem(SPECS_KEY) ?? 'null') as { at?: number; specs?: WeltradeSpec[] } | null;
    if (!v?.at || !Array.isArray(v.specs) || !v.specs.length || Date.now() - v.at > SPECS_MAX_AGE_MS) return;
    rememberWeltradeSpecs(v.specs);
    specsAt = v.at;
  } catch {
    /* storage unavailable or corrupt */
  }
}
hydrateSpecs();
/** True when the list at hand was loaded within the last hour. */
export const weltradeSpecsFresh = (): boolean => specs.size > 0 && Date.now() - specsAt < SPECS_FRESH_MS;
/** The kept list (any age up to 7 days), or none. */
export const cachedWeltradeSpecs = (): WeltradeSpec[] => [...specs.values()];

let specsLoad: Promise<WeltradeSpec[]> | undefined;
/** Downloads and parses the list (one shared download), remembers it and keeps it on the device. */
export function loadWeltradeSpecs(fetchFn: (url: string) => Promise<Response> = (u) => fetch(u)): Promise<WeltradeSpec[]> {
  specsLoad ??= fetchFn(WELTRADE_SYMBOLS_URL)
    .then((r) => (r.ok ? r.json() : Promise.reject(new Error(`HTTP ${r.status}`))))
    .then((j) => {
      const list = parseWeltradeSymbols(j);
      if (!list.length) throw new Error('empty list');
      rememberWeltradeSpecs(list);
      specsAt = Date.now();
      try {
        localStorage.setItem(SPECS_KEY, JSON.stringify({ at: specsAt, specs: list }));
      } catch {
        /* storage full / unavailable */
      }
      return list;
    })
    .finally(() => {
      specsLoad = undefined;
    });
  return specsLoad;
}

/**
 * Makes Weltrade's symbol list available so a feed can check its symbol. With a kept list it resolves at once (and
 * refreshes it in the background when stale). Resolves false when it cannot be loaded: the caller then connects anyway.
 */
export function ensureWeltradeSpecs(fetchFn: (url: string) => Promise<Response> = (u) => fetch(u)): Promise<boolean> {
  if (specs.size) {
    if (Date.now() - specsAt > SPECS_FRESH_MS) loadWeltradeSpecs(fetchFn).catch(() => {});
    return Promise.resolve(true);
  }
  return loadWeltradeSpecs(fetchFn).then(
    () => specs.size > 0,
    () => false,
  );
}

/** Footprint row size: 10 pips (from the symbol list), else a guess from the code. */
export function weltradeRowSize(code: string): number {
  const sp = specs.get(code);
  if (sp?.pip && sp.pip > 0) return Number((sp.pip * 10).toPrecision(6));
  if (/JPY/i.test(code)) return 0.01;
  if (/^XAU/i.test(code)) return 0.1;
  if (/^XAG/i.test(code)) return 0.01;
  if (/^[A-Z]{6}_r$/i.test(code)) return 0.0001;
  return 0.1;
}

// ── History: one paced queue for every caller (the API rate-limits hard) ────────────────────────────────────

/** Minimum gap between two history requests; a 429 pauses the queue for the server's Retry-After. */
export const WELTRADE_GAP_MS = 2200;
/** A history request gets this long (the server's proxy gives up at 20 s); then it is retried. */
export const WELTRADE_REQUEST_TIMEOUT_MS = 15_000;
/**
 * The paced queue: one request at a time, ≥ gap apart. The live chart's symbol goes first (a scanner sweeping dozens of
 * symbols must not leave the chart showing one candle for minutes); otherwise first come, first served.
 */
type Job = { pri: number; seq: number; go: () => Promise<void> };
const jobs: Job[] = [];
let pumping = false;
let jobSeq = 0;
let focusSymbol = '';
/** The symbol on the live chart: its history requests jump the queue. */
export function setWeltradeFocus(symbol: string): void {
  focusSymbol = symbol;
}
async function pump(): Promise<void> {
  if (pumping) return;
  pumping = true;
  try {
    while (jobs.length) {
      let k = 0;
      for (let i = 1; i < jobs.length; i++) if (jobs[i].pri > jobs[k].pri || (jobs[i].pri === jobs[k].pri && jobs[i].seq < jobs[k].seq)) k = i;
      const [job] = jobs.splice(k, 1);
      await job.go();
    }
  } finally {
    pumping = false;
  }
}
let nextAt = 0;
let pausedUntil = 0;
const waitCbs = new Set<(untilMs: number) => void>();
/** Notified when the rate limit pauses the queue (UI shows "waiting …"). Returns the unsubscribe. */
export function onWeltradeWait(cb: (untilMs: number) => void): () => void {
  waitCbs.add(cb);
  return () => waitCbs.delete(cb);
}
export const weltradePausedUntil = (): number => pausedUntil;
/** History requests waiting in the paced queue (the one being sent not counted). */
export const weltradeQueued = (): number => jobs.length;
/** Tests: reset the queue state. */
export function resetWeltradeQueue(): void {
  jobs.length = 0;
  pumping = false;
  focusSymbol = '';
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
export function weltradeHistory(symbol: string, resolutionMs: number, beforeMs: number, limit: number, signal?: AbortSignal, fetchFn: (url: string, init?: RequestInit) => Promise<Response> = publicFetch, gapMs = WELTRADE_GAP_MS, pri?: number): Promise<WeltradeBar[]> {
  const res = WELTRADE_RES[resolutionMs];
  if (!res) return Promise.reject(new Error(`Weltrade has no ${resolutionMs / 60_000}-minute candles`));
  const url = `${WELTRADE_HISTORY_URL}?symbol=${encodeURIComponent(symbol)}&to=${Math.floor(beforeMs / 1000)}&resolution=${res}&limit=${Math.max(1, Math.min(2000, Math.floor(limit)))}`;
  const run = async (): Promise<WeltradeBar[]> => {
    for (let attempt = 0; attempt < 4; attempt++) {
      // Cancelled while queued (the chart moved to another timeframe or symbol): leave without taking a slot, so the
      // request that replaced it is not held back by the gap of a request that never went out.
      if (signal?.aborted) throw new Error('aborted');
      const wait = Math.max(nextAt, pausedUntil) - Date.now();
      if (wait > 0) await sleep(wait, signal);
      nextAt = Date.now() + gapMs;
      // One request at a time: a reply that never comes must not hold every later request (timeframe switches, the
      // MTF read, scanners) for ever. Past the limit it counts as dropped and is retried.
      // A plain controller + timer (AbortSignal.any / .timeout are missing in older browsers, e.g. Safari before 17.4,
      // where using them failed every history request before it was sent).
      const ac = new AbortController();
      const timer = setTimeout(() => ac.abort(), WELTRADE_REQUEST_TIMEOUT_MS);
      const onAbort = () => ac.abort();
      signal?.addEventListener('abort', onAbort, { once: true });
      let r: Response;
      let json: unknown;
      try {
        r = await fetchFn(url, { signal: ac.signal });
        json = r.status === 429 || !r.ok ? undefined : await r.json();
      } catch (e) {
        // A dropped request ("Failed to fetch", a reset connection) is retried quietly before giving up.
        if (signal?.aborted || attempt >= 3) throw e;
        await sleep(1500 * (attempt + 1), signal);
        continue;
      } finally {
        clearTimeout(timer);
        signal?.removeEventListener('abort', onAbort);
      }
      if (r.status === 429) {
        const ra = num(r.headers.get('retry-after'), 60);
        pausedUntil = Date.now() + Math.min(600, Math.max(5, ra)) * 1000;
        for (const cb of waitCbs) cb(pausedUntil);
        continue;
      }
      if (!r.ok) throw new Error(`Weltrade history HTTP ${r.status}`);
      return parseWeltradeHistory(json);
    }
    throw new Error('Weltrade rate limit: try again in a few minutes');
  };
  return new Promise<WeltradeBar[]>((res, rej) => {
    jobs.push({ pri: pri ?? (symbol === focusSymbol ? 1 : 0), seq: jobSeq++, go: () => run().then(res, rej) });
    void pump();
  });
}

// ── History cache: seamless timeframe switches, scroll-back and reconnects ─────────────────────────────────
//
// Deriv sends history and live ticks over one socket, so its chart fills at once. Weltrade's history is a rate-limited
// REST API behind the paced queue above, so every timeframe switch, reconnect or scroll used to wait in that queue
// (and a burst ended in a ~5 min 429 pause). The cache keeps each symbol × timeframe's candles as one contiguous run:
// a repeat request is answered from memory and only the candles since the newest cached one are fetched; paging back
// extends the run. After the chart's first load the other common timeframes are prefetched at low priority.

interface CacheRun {
  bars: WeltradeBar[];
  /** When the newest end was last refreshed (ms). */
  at: number;
  /** The venue returned nothing before this time: no older history exists (not asked again). */
  floor?: number;
  /** The run is complete from here (≤ its first candle: a weekend before it was asked for and holds no candles). */
  from?: number;
}
const cache = new Map<string, CacheRun>();
const ckey = (symbol: string, ms: number) => `${symbol}|${ms}`;
/** Tests: clear the cache. */
export function resetWeltradeCache(): void {
  cache.clear();
  olderInflight.clear();
  diskTried.clear();
  diskLoading.clear();
}
// ── Saved on this device (candleStore): a reload gets the run back from disk and fetches only the delta ──
const diskKey = (k: string) => `weltrade|${k}`;
const diskTried = new Set<string>();
const diskLoading = new Map<string, Promise<void>>();
/** Load the saved run into the cache once per symbol × timeframe (no-op when memory already has it). */
function fromDisk(k: string): Promise<void> {
  if (cache.has(k) || diskTried.has(k)) return diskLoading.get(k) ?? Promise.resolve();
  diskTried.add(k);
  const p = loadCandles(diskKey(k)).then((d) => {
    if (d?.bars.length && !cache.has(k)) cache.set(k, { bars: d.bars, at: d.at, floor: d.floor, from: d.from });
  });
  diskLoading.set(k, p);
  return p.finally(() => diskLoading.delete(k));
}
/** Save the run a moment after its last change. */
const persist = (k: string): void => void saveCandlesSoon(diskKey(k), () => cache.get(k));
/** Requests a long absence may take to fetch the missing candles (more → only the newest window is fetched). */
export const WELTRADE_BRIDGE_PAGES = 10;
/** New candles onto the end of a run: the overlap is replaced, nothing before it is re-sorted (runs hold 100 000+). */
export function mergeTail(run: readonly WeltradeBar[], fresh: readonly WeltradeBar[]): WeltradeBar[] {
  if (!fresh.length) return run.slice();
  let t0 = Infinity;
  for (const b of fresh) if (b.t < t0) t0 = b.t;
  let i = run.length;
  while (i > 0 && run[i - 1].t >= t0) i--;
  // Only the run's end from the first new candle on is merged (newer copies win); everything before is kept as is.
  return run.slice(0, i).concat(mergeBars(run.slice(i), fresh));
}
/** Older-page requests in flight, by symbol × timeframe × `to`: parallel pages asking for the same page share one. */
const olderInflight = new Map<string, Promise<WeltradeBar[]>>();
/** Merge bars into a run (sorted, one bar per time; a newer copy of a bar replaces the older one). */
export function mergeBars(a: readonly WeltradeBar[], b: readonly WeltradeBar[]): WeltradeBar[] {
  const m = new Map<number, WeltradeBar>();
  for (const x of a) m.set(x.t, x);
  for (const x of b) m.set(x.t, x);
  return [...m.values()].sort((x, y) => x.t - y.t);
}
type Fetch = typeof weltradeHistory;
/**
 * Instant timeframe switch: `ms` candles built exactly from a fresher cached smaller timeframe of the same symbol
 * (UTC-aligned, so only timeframes that divide an hour: 2m … 30m, 1h). Undefined when no such run is cached.
 */
export function resampleFromCache(symbol: string, ms: number, n: number, now = Date.now()): WeltradeBar[] | undefined {
  if (ms > 3_600_000 || 3_600_000 % ms !== 0) return undefined;
  let best: WeltradeBar[] | undefined;
  let bestMs = 0;
  for (const [k, run] of cache) {
    const [sym, srcS] = k.split('|');
    const src = Number(srcS);
    if (sym !== symbol || !(src < ms) || ms % src !== 0 || src <= bestMs || !run.bars.length) continue;
    // Fresh: refreshed recently, so the newest candles are there (a stale run would leave a hole before the live ticks).
    if (now - run.at > Math.max(2 * src, 120_000)) continue;
    best = run.bars;
    bestMs = src;
  }
  if (!best) return undefined;
  const out: WeltradeBar[] = [];
  for (const b of best) {
    const t = Math.floor(b.t / ms) * ms;
    const cur = out[out.length - 1];
    if (cur && cur.t === t) {
      cur.h = Math.max(cur.h, b.h);
      cur.l = Math.min(cur.l, b.l);
      cur.c = b.c;
    } else out.push({ t, o: b.o, h: b.h, l: b.l, c: b.c });
  }
  // The oldest candle is partial when the run starts mid-candle.
  if (out.length && best[0].t !== out[0].t) out.shift();
  return out.slice(-n);
}
/**
 * The newest `n` candles. From the cache when it is fresh (refreshed within the last candle), else only the missing
 * window is requested and merged. `now` and `fetchHist` are injectable for tests.
 */
export async function weltradeLatest(symbol: string, ms: number, n: number, signal?: AbortSignal, fetchHist: Fetch = weltradeHistory, now = Date.now(), pri?: number): Promise<WeltradeBar[]> {
  const k = ckey(symbol, ms);
  await fromDisk(k);
  const run = cache.get(k);
  if (run && run.bars.length >= Math.min(n, 1) && now - run.at < Math.min(ms, 60_000)) return run.bars.slice(-n);
  if (!run) {
    // Not cached yet: answer at once from a smaller cached timeframe, and fetch the real candles in the background
    // (they serve the next request; the rate-limited queue no longer holds the chart empty for seconds).
    const quick = resampleFromCache(symbol, ms, n, now);
    if (quick && quick.length >= Math.min(n, 100)) {
      fetchHist(symbol, ms, now + ms, n, undefined, undefined, undefined, -1)
        .then((b) => {
          if (b.length && !cache.has(k)) {
            cache.set(k, { bars: b, at: Date.now() });
            persist(k);
          }
        })
        .catch(() => undefined);
      return quick;
    }
  }
  // Cached but out of date, with a fresher smaller timeframe in memory: the cached candles plus that run's resampled
  // tail answer at once (a seamless switch back to a timeframe seen before); the missing window refreshes behind.
  if (run && run.bars.length && !signal?.aborted) {
    const tail = resampleFromCache(symbol, ms, n, now);
    const lastT = run.bars[run.bars.length - 1].t;
    if (tail?.length && tail[0].t <= lastT + ms) {
      const stitched = mergeBars(run.bars, tail);
      const need = Math.ceil((now - lastT) / ms) + 2;
      fetchHist(symbol, ms, now + ms, Math.min(2000, need), undefined, undefined, undefined, -1)
        .then((fresh) => {
          const cur = cache.get(k);
          if (fresh.length && cur) {
            cache.set(k, { ...cur, bars: mergeTail(cur.bars, fresh), at: Date.now() });
            persist(k);
          }
        })
        .catch(() => undefined);
      return stitched.slice(-n);
    }
  }
  let bars: WeltradeBar[];
  if (run && run.bars.length) {
    const last = run.bars[run.bars.length - 1].t;
    // Only the candles since the newest cached one (+2 to redraw the forming candle); a long gap → a full request.
    const need = Math.ceil((now - last) / ms) + 2;
    if (need <= 2000) bars = mergeTail(run.bars, await fetchHist(symbol, ms, now + ms, need, signal, undefined, undefined, pri));
    else if (need <= 2000 * WELTRADE_BRIDGE_PAGES) {
      // Back after a while (the run came from disk): page back from now to the newest saved candle, so the months
      // already saved stay. Weltrade's limit is a time window, so empty pages (weekends) are stepped over.
      let got: WeltradeBar[] = [];
      for (let to = now + ms; to > last; to -= 2000 * ms) got = mergeBars(await fetchHist(symbol, ms, to, 2000, signal, undefined, undefined, pri), got);
      bars = mergeTail(run.bars, got);
    } else bars = await fetchHist(symbol, ms, now + ms, n, signal, undefined, undefined, pri);
  } else bars = await fetchHist(symbol, ms, now + ms, n, signal, undefined, undefined, pri);
  if (bars.length) {
    // The known start of the history survives a refresh of the newest end (when the run was kept).
    const kept = run?.bars.length && bars[0].t <= run.bars[0].t;
    cache.set(k, { bars, at: now, ...(kept && run.floor !== undefined ? { floor: run.floor } : {}), ...(kept && run.from !== undefined ? { from: run.from } : {}) });
    persist(k);
  }
  return bars.slice(-n);
}
/** `n` candles before `before`: from the cache when it holds them, else the run is extended back with one request. */
export async function weltradeOlder(symbol: string, ms: number, n: number, before: number, signal?: AbortSignal, fetchHist: Fetch = weltradeHistory): Promise<WeltradeBar[]> {
  const k = ckey(symbol, ms);
  await fromDisk(k);
  const run = cache.get(k);
  const have = run ? run.bars.filter((b) => b.t < before) : [];
  if (have.length >= n) return have.slice(-n);
  // Ask from the oldest cached candle when the request starts inside the run (keeps the run contiguous).
  const to = run && run.bars.length && before >= run.bars[0].t && before <= run.bars[run.bars.length - 1].t + ms ? run.bars[0].t : before;
  // Known end of the venue's history: nothing older to fetch.
  if (run?.floor !== undefined && to <= run.floor) return have.slice(-n);
  // The chart pages several windows back at once; inside the cached run they all become this same request.
  const fk = `${k}|${to}`;
  let p = olderInflight.get(fk);
  if (!p) {
    p = fetchHist(symbol, ms, to, n, signal).finally(() => olderInflight.delete(fk));
    olderInflight.set(fk, p);
  }
  const got = await p;
  const cur = cache.get(k);
  // Weltrade's limit is a time window: this page covers [to − n·ms, to). It joins the run without a hole when its
  // window reaches the run's start as it is NOW — the chart sends several pages at once, so the page above may have
  // extended the run while this one waited in the queue.
  const start = cur?.bars[0] ? Math.min(cur.from ?? Infinity, cur.bars[0].t) : undefined;
  if (cur && start !== undefined && to >= start && to - n * ms < start) {
    cur.from = to - n * ms;
    // Empty only means "no history" when the window spans more than a weekend / holiday (~4 days) before the run.
    if (!got.some((b) => b.t < start)) {
      if (start - (to - n * ms) >= 4 * 86_400_000) cur.floor = start;
    }
    else {
      const g = got.filter((b) => b.t < cur.bars[0].t).sort((x, y) => x.t - y.t);
      // Older page before the run (the usual case): put in front, no re-sort of the whole run.
      cur.bars = g.length === got.length ? g.concat(cur.bars) : mergeBars(got, cur.bars);
    }
    persist(k);
  }
  return mergeBars(got, have)
    .filter((b) => b.t < before)
    .slice(-n);
}
/** Timeframes prefetched for the chart's symbol after its first load (low priority, never during a rate-limit pause). */
export const WELTRADE_PREFETCH = [300_000, 900_000, 3_600_000, 60_000, 14_400_000];
const prefetched = new Set<string>();
export function prefetchWeltrade(symbol: string, exceptMs: number, n = 1000, fetchHist: Fetch = weltradeHistory): void {
  for (const ms of WELTRADE_PREFETCH.filter((x) => x !== exceptMs).slice(0, 3)) {
    const k = ckey(symbol, ms);
    if (prefetched.has(k) || cache.has(k)) continue;
    prefetched.add(k);
    setTimeout(() => {
      if (Date.now() < pausedUntil || focusSymbol !== symbol) {
        prefetched.delete(k);
        return;
      }
      weltradeLatest(symbol, ms, n, undefined, fetchHist, Date.now(), -1).catch(() => prefetched.delete(k));
    }, 3000);
  }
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
  // The web build's server proxies it too (server/proxy.ts), on any host name.
  if ((IS_WEB || !desktop) && /^https?:$/.test(location.protocol) && (IS_WEB || /^(localhost|127\.0\.0\.1)$/.test(location.hostname))) return `${location.protocol === 'https:' ? 'wss' : 'ws'}://${location.host}/xws/weltrade/ws`;
  return WELTRADE_WS;
}

export class WeltradeFeed extends FeedBase {
  readonly name = 'Weltrade (tick data)';
  readonly hasDepth = false;
  /** Not readonly: an unknown symbol is swapped for the closest Weltrade one when the feed starts. */
  symbol: string;
  /** Set when the asked-for symbol was auto-picked to another one. */
  autoPicked?: { from: string; to: string };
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
    // The live chart's symbol: its history requests go ahead of scanner / Report ones.
    setWeltradeFocus(this.symbol);
    // Weltrade acknowledges a subscription to any name and then just sends heartbeats, so an unknown symbol (e.g. a
    // Deriv "R_50" carried over from another feed) would sit "live" with no prices. Check it against the symbol list.
    this.stopped = false;
    this.emitStatus('connecting', 'checking the Weltrade symbol list');
    void ensureWeltradeSpecs().then((known) => {
      if (this.stopped) return;
      if (known && !specs.has(this.symbol)) {
        // Auto-pick the closest symbol Weltrade does quote (R_50 → FX-Vol-60 …) instead of streaming nothing.
        const was = this.symbol;
        this.symbol = pickWeltradeSymbol(this.raw);
        if (this.symbol !== was) {
          setWeltradeFocus(this.symbol);
          this.autoPicked = { from: this.raw.trim() || was, to: this.symbol };
          this.emitStatus('connecting', `${this.autoPicked.from} is not on Weltrade: using ${this.symbol}`);
        }
        if (weltradeUnlisted(this.symbol)) this.emitStatus('connecting', weltradeUnlistedNote(this.symbol));
      }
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
