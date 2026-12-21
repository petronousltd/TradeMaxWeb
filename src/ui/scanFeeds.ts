/**
 * Shared by the strategy scanners (POI·CISD, CRT·IRL, AMD Fractal, BOE, CRT·Loc, ICC, Sniper 50%, Sweeps & IFVGs,
 * Engulfing Bar, Spike Sniper): scan every market of the feeds you tick, not only the chart's feed, rescan
 * continuously or every N minutes, and start on their own — so with Auto refresh on, the alerts keep coming after a
 * restart (and from the web version's 24/7 alert engine) without pressing Scan first.
 *   - feeds: none ticked = the chart's feed (as before); any ticked = those feeds, whatever the chart shows;
 *   - max: "Top N" by the feed's own ordering, or 0 = all markets of each feed;
 *   - auto: minutes between scans, CONTINUOUS = the next scan starts shortly after the last one ends;
 *   - alerts carry their market (symbol, feed, timeframe), so the message names that market and is filtered by its
 *     feed; a scanner only alerts when a market's stage changes, and the same alert is never sent twice
 *     (src/notify/outbox.ts dedupe + the web server's memory of sent alerts).
 */
import { fetchHistoryBars } from '../feeds/history';
import { fetchSymbols, type SymbolInfo } from '../feeds/symbols';
import { parseWatchlist } from '../indicators/iccScan';
import { IS_WEB } from '../web/flags';

const M = 60_000;

/** Auto refresh value for "Continuous": the next scan starts CONTINUOUS_PAUSE_MS after the last one finished. */
export const CONTINUOUS = -1;
export const CONTINUOUS_PAUSE_MS = 30_000;

/** Auto refresh choices: [minutes, label]; 0 = off, CONTINUOUS = back-to-back. */
export const AUTO_CHOICES: Array<[number, string]> = [
  [0, 'Off'],
  [CONTINUOUS, 'Continuous'],
  [1, '1 min'],
  [5, '5 min'],
  [15, '15 min'],
  [60, '60 min'],
];

/** "Top N" choices of the Assets field; 0 = every market of each feed. */
export const MAX_CHOICES: Array<[number, string]> = [
  [30, 'Top 30'],
  [80, 'Top 80'],
  [150, 'Top 150'],
  [400, 'Top 400'],
  [0, 'All markets'],
];

/**
 * Feeds a scanner cannot scan: files / synthetic data, multi-feed views, local bridges (NT8 / MT5 / ATAS / DTC),
 * FIX venues, and vendors that need your login or a paid plan for history (checked feed by feed, 2026-11-30).
 */
const NOT_SCANNABLE = new Set(['synthetic', 'csv', 'venue-file', 'replay', 'multi', 'multi-open', 'spread', 'ninja', 'mt5', 'apex', 'rithmic', 'ib', 'iqfeed', 'exante', 'finnhub', 'alpaca', 'oanda']);
const NOT_SCANNABLE_PREFIX = ['atas', 'fx-', 'dxfeed', 'databento', 'lse'];
export const scannableFeed = (kind: string): boolean => !NOT_SCANNABLE.has(kind) && !NOT_SCANNABLE_PREFIX.some((p) => kind.startsWith(p));

/** "Vest Markets — GC-PERP gold, CL oil …" → "Vest Markets". */
export const shortName = (label: string): string => label.split(/\s[—–]\s/)[0].trim() || label;

/** The chart's feed choices that a scanner can scan: [kind, label]. */
export function scanFeedChoices(doc: Pick<Document, 'getElementById'> | undefined = typeof document === 'undefined' ? undefined : document): Array<[string, string]> {
  const sel = doc?.getElementById('feed') as HTMLSelectElement | null | undefined;
  if (!sel) return [];
  return Array.from(sel.options)
    .filter((o) => o.value && scannableFeed(o.value))
    .map((o) => [o.value, shortName(o.textContent ?? o.value)] as [string, string]);
}

/** The feeds a scan covers: the ticked ones, or the chart's feed when none is ticked. */
export const scanFeedsOf = (feeds: readonly string[] | undefined, chartKind: string): string[] => (feeds?.length ? [...new Set(feeds)] : [chartKind]);

export function toggleFeed(feeds: readonly string[] | undefined, kind: string, on: boolean): string[] {
  const s = new Set(feeds ?? []);
  if (on) s.add(kind);
  else s.delete(kind);
  return [...s];
}

/** Key of one market across feeds (scan memory). */
export const marketKey = (kind: string, symbol: string): string => `${kind}|${symbol}`;
export const splitMarketKey = (key: string): { kind: string; symbol: string } => {
  const i = key.indexOf('|');
  return i < 0 ? { kind: '', symbol: key } : { kind: key.slice(0, i), symbol: key.slice(i + 1) };
};

export interface UniverseOpts {
  feeds: string[];
  /** 0 = all markets. */
  max: number;
  source: 'market' | 'list';
  /** "My watchlist" symbols (of the first feed). */
  list: string;
  fetchSymbolsFn?: (kind: string) => Promise<{ symbols: SymbolInfo[]; fallback?: boolean; error?: string }>;
}

export interface UniverseResult {
  markets: Array<{ kind: string; info: SymbolInfo }>;
  /** Feeds whose symbol list could not be loaded. */
  failed: Array<{ kind: string; error: string }>;
}

/** Every market to scan, feed by feed. */
export async function marketUniverse(o: UniverseOpts): Promise<UniverseResult> {
  const fetchFn = o.fetchSymbolsFn ?? fetchSymbols;
  const markets: UniverseResult['markets'] = [];
  const failed: UniverseResult['failed'] = [];
  if (o.source === 'list') {
    const kind = o.feeds[0];
    const syms = parseWatchlist(o.list);
    if (!syms.length) throw new Error('the watchlist is empty');
    let known: SymbolInfo[] = [];
    try {
      known = (await fetchFn(kind)).symbols;
    } catch {
      known = [];
    }
    for (const s of syms) markets.push({ kind, info: known.find((k) => k.symbol === s) ?? known.find((k) => k.symbol.toLowerCase() === s.toLowerCase()) ?? { symbol: s, base: s, quote: '' } });
    return { markets, failed };
  }
  for (const kind of o.feeds) {
    try {
      const list = await fetchFn(kind);
      // A failed download returns a short built-in list: scanning it would quietly skip most markets (and alert the
      // rest as "new" when the full list comes back) — the feed is reported and tried again next pass instead.
      if (list.fallback) throw new Error(`symbol list unavailable${list.error ? ` (${String(list.error).slice(0, 60)})` : ''}`);
      const all = list.symbols;
      if (!all.length) throw new Error('no symbol list');
      for (const info of o.max > 0 ? all.slice(0, o.max) : all) markets.push({ kind, info });
    } catch (e) {
      failed.push({ kind, error: String((e as Error)?.message ?? e).slice(0, 80) });
    }
  }
  if (!markets.length)
    throw new Error(failed.length === 1 ? `the ${failed[0].kind} feed has no symbol list — pick a venue or use My watchlist` : 'none of the ticked feeds gave a symbol list');
  return { markets, failed };
}

/**
 * Whether an automatic scan is due: CONTINUOUS = CONTINUOUS_PAUSE_MS after the last scan ended, else every `autoMin`
 * minutes; the first one starts on its own `firstAfterMs` after the scanner started (no manual Scan needed).
 */
export function autoScanDue(autoMin: number, lastScan: number, startedAt: number, now: number, firstAfterMs = 20_000): boolean {
  if (!autoMin) return false;
  if (!lastScan) return now - startedAt >= firstAfterMs;
  return now - lastScan >= (autoMin === CONTINUOUS ? CONTINUOUS_PAUSE_MS : autoMin * M);
}

/** "next refresh in …" text for the progress line. */
export const autoText = (autoMin: number): string => (autoMin === CONTINUOUS ? 'scanning continuously' : autoMin ? `next refresh in ${autoMin} min` : '');

const esc = (s: string) => s.replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);

/** The "Top N / All markets" dropdown (data-<attr>="max"). */
export function maxSelectHtml(attr: string, max: number): string {
  return `<select data-${attr}="max" title="How many markets of each feed">${MAX_CHOICES.map(([v, l]) => `<option value="${v}"${v === max ? ' selected' : ''}>${l}</option>`).join('')}</select>`;
}

/** The Auto refresh dropdown (data-<attr>="auto"). */
export function autoSelectHtml(attr: string, auto: number): string {
  return `<select data-${attr}="auto">${AUTO_CHOICES.map(([v, l]) => `<option value="${v}"${v === auto ? ' selected' : ''}>${l}</option>`).join('')}</select>`;
}

/** Feeds picker (data-<attr>="feed" checkboxes): none ticked = the chart's feed. */
export function feedsPickerHtml(attr: string, feeds: readonly string[] | undefined, chartKind: string, choices = scanFeedChoices()): string {
  const on = new Set(feeds ?? []);
  const label = (k: string) => choices.find(([v]) => v === k)?.[1] ?? k;
  const summary = on.size ? (on.size === 1 ? label([...on][0]) : `${on.size} feeds`) : `Chart feed (${label(chartKind)})`;
  return `<details class="sf-feeds"><summary title="Scan the markets of these feeds (none ticked = the chart's feed)">Feeds: <b>${esc(summary)}</b></summary><div class="sf-list">${choices
    .map(([k, l]) => `<label><input type="checkbox" data-${attr}="feed" value="${esc(k)}"${on.has(k) ? ' checked' : ''}> ${esc(l)}</label>`)
    .join('')}</div></details>`;
}

/** Style for the feeds picker (added once). */
export function ensureScanFeedsStyle(): void {
  if (typeof document === 'undefined' || document.getElementById('sf-style')) return;
  const st = document.createElement('style');
  st.id = 'sf-style';
  st.textContent = `.sf-feeds{position:relative}.sf-feeds>summary{cursor:pointer;list-style:none;padding:2px 6px;border:1px solid rgba(255,255,255,.15);border-radius:4px}
.sf-feeds[open]>.sf-list{position:absolute;z-index:20;top:100%;left:0;margin-top:2px;background:var(--panel,#121722);border:1px solid rgba(255,255,255,.15);border-radius:6px;padding:6px 8px;max-height:320px;overflow:auto;min-width:240px;display:grid;gap:2px}
.sf-list label{display:flex;gap:6px;align-items:center;white-space:nowrap}`;
  document.head.append(st);
}

/** Puts a scanned market's feed on the chart before its symbol (the 📈 buttons). */
export function selectChartFeed(kind: string, doc: Document = document): void {
  const fs = doc.getElementById('feed') as HTMLSelectElement | null;
  if (fs && kind && fs.value !== kind) {
    fs.value = kind;
    fs.dispatchEvent(new Event('change', { bubbles: true }));
  }
}

/**
 * Calls `cb` when one of these saved-settings keys changes outside this scanner: another tab of this browser
 * (`storage`) or another page / device / the alert engine's copy through the web server (`trademax:state`).
 */
export function watchStoredSettings(keys: readonly string[], cb: () => void): () => void {
  if (typeof window === 'undefined') return () => undefined;
  const onState = (e: Event) => {
    const ks = (e as CustomEvent<{ keys?: string[] }>).detail?.keys ?? [];
    if (ks.some((k) => keys.includes(k))) cb();
  };
  const onStorage = (e: StorageEvent) => {
    if (e.key && keys.includes(e.key)) cb();
  };
  window.addEventListener('trademax:state', onState);
  window.addEventListener('storage', onStorage);
  return () => {
    window.removeEventListener('trademax:state', onState);
    window.removeEventListener('storage', onStorage);
  };
}

/**
 * Web build: a market seen for the first time counts as a change, so a setup that is already live alerts (the web
 * server remembers sent alerts for 12 h, so restarts and reloads never repeat one). The desktop app only records
 * first sightings, as before.
 */
export function seedFirstSightings(seen: Map<string, string>, found: ReadonlyArray<{ symbol: string }>, web = IS_WEB): void {
  if (!web) return;
  for (const f of found) if (!seen.has(f.symbol)) seen.set(f.symbol, '');
}

/** A market whose candles do not arrive in this time is skipped ("no answer"), so one feed can never freeze a pass. */
export const MARKET_TIMEOUT_MS = 45_000;
/** A pass without progress for this long is stopped and started again by the auto refresh. */
export const STALL_MS = 120_000;

/** `p`, or a rejection after `ms` (the pending work is left to finish or fail on its own). */
export function withTimeout<T>(p: Promise<T>, ms: number, what = 'timed out'): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const t = setTimeout(() => reject(new Error(what)), ms);
    p.then(
      (v) => {
        clearTimeout(t);
        resolve(v);
      },
      (e) => {
        clearTimeout(t);
        reject(e);
      },
    );
  });
}

/** fetchHistoryBars for the scanners: at most MARKET_TIMEOUT_MS per call. */
export const fetchBarsT = (...a: Parameters<typeof fetchHistoryBars>): ReturnType<typeof fetchHistoryBars> =>
  withTimeout(fetchHistoryBars(...a), MARKET_TIMEOUT_MS, 'no answer from the feed');
